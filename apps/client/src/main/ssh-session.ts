// One SSH login with ssh2 and the commands run over it. ssh2 runs as pure JavaScript here: its optional native parts
// (cpu-features, sshcrypto.node) sit behind try/catch requires that the bundle cannot resolve, so the protocol falls
// back to Node's crypto. remote-install.ts loads this module on first use, so starting the app never loads ssh2.
// Nothing here logs: a password, the app key and a host key read from a container all pass through.
// @ts-expect-error -- ssh2 ships no type declarations; the parts used are typed below.
import ssh2Module from 'ssh2';
import { createHash } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NativeSetupNotDispatched, type SetupChannel } from './native-sudo-approval.ts';
import { isRootFetchPlan, isRootUninstallPlan, type NativeApprovalPlan } from './root-setup-staging.ts';
import { isHostVersion } from './hostop-paths.ts';

/** An ssh2 key (utils.parseKey). */
export type Ssh2Key = { type: string; comment: string; isPrivateKey(): boolean; getPublicSSH(): Buffer };
type Ssh2Channel = EventEmitter & {
  stderr: EventEmitter;
  write(data: string): boolean;
  end(): void;
  end(callback: (error?: Error) => void): void;
  end(data: Buffer, callback: (error?: Error) => void): void;
  close(): void;
};
type Ssh2Client = EventEmitter & {
  connect(config: object): void;
  exec(command: string, options: object, callback: (error: (Error & { reason?: number }) | undefined, channel: Ssh2Channel) => void): boolean;
  end(): void;
  destroy(): void;
};
type Ssh2 = {
  Client: new () => Ssh2Client;
  utils: { parseKey(data: string | Buffer): Ssh2Key | Ssh2Key[] | Error };
};
export const ssh2: Ssh2 = ssh2Module;

/** OpenSSH's 'SHA256:…' fingerprint of a public key blob, without '=' padding. */
export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** The key type a public key blob names first ('ssh-ed25519', 'ssh-rsa', …); '' for a malformed blob. */
export function keyType(blob: Buffer): string {
  if (blob.length < 4) return '';
  const length = blob.readUInt32BE(0);
  return length > 0 && length <= 64 && blob.length >= 4 + length ? blob.subarray(4, 4 + length).toString('latin1') : '';
}

export function hostKey(blob: Buffer): SshHostKey {
  return { algorithm: keyType(blob), fingerprint: fingerprint(blob) };
}

// ssh2's own order (Node with Ed25519): a remembered key's type goes first, so the server presents the same key.
const hostKeyOrder = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];

function hostKeyAlgorithms(known: Buffer): string[] {
  const type = keyType(known);
  const first = type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : hostKeyOrder.includes(type) ? [type] : [];
  return [...first, ...hostKeyOrder.filter(name => !first.includes(name))];
}

/**
 * The script as the login shell runs it: `sh -c 'eval "$(printf %s <base64> | base64 -d)"'`. The single-quoted part
 * holds no quote or backslash, so bash, dash, zsh, fish and csh read it alike; the script is POSIX sh, and its stdin
 * is still the channel. argv shows only the script's base64.
 */
export function remoteCommand(script: string): string {
  return `sh -c 'eval "$(printf %s ${Buffer.from(script, 'utf8').toString('base64')} | base64 -d)"'`;
}

export type LoginAuth = { privateKey: string } | { password: string };
type HostKeyPolicy = {
  /** The key remembered for this server. */
  known?: Buffer;
  /** A fingerprint the user confirmed: an unknown key with it is accepted. */
  trust?: string;
  /** With `trust`: a key other than the remembered one is accepted too. */
  replace?: boolean;
};
type LoginFailureCode =
  | 'unreachable' | 'timeout' | 'host-unknown' | 'host-changed' | 'auth-rejected' | 'password-not-allowed' | 'cancelled';
type LoginFailure = { ok: false; code: LoginFailureCode; hostKey?: SshHostKey; knownHostKey?: SshHostKey; learn?: Buffer };
/** `learn`: a key the user confirmed that passed the key exchange; remember it, whether or not the login went on to succeed. */
export type LoginResult = { ok: true; connection: SshConnection; hostKey: SshHostKey; learn?: Buffer } | LoginFailure;

export type LoginOptions = { readyTimeout?: number; keepaliveInterval?: number; keepaliveCountMax?: number };

/**
 * Logs in to `target`. The server's key must be the remembered one, or carry the confirmed fingerprint; any other key
 * ends the key exchange at once ('host-unknown' or 'host-changed' with both keys), so nothing waits on the user while
 * the handshake runs. A password is tried as 'password', then as the one answer of 'keyboard-interactive'. `signal`
 * abandons the login: the connection is dropped at once and it ends as 'cancelled'.
 */
export function login(target: SshTarget, auth: LoginAuth, policy: HostKeyPolicy, options: LoginOptions = {},
  signal?: AbortSignal): Promise<LoginResult> {
  target = { ...target };
  policy = { ...policy, known: policy.known && Buffer.from(policy.known) };
  const keyLogin = 'privateKey' in auth;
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
      const key = hostKey(accepted!);
      const connection = new SshConnection(client);
      if (keyLogin && policy.known?.equals(accepted!)) pinnedLogins.set(connection, { target, key: { ...key } });
      resolve({ ok: true, connection, hostKey: key, ...(learn && { learn }) });
    });
    client.on('error', (error: NodeJS.ErrnoException & { level?: string }) => {
      if (refused) return fail(refused);
      if (error.level === 'client-authentication') {
        const password = 'password' in auth;
        return fail(password && methods && !methods.includes('password') && !methods.includes('keyboard-interactive')
          ? 'password-not-allowed' : 'auth-rejected');
      }
      // Refused, no route, no such name, reset, or a key exchange that found nothing in common.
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
            // The one prompt is the password; a server asking more (a one-time code too) is not supported.
            prompt: (_name: string, _instructions: string, _lang: string, prompts: unknown[], finish: (answers: string[]) => void) =>
              finish(prompts.length === 1 ? [auth.password] : prompts.map(() => '')),
          };
        }
        return false;
      },
    });
  });
}

/**
 * How a command ended: its exit code, or the signal, or the connection went away first (`lost`), or a run() deadline
 * passed first (`timedOut`; the command may still run until the connection ends).
 */
export type ExecEnd = { code: number | null; signal?: string; lost?: boolean; timedOut?: boolean };
type ExecHandlers = { stdout?(line: string): void; stderr?(line: string): void };
/** A command started over the connection; stdin stays open until end(). */
export type Execution = { write(text: string): void; end(): void; done: Promise<ExecEnd> };

/** Splits a stream into lines ('\n', a trailing '\r' dropped); the last partial line comes with flush. */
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

type PinnedLogin = Readonly<{ target: Readonly<SshTarget>; key: Readonly<SshHostKey> }>;
const pinnedLogins = new WeakMap<SshConnection, PinnedLogin>();
const setupDispatched = new WeakSet<NativeApprovalPlan>();
const execCommand = (argv: readonly string[]): string => `exec ${argv.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ')}`;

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
    // After 'ready' an error (keepalive timeout, socket reset) ends the connection; 'close' follows.
    client.on('error', () => {});
  }

  get alive() { return this.open && !this.closing; }

  /** Main only: binds a read-only observer to the same previously remembered public-key login. */
  matchesRememberedLogin(target: Readonly<SshTarget>, key: Readonly<SshHostKey>): boolean {
    return target.user !== 'root' && this.matchesPinnedLogin(target, key);
  }

  matchesPinnedRootLogin(target: Readonly<SshTarget>, key: Readonly<SshHostKey>): boolean {
    return target.user === 'root' && this.matchesPinnedLogin(target, key);
  }

  private matchesPinnedLogin(target: Readonly<SshTarget>, key: Readonly<SshHostKey>): boolean {
    const pinned = pinnedLogins.get(this);
    return this.alive && !!pinned && target.host === pinned.target.host &&
      target.port === pinned.target.port && target.user === pinned.target.user &&
      key.fingerprint === pinned.key.fingerprint && key.algorithm === pinned.key.algorithm;
  }

  /** Main only, after the caller establishes that dispatch and input auditing on this host are safe. */
  nativeSetupChannel(target: SshTarget, key: SshHostKey, live: () => boolean): SetupChannel<NativeApprovalPlan> | undefined {
    if (!this.matchesRememberedLogin(target, key) || !live()) return;
    return (request, argv, output, signal) => {
      const { setup } = request;
      if (signal.aborted || !this.matchesRememberedLogin(request.target, request.hostKey) || !live() || (!isRootFetchPlan(setup) && !isRootUninstallPlan(setup)) ||
          setup.login.name !== request.target.user || (argv !== setup.passwordArgv && argv !== setup.nonInteractiveArgv)) {
        return Promise.reject(new NativeSetupNotDispatched());
      }
      if (setupDispatched.has(setup)) return Promise.reject(new Error('Native setup already dispatched.'));
      setupDispatched.add(setup);
      const command = execCommand(argv);
      return new Promise((resolve, reject) => {
        let stream: Ssh2Channel | undefined;
        let finish: (code: number | null) => void = () => {};
        let cancelled = false;
        let opening = true;
        const cleanup = () => {
          signal.removeEventListener('abort', cancel);
          this.lost.delete(cancel);
        };
        const cancel = () => {
          if (cancelled) return;
          cancelled = true;
          cleanup();
          finish(null);
          reject(new Error('Native setup channel interrupted.'));
          if (stream) stream.close();
          // ssh2 does not expose a pending session; abort the login rather than let its exec be sent late.
          else if (opening && signal.aborted && this.alive) this.destroy();
        };
        signal.addEventListener('abort', cancel, { once: true });
        this.lost.add(cancel);
        try {
          this.client.exec(command, { pty: false, allowHalfOpen: true }, (error, channel) => {
            opening = false;
            if (error) {
              cleanup();
              // ssh2 only exposes a numeric reason for CHANNEL_OPEN_FAILURE; exec rejection and unacknowledged close share an error.
              reject(Number.isInteger(error.reason) && !cancelled && this.alive ?
                new NativeSetupNotDispatched() : new Error('Native setup channel unavailable.'));
              return;
            }
            stream = channel;
            if (cancelled || !this.alive || !live()) { if (cancelled) stream.close(); else cancel(); return; }
            const done = new Promise<number | null>(resolveDone => { finish = resolveDone; });
            let ended = false;
            let stdoutClosed = false;
            let stderrClosed = false;
            let code: number | null = null;
            const receipt = Buffer.from(setup.receipt);
            let offset = 0;
            const finishIfClosed = () => {
              if (!stdoutClosed || !stderrClosed || cancelled) return;
              cleanup();
              cancelled = true;
              finish(code);
            };
            stream.on('exit', (status: number | null, signalled?: string) => { code = signalled || !Number.isInteger(status) ? null : status; });
            stream.once('close', () => { stdoutClosed = true; finishIfClosed(); });
            stream.stderr.once('close', () => { stderrClosed = true; finishIfClosed(); });
            stream.on('error', cancel);
            stream.stderr.on('error', cancel);
            stream.on('data', (chunk: Buffer) => {
              if (cancelled) return;
              if (isRootFetchPlan(setup) && !chunk.equals(receipt.subarray(offset, offset + chunk.length))) { cancel(); return; }
              offset += chunk.length;
              output('stdout', chunk);
            });
            stream.stderr.on('data', (chunk: Buffer) => {
              if (chunk.length && isRootFetchPlan(setup)) cancel();
              else if (!cancelled) output('stderr', chunk);
            });
            resolve({
              done,
              close: cancel,
              end: line => {
                const password = argv === setup.passwordArgv;
                if (ended || cancelled || !this.alive || !live() || signal.aborted ||
                    (password ? !Buffer.isBuffer(line) || line.length < 2 || line.length > 256 || line.at(-1) !== 10 ||
                      line.subarray(0, -1).some(byte => byte === 0 || byte === 10 || byte === 13) : line !== null)) {
                  return Promise.reject(new Error('Native setup input not sent.'));
                }
                ended = true;
                return new Promise<void>((written, fail) => {
                  const closed = () => fail(new Error('Native setup input interrupted.'));
                  void done.then(closed);
                  const eof = (error?: Error) => error ? closed() : written();
                  if (line) channel.end(line, eof);
                  else channel.end(eof);
                });
              },
            });
          });
        } catch { cancel(); }
      });
    };
  }

  /** Only the ordinary uninstall subprocess uses this duplex channel; it never carries authentication input. */
  ordinaryUninstall(home: string, uid: string, version: string, id: string, resume: boolean, onReady: () => void) {
    if (!/^[a-f0-9]{32}(?![\s\S])/.test(id) || !/^[1-9]\d{0,9}(?![\s\S])/.test(uid) || !isHostVersion(version) || !this.alive) {
      throw new Error('invalid ordinary uninstall request');
    }
    const dir = `${home}/.local/lib/polyforge/releases/${version}`;
    const script = '[ "$(/usr/bin/id -u)" = "$1" ] && [ "$(/usr/bin/id -ru)" = "$1" ] || exit 1; shift; exec "$@"';
    const expected = Buffer.from(`polyforge-ordinary-uninstall-apply ${id}\n`);
    let offset = 0;
    return this.execute(execCommand(['/bin/sh', '-c', script, 'ordinary-uninstall', uid, '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH',
      `${dir}/runtime/bin/node`, `${dir}/hostop/hostop.mjs`, 'uninstall', '--op', id, '--from', version, '--client', 'desktop', ...(resume ? ['--resume'] : [])]),
    chunk => {
      if (offset >= expected.length || !chunk.equals(expected.subarray(offset, offset + chunk.length))) { offset = expected.length + 1; return; }
      offset += chunk.length;
      if (offset === expected.length) onReady();
    }, () => {});
  }

  /** Runs `script` without a pty (stdin is not echoed; stdout and stderr stay apart). */
  exec(script: string, handlers: ExecHandlers = {}): Promise<Execution> {
    const out = lines(line => handlers.stdout?.(line));
    const err = lines(line => handlers.stderr?.(line));
    return this.execute(script, out.push, err.push, () => { out.flush(); err.flush(); });
  }

  private execute(script: string, stdout: (chunk: Buffer) => void, stderr: (chunk: Buffer) => void,
    flush?: () => void): Promise<Execution & { close(): void }> {
    return new Promise((resolve, reject) => {
      if (!this.open) return reject(new Error('The SSH connection is closed.'));
      this.client.exec(remoteCommand(script), {}, (error, channel) => {
        if (error) return reject(error);
        if (!this.open) {
          channel.close();
          return reject(new Error('The SSH connection is closed.'));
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
      });
    });
  }

  /** Runs `script` with stdin closed and collects its output; with `deadline` (ms) it stops waiting after that long. */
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

  /** argv on an already trusted login. A lost reply is not evidence the command did not run. */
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
        timer = setTimeout(() => { expired = true; reject(new Error('SSH argv command timed out.')); }, deadline);
      });
      const command = async () => {
        const execution = await this.execute(script, collect(out), collect(err));
        if (!expired && stdin !== null) execution.write(stdin);
        execution.end();
        const result = await execution.done;
        if (result.code === null) throw new Error('SSH argv command did not report an exit code.');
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

  /** Drops the connection without the SSH goodbye. */
  destroy() {
    this.closing = true;
    this.client.destroy();
  }
}
