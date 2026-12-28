import { WrappedError, environ } from '@polyforge/kernel';
import { command, ctxError, ExitError, isDeadline } from '../taskrepo/taskrepo.ts';

function timeoutLabel(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  return (hours ? `${hours}h` : '') + (hours || minutes ? `${minutes}m` : '') + `${ms % 60_000 / 1000}s`;
}

export { ctxError, environ, isDeadline };

/** Pinned to the C locale: git's output is parsed. */
export function cEnv(env: readonly string[] | null): string[] {
  const src = env ?? environ();
  const out: string[] = [];
  for (const kv of src) {
    if (kv.startsWith('LC_ALL=') || kv.startsWith('LANGUAGE=')) continue;
    out.push(kv);
  }
  out.push('LC_ALL=C');
  return out;
}

export class GitError extends Error {
  readonly stdout: string;
  constructor(msg: string, stdout: string, cause: Error) {
    super(msg, { cause });
    this.name = 'GitError';
    this.stdout = stdout;
  }
}

export interface GitResult {
  out: string;
  err: GitError | null;
}

export function exitCode(err: unknown): number {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof ExitError) return e.exitCode;
  }
  return -1;
}

export function wrapError(prefix: string, err: Error): Error {
  return new WrappedError(prefix, err);
}

export function runGit(timeoutMs: number, env: readonly string[] | null, dir: string, ...args: string[]): Promise<GitResult> {
  return runGitCtx(null, timeoutMs, env, dir, ...args);
}

/** The whole group: git spawns remote helpers and pack-objects, and a hung one would hold the work item's lock. */
export async function runGitCtx(
  signal: AbortSignal | null,
  timeoutMs: number,
  env: readonly string[] | null,
  dir: string,
  ...args: string[]
): Promise<GitResult> {
  let sig = signal;
  if (timeoutMs > 0) {
    const t = AbortSignal.timeout(timeoutMs);
    sig = sig ? AbortSignal.any([sig, t]) : t;
  }
  const cmd = command(sig, cEnv(env), dir, ...args);
  if (sig) {
    cmd.setpgid = true;
    cmd.waitDelayMs = 5000;
  }
  const r = await cmd.run();
  let err = r.err;
  if (err && sig?.aborted) {
    err = isDeadline(sig) ? wrapError(`timed out after ${timeoutLabel(timeoutMs)}: `, err) : wrapError('canceled: ', err);
  }
  if (err) {
    let msg = r.stderr.trim();
    if (msg === '') msg = err.message;
    return { out: r.stdout, err: new GitError(`git ${args.join(' ')}: ${msg}`, r.stdout, err) };
  }
  return { out: r.stdout, err: null };
}

