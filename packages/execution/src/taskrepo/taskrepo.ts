// taskrepo is polyforge's one way to start git (command) and reads a
// capsule's task repos with it: the task repos under a repos/ directory
// (names), one hardened read in one of them (git), and the shared run
// wrapper every local git caller uses (runGit: command's hardening plus
// the caller's own deadline, environment, extra flags, refusal wording
// and trimmed stdout). A task repo is agent-controlled, so no git polyforge runs starts a program the
// repository's own config names: fsmonitor, hooks, ssh command and external
// diff are pinned on the command line, which outranks every config file.
// git() adds the read's own rules: system config ignored, inherited GIT_*
// stripped, a hard timeout.
//
// Environments are Go-style `KEY=VALUE` lists (a later duplicate wins, as
// os/exec reads them); the child process is started asynchronously
// (node:child_process spawn), never synchronously.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { environ, envObject, lookPath, startErrorText } from '@polyforge/kernel';
import { getSystemErrorMessage } from 'node:util';
import { compareNames } from '../repo-files.ts';

/** readTimeout bounds one git read (ms). */
const readTimeoutMs = 10_000;

/**
 * hardening is the argv every git starts with: each program a repository's
 * config can name is pinned to none (or to git's own default ssh). An empty
 * diff.external makes a patch-form git diff fail closed instead of running
 * anything; a caller that needs the patch passes --no-ext-diff.
 */
const hardening: readonly string[] = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.sshCommand=ssh',
  '-c', 'diff.external=',
];

/** The outcome of one finished command: its whole stdout and stderr (UTF-8) and its failure. */
export interface CmdResult {
  stdout: string;
  stderr: string;
  /** null = exit status 0; an ExitError for a non-zero exit or a kill; any other Error for a start failure */
  err: Error | null;
}

/** Go's *exec.ExitError: the command ran and did not exit 0. */
export class ExitError extends Error {
  /** the exit status; -1 when the process was killed by a signal */
  readonly exitCode: number;
  /** the signal that killed it, or null */
  readonly signalCode: NodeJS.Signals | null;
  /** the command's stderr (Go fills ExitError.Stderr only for Output) */
  readonly stderr: string;
  constructor(exitCode: number, signalCode: NodeJS.Signals | null, stderr: string) {
    super(signalCode ? `signal: ${signalCode === 'SIGKILL' ? 'killed' : signalCode}` : `exit status ${exitCode}`);
    this.name = 'ExitError';
    this.exitCode = exitCode;
    this.signalCode = signalCode;
    this.stderr = stderr;
  }
}

/**
 * ctxError answers Go's ctx.Err() for an ended signal: "context deadline
 * exceeded" when its reason is a TimeoutError (AbortSignal.timeout), else
 * "context canceled".
 */
export function ctxError(signal: AbortSignal): Error {
  const deadline = isDeadline(signal);
  const e = new Error(deadline ? 'context deadline exceeded' : 'context canceled', { cause: signal.reason });
  e.name = deadline ? 'TimeoutError' : 'AbortError';
  return e;
}

/** Reports whether an ended signal ended for its deadline (a TimeoutError reason). */
export function isDeadline(signal: AbortSignal): boolean {
  const r: unknown = signal.reason;
  return r instanceof Error && r.name === 'TimeoutError';
}

/**
 * One hardened git command, not started (Go's *exec.Cmd as taskrepo.Command
 * answers it). The caller may set stdin, setpgid and waitDelayMs before
 * running it, as Go callers set Stdin, SysProcAttr.Setpgid + Cancel and
 * WaitDelay. The executable is looked up when the command runs (no
 * synchronous fs on the engine's event loop).
 */
export class Cmd {
  /** the arguments after argv[0]: the hardening flags, then the caller's */
  readonly args: readonly string[];
  /** the working directory ("" = the current one) */
  dir: string;
  /** the environment, Go-style `KEY=VALUE` */
  env: string[];
  /** ends the command: the process (or its group, with setpgid) is killed */
  readonly signal: AbortSignal | null;
  /** written to the command's stdin, then closed (null = no stdin) */
  stdin: string | Uint8Array | null = null;
  /** start the command in its own process group and kill the whole group when signal ends */
  setpgid = false;
  /** after the kill, how long to wait for the output pipes before giving up on them (0 = forever) */
  waitDelayMs = 0;

  constructor(args: readonly string[], dir: string, env: string[], signal: AbortSignal | null) {
    this.args = args;
    this.dir = dir;
    this.env = env;
    this.signal = signal;
  }

  /** Runs the command to its end (Go's Run with buffered Stdout/Stderr); never rejects. */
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
        // spawn, not execFile: execFile drops `detached`, and a process
        // group (Go's Setpgid) is what the group kill needs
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
        // the process never started: Go's Start error
        void startFailure(file, this.dir, err).then((e) => {
          spawnErr = e;
          finish(null, null);
        });
      });
      child.on('close', (code, sig) => finish(code, sig));
      if (this.stdin !== null) {
        child.stdin!.end(this.stdin);
      } else {
        // Go's nil Stdin reads /dev/null: an immediate end of input
        child.stdin!.end();
      }
      if (this.signal) {
        onAbort = (): void => {
          const pid = child.pid;
          if (pid !== undefined) {
            try {
              if (this.setpgid) process.kill(-pid, 'SIGKILL');
              else child.kill('SIGKILL');
            } catch {
              // already gone
            }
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

  /** Go's Output: resolves stdout; rejects with the ExitError (stderr filled) or the start error. */
  async output(): Promise<string> {
    const r = await this.run();
    if (r.err) throw r.err;
    return r.stdout;
  }
}

/** startFailure is Go's Start error for a spawn that failed: a missing working directory reads as Go's chdir error. */
async function startFailure(file: string, dir: string, err: unknown): Promise<Error> {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && dir !== '') {
    try {
      await fsp.stat(dir);
    } catch (serr) {
      const { errno, message, code } = serr as NodeJS.ErrnoException;
      const detail = code === 'ELOOP' ? 'too many levels of symbolic links' : code === 'ENAMETOOLONG' ? 'file name too long'
        : errno && errno < 0 ? getSystemErrorMessage(errno) : message;
      return new Error(`chdir ${dir}: ${detail}`, { cause: err });
    }
  }
  return startError(file, err);
}

/** startError is Go's Start failure for the executable file (startErrorText). */
function startError(file: string, err: unknown): Error {
  return new Error(startErrorText(file, err), { cause: err });
}

/**
 * Answers one hardened git command in dir under signal (not started). env is
 * the command's environment (null = env(null)); git is the first executable
 * regular file named git in an absolute directory of env's PATH (its last
 * PATH= entry), else the git on the process's PATH.
 */
export function command(signal: AbortSignal | null, env: string[] | null, dir: string, ...args: string[]): Cmd {
  return new Cmd([...hardening, ...args], dir, env ?? envFor(null), signal);
}

/** Answers base (null = the process environment) minus every GIT_* and LC_ALL, plus GIT_CONFIG_NOSYSTEM=1, GIT_TERMINAL_PROMPT=0 and LC_ALL=C. */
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

/**
 * resolveGit is the first executable regular file named git in an absolute directory of env's PATH (its last PATH=
 * entry, as exec reads a duplicated name), else the git on the process's PATH as exec.Command("git") finds it; an
 * Error when neither has one.
 */
async function resolveGit(envList: readonly string[]): Promise<string | Error> {
  let p = '';
  for (const kv of envList) {
    if (kv.startsWith('PATH=')) p = kv.slice(5);
  }
  const found = (await lookPath('git', p)) ?? (await lookPath('git', process.env.PATH ?? ''));
  return found ?? new Error('exec: "git": executable file not found in $PATH');
}

/** The options of one hardened git run: its deadline (timeoutMs, or a signal the caller owns), its environment, extra arguments between the hardening flags and the caller's, its refusal wording, and whether its stdout is trimmed. */
export interface GitRun {
  timeoutMs?: number;
  signal?: AbortSignal | null;
  env?: string[] | null;
  flags?: readonly string[];
  error?: (r: CmdResult, args: readonly string[]) => Error;
  trim?: boolean;
}

/** One hardened git command in dir, run to its end: its stdout, or a rejection as error words the failure; without error the raw result, for a caller that judges the failure itself. */
export async function runGit(dir: string, options: GitRun & { error: (r: CmdResult, args: readonly string[]) => Error }, ...args: string[]): Promise<string>;
export async function runGit(dir: string, options: GitRun, ...args: string[]): Promise<CmdResult>;
export async function runGit(dir: string, options: GitRun, ...args: string[]): Promise<string | CmdResult> {
  const cmd = command(options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : options.signal ?? null, options.env ?? null, dir, ...(options.flags ?? []), ...args);
  const r = await cmd.run();
  if (r.err !== null && options.error !== undefined) throw options.error(r, args);
  return options.error === undefined ? r : options.trim ? r.stdout.trim() : r.stdout;
}

/** The refusal the tools word alike: git's own stderr, else the failure's message. */
export const gitStderr = (r: CmdResult): Error => new Error(r.stderr || r.err!.message);

/** Runs one hardened git read in dir and answers its stdout (rejecting with an error naming git's stderr when it fails). */
export async function git(dir: string, ...args: string[]): Promise<string> {
  return runGit(dir, { timeoutMs: readTimeoutMs, flags: ['--no-optional-locks', '--literal-pathspecs'],
    error: (r, a) => new Error(`git ${a.join(' ')}: ${r.stderr.trim() || r.err!.message}`, { cause: r.err }) }, ...args);
}

/** Answers the task repos under reposDir (sorted): every directory not starting with a dot; [] when it cannot be read. */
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

/**
 * Clones source to repos/<name> unless it is there, through a path of its own: the git of a killed host lives on, and
 * when it fails it removes the path it was given.
 */
export async function cloneRepo(repos: string, name: string, source: string, git: (cwd: string, ...args: string[]) => Promise<unknown>): Promise<void> {
  const dir = path.join(repos, name);
  if (existsSync(path.join(dir, '.git'))) return;
  await fsp.mkdir(repos, { recursive: true });
  const fresh = path.join(repos, `.${name}-${randomUUID()}`);
  await git(repos, 'clone', '--no-hardlinks', '--', source, fresh);
  await fsp.rename(fresh, dir);
}
