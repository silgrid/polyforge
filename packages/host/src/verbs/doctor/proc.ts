// The doctor's child processes. A clone or task repo is untrusted: the git run on it starts no program its config names
// (fsmonitor, hooks, ssh command, external diff), ignores the system config and every inherited GIT_*, never prompts
// and is bounded. The rows quote its error texts.

import { execFile } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileError, lookPathSync, spawnGrouped, startErrorText, type GroupedRun } from '@polyforge/kernel';

type Env = Readonly<Record<string, string | undefined>>;

/** Every program a repository's config can name is pinned to none, or to git's own default ssh. */
export const hardening = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.sshCommand=ssh', '-c', 'diff.external='];

/** No inherited GIT_*, the C locale and no prompt. */
export function gitEnv(base: Env): Env {
  return { ...Object.fromEntries(Object.entries(base).filter(([k]) => !k.startsWith('GIT_'))), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

export interface ProcResult {
  stdout: string;
  stderr: string;
  /** "" = success; else the exit or start error */
  err: string;
  /** -1 when killed by a signal or never started */
  exitCode: number;
  /** the deadline killed it */
  timedOut: boolean;
  /** it ran and did not exit 0 */
  exited: boolean;
}

/** A missing working directory reads as chdir's failure. */
function startError(prog: string, dir: string, e: NodeJS.ErrnoException): string {
  if (e.code === 'ENOENT' && dir !== '') {
    try {
      statSync(dir);
    } catch (err) {
      return fileError('chdir', dir, err).message;
    }
  }
  return startErrorText(prog, e);
}

/** prog is looked up on the doctor's own PATH, not env's. SIGKILL at the deadline. Never rejects. */
export function runProc(prog: string, args: readonly string[], opts: { dir: string; env: Env; timeoutMs: number; selfPath: string }): Promise<ProcResult> {
  const resolved = prog.includes('/') ? prog : lookPathSync(prog, opts.selfPath);
  if (resolved === null) {
    return Promise.resolve({ stdout: '', stderr: '', err: startErrorText(prog, { code: 'ENOENT' }), exitCode: -1, timedOut: false, exited: false });
  }
  return new Promise((resolve) => {
    execFile(
      resolved,
      [...args],
      { cwd: opts.dir || undefined, env: opts.env, timeout: opts.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 30, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const out = Buffer.from(stdout ?? []).toString('utf8');
        const errText = Buffer.from(stderr ?? []).toString('utf8');
        if (!error) return resolve({ stdout: out, stderr: errText, err: '', exitCode: 0, timedOut: false, exited: false });
        const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null; code?: unknown };
        if (typeof e.code === 'number') {
          return resolve({ stdout: out, stderr: errText, err: `exit status ${e.code}`, exitCode: e.code, timedOut: false, exited: true });
        }
        if (e.signal) {
          return resolve({ stdout: out, stderr: errText, err: `signal: ${e.signal === 'SIGKILL' ? 'killed' : e.signal}`, exitCode: -1, timedOut: e.killed === true, exited: true });
        }
        resolve({ stdout: out, stderr: errText, err: startError(resolved, opts.dir, e), exitCode: -1, timedOut: false, exited: false });
      },
    );
  });
}

/** Bounds each git read. */
export const gitTimeoutMs = 10_000;

/** Read-only and hardened. Its stdout, or an error "git [args]: <stderr, else the exec error>". */
export async function probeGit(env: Env, dir: string, ...args: string[]): Promise<string> {
  const r = await runProc('git', [...hardening, '--no-optional-locks', '--literal-pathspecs', ...args], { dir, env: { ...gitEnv(env), GIT_CONFIG_NOSYSTEM: '1' }, timeoutMs: gitTimeoutMs, selfPath: env.PATH ?? '' });
  if (r.err === '') return r.stdout;
  let msg = r.stderr.trim();
  const prefix = `git [${args.join(' ')}]: `;
  if (msg === '') msg = prefix + r.err;
  throw new Error(prefix + msg);
}

/** out and errOut are the same text when merged. */
export interface BoundedResult {
  out: string;
  errOut: string;
  /** "" = exit status 0; else the exit or start error */
  err: string;
  exitCode: number;
  timedOut: boolean;
  exited: boolean;
}

/**
 * In its own process group, killed whole at the deadline. merged: both streams go through one file, so their order is
 * the child's.
 */
export function runBounded(argv: readonly string[], opts: { dir: string; env: Env; timeoutMs: number; selfPath: string; merged: boolean }): Promise<BoundedResult> {
  const prog = argv[0]!;
  const resolved = prog.includes('/') ? prog : lookPathSync(prog, opts.selfPath);
  if (resolved === null) {
    return Promise.resolve({ out: '', errOut: '', err: startErrorText(prog, { code: 'ENOENT' }), exitCode: -1, timedOut: false, exited: false });
  }
  const tmp = mkdtempSync(join(tmpdir(), 'pf-doctor-run-'));
  const outFile = join(tmp, 'out');
  const errFile = join(tmp, 'err');
  const outFd = openSync(outFile, 'w+', 0o600);
  const errFd = opts.merged ? outFd : openSync(errFile, 'w+', 0o600);
  const closeFds = () => {
    closeSync(outFd);
    if (errFd !== outFd) closeSync(errFd);
  };
  const read = (f: string) => {
    try {
      return readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  const done = (r: { err: string; exitCode: number; timedOut: boolean; exited: boolean }): BoundedResult => {
    const out = read(outFile);
    const errOut = opts.merged ? out : read(errFile);
    rmSync(tmp, { recursive: true, force: true });
    return { out, errOut, ...r };
  };
  let run: GroupedRun;
  try {
    run = spawnGrouped(resolved, argv.slice(1), { cwd: opts.dir, env: opts.env, stdio: ['ignore', outFd, errFd], timeoutMs: opts.timeoutMs });
  } catch (e) {
    closeFds();
    return Promise.resolve(done({ err: startError(resolved, opts.dir, e as NodeJS.ErrnoException), exitCode: -1, timedOut: false, exited: false }));
  }
  closeFds();
  return run.ended.then(end => done(end.error !== undefined
    ? { err: startError(resolved, opts.dir, end.error), exitCode: -1, timedOut: false, exited: false }
    : end.code === 0
      ? { err: '', exitCode: 0, timedOut: run.timedOut, exited: false }
      : end.code !== null
        ? { err: `exit status ${end.code}`, exitCode: end.code, timedOut: run.timedOut, exited: true }
        : { err: `signal: ${end.signal === 'SIGKILL' ? 'killed' : end.signal}`, exitCode: -1, timedOut: run.timedOut, exited: true }));
}
