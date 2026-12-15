// The embedded Tailscale node's supervisor: the tsnode binary (built into the app's resources) speaks one JSON object
// per line on stdio (apps/desktop/tsnode: requests answered once with the same type, `state` and `proxy` events), and
// this keeps it running for the app's whole life — spawned once the app is ready, started with the node's state
// directory under the app's own, restarted when it crashes (the node's proxy address and credential are per process
// run, so a restart re-announces them and the host partitions are re-prepared), and stopped with a SIGTERM when the
// app quits. Certificates stay Chromium's own: the proxy only carries bytes.
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';

/** The node's own view of itself (tsnode's `node` answer and `state` event's info): the fields the app shows. */
export type TsnodeInfo = {
  state: string; loginName: string; tailnet: string; magicDNSSuffix: string; dnsName: string; ip4: string;
  keyExpiry: string; keyExpired: boolean;
};
/** One `state` event: the backend state, the login link ("" = none) and the node info. */
export type TsnodeState = { state: string; authURL: string; info?: TsnodeInfo };
/** One `proxy` event: the local proxy the host partitions point at. */
export type TsnodeProxy = { addr: string; user: string; pass: string };

/** The parts of a child process this uses; node's own spawn result has them, tests fake them. */
export type TsnodeChild = {
  stdout: { setEncoding?: (encoding: string) => unknown; on(event: 'data', listener: (chunk: Buffer | string) => void): void };
  stdin: { writable: boolean; write(chunk: string): boolean };
  once(event: 'exit', listener: () => void): void;
  kill(signal?: string): void;
};

/** How the supervisor starts the binary; tests replace it with a fake that speaks the protocol. */
export type TsnodeSpawn = (binary: string, args: readonly string[]) => TsnodeChild;

export type TsnodeOptions = {
  /** The tsnode binary's path, `join(process.resourcesPath, 'tsnode')` in the app; absent in a bare dev run. */
  binary: string;
  /** The node's state directory, `join(app.getPath('userData'), 'tsnode')` in the app. */
  dir: string;
  /** Each `state` event, and each new `proxy` event (a restart announces a new address and credential). */
  onState?: (state: TsnodeState) => void;
  onProxy?: (proxy: TsnodeProxy) => void;
  /** How long to wait before restarting a crashed node (tests shorten it). */
  restartMs?: number;
  /** Replaced by tests; the real one spawns the binary. */
  spawn?: TsnodeSpawn;
};

type Answer = { type: string; ok: boolean; error?: string; node?: TsnodeInfo; result?: unknown };

/** One JSON line out to the node. */
function line(object: Record<string, unknown>): string {
  return `${JSON.stringify(object)}\n`;
}

/** The same list, item by item. */
function same(before: string[] | undefined, after: string[]): boolean {
  return before !== undefined && before.length === after.length && before.every((item, index) => item === after[index]);
}

export class Tsnode {
  private readonly options: TsnodeSpawn;
  private readonly binary: string;
  private readonly dir: string;
  private readonly restartMs: number;
  private readonly onState;
  private readonly onProxy;
  private child: TsnodeChild | undefined;
  private stopping = false;
  private started = false;
  private buffer = '';
  private nodeState: TsnodeState | undefined;
  private proxy: TsnodeProxy | undefined;
  private targets: string[] = [];
  private sentTargets: string[] | undefined;
  private readonly answers = new Map<string, (answer: Answer) => void>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly waiters = new Set<() => void>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor({ binary, dir, onState, onProxy, restartMs = 2_000, spawn: start = (path, args) =>
    spawn(path, args, { stdio: ['pipe', 'pipe', 'inherit'] }) as unknown as TsnodeChild }: TsnodeOptions) {    this.binary = binary;
    this.dir = dir;
    this.onState = onState;
    this.onProxy = onProxy;
    this.restartMs = restartMs;
    this.options = start;
  }

  /** Spawns the node and starts it, once the app is ready; a missing binary (a bare dev run) leaves it off. */
  boot() {
    if (!existsSync(this.binary)) {
      console.error('The embedded Tailscale node is not built into this app; tailnet hosts will not reach.');
      return;
    }
    void this.launch();
  }

  /** The app's end: a SIGTERM, which the node answers by stopping itself and exiting. */
  stop() {
    this.stopping = true;
    this.child?.kill('SIGTERM');
    for (const timer of this.timers) clearTimeout(timer);
  }

  /** The node's last state: the backend state, its login link and its info. */
  state(): TsnodeState | undefined { return this.nodeState; }
  /** The node's current login link, "" when it has none. */
  authURL(): string { return this.nodeState?.authURL ?? ''; }
  /** Whether the node is up in the tailnet: the state to wait for before a tailnet host is opened. */
  running(): boolean { return this.nodeState?.state === 'Running'; }
  /** The local proxy's address and credential, once the first start answered; it changes with each node process. */
  currentProxy(): TsnodeProxy | undefined { return this.proxy; }
  /** The user's identity and the key's expiry, as 设置 › 主机 › Tailscale 节点 shows them. */
  info(): TsnodeInfo | undefined { return this.nodeState?.info; }

  /**
   * Resolves true once `until` holds — checked after every event the node sends — or false after `timeoutMs`. The
   * login flow waits for the login link, or for the node to come up, with it.
   */
  wait(until: () => boolean, timeoutMs: number): Promise<boolean> {
    if (until()) return Promise.resolve(true);
    return new Promise(resolve => {
      const check = () => { if (until()) done(true); };
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.timers.delete(timer);
        this.waiters.delete(check);
        resolve(value);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.timers.add(timer);
      this.waiters.add(check);
    });
  }

  /** The whole allowlist, sent again whenever it changed (a restart re-gets the last one: the node forgets it). */
  setTargets(list: string[]): Promise<void> {
    this.targets = [...list];
    if (!this.started || same(this.sentTargets, this.targets)) return Promise.resolve();
    // Recorded as the line goes out — at the answer's time a crash in between would leave the bookkeeping saying the
    // new node got it. A crash forgets it again (the exit handler), so the restart re-sends.
    this.sentTargets = this.targets;
    return this.request('targets', { list: this.targets }).then(() => {});
  }

  /** Interactive login: the node answers with state events carrying the login link. */
  login(): Promise<void> { return this.expect('login', {}); }

  /** 设置's 退出登录: the node drops its key; the next login asks for the browser again. */
  logout(): Promise<void> { return this.expect('logout', {}); }

  /** The node's own view of itself (DESK-REMOTE reads this for the local tailnet). */
  node(): Promise<TsnodeInfo> {
    return this.answered(this.request('node', {}), answer => answer.node!);
  }

  /** Whether `target` is reachable through the node, and how long it took (DESK-REMOTE's ping). */
  probe(target: string, timeoutMs: number): Promise<{ ok: boolean; ms?: number; attempts?: number }> {
    return this.answered(this.request('probe', { target, timeoutMs }), answer => answer.result as { ok: boolean; ms?: number; attempts?: number });
  }

  private async launch() {
    const child = this.child = this.options(this.binary, []);
    this.buffer = '';
    child.stdout.on('data', (chunk: Buffer | string) => this.read(chunk.toString('utf8')));
    child.once('exit', () => {
      this.child = undefined;
      for (const answer of [...this.answers.values()]) answer({ type: '', ok: false, error: 'the embedded node exited' });
      this.answers.clear();
      this.queues.clear();
      this.started = false;
      this.sentTargets = undefined;
      // A crashed node's proxy went with it; the next one announces its own (a new credential with every process).
      if (!this.stopping) void this.restart();
      else this.proxy = undefined;
    });
    try {
      await this.request('start', { dir: this.dir, hostname: '', controlURL: '', authKey: '' });
      this.started = true;
      if (this.targets.length) await this.setTargets(this.targets);
    } catch (error) {
      console.error('Cannot start the embedded Tailscale node:', error);
    }
  }

  private restart() {
    const timer = setTimeout(() => { this.timers.delete(timer); void this.launch(); }, this.restartMs);
    this.timers.add(timer);
  }

  private read(chunk: string) {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const text = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let message: Record<string, unknown>;
      try { message = JSON.parse(text); } catch { continue; }
      if (message.type === 'state') {
        this.nodeState = { state: String(message.state), authURL: String(message.authURL ?? ''), info: message.info as TsnodeInfo | undefined };
        this.onState?.(this.nodeState);
        this.notify();
      } else if (message.type === 'proxy') {
        this.proxy = { addr: String(message.addr), user: String(message.user), pass: String(message.pass) };
        this.onProxy?.(this.proxy);
        this.notify();
      } else if (typeof message.type === 'string' && this.answers.has(message.type)) {
        this.answers.get(message.type)!(message as unknown as Answer);
      }
    }
  }

  private notify() {
    for (const waiter of [...this.waiters]) waiter();
  }

  /** One request, answered once with the same type; requests of one type queue, the protocol answers by type alone. */
  private request(type: string, fields: object): Promise<Answer> {
    const queue = this.queues.get(type) ?? Promise.resolve();
    const task = queue.catch(() => {}).then(() => this.deliver(type, fields));
    this.queues.set(type, task);
    return task;
  }

  private deliver(type: string, fields: object): Promise<Answer> {
    if (!this.child || !this.child.stdin.writable) return Promise.reject(new Error('the embedded Tailscale node is not running'));
    return new Promise(resolve => {
      this.answers.set(type, resolve);
      this.child!.stdin.write(line({ type, ...fields }));
    });
  }

  private async answered<T>(request: Promise<Answer>, take: (answer: Answer) => T): Promise<T> {
    const answer = await request;
    if (!answer.ok) throw new Error(answer.error || `the embedded node refused: ${answer.type}`);
    return take(answer);
  }

  /** One request that must succeed: its failure says why. */
  private expect(type: string, fields: object): Promise<void> {
    return this.answered(this.request(type, fields), () => {});
  }
}
