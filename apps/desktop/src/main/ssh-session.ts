// Nothing here logs: a password, the app key and a host key all pass through.
// @ts-expect-error -- ssh2 ships no type declarations; the parts used are typed below.
import ssh2Module from 'ssh2';
import { createHash } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { shellQuote } from '../shared/workstation-install.ts';

export type Ssh2Key = { type: string; comment: string; isPrivateKey(): boolean; getPublicSSH(): Buffer };
type Ssh2Channel = EventEmitter & { stderr: EventEmitter; write(data: string): boolean; end(): void; close(): void };
type Ssh2Client = EventEmitter & {
  connect(config: object): void;
  exec(command: string, options: object, callback: (error: Error | undefined, channel: Ssh2Channel) => void): boolean;
  end(): void;
  destroy(): void;
};
type Ssh2 = {
  Client: new () => Ssh2Client;
  utils: { parseKey(data: string | Buffer): Ssh2Key | Ssh2Key[] | Error };
};
export const ssh2: Ssh2 = ssh2Module;

export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

export function keyType(blob: Buffer): string {
  if (blob.length < 4) return '';
  const length = blob.readUInt32BE(0);
  return length > 0 && length <= 64 && blob.length >= 4 + length ? blob.subarray(4, 4 + length).toString('latin1') : '';
}

export function hostKey(blob: Buffer): SshHostKey {
  return { algorithm: keyType(blob), fingerprint: fingerprint(blob) };
}

// A remembered key's type goes first, so the server presents the same key.
const hostKeyOrder = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];

function hostKeyAlgorithms(known: Buffer): string[] {
  const type = keyType(known);
  const first = type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : hostKeyOrder.includes(type) ? [type] : [];
  return [...first, ...hostKeyOrder.filter(name => !first.includes(name))];
}

/** The single-quoted part holds no quote or backslash, so bash, dash, zsh, fish and csh read it alike. */
export function remoteCommand(script: string): string {
  return `sh -c 'eval "$(printf %s ${Buffer.from(script, 'utf8').toString('base64')} | base64 -d)"'`;
}

export type LoginAuth = { privateKey: string } | { password: string };
type HostKeyPolicy = {
  known?: Buffer;
  trust?: string;
  replace?: boolean;
};
type LoginFailureCode =
  | 'unreachable' | 'timeout' | 'host-unknown' | 'host-changed' | 'auth-rejected' | 'password-not-allowed' | 'cancelled';
type LoginFailure = { ok: false; code: LoginFailureCode; hostKey?: SshHostKey; knownHostKey?: SshHostKey; learn?: Buffer };
export type LoginResult = { ok: true; connection: SshConnection; hostKey: SshHostKey; learn?: Buffer } | LoginFailure;

export type LoginOptions = { readyTimeout?: number; keepaliveInterval?: number; keepaliveCountMax?: number };

export function login(target: SshTarget, auth: LoginAuth, policy: HostKeyPolicy, options: LoginOptions = {},
  signal?: AbortSignal): Promise<LoginResult> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve({ ok: false, code: 'cancelled' });
    const client = new ssh2.Client();
    let presented: Buffer | undefined;
    let refused: 'host-unknown' | 'host-changed' | undefined;
    let accepted: Buffer | undefined;
    let handshaken = false;
    let methods: string[] | undefined;
    const tried = new Set<string>();
    let settled = false;
    const learnt = () => handshaken && accepted && !(policy.known && policy.known.equals(accepted)) ? accepted : undefined;
    const abandon = () => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve({ ok: false, code: 'cancelled' });
    };
    signal?.addEventListener('abort', abandon, { once: true });
    const fail = (code: LoginFailureCode) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abandon);
      client.end();
      const learn = learnt();
      resolve({
        ok: false, code,
        ...(presented && (code === 'host-unknown' || code === 'host-changed') && { hostKey: hostKey(presented) }),
        ...(code === 'host-changed' && policy.known && { knownHostKey: hostKey(policy.known) }),
        ...(learn && { learn }),
      });
    };
    client.on('handshake', () => { handshaken = true; });
    client.on('ready', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abandon);
      const learn = learnt();
      resolve({ ok: true, connection: new SshConnection(client), hostKey: hostKey(accepted!), ...(learn && { learn }) });
    });
    client.on('error', (error: NodeJS.ErrnoException & { level?: string }) => {
      if (refused) return fail(refused);
      if (error.level === 'client-authentication') {
        const password = 'password' in auth;
        return fail(password && methods && !methods.includes('password') && !methods.includes('keyboard-interactive')
          ? 'password-not-allowed' : 'auth-rejected');
      }
      fail(error.level === 'client-timeout' || error.code === 'ETIMEDOUT' ? 'timeout' : 'unreachable');
    });
    client.on('close', () => fail(refused ?? 'unreachable'));
    client.connect({
      host: target.host,
      port: target.port,
      username: target.user,
      readyTimeout: options.readyTimeout ?? 20_000,
      keepaliveInterval: options.keepaliveInterval ?? 15_000,
      keepaliveCountMax: options.keepaliveCountMax ?? 4,
      ...(policy.known && { algorithms: { serverHostKey: hostKeyAlgorithms(policy.known) } }),
      hostVerifier: (key: Buffer) => {
        presented = Buffer.from(key);
        if (policy.known?.equals(key)) {
          accepted = presented;
          return true;
        }
        if (policy.trust !== undefined && policy.trust === fingerprint(key) && (!policy.known || policy.replace === true)) {
          accepted = presented;
          return true;
        }
        refused = policy.known ? 'host-changed' : 'host-unknown';
        return false;
      },
      authHandler: (left: string[] | null, _partial: boolean, _next: unknown) => {
        if (left) methods = left;
        const user = target.user;
        if ('privateKey' in auth) {
          if (tried.has('publickey')) return false;
          tried.add('publickey');
          return { type: 'publickey', username: user, key: auth.privateKey };
        }
        if (!tried.has('password') && (!left || left.includes('password'))) {
          tried.add('password');
          return { type: 'password', username: user, password: auth.password };
        }
        if (!tried.has('keyboard-interactive') && left?.includes('keyboard-interactive')) {
          tried.add('keyboard-interactive');
          return {
            type: 'keyboard-interactive', username: user,
            prompt: (_name: string, _instructions: string, _lang: string, prompts: unknown[], finish: (answers: string[]) => void) =>
              finish(prompts.length === 1 ? [auth.password] : prompts.map(() => '')),
          };
        }
        return false;
      },
    });
  });
}

export type ExecEnd = { code: number | null; signal?: string; lost?: boolean; timedOut?: boolean };
type ExecHandlers = { stdout?(line: string): void; stderr?(line: string): void };
export type Execution = { write(text: string): void; end(): void; done: Promise<ExecEnd> };

function lines(emit: (line: string) => void) {
  let rest = '';
  const decoder = new TextDecoder('utf-8');
  return {
    push(chunk: Buffer) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n');
      rest = parts.pop()!;
      for (const part of parts) emit(part.replace(/\r$/, ''));
    },
    flush() {
      const last = rest + decoder.decode();
      rest = '';
      if (last) emit(last.replace(/\r$/, ''));
    },
  };
}

const execCommand = (argv: readonly string[]): string => `exec ${argv.map(shellQuote).join(' ')}`;
const coded = (message: string, code: 'ssh-closed' | 'ssh-timeout'): Error => Object.assign(new Error(message), { code });

export class SshConnection {
  private open = true;
  private closing = false;
  private readonly lost = new Set<() => void>();
  readonly closed: Promise<void>;
  private readonly client: Ssh2Client;

  constructor(client: Ssh2Client) {
    this.client = client;
    this.closed = new Promise(resolve => {
      const done = () => {
        if (!this.open) return;
        this.open = false;
        for (const notify of this.lost) notify();
        resolve();
      };
      client.on('close', done);
      client.on('end', done);
    });
    client.on('error', () => {});
  }

  get alive() { return this.open && !this.closing; }

  exec(script: string, handlers: ExecHandlers = {}): Promise<Execution> {
    const out = lines(line => handlers.stdout?.(line));
    const err = lines(line => handlers.stderr?.(line));
    return this.execute(script, out.push, err.push, () => { out.flush(); err.flush(); });
  }

  private execute(script: string, stdout: (chunk: Buffer) => void, stderr: (chunk: Buffer) => void,
    flush?: () => void): Promise<Execution & { close(): void }> {
    return new Promise((resolve, reject) => {
      if (!this.open) return reject(coded('The SSH connection is closed.', 'ssh-closed'));
      const started = (error: Error | undefined, channel: Ssh2Channel) => {
        if (error) return reject((error as Error & { code?: unknown }).code !== undefined ? error : Object.assign(error, { code: 'ssh-closed' }));
        if (!this.open) {
          channel.close();
          return reject(coded('The SSH connection is closed.', 'ssh-closed'));
        }
        let end: ExecEnd = { code: null };
        const done = new Promise<ExecEnd>(finish => {
          const onLost = () => finish({ code: null, lost: true });
          this.lost.add(onLost);
          channel.on('exit', (code: number | null, signal?: string) => { end = signal ? { code: null, signal } : { code }; });
          channel.on('close', () => {
            this.lost.delete(onLost);
            flush?.();
            finish(end);
          });
        });
        channel.on('data', stdout);
        channel.stderr.on('data', stderr);
        resolve({
          write: text => { if (this.open) channel.write(text); },
          end: () => { if (this.open) channel.end(); },
          close: () => channel.close(),
          done,
        });
      };
      try { this.client.exec(remoteCommand(script), {}, started); }
      catch (error) {
        // ssh2 throws only when its socket refuses writes: the connection is over, its 'close' still to come.
        this.closing = true;
        reject(error);
      }
    });
  }

  async run(script: string, deadline?: number): Promise<ExecEnd & { stdout: string[]; stderr: string[] }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const execution = await this.exec(script, { stdout: line => stdout.push(line), stderr: line => stderr.push(line) });
    execution.end();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<ExecEnd>(resolve => {
      if (deadline !== undefined) timer = setTimeout(() => resolve({ code: null, timedOut: true }), deadline);
    });
    try { return { ...await Promise.race([execution.done, late]), stdout, stderr }; }
    finally { clearTimeout(timer); }
  }

  /** A lost reply is not evidence the command did not run. */
  async execArgv(argv: readonly string[], stdin: string | null, deadline = 30_000):
    Promise<{ code: number; stdout: string; stderr: string }> {
    if (!argv[0] || argv[0].startsWith('-') || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error('Invalid SSH argv.');
    }
    const script = execCommand(argv);
    const out: Buffer[] = [], err: Buffer[] = [];
    let size = 0;
    let expired = false;
    const limit = 8 * 1024 * 1024;
    const collect = (parts: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (!expired && size <= limit) parts.push(chunk);
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(coded('SSH argv command timed out.', 'ssh-timeout')); }, deadline);
      });
      const command = async () => {
        const execution = await this.execute(script, collect(out), collect(err));
        if (!expired && stdin !== null) execution.write(stdin);
        execution.end();
        const result = await execution.done;
        if (result.code === null) throw coded('SSH argv command did not report an exit code.', result.timedOut ? 'ssh-timeout' : 'ssh-closed');
        if (size > limit) throw new Error('SSH argv output exceeded its limit.');
        return { code: result.code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
      };
      return await Promise.race([command(), timeout]);
    } finally { clearTimeout(timer); }
  }

  end() {
    if (this.alive) {
      this.closing = true;
      this.client.end();
    }
  }

  destroy() {
    this.closing = true;
    this.client.destroy();
  }
}
