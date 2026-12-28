// The doctor's child processes. A clone or task repo is untrusted: the git run on it starts no program its config names
// (fsmonitor, hooks, ssh command, external diff), ignores the system config and every inherited GIT_*, never prompts
// and is bounded. The rows quote error texts, so these are spelled as Go's exec spells them ("exit status 1").

import { execFile } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envObject, environ, lookPathSync, spawnGrouped, startErrorText, type GroupedRun } from '@polyforge/kernel';

/** Every program a repository's config can name is pinned to none, or to git's own default ssh. */
export const hardening = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.sshCommand=ssh', '-c', 'diff.external='];

/** Every inherited GIT_* and LC_ALL dropped. */
export function gitEnv(base: readonly string[]): string[] {
  const out = base.filter((kv) => !kv.startsWith('GIT_') && !kv.startsWith('LC_ALL='));
  out.push('GIT_CONFIG_NOSYSTEM=1', 'GIT_TERMINAL_PROMPT=0', 'LC_ALL=C');
  return out;
}

/** In an absolute directory of the env's last PATH=; `name` itself when none has it. */
function gitLookPath(name: string, env: readonly string[]): string {
  let path = '';
  for (const kv of env) if (kv.startsWith('PATH=')) path = kv.slice(5);
  return lookPathSync(name, path) ?? name;
}

export interface ProcResult {
  stdout: string;
  stderr: string;
  /** "" = success; else the exit or start error, in Go's words */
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
    } catch {
      return `chdir ${dir}: no such file or directory`;
    }
  }
  return startErrorText(prog, e);
}

/** prog is looked up on the doctor's own PATH, not env's. SIGKILL at the deadline. Never rejects. */
export function runProc(prog: string, args: readonly string[], opts: { dir: string; env: readonly string[]; timeoutMs: number; selfPath: string }): Promise<ProcResult> {
  const resolved = prog.includes('/') ? prog : lookPathSync(prog, opts.selfPath);
  if (resolved === null) {
    return Promise.resolve({ stdout: '', stderr: '', err: `exec: ${JSON.stringify(prog)}: executable file not found in $PATH`, exitCode: -1, timedOut: false, exited: false });
  }
  return new Promise((resolve) => {
    execFile(
      resolved,
      [...args],
      { cwd: opts.dir || undefined, env: envObject(opts.env), timeout: opts.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 30, encoding: 'buffer' },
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
export async function probeGit(env: Readonly<Record<string, string | undefined>>, dir: string, ...args: string[]): Promise<string> {
  const genv = gitEnv(environ(env));
  const git = gitLookPath('git', genv);
  const r = await runProc(git, [...hardening, '--no-optional-locks', '--literal-pathspecs', ...args], { dir, env: genv, timeoutMs: gitTimeoutMs, selfPath: env.PATH ?? '' });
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
  /** "" = exit status 0; else Go's error text */
  err: string;
  exitCode: number;
  timedOut: boolean;
  exited: boolean;
}

/**
 * In its own process group, killed whole at the deadline. merged: both streams go through one file, so their order is
 * the child's.
 */
export function runBounded(argv: readonly string[], opts: { dir: string; env: readonly string[]; timeoutMs: number; selfPath: string; merged: boolean }): Promise<BoundedResult> {
  const prog = argv[0]!;
  const resolved = prog.includes('/') ? prog : lookPathSync(prog, opts.selfPath);
  if (resolved === null) {
    return Promise.resolve({ out: '', errOut: '', err: `exec: ${JSON.stringify(prog)}: executable file not found in $PATH`, exitCode: -1, timedOut: false, exited: false });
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
    run = spawnGrouped(resolved, argv.slice(1), { cwd: opts.dir, env: envObject(opts.env), stdio: ['ignore', outFd, errFd], timeoutMs: opts.timeoutMs });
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
