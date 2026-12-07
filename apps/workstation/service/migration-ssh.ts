import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, constants as zlib } from 'node:zlib';
import { askpassScript } from './migration-scripts.ts';

// The data migration's ssh side (lanes/D29/MIGX-DESIGN/design.md §2, §3, §5): the job's one-time ed25519 key, the
// source's host key, the one-time password login that installs the key, and the commands the target host runs on the
// source machine through that key — probe, list, find, peek, and the byte stream `tail -c +N` appended to the .part.
// Every remote path is single-quoted (q); no password, private key or package byte ever reaches a log.

export type SshTools = { ssh: string; sshKeygen: string; sshKeyscan: string };
export const defaultTools: SshTools = { ssh: 'ssh', sshKeygen: 'ssh-keygen', sshKeyscan: 'ssh-keyscan' };
export type Target = { host: string; port: number; user: string };

/** A POSIX shell single-quoted word. */
export const q = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export type Outcome = { code: number | null; stdout: Buffer; stderr: string };
/** ssh's own failure (exit 255): the key or password refused, the host key unknown or changed, or the network. */
export type SshFailure = 'auth' | 'host-key' | 'network';

export function sshFailure({ code, stderr }: { code: number | null; stderr: string }): SshFailure | undefined {
  if (code !== 255) return;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key is known/i.test(stderr)) return 'host-key';
  if (/Permission denied|Too many authentication failures|no more authentication methods|Authentication failed/i.test(stderr)) return 'auth';
  return 'network';
}

/** The last non-empty line of a command's stderr, at most 300 characters, for an error message. */
export const lastLine = (stderr: string) => (stderr.trim().split('\n').at(-1) ?? '').slice(0, 300);

const maxStdout = 20 * 1024 * 1024;
const maxStderr = 64 * 1024;

/** Runs `bin args` with `input` on stdin; stdout is kept up to 20 MiB, stderr up to 64 KiB. Never rejects on exit. */
export function exec(bin: string, args: readonly string[], { input, env, timeoutMs = 60_000, signal }: {
  input?: string | Buffer; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal;
} = {}): Promise<Outcome> {
  return new Promise(resolve => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: env ?? process.env, signal });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (size >= maxStdout) return;
      out.push(chunk);
      size += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < maxStderr) stderr += chunk.toString('utf8'); });
    // A child killed on purpose (timeout, abort) is done at its exit: what it started may still hold its pipes.
    let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    signal?.addEventListener('abort', () => { killed = true; }, { once: true });
    let settled = false;
    const done = (code: number | null, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: stderr + extra });
    };
    child.on('error', error => { if (!killed) done(null, `\n${error.message}`); });
    child.on('exit', code => {
      if (!killed) return;
      child.stdout.destroy();
      child.stderr.destroy();
      done(code);
    });
    child.on('close', code => done(code));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

/** The options every ssh of a job shares: no config files, the job's own known_hosts, strict host key checking. */
function common(dir: string): string[] {
  return ['-F', 'none', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile="${join(dir, 'known_hosts')}"`,
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR'];
}

/** ssh with the job's one-time key, batch mode and keepalives (a dead link ends within ~10 s). */
export function keyArgs(dir: string, target: Target, command: string): string[] {
  return [...common(dir), '-i', join(dir, 'id_ed25519'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
    '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-p', String(target.port), '-l', target.user, '--', target.host, command];
}

export function runKey(tools: SshTools, dir: string, target: Target, command: string, options: { input?: string | Buffer; timeoutMs?: number; signal?: AbortSignal } = {}) {
  return exec(tools.ssh, keyArgs(dir, target, command), options);
}

/**
 * The one-time password login (design §2): the password reaches ssh only through the askpass script's environment
 * (SSH_ASKPASS_REQUIRE=force), is tried once and never stored; `command` runs with `input` on stdin. The askpass script
 * sits in the job's directory (0700) for this one ssh.
 */
export async function runPassword(tools: SshTools, dir: string, target: Target, password: string, command: string, input: string): Promise<Outcome> {
  const askpass = join(dir, 'askpass');
  await rm(askpass, { force: true });
  await writeFile(askpass, askpassScript, { mode: 0o700, flag: 'wx' });
  const env: NodeJS.ProcessEnv = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', PF_MIGX_PASSWORD: password };
  delete env.DISPLAY;
  try {
    return await exec(tools.ssh, [...common(dir), '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1', '-p', String(target.port), '-l', target.user, '--', target.host, command], { input, env, timeoutMs: 60_000 });
  } finally { await rm(askpass, { force: true }); }
}

/** A fresh ed25519 key pair `id_ed25519`, `id_ed25519.pub` in `dir`, commented `comment`; answers the public line. */
export async function keygen(tools: SshTools, dir: string, comment: string): Promise<string> {
  const key = join(dir, 'id_ed25519');
  await rm(key, { force: true });
  await rm(`${key}.pub`, { force: true });
  const made = await exec(tools.sshKeygen, ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', key], { timeoutMs: 30_000 });
  if (made.code !== 0) throw new Error(`ssh-keygen failed: ${lastLine(made.stderr)}`);
  return (await readFile(`${key}.pub`, 'utf8')).trim();
}

/** The source's host key as a known_hosts line and its SHA256 fingerprint; undefined when nothing answers. */
export async function keyscan(tools: SshTools, target: Target): Promise<{ line: string; fingerprint: string } | undefined> {
  const scanned = await exec(tools.sshKeyscan, ['-T', '8', '-p', String(target.port), '--', target.host], { timeoutMs: 30_000 });
  const lines = scanned.stdout.toString('utf8').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const line = lines.find(row => row.split(' ')[1] === 'ssh-ed25519') ?? lines.find(row => row.split(' ')[1]?.startsWith('ecdsa-')) ?? lines[0];
  if (!line) return;
  const printed = await exec(tools.sshKeygen, ['-l', '-f', '-'], { input: `${line}\n`, timeoutMs: 10_000 });
  const fingerprint = /SHA256:[A-Za-z0-9+/=]+/.exec(printed.stdout.toString('utf8'))?.[0];
  return fingerprint ? { line, fingerprint } : undefined;
}

/**
 * What the probe found on the source machine (design §3). `dockerBin`: docker's absolute path when it is not on the
 * login's PATH but in its ~/.local/bin, where a v0.3 host's container engine puts it (a non-interactive ssh login's
 * PATH is sshd's, without ~/.local/bin).
 */
export type Probe = { os: string; uid: number; boot: string; docker: 'direct' | 'sudo' | 'denied' | 'absent'; dockerBin?: string; root: boolean };

/**
 * One command: `uname -s`, `id -u`, boot_id, docker (on PATH, else ~/.local/bin/docker; direct, `sudo -n`, denied,
 * absent) and whether root or `sudo -n` works.
 */
export const probeCommand = `sh -c ${q([
  'echo "os=$(uname -s)"', 'echo "uid=$(id -u)"', 'echo "boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"',
  'if command -v docker >/dev/null 2>&1; then d=docker; elif [ -x "$HOME/.local/bin/docker" ]; then d=$HOME/.local/bin/docker; echo "dockerbin=$d"; else d=; fi',
  'if [ -n "$d" ]; then if "$d" ps -q >/dev/null 2>&1; then echo docker=direct;',
  'elif sudo -n "$d" ps -q >/dev/null 2>&1; then echo docker=sudo; else echo docker=denied; fi; else echo docker=absent; fi',
  'if [ "$(id -u)" = 0 ] || sudo -n true >/dev/null 2>&1; then echo root=yes; else echo root=no; fi',
].join('\n'))}`;

export function parseProbe(text: string): Probe | undefined {
  const fields = new Map(text.split('\n').map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1).trim()] as const;
  }));
  const docker = fields.get('docker');
  const uid = Number(fields.get('uid'));
  if (!fields.has('os') || !Number.isSafeInteger(uid) || (docker !== 'direct' && docker !== 'sudo' && docker !== 'denied' && docker !== 'absent')) return;
  const dockerBin = fields.get('dockerbin');
  return { os: fields.get('os')!, uid, boot: fields.get('boot') ?? '', docker, ...(dockerBin?.startsWith('/') && { dockerBin }), root: fields.get('root') === 'yes' };
}

/** Where a package lives on the source machine: inside a container (running or not), or the machine's own file. */
export type Place = { docker: string; container?: string; running?: boolean };

/**
 * `script` run on the source: in the running container through `docker exec` (`-i` when `stdin`: the script reads
 * the ssh's input), else on the machine itself.
 */
export function inPlace(place: Place, script: string, stdin = false): string {
  return place.container && place.running ? `${place.docker} exec ${stdin ? '-i ' : ''}${q(place.container)} sh -c ${q(script)}` : `sh -c ${q(script)}`;
}

/** The size and mtime of `path`, GNU or BSD stat. */
export const statScript = (path: string) => `stat -c '%s %Y' -- ${q(path)} 2>/dev/null || stat -f '%z %m' -- ${q(path)} 2>/dev/null`;
export const shaScript = (path: string) => `sha256sum -- ${q(path)} 2>/dev/null || shasum -a 256 -- ${q(path)}`;
export const sidecarSha = (text: string) => /^([0-9a-f]{64})(?:\s|$)/.exec(text.trim())?.[1];

/**
 * Peek of a file on the source in one command: `S <size> <mtime>` and `H <first line of <path>.sha256>` (or `H -`),
 * then the first `bytes` bytes. `M` alone: no such file. For a running container or the machine's own file.
 */
export function peekScript(path: string, bytes: number): string {
  return [`s=$(${statScript(path)}) || { echo M; exit 0; }`, 'echo "S $s"',
    `h=$(head -n 1 -- ${q(`${path}.sha256`)} 2>/dev/null) || h=-`, 'echo "H ${h:--}"', bytes > 0 ? `head -c ${bytes} -- ${q(path)}` : 'true'].join('\n');
}

export type Peeked = { size: number; mtime: number; sidecar?: string; head: Buffer } | undefined;

export function parsePeek(out: Buffer): Peeked {
  const first = out.indexOf(0x0a);
  const second = first < 0 ? -1 : out.indexOf(0x0a, first + 1);
  if (second < 0) return;
  const stat = /^S (\d+) (\d+)$/.exec(out.subarray(0, first).toString('utf8').trim());
  const sidecar = out.subarray(first + 1, second).toString('utf8');
  if (!stat || !sidecar.startsWith('H ')) return;
  return { size: Number(stat[1]), mtime: Number(stat[2]), sidecar: sidecarSha(sidecar.slice(2)), head: out.subarray(second + 1) };
}

/** A tar stream's first regular file: its size, mtime and where its bytes begin (pax `size`/`mtime` honored). */
export function tarFirstFile(stream: Buffer): { size: number; mtime: number; offset: number } | undefined {
  let at = 0;
  let pax: Record<string, string> = {};
  while (at + 512 <= stream.length) {
    const header = stream.subarray(at, at + 512);
    if (header.every(byte => byte === 0)) return;
    const field = (from: number, length: number) => header.subarray(from, from + length).toString('utf8').replace(/\0.*$/s, '').trim();
    const size = Number.parseInt(field(124, 12), 8) || 0;
    const type = field(156, 1) || '0';
    const body = at + 512;
    if (type === 'x' || type === 'g') {
      const text = stream.subarray(body, body + size).toString('utf8');
      for (const record of text.split('\n')) {
        const match = /^\d+ ([^=]+)=(.*)$/.exec(record);
        if (match) pax[match[1]] = match[2];
      }
      at = body + Math.ceil(size / 512) * 512;
      continue;
    }
    if (type === '0' || type === '7') {
      const realSize = pax.size ? Number(pax.size) : size;
      const mtime = pax.mtime ? Math.floor(Number(pax.mtime)) : Number.parseInt(field(136, 12), 8);
      return { size: realSize, mtime, offset: body };
    }
    at = body + Math.ceil(size / 512) * 512;
    pax = {};
  }
}

/** What a package's manifest says, shown beside a candidate (design §3). */
export type ManifestSummary = { exportId?: string; createdAt?: string; environment?: string; workspace?: string; entries?: number; bytes?: number; test?: string };

/** The label a test run gives the packages it makes (export-v02.mjs --test-mark): the page lists those apart. */
export const TEST_MARK = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Reads manifest.json, the package's first member, from its first bytes (a truncated gzip inflated with
 * Z_SYNC_FLUSH): the summary; `more` when the head is too short; `not-package` when it is no export package.
 */
export function readManifest(head: Buffer, whole: boolean): { summary: ManifestSummary } | 'more' | 'not-package' {
  let out: Buffer;
  try { out = gunzipSync(head, { finishFlush: zlib.Z_SYNC_FLUSH }); }
  catch { return 'not-package'; }
  if (out.length < 512) return whole ? 'not-package' : 'more';
  const name = out.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
  const size = Number.parseInt(out.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim(), 8);
  if (name !== 'manifest.json' || !Number.isSafeInteger(size)) return 'not-package';
  if (out.length < 512 + size) return whole ? 'not-package' : 'more';
  let manifest: any;
  try { manifest = JSON.parse(out.subarray(512, 512 + size).toString('utf8')); }
  catch { return 'not-package'; }
  // both package formats import (import-v02.mjs FORMATS: v1 from the released export kits, v2 since rc.1)
  if (manifest?.format !== 'pf-v02-export/1' && manifest?.format !== 'pf-v02-export/2') return 'not-package';
  const text = (value: unknown) => typeof value === 'string' ? value.slice(0, 4096) : undefined;
  const number = (value: unknown) => Number.isSafeInteger(value) ? value as number : undefined;
  return { summary: { exportId: text(manifest.exportId), createdAt: text(manifest.createdAt), environment: text(manifest.source?.environment),
    workspace: text(manifest.source?.workspace), entries: number(manifest.totals?.entries), bytes: number(manifest.totals?.bytes),
    ...(typeof manifest.test === 'string' && TEST_MARK.test(manifest.test) && { test: manifest.test }) } };
}

/**
 * Appends the stdout of `ssh … command` to `part` (the stream transfer, design §5) and reports each chunk's size.
 * `done` settles once ssh exited and every byte it sent is on disk.
 */
export function streamTo(tools: SshTools, args: readonly string[], part: string, onBytes: (count: number) => void) {
  const child = spawn(tools.ssh, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const file = createWriteStream(part, { flags: 'a' });
  let stderr = '';
  let killed = false;
  child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < maxStderr) stderr += chunk.toString('utf8'); });
  child.stdout.on('data', (chunk: Buffer) => onBytes(chunk.length));
  child.stdout.pipe(file);
  const done = new Promise<Outcome>(resolve => {
    let code: number | null = null;
    let exited = false;
    let flushed = false;
    const finish = () => { if (exited && flushed) resolve({ code, stdout: Buffer.alloc(0), stderr }); };
    const end = (exit: number | null) => {
      if (exited) return;
      code = exit;
      exited = true;
      if (!file.writableEnded) file.end();
      finish();
    };
    // A spawn that failed (no ssh) never exits.
    child.on('error', error => {
      stderr += `\n${error.message}`;
      if (child.pid === undefined) end(null);
    });
    // Killed on purpose (watchdog, abort): done at its exit, whatever still holds its stdout.
    child.on('exit', exit => {
      if (!killed) return;
      child.stdout.unpipe(file);
      child.stdout.destroy();
      end(exit);
    });
    child.on('close', exit => end(exit));
    file.on('close', () => { flushed = true; finish(); });
    file.on('error', error => { stderr += `\n${error.message}`; child.kill('SIGKILL'); flushed = true; finish(); });
  });
  const kill = () => {
    killed = true;
    child.kill('SIGTERM');
  };
  return { kill, done };
}
