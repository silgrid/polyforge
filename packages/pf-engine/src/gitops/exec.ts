// Go: internal/polyforge/gitops/gitops.go — the git runner (CEnv, gitError,
// exitCode, runGit, runGitCtx) and the module's error helpers
// (polyforge#286 dev.29 D3b). Internal to the gitops module.

import { WrappedError } from '@polyforge/pf-core/errors';
import { environ } from '@polyforge/pf-core/exec';
import { command, ctxError, ExitError, isDeadline } from '../taskrepo/taskrepo.ts';

export { ctxError, environ, isDeadline };

/** Answers env (null = the process environment) pinned to the C locale: LC_ALL=C and no LANGUAGE. */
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

/** The failure of one git invocation: the formatted message, git's stdout, and the run error as cause (for exit-code checks). */
export class GitError extends Error {
  readonly stdout: string;
  constructor(msg: string, stdout: string, cause: Error) {
    super(msg, { cause });
    this.name = 'GitError';
    this.stdout = stdout;
  }
}

/** One git run's answer, Go-style: its stdout (also on failure) and its error. */
export interface GitResult {
  out: string;
  err: GitError | null;
}

/** Answers err's git exit code along its cause chain (-1 when it is not an exit error). */
export function exitCode(err: unknown): number {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof ExitError) return e.exitCode;
  }
  return -1;
}

/** wrapError is Go's fmt.Errorf("<prefix>%w", err): the message carries err's, the cause is err. */
export function wrapError(prefix: string, err: Error): Error {
  return new WrappedError(prefix, err);
}

/** errText is Go's err.Error() for any thrown value. */
export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** goDuration is time.Duration.String for a whole number of milliseconds. */
export function goDuration(ms: number): string {
  if (ms === 0) return '0s';
  const neg = ms < 0;
  let v = Math.abs(Math.round(ms));
  let out: string;
  if (v < 1000) {
    out = `${v}ms`;
  } else {
    const h = Math.floor(v / 3_600_000);
    v -= h * 3_600_000;
    const m = Math.floor(v / 60_000);
    v -= m * 60_000;
    const whole = Math.floor(v / 1000);
    const frac = v % 1000;
    let s = String(whole);
    if (frac > 0) s += '.' + String(frac).padStart(3, '0').replace(/0+$/, '');
    out = h > 0 ? `${h}h${m}m${s}s` : m > 0 ? `${m}m${s}s` : `${s}s`;
  }
  return neg ? '-' + out : out;
}

/** runGit runs git once; timeoutMs 0 = unbounded. */
export function runGit(timeoutMs: number, env: readonly string[] | null, dir: string, ...args: string[]): Promise<GitResult> {
  return runGitCtx(null, timeoutMs, env, dir, ...args);
}

/**
 * runGitCtx is runGit under a caller signal as well: when either the signal
 * or the timeout ends, the whole git process group is killed (git spawns
 * remote helpers and pack-objects), so a hung remote cannot hold the per-WI
 * lock forever.
 */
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
    err = isDeadline(sig) ? wrapError(`timed out after ${goDuration(timeoutMs)}: `, err) : wrapError('canceled: ', err);
  }
  if (err) {
    let msg = r.stderr.trim();
    if (msg === '') msg = err.message;
    return { out: r.stdout, err: new GitError(`git ${args.join(' ')}: ${msg}`, r.stdout, err) };
  }
  return { out: r.stdout, err: null };
}

