// A task repo is agent-controlled: whatever its config could start is pinned on the command line, which outranks every config file.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { environ, envObject, fileError, lookPath, startErrorText } from '@polyforge/kernel';
import { compareNames } from '../repo-files.ts';

const readTimeoutMs = 10_000;

export const stallLimits: readonly string[] = ['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=60'];
export const keptAliveSsh = 'ssh -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4';

/** An empty diff.external makes a patch-form git diff fail closed; a caller that needs the patch passes --no-ext-diff. */
const hardening: readonly string[] = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', `core.sshCommand=${keptAliveSsh}`,
  ...stallLimits,
  '-c', 'diff.external=',
];

export interface CmdResult {
  stdout: string;
  stderr: string;
  err: Error | null;
}

export class ExitError extends Error {
  readonly exitCode: number;
  readonly signalCode: NodeJS.Signals | null;
  readonly stderr: string;
  constructor(exitCode: number, signalCode: NodeJS.Signals | null, stderr: string) {
    super(signalCode ? `signal: ${signalCode === 'SIGKILL' ? 'killed' : signalCode}` : `exit status ${exitCode}`);
    this.name = 'ExitError';
    this.exitCode = exitCode;
    this.signalCode = signalCode;
    this.stderr = stderr;
  }
}

export function ctxError(signal: AbortSignal): Error {
  const deadline = isDeadline(signal);
  const e = new Error(deadline ? 'context deadline exceeded' : 'context canceled', { cause: signal.reason });
  e.name = deadline ? 'TimeoutError' : 'AbortError';
  return e;
}

export function isDeadline(signal: AbortSignal): boolean {
  const r: unknown = signal.reason;
  return r instanceof Error && r.name === 'TimeoutError';
}

export class Cmd {
  readonly args: readonly string[];
  dir: string;
  env: string[];
  readonly signal: AbortSignal | null;
  stdin: string | Uint8Array | null = null;
  setpgid = false;
  waitDelayMs = 0;

  constructor(args: readonly string[], dir: string, env: string[], signal: AbortSignal | null) {
    this.args = args;
    this.dir = dir;
    this.env = env;
    this.signal = signal;
  }

  async run(): Promise<CmdResult> {
    if (this.signal?.aborted) {
      return { stdout: '', stderr: '', err: ctxError(this.signal) };
    }
    const file = await resolveGit(this.env);
    if (file instanceof Error) {
      return { stdout: '', stderr: '', err: file };
    }
    if (this.signal?.aborted) {
      return { stdout: '', stderr: '', err: ctxError(this.signal) };
    }
    return new Promise<CmdResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(file, [...this.args], {
          cwd: this.dir === '' ? undefined : this.dir,
          env: envObject(this.env),
          detached: this.setpgid,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({ stdout: '', stderr: '', err: startError(file, err) });
        return;
      }
      const out: Buffer[] = [];
      const errOut: Buffer[] = [];
      child.stdout!.on('data', (b: Buffer) => out.push(b));
      child.stderr!.on('data', (b: Buffer) => errOut.push(b));
      child.stdout!.on('error', () => {});
      child.stderr!.on('error', () => {});
      child.stdin!.on('error', () => {});
      let onAbort: (() => void) | null = null;
      let delay: NodeJS.Timeout | null = null;
      let spawnErr: Error | null = null;
      let done = false;
      const finish = (code: number | null, sig: NodeJS.Signals | null): void => {
        if (done) return;
        done = true;
        if (onAbort) this.signal?.removeEventListener('abort', onAbort);
        if (delay) clearTimeout(delay);
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(errOut).toString('utf8');
        let err: Error | null = null;
        if (spawnErr) err = spawnErr;
        else if (sig) err = new ExitError(-1, sig, stderr);
        else if (code !== 0) err = new ExitError(code ?? -1, null, stderr);
        resolve({ stdout, stderr, err });
      };
      child.on('error', (err) => {
        if (child.pid !== undefined) {
          spawnErr ??= err;
          return;
        }
        void startFailure(file, this.dir, err).then((e) => {
          spawnErr = e;
          finish(null, null);
        });
      });
      child.on('close', (code, sig) => finish(code, sig));
      if (this.stdin !== null) {
        child.stdin!.end(this.stdin);
      } else {
        child.stdin!.end();
      }
      if (this.signal) {
        onAbort = (): void => {
          const pid = child.pid;
          if (pid !== undefined) {
            try {
              if (this.setpgid) process.kill(-pid, 'SIGKILL');
              else child.kill('SIGKILL');
            } catch {}
          }
          if (this.waitDelayMs > 0) {
            delay = setTimeout(() => {
              child.stdout?.destroy();
              child.stderr?.destroy();
              if (child.exitCode !== null || child.signalCode !== null) finish(child.exitCode, child.signalCode);
            }, this.waitDelayMs);
          }
        };
        if (this.signal.aborted) onAbort();
        else this.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async output(): Promise<string> {
    const r = await this.run();
    if (r.err) throw r.err;
    return r.stdout;
  }
}

/** A missing working directory also fails the spawn with ENOENT: told apart here. */
async function startFailure(file: string, dir: string, err: unknown): Promise<Error> {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && dir !== '') {
    try {
      await fsp.stat(dir);
    } catch (serr) {
      return new Error(fileError('chdir', dir, serr).message, { cause: err });
    }
  }
  return startError(file, err);
}

function startError(file: string, err: unknown): Error {
  return new Error(startErrorText(file, err), { cause: err });
}

export function command(signal: AbortSignal | null, env: string[] | null, dir: string, ...args: string[]): Cmd {
  return new Cmd([...hardening, ...args], dir, env ?? envFor(null), signal);
}

export function env(base: readonly string[] | null): string[] {
  return envFor(base);
}

function envFor(base: readonly string[] | null): string[] {
  const src = base ?? environ();
  const out: string[] = [];
  for (const kv of src) {
    if (kv.startsWith('GIT_') || kv.startsWith('LC_ALL=')) continue;
    out.push(kv);
  }
  out.push('GIT_CONFIG_NOSYSTEM=1', 'GIT_TERMINAL_PROMPT=0', 'LC_ALL=C');
  return out;
}

async function resolveGit(envList: readonly string[]): Promise<string | Error> {
  let p = '';
  for (const kv of envList) {
    if (kv.startsWith('PATH=')) p = kv.slice(5);
  }
  const found = (await lookPath('git', p)) ?? (await lookPath('git', process.env.PATH ?? ''));
  return found ?? new Error(startErrorText('git', { code: 'ENOENT' }));
}

export interface GitRun {
  timeoutMs?: number;
  signal?: AbortSignal | null;
  env?: string[] | null;
  flags?: readonly string[];
  error?: (r: CmdResult, args: readonly string[]) => Error;
  trim?: boolean;
}

export async function runGit(dir: string, options: GitRun & { error: (r: CmdResult, args: readonly string[]) => Error }, ...args: string[]): Promise<string>;
export async function runGit(dir: string, options: GitRun, ...args: string[]): Promise<CmdResult>;
export async function runGit(dir: string, options: GitRun, ...args: string[]): Promise<string | CmdResult> {
  const signals = [options.signal, options.timeoutMs !== undefined && AbortSignal.timeout(options.timeoutMs)].filter(signal => !!signal);
  const cmd = command(signals.length ? AbortSignal.any(signals) : null, options.env ?? null, dir, ...(options.flags ?? []), ...args);
  if (cmd.signal) { cmd.setpgid = true; cmd.waitDelayMs = 5000; }
  const r = await cmd.run();
  if (r.err !== null && options.error !== undefined) throw options.error(r, args);
  return options.error === undefined ? r : options.trim ? r.stdout.trim() : r.stdout;
}

export const gitStderr = (r: CmdResult): Error => new Error(r.stderr || r.err!.message);

export async function git(dir: string, ...args: string[]): Promise<string> {
  return runGit(dir, { timeoutMs: readTimeoutMs, flags: ['--no-optional-locks', '--literal-pathspecs'],
    error: (r, a) => new Error(`git ${a.join(' ')}: ${r.stderr.trim() || r.err!.message}`, { cause: r.err }) }, ...args);
}

export async function names(reposDir: string): Promise<string[]> {
  let ents;
  try {
    ents = await fsp.readdir(reposDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of ents) {
    if (e.isDirectory() && !e.name.startsWith('.')) out.push(e.name);
  }
  return out.sort(compareNames);
}

export async function cloneRepo(repos: string, name: string, source: string, git: (cwd: string, ...args: string[]) => Promise<unknown>): Promise<void> {
  const dir = path.join(repos, name);
  if (existsSync(path.join(dir, '.git'))) return;
  await fsp.mkdir(repos, { recursive: true });
  const fresh = path.join(repos, `.${name}-${randomUUID()}`);
  await git(repos, 'clone', '--no-hardlinks', '--', source, fresh);
  await fsp.rename(fresh, dir);
}
