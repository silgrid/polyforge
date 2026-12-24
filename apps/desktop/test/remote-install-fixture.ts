// The fake SSH host of the remote-install tests (main/remote-install.ts) against ssh2's own Server on 127.0.0.1. Each
// exec runs the real script in /bin/sh (its own process group, as sshd starts it), with a stand-in for id, and the
// server's /root/.ssh moved into a temporary directory. Imported by each remote-install-*.test.ts, which node runs in a
// process of its own.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
// @ts-expect-error -- ssh2 ships no type declarations.
import ssh2 from 'ssh2';
import { RemoteInstaller } from '../src/main/remote-install.ts';
import type { RemoteInstallDeps } from '../src/main/remote-install.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
import { newEd25519Key } from '../src/main/ssh-identity.ts';


const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-remote-install-')));

const tools = ['base64', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'date', 'dirname', 'df', 'find', 'flock', 'grep', 'gzip', 'head', 'mkdir',
  'mktemp', 'mv', 'printf', 'realpath', 'rm', 'sed', 'sh', 'sha256sum', 'sleep', 'sort', 'stat', 'tail', 'tar', 'touch', 'tr', 'kill'];
const toolPath = Object.fromEntries(tools.map(tool => [tool, execFileSync('sh', ['-c', `command -v ${tool} || true`], { encoding: 'utf8' }).trim()]));
/** A bin directory for one server: the real tools it needs and the stand-in for id. */
function makeBin(dir: string) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const tool of tools) if (toolPath[tool]) symlinkSync(toolPath[tool], join(bin, tool));
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), body.startsWith('#!') ? body : `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('id', '[ "$1" = -u ] && { echo "${FAKE_UID:-0}"; exit 0; }; exec /usr/bin/id "$@"');
  return bin;
}

/** A result's failure code; undefined for a success. */
export const code = (result: object) => (result as { code?: string }).code;
export const hostKey = () => newEd25519Key('host');
const children = new Set<ChildProcess>();

type ServerOptions = {
  hostKeys?: string[];
  /** Methods the server takes; default publickey and password. */
  methods?: string[];
  password?: string;
  /** false: the server ignores authorized_keys (sshd's StrictModes or AuthorizedKeysFile elsewhere). */
  acceptKeys?: boolean;
  env?: Record<string, string>;
  port?: number;
  /** Answers an exec script without spawning it on the host; undefined runs the script as usual. */
  exec?: (script: string) => { stdout?: string; stderr?: string; code?: number } | undefined;
};
type Exec = { script: string; stdin: string[]; pgid?: number };

export async function sshServer(options: ServerOptions = {}) {
  const dir = mkdtempSync(join(root, 'server-'));
  const bin = makeBin(dir);
  const home = join(dir, 'home');
  mkdirSync(home);
  const authorized = join(dir, 'root-ssh', 'authorized_keys');
  const execs: Exec[] = [];
  const connections = new Set<{ end(): void }>();
  let logins = 0;
  const methods = options.methods ?? ['publickey', 'password'];
  const keys = options.hostKeys ?? [hostKey()];
  const server = new ssh2.Server({ hostKeys: keys }, (client: any) => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx: any) => {
      if (!methods.includes(ctx.method)) return ctx.reject(methods);
      if (ctx.method === 'password') return ctx.password === options.password ? ctx.accept() : ctx.reject(methods);
      if (ctx.method === 'keyboard-interactive') {
        return ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers: string[]) =>
          answers[0] === options.password ? ctx.accept() : ctx.reject(methods));
      }
      if (ctx.method !== 'publickey' || options.acceptKeys === false) return ctx.reject(methods);
      const line = (existsSync(authorized) ? readFileSync(authorized, 'utf8') : '').split('\n')
        .find(text => text.split(' ')[1] === ctx.key.data.toString('base64'));
      if (!line) return ctx.reject(methods);
      if (!ctx.signature) return ctx.accept();
      return ssh2.utils.parseKey(line).verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject(methods);
    });
    client.on('ready', () => { logins++; });
    client.on('ready', () => client.on('session', (acceptSession: () => any) => {
      acceptSession().on('exec', (accept: () => any, _reject: unknown, info: { command: string }) => {
        const stream = accept();
        const encoded = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d/.exec(info.command)?.[1] ?? '';
        const script = Buffer.from(encoded, 'base64').toString('utf8').replaceAll('/root/.ssh', join(dir, 'root-ssh'));
        const record: Exec = { script, stdin: [] };
        execs.push(record);
        const handled = options.exec?.(script);
        if (handled) {
          stream.on('data', (chunk: Buffer) => record.stdin.push(chunk.toString()));
          stream.on('error', () => {});
          // Defer until the client has attached its channel listeners to the reply.
          setImmediate(() => {
            try {
              if (handled.stdout) stream.write(handled.stdout);
              if (handled.stderr) stream.stderr.write(handled.stderr);
              stream.exit(handled.code ?? 0);
              stream.end();
            } catch { /* the connection went away */ }
          });
          return;
        }
        // sshd's login shell runs the command line: sh -c '<the wrapper>' with the moved paths.
        const child = spawn('/bin/sh', ['-c', script], {
          detached: true, cwd: home,
          env: { PATH: bin, HOME: home, FAKE: dir, LANG: 'C.UTF-8', ...options.env },
        });
        children.add(child);
        record.pgid = child.pid;
        child.stdout!.on('data', (chunk: Buffer) => stream.write(chunk));
        child.stderr!.on('data', (chunk: Buffer) => stream.stderr.write(chunk));
        child.stdin!.on('error', () => {});
        stream.on('data', (chunk: Buffer) => {
          record.stdin.push(chunk.toString());
          child.stdin!.write(chunk);
        });
        stream.on('end', () => child.stdin!.end());
        stream.on('error', () => {});
        child.on('close', (code, signal) => {
          children.delete(child);
          try {
            if (signal) stream.exit(signal); else stream.exit(code ?? 1);
            stream.end();
          } catch { /* the connection went away */ }
        });
      });
    }));
  });
  server.listen(options.port ?? 0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const blob = (ssh2.utils.parseKey(keys[0]) as { getPublicSSH(): Buffer }).getPublicSSH();
  return {
    dir, port, execs, authorized, blob,
    target: { host: '127.0.0.1', port, user: 'root' },
    /** The SSH connections open now. */
    get open() { return connections.size; },
    /** Every login the server has accepted. */
    get logins() { return logins; },
    /** Ends every SSH connection, as a network drop would. */
    drop() { for (const connection of connections) connection.end(); },
    close() {
      for (const connection of connections) connection.end();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

export type Server = Awaited<ReturnType<typeof sshServer>>;

test.after(() => {
  for (const child of children) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
});

export function installer(overrides: Partial<RemoteInstallDeps> = {}) {
  const userData = mkdtempSync(join(root, 'userdata-'));
  const calls: { add: Parameters<RemoteInstallDeps['addHost']>[0][] } = { add: [] };
  const core = new RemoteInstaller({
    userData,
    saved: () => [],
    addHost: async input => {
      calls.add.push(input);
      return { ok: true, id: 'r-00000000000000aa' };
    },
    replaceHost: async input => ({ ok: true, id: input.id }),
    login: { readyTimeout: 5000, keepaliveInterval: 0 },
    ...overrides,
  });
  return { core, userData, calls };
}

/** Logs in with the app key after trusting the server and putting the app key in its authorized_keys. */
export async function session(core: RemoteInstaller, server: Server, owner = 1) {
  const identity = await core.identity();
  mkdirSync(join(server.authorized, '..'), { recursive: true });
  writeFileSync(server.authorized, `${identity.publicKey}\n`);
  const result = await core.connect(owner, { ...server.target, auth: { method: 'key' }, trust: fingerprint(server.blob) });
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as { session: string }).session;
}

/** `promise`'s value, or 'stuck' when it takes longer than `ms`. */
export function within<T>(ms: number, promise: Promise<T>): Promise<T | 'stuck'> {
  return Promise.race([promise, new Promise<'stuck'>(resolve => setTimeout(resolve, ms, 'stuck').unref())]);
}

/** Waits until `ready()` holds, polling every 20 ms; false after `ms`. */
export async function until(ready: () => boolean, ms = 5000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) if (ready()) return true;
  return ready();
}
