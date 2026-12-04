// proc.ts — the doctor's child processes (polyforge#286 dev.29 C8; Go:
// internal/polyforge/taskrepo/taskrepo.go Command/Env/lookPath — the one
// hardened way polyforge starts git, which doctor_repos.go probeGit and
// capsulegc.go runGit use — and doctor_host_requires.go runBounded).
//
// A mapped .repo clone or a capsule's task repo is untrusted: no git the
// doctor runs starts a program the repository's config names (fsmonitor,
// hooks, ssh command and external diff are pinned on the command line),
// the system config is ignored, every inherited GIT_* is stripped, no
// prompt, LC_ALL=C, and each read is bounded. Go's exec errors are spelled
// as Go spells them ("exit status 1", "signal: killed", `exec: "git":
// executable file not found in $PATH`), since the rows quote them.

import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

/** taskrepo hardening: every program a repository's config can name is pinned to none (or git's own default ssh). */
const hardening = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.sshCommand=ssh', '-c', 'diff.external='];

/** The environment as Go's os.Environ() list. */
export function environ(env: Readonly<Record<string, string | undefined>>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out.push(`${k}=${v}`);
  return out;
}

/** A Go `KEY=VALUE` list as a Node env object (a later duplicate wins, as os/exec reads it). */
function envObject(list: readonly string[]): Record<string, string> {
  const o: Record<string, string> = {};
  for (const kv of list) {
    const i = kv.indexOf('=');
    if (i <= 0) continue;
    o[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return o;
}

/** taskrepo.Env: base minus every GIT_* and LC_ALL, plus GIT_CONFIG_NOSYSTEM=1, GIT_TERMINAL_PROMPT=0, LC_ALL=C. */
export function gitEnv(base: readonly string[]): string[] {
  const out = base.filter((kv) => !kv.startsWith('GIT_') && !kv.startsWith('LC_ALL='));
  out.push('GIT_CONFIG_NOSYSTEM=1', 'GIT_TERMINAL_PROMPT=0', 'LC_ALL=C');
  return out;
}

/** An executable regular file at p. */
function executable(p: string): boolean {
  try {
    const st = statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** taskrepo.lookPath: the first executable regular file named name in an absolute directory of the env's last PATH=, else name. */
function gitLookPath(name: string, env: readonly string[]): string {
  let path = '';
  for (const kv of env) if (kv.startsWith('PATH=')) path = kv.slice(5);
  for (const d of path.split(delimiter)) {
    if (!isAbsolute(d)) continue;
    const p = join(d, name);
    if (executable(p)) return p;
  }
  return name;
}

/** Go exec.LookPath over a PATH value: the resolved path, or null (Go's "executable file not found in $PATH"). */
export function lookPath(name: string, pathValue: string): string | null {
  if (name.includes('/')) return executable(name) ? name : null;
  for (let dir of pathValue.split(delimiter)) {
    if (dir === '') dir = '.';
    const p = join(dir, name);
    if (executable(p)) return dir === '.' ? './' + name : p;
  }
  return null;
}

/** One finished child: stdout, stderr and Go's error text ("" = exit status 0). */
export interface ProcResult {
  stdout: string;
  stderr: string;
  /** "" = success; else Go's (*exec.ExitError|start error).Error() */
  err: string;
  /** the exit status (-1 when killed by a signal or never started) */
  exitCode: number;
  /** the deadline killed it */
  timedOut: boolean;
  /** the process ran and did not exit 0 (Go: errors.As(err, *exec.ExitError)) */
  exited: boolean;
}

/** Go's exec start error for a missing program / working directory. */
function startError(prog: string, dir: string, e: NodeJS.ErrnoException): string {
  if (e.code === 'ENOENT') {
    try {
      if (dir !== '') statSync(dir);
    } catch {
      return `chdir ${dir}: no such file or directory`;
    }
    return prog.includes('/') ? `fork/exec ${prog}: no such file or directory` : `exec: ${JSON.stringify(prog)}: executable file not found in $PATH`;
  }
  if (e.code === 'EACCES') return `fork/exec ${prog}: permission denied`;
  return e.message;
}

/**
 * Runs prog (resolved on the doctor's own PATH, as Go's exec.Command does)
 * in dir with env, stdin closed, bounded by timeoutMs (SIGKILL at the
 * deadline, as exec.CommandContext). Never rejects.
 */
export function runProc(prog: string, args: readonly string[], opts: { dir: string; env: readonly string[]; timeoutMs: number; selfPath: string }): Promise<ProcResult> {
  const resolved = prog.includes('/') ? prog : lookPath(prog, opts.selfPath);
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

/** The doctor's git reads are bounded by this (Go: repoClonesGitTimeout, gcGitTimeout). */
export const gitTimeoutMs = 10_000;

/** Go's `%v` of a []string. */
export function goList(xs: readonly string[]): string {
  return '[' + xs.join(' ') + ']';
}

/**
 * Go probeGit / capsulegc.runGit: one read-only hardened git command in dir
 * (--no-optional-locks, --literal-pathspecs, 10 s bound); its stdout, or an
 * error "git [args]: <stderr, else git [args]: <exec error>>".
 */
export async function probeGit(env: Readonly<Record<string, string | undefined>>, dir: string, ...args: string[]): Promise<string> {
  const genv = gitEnv(environ(env));
  const git = gitLookPath('git', genv);
  const r = await runProc(git, [...hardening, '--no-optional-locks', '--literal-pathspecs', ...args], { dir, env: genv, timeoutMs: gitTimeoutMs, selfPath: env.PATH ?? '' });
  if (r.err === '') return r.stdout;
  let msg = r.stderr.trim();
  if (msg === '') msg = `git ${goList(args)}: ${r.err}`;
  throw new Error(`git ${goList(args)}: ${msg}`);
}

/** One bounded run's outcome: the output (stdout, and stderr — the same text when merged) and Go's error text. */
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
 * Go runBounded: argv run from dir under env, stdin closed, in its own
 * process group killed whole (SIGKILL) at the deadline. merged: stdout and
 * stderr are one buffer (Go passes the same bytes.Buffer twice) — both
 * streams go through one file, so their order is the child's.
 */
export function runBounded(argv: readonly string[], opts: { dir: string; env: readonly string[]; timeoutMs: number; selfPath: string; merged: boolean }): Promise<BoundedResult> {
  const prog = argv[0]!;
  const resolved = prog.includes('/') ? prog : lookPath(prog, opts.selfPath);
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
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(resolved, argv.slice(1), { cwd: opts.dir, env: envObject(opts.env), stdio: ['ignore', outFd, errFd], detached: true });
    } catch (e) {
      closeFds();
      resolve(done({ err: startError(resolved, opts.dir, e as NodeJS.ErrnoException), exitCode: -1, timedOut: false, exited: false }));
      return;
    }
    closeFds();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // already gone
      }
    }, opts.timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve(done({ err: startError(resolved, opts.dir, e as NodeJS.ErrnoException), exitCode: -1, timedOut: false, exited: false }));
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve(done({ err: '', exitCode: 0, timedOut, exited: false }));
      if (code !== null) return resolve(done({ err: `exit status ${code}`, exitCode: code, timedOut, exited: true }));
      resolve(done({ err: `signal: ${signal === 'SIGKILL' ? 'killed' : signal}`, exitCode: -1, timedOut, exited: true }));
    });
  });
}
