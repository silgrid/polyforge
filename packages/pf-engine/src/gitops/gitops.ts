// Go: internal/polyforge/gitops/gitops.go (polyforge#286 dev.29 D3b).
//
// gitops is the shared capsule-git operations layer used by the runtime
// (clone at start, dirty-commit at recover) and observe (async commit+push
// on execution.json change). It keeps the v1 invariants that need a single
// choke point:
//
//   - per-WI git mutex: the runtime and observe never run git against the
//     same worktree concurrently;
//   - pushes carry the session-scoped credential through a one-shot
//     GIT_ASKPASS helper (never in argv, never in a persistent env) and
//     reach both http:// and https:// remotes;
//   - an index.lock that has outlived the stale bound is removed at
//     acquisition (cleanStaleLocks: age, not PID, is the only safe signal
//     while step processes may run); once they are reaped, clearIndexLocks
//     removes them whatever their age;
//   - NO gitlink ever enters local history: `git add -A` followed by a
//     `git ls-files --stage` scan refuses mode-160000 entries with the typed
//     GIT-412 LOCAL_GITLINK_DETECTED error BEFORE the commit is created;
//   - NO blob over capsule.MaxBlobBytes enters local history either
//     (oversize.ts);
//   - task-repo durability lane (polyforge#108): every publish also mirrors
//     each repos/<name> worktree's HEAD into the WI's own bare repo as
//     refs/pf-task/<name> (pushTaskRefsLocked). Best-effort-loud: a carrier
//     failure never fails the execution-state publish.
//
// git-dir is ALWAYS external to the capsule (never inside agent-writable
// space). All git access goes through the real git binary, started
// asynchronously (taskrepo.command).
//
// TS shape (F1): Go's context.Context is an AbortSignal (null = Background);
// a Go method on Opts is a function taking the Opts first; a Go function that
// answers values beside an error that stay meaningful on failure (commitPush)
// answers an object with an `err` field, every other one rejects.

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { PfError, errorText } from '@polyforge/pf-core/errors';
import { ERROR_CODES, decode } from '@polyforge/pf-core/contract';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { CapsuleJSON, DirRepos, GitignoreContent, Identity } from '@polyforge/pf-core/capsule';
import { byteCompare } from '../taskrepo/taskrepo.ts';
import { cEnv, ctxError, environ, exitCode, isDeadline, runGitCtx, wrapError, type GitResult } from './exec.ts';
import { seams } from './seams.ts';
import { diagnoseOversize, guardStagedTree, leaveOutOversize, announceOversize, infoExcludePath } from './oversize.ts';

export { cEnv };

/** Receives the durable error events the gitops lanes raise, already bound to the work item. */
export type EventSink = (kind: string, body: Record<string, unknown>) => void;

/** Opts describe one capsule worktree + its external git-dir. */
export interface Opts {
  /** mutex key and push identity */
  workItemID: string;
  /** worktree root (agent-writable) */
  capsuleDir: string;
  /** external git-dir (e.g. <data>/git/wi_xxx.git) */
  gitDir: string;
  /** aihub git proxy URL, e.g. http://host:8420/git/wi_xxx.git */
  remoteURL: string;
  /** push credential username (= work item id) */
  username: string;
  /** push credential secret (the session id; askpass only — never argv, never env) */
  secret: string;
  /** receives the lanes' durable error events; null/undefined drops them */
  eventSink?: EventSink | null;
  /** the job's once-per-ref state for carrier_push_failed; null/undefined raises every failure */
  carrierAlerts?: CarrierAlerts | null;
  /**
   * Go's Opts.Ctx: when set, bounds every carrier-lane git call (the task
   * carrier and the WIP lane). When it ends the call's git process group is
   * killed and the lane skips what is left. An abort whose reason is a
   * TimeoutError reads as "deadline exceeded", any other as "cancelled".
   */
  signal?: AbortSignal | null;
}

/** Wall-clock durations of a publish attempt's git commit and git push calls (integer milliseconds; 0 = the call did not happen). */
export interface PushTimings {
  commitMs: number;
  pushMs: number;
}

/** commitPush's answer: Go's (sha, pushed, timings, err). sha stands even when err is set (a local commit whose push failed). */
export interface CommitPushResult {
  sha: string;
  pushed: boolean;
  timings: PushTimings;
  err: Error | null;
}

// ---------------------------------------------------------------------------
// Per-WI git mutex

/** wiLock is one work item's FIFO mutex and the count of its holders and waiters; the entry lives while the count is non-zero. */
interface WiLock {
  refs: number;
  tail: Promise<void>;
}

const locks = new Map<string, WiLock>();

/**
 * Acquires the per-WI git mutex and answers the release func. A waiter
 * counts itself before it waits, so the entry is deleted only when nobody
 * holds or awaits it — never a second mutex for one WI.
 */
export async function lock(workItemID: string): Promise<() => void> {
  let l = locks.get(workItemID);
  if (!l) {
    l = { refs: 0, tail: Promise.resolve() };
    locks.set(workItemID, l);
  }
  l.refs++;
  const prev = l.tail;
  let open!: () => void;
  l.tail = new Promise<void>((r) => (open = r));
  await prev;
  const entry = l;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    open();
    if (--entry.refs === 0 && locks.get(workItemID) === entry) locks.delete(workItemID);
  };
}

/** lockEntries answers how many per-WI mutex entries are alive (test seam). */
export function lockEntries(): number {
  return locks.size;
}

// ---------------------------------------------------------------------------
// Opts helpers (Go's methods on Opts)

/** expired reports whether o.signal is set and has ended. */
export function expired(o: Opts): boolean {
  return !!o.signal?.aborted;
}

/** laneCancelled reports a cancelled carrier lane (a pause, recovery or shutdown), which is not a failure. */
export function laneCancelled(o: Opts): boolean {
  return !!o.signal?.aborted && !isDeadline(o.signal);
}

/** ended names why an expired o.signal ended, for the lane's failure details. */
export function ended(o: Opts): string {
  return o.signal && isDeadline(o.signal) ? 'deadline exceeded' : 'cancelled';
}

/**
 * bound is Go's o.bound applied to a call that runs under signal: the call
 * also ends at o.signal's DEADLINE (an abort whose reason is a
 * TimeoutError), never at its cancellation — Go's bound reads only
 * o.Ctx.Deadline().
 */
function bound(o: Opts, signal: AbortSignal | null): AbortSignal | null {
  const os_ = o.signal;
  if (!os_) return signal;
  const deadline = new AbortController();
  const fire = (): void => {
    if (isDeadline(os_)) deadline.abort(os_.reason);
  };
  if (os_.aborted) fire();
  else os_.addEventListener('abort', fire, { once: true });
  return signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
}

/** Go's Opts.Env: the inherited environ + the external git-dir binding (GIT_DIR, GIT_WORK_TREE). */
export function optsEnv(o: Opts): string[] {
  return [...environ(), 'GIT_DIR=' + o.gitDir, 'GIT_WORK_TREE=' + o.capsuleDir];
}

/**
 * gitT runs one carrier-lane git call: killed with its process group when
 * o.signal ends (Go's o.bound cut the timeout to the context's deadline; an
 * AbortSignal carries no deadline, its abort kills the call at the same
 * moment).
 */
export function gitT(o: Opts, timeoutMs: number, env: readonly string[] | null, dir: string, ...args: string[]): Promise<GitResult> {
  return seams.gitTimedCtx(o.signal ?? null, timeoutMs, env, dir, ...args);
}

/**
 * hubEnv is the environment of every chain-lane git call that talks to the
 * hub with the session credential (the chain push, the capsule clone, the
 * carrier ls-remote/fetch): the daemon's environment minus every inherited
 * GIT_* variable, no system config, and the global config read from the
 * daemon-owned empty file (emptyGlobalConfig). bindRepo adds the capsule's
 * external git-dir binding; additions (the askpass pair) come last.
 */
export async function hubEnv(o: Opts, bindRepo: boolean, additions: readonly string[] | null): Promise<string[]> {
  const global = await emptyGlobalConfig(o);
  const env: string[] = [];
  for (const kv of environ()) {
    if (!kv.startsWith('GIT_')) env.push(kv);
  }
  env.push(
    'GIT_CONFIG_NOSYSTEM=1',
    'GIT_CONFIG_GLOBAL=' + global,
    // a stalled HTTP transfer (below 1 KB/s for 60 s) aborts long before chainRemoteTimeout
    'GIT_HTTP_LOW_SPEED_LIMIT=1000',
    'GIT_HTTP_LOW_SPEED_TIME=60',
  );
  if (bindRepo) env.push('GIT_DIR=' + o.gitDir, 'GIT_WORK_TREE=' + o.capsuleDir);
  if (additions) env.push(...additions);
  return env;
}

/** emptyConfigName is the daemon-owned empty git config next to the external git-dirs (<data-dir>/git/empty.config). */
export const emptyConfigName = 'empty.config';

/**
 * emptyGlobalConfig answers the path of the daemon-owned empty git config
 * that hubEnv and carrierEnv hand git as GIT_CONFIG_GLOBAL. Before each use
 * the file is checked: a regular file of size 0 is used as it is; anything
 * else (missing, holding text, a symlink, another type) is rebuilt
 * atomically, empty and mode 0444. No external git-dir is an error.
 */
export async function emptyGlobalConfig(o: Opts): Promise<string> {
  const base = path.dirname(o.gitDir);
  if (o.gitDir === '' || base === '.') {
    throw new Error(`gitops: the empty git config for ${o.workItemID} needs the external git-dir (Opts.GitDir is ${JSON.stringify(o.gitDir)})`);
  }
  const p = path.join(base, emptyConfigName);
  try {
    const st = await fsp.lstat(p);
    if (st.isFile() && st.size === 0) return p;
  } catch {
    // rebuilt below
  }
  try {
    await writeAsync(p, new Uint8Array(0), 0o444);
  } catch (err) {
    throw wrapError(`gitops: rebuilding the empty git config ${p}: `, asError(err));
  }
  return p;
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// ---------------------------------------------------------------------------
// The typed errors

/** The typed error for a clean tree with no standing HEAD (not retry-worthy); commitPush's err has it as its cause. */
export const ErrEmptyHistory: Error = new Error('gitops: empty capsule history (clean tree with no standing HEAD)');

/** localGitlinkPrefix marks the local precheck's typed refusal (the sentinel observe classifies push_poisoned_local). */
export const localGitlinkPrefix = 'LOCAL_GITLINK_DETECTED';

/** Reports whether err is the local precheck's typed gitlink refusal (GIT-412 with the LOCAL_GITLINK_DETECTED sentinel). */
export function isLocalGitlink(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof PfError) {
      return e.code === ERROR_CODES.ErrGitGitlink && e.detail.startsWith(localGitlinkPrefix);
    }
  }
  return false;
}

/**
 * checkLocalGitlink scans the staged index for gitlink (mode 160000) entries
 * and refuses them (refuseGitlink). Repos under the capsule's ignored trees
 * never reach the index, so ANY staged gitlink is poison by definition.
 */
async function checkLocalGitlink(env: readonly string[] | null, dir: string): Promise<Error | null> {
  const r = await seams.git(env, dir, 'ls-files', '--stage');
  if (r.err) return r.err;
  const paths: string[] = [];
  for (const line of r.out.split('\n')) {
    const i = line.indexOf('\t');
    if (i < 0) continue;
    const f = fields(line.slice(0, i));
    if (f.length > 0 && f[0] === '160000') paths.push(line.slice(i + 1));
  }
  if (paths.length === 0) return null;
  return refuseGitlink(env, dir, 'staged gitlink (mode 160000) at ' + paths.join(', '), paths[0]!);
}

/**
 * refuseGitlink drops the staged index (best-effort `git reset -q`) and
 * answers the typed GIT-412 LOCAL_GITLINK_DETECTED refusal.
 */
export async function refuseGitlink(env: readonly string[] | null, dir: string, found: string, p: string): Promise<Error> {
  await seams.git(env, dir, 'reset', '-q');
  return gitlinkRefusal(found, 'No commit was created. ', p);
}

/** gitlinkRefusal is the typed GIT-412 refusal: what was found, what the daemon did (done) and the cleanup recipe for p. */
function gitlinkRefusal(found: string, done: string, p: string): PfError {
  let remedy =
    'Clean it: move the embedded repository out of the capsule (or add ' + p + ' to the capsule .gitignore); ' +
    'if, and only if, its history is disposable, delete its .git directory (' + path.join(p, '.git') + ') instead. ' +
    'Then `git rm --cached ' + p + '` if it is still staged, and retry; ' +
    'verify with `git ls-files --stage | grep ^160000` (must be empty).';
  if (p.startsWith('repos/') || p.startsWith('artifacts/release-')) {
    remedy =
      'The capsule .gitignore no longer ignores ' + p + ': restore it (it must contain ' +
      GitignoreContent.trim().split('\n').join(' and ') +
      ') and retry. Do NOT delete ' + path.join(p, '.git') + ' — that destroys the task repo\'s history.';
  }
  return new PfError(
    ERROR_CODES.ErrGitGitlink,
    localGitlinkPrefix + ': ' + found +
      ' — an embedded git repository would poison the capsule chain (aihub\'s pre-receive rejects mode 160000 on every push, forever). ' +
      done + remedy,
  );
}

/** pushedRef records the chain head the hub last accepted from this capsule. */
export const pushedRef = 'refs/remotes/origin/main';

/**
 * checkUnpushedGitlinks refuses, before the chain push, any commit about to
 * be pushed (pushedRef..HEAD; all of HEAD's history when the ref is absent)
 * that records a gitlink. Nothing is pushed or rewritten.
 */
async function checkUnpushedGitlinks(o: Opts): Promise<Error | null> {
  const env = optsEnv(o);
  let rng = 'HEAD';
  if (!(await seams.git(env, o.capsuleDir, 'rev-parse', '--verify', '-q', pushedRef)).err) {
    rng = pushedRef + '..HEAD';
  }
  const r = await seams.git(env, o.capsuleDir, 'log', '--no-renames', '--raw', '--format=commit %H', rng);
  if (r.err) return null; // unborn HEAD: the push answers for itself
  let commit = '';
  for (const line of r.out.split('\n')) {
    if (line.startsWith('commit ')) {
      commit = line.slice('commit '.length);
      continue;
    }
    const i = line.indexOf('\t');
    const f = fields(i < 0 ? line : line.slice(0, i)); // :oldmode newmode oldsha newsha status
    if (i >= 0 && f.length === 5 && f[1] === '160000' && f[4] !== 'D') {
      const p = line.slice(i + 1);
      return gitlinkRefusal(
        'unpushed commit ' + commit + ' records a gitlink (mode 160000) at ' + p,
        'Nothing was pushed. Undo the unpushed commits first: `git reset --soft ' + pushedRef + '` in the capsule (the work stays staged), then: ',
        p,
      );
    }
  }
  return null;
}

/** uncheckedOutPath answers the path git's "error: '<path>/' does not have a commit checked out" names ("" when it names none). */
export function uncheckedOutPath(msg: string): string {
  const i = msg.indexOf("' does not have a commit checked out");
  if (i < 0) return '';
  const before = msg.slice(0, i);
  let p = before.slice(before.lastIndexOf("'") + 1);
  if (p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/** fields is Go's strings.Fields (split around runs of white space). */
export function fields(s: string): string[] {
  return s.split(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/).filter((x) => x !== '');
}

// ---------------------------------------------------------------------------
// The chain lane

/**
 * Stages everything, commits and pushes to the aihub bare repo. Takes the
 * per-WI git lock itself; callers must not hold it. A clean tree (nothing
 * staged after the porcelain check) PUSHES the standing HEAD — an
 * idempotent no-op when the server already holds it — so the pushed flag is
 * honest on every return shape, including the retry-after-failed-push one.
 * signal is checked once the per-WI lock is held (already ended: nothing is
 * committed) and bounds the chain push itself. The local status, add and
 * commit are not cut short (a killed one would leave index.lock behind). The
 * task-repo lane runs only when signal has not ended by the time the chain
 * push returns. The commit carries no trailer: a dirty tree is the only
 * reason to commit.
 */
export async function commitPush(signal: AbortSignal | null, o: Opts, message: string): Promise<CommitPushResult> {
  const release = await lock(o.workItemID);
  const timings: PushTimings = { commitMs: 0, pushMs: 0 };
  const fail = (err: Error): CommitPushResult => ({ sha: '', pushed: false, timings, err });
  try {
    if (signal?.aborted) {
      return fail(ctxError(signal)); // ended while waiting for the lock: commit nothing that would not be pushed
    }
    try {
      await cleanStaleLocks(o.gitDir);
      await excludeTempFiles(o);
    } catch (err) {
      return fail(asError(err));
    }
    const env = optsEnv(o);
    // The blob-size guard (oversize.ts): files over the hub's blob limit —
    // and tracked files under the downloads directory — leave the index
    // before anything is staged; the manifest that lists them is part of
    // this commit.
    let fresh;
    try {
      fresh = await leaveOutOversize(o, env, []);
    } catch (err) {
      return fail(asError(err));
    }
    announceOversize(o, fresh);
    // Clean-tree check BEFORE committing: the porcelain listing is the
    // honest signal; empty output means the standing HEAD is the answer.
    const status = await seams.git(env, o.capsuleDir, 'status', '--porcelain');
    if (status.err) return fail(status.err);
    if (status.out.trim() !== '') {
      const add = await seams.git(env, o.capsuleDir, 'add', '-A');
      if (add.err) {
        // An embedded repository with no commit checked out fails the add
        // itself — the same poison shape one step earlier.
        if (add.err.message.includes('does not have a commit checked out')) {
          const p = uncheckedOutPath(add.err.message);
          return fail(await refuseGitlink(env, o.capsuleDir, 'embedded git repository without a commit checked out at ' + p, p));
        }
        return fail(add.err);
      }
      // LOCAL gitlink precheck (BEFORE the commit is created)
      const gl = await checkLocalGitlink(env, o.capsuleDir);
      if (gl) return fail(gl);
      // The staged tree, checked again: a file that grew over the limit
      // after the working-tree pass leaves the index here, and a tree still
      // holding such a blob is never committed.
      try {
        await guardStagedTree(o, env);
      } catch (err) {
        return fail(asError(err));
      }
      const commitStart = Date.now();
      const c = await seams.git(env, o.capsuleDir, 'commit', '-m', message);
      timings.commitMs = Date.now() - commitStart;
      if (c.err) return fail(c.err);
    }
    // A clean tree's standing HEAD is the answer too — and it is PUSHED,
    // not presumed.
    const sha = await seams.git(env, o.capsuleDir, 'rev-parse', 'HEAD');
    if (sha.err) {
      return fail(new Error(`${ErrEmptyHistory.message}: ${sha.err.message}`, { cause: ErrEmptyHistory }));
    }
    const p = await pushLocked(signal, o);
    timings.pushMs = p.pushMs;
    return { sha: sha.out.trim(), pushed: p.pushed, timings, err: p.err };
  } finally {
    release();
  }
}

/** Answers the capsule's current HEAD commit SHA (rejects for an unborn branch / unreadable repo). Takes the per-WI lock. */
export async function head(o: Opts): Promise<string> {
  const release = await lock(o.workItemID);
  try {
    const r = await seams.git(optsEnv(o), o.capsuleDir, 'rev-parse', 'HEAD');
    if (r.err) throw r.err;
    return r.out.trim();
  } finally {
    release();
  }
}

/** Pushes the capsule's standing HEAD to the hub's main (the seal retry). Takes the per-WI lock; answers true or rejects. */
export async function push(o: Opts): Promise<boolean> {
  const release = await lock(o.workItemID);
  try {
    const p = await pushLocked(null, o);
    if (p.err) throw p.err;
    return p.pushed;
  } finally {
    release();
  }
}

/**
 * pushLocked is push under an already-held per-WI lock: the chain push
 * (HEAD:refs/heads/main, bounded by signal and chainRemoteTimeout), then the
 * task-repo durability lane — best-effort, after the chain push either way,
 * never blocking it, and skipped once signal has ended. pushMs is the
 * wall-clock duration of the git push invocation, measured on failure too.
 */
async function pushLocked(signal: AbortSignal | null, o: Opts): Promise<{ pushed: boolean; pushMs: number; err: Error | null }> {
  if (o.remoteURL === '') {
    return { pushed: false, pushMs: 0, err: new PfError(ERROR_CODES.ErrGitUnauthorized, 'no push remote configured') };
  }
  const gl = await checkUnpushedGitlinks(o);
  if (gl) return { pushed: false, pushMs: 0, err: gl };
  let cred: Credential;
  try {
    cred = await credentialEnv(o);
  } catch (err) {
    return { pushed: false, pushMs: 0, err: asError(err) };
  }
  let perr: Error | null;
  let pushMs: number;
  try {
    let env: string[];
    try {
      env = await hubEnv(o, true, cred.additions);
    } catch (err) {
      return { pushed: false, pushMs: 0, err: new PfError(ERROR_CODES.ErrGitInternal, errorText(err)) };
    }
    const pushStart = Date.now();
    const r = await seams.gitTimedCtx(signal, seams.chainRemoteTimeoutMs, env, o.capsuleDir, 'push', o.remoteURL, 'HEAD:refs/heads/main');
    pushMs = Date.now() - pushStart;
    perr = null;
    if (r.err) {
      // a size refusal names the paths and the unpushed range (oversize.ts)
      perr = await diagnoseOversize(o, new PfError(ERROR_CODES.ErrGitInternal, r.out.trim() + ': ' + r.err.message));
    } else {
      // the hub now holds HEAD: the next gitlink scan starts above it
      await seams.git(optsEnv(o), o.capsuleDir, 'update-ref', pushedRef, 'HEAD');
    }
  } finally {
    await cred.cleanup();
  }
  if (signal?.aborted) {
    process.stderr.write(`gitops: ${o.workItemID}: task-ref push skipped: the publish ended (${ctxError(signal).message})\n`);
    return { pushed: perr === null, pushMs, err: perr };
  }
  // Task-repo durability lane: its own invocations, its own failures —
  // never the chain's result. A carrier failure is raised as a human
  // decision only when the chain push itself landed.
  await pushTaskRefsLocked(o, perr === null);
  return { pushed: perr === null, pushMs, err: perr };
}

// ---------------------------------------------------------------------------
// The task-repo carrier lane (polyforge#108)

/** The carrier ref namespace inside the WI's bare repo (polyforge#108). */
export const TaskCarrierNamespace = 'refs/pf-task/';

/** Answers the carrier ref for one task repo. */
export function taskRefName(repo: string): string {
  return TaskCarrierNamespace + repo;
}

/** carrierSrc is one task repo that passed carrierSource with a born HEAD: its name, its (validated) object directory and its HEAD commit. */
export interface CarrierSrc {
  name: string;
  objects: string;
  sha: string;
}

/** readDirSorted answers a directory's entries in Go's os.ReadDir order (by name, bytewise). */
async function readDirSorted(dir: string): Promise<import('node:fs').Dirent[]> {
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  return ents.sort((a, b) => byteCompare(a.name, b.name));
}

/**
 * pushTaskRefsLocked mirrors every task-repo worktree's HEAD under the
 * capsule into the WI's bare repo (HEAD:refs/pf-task/<name>). Runs under the
 * per-WI lock, AFTER the chain push, and is BEST-EFFORT-LOUD: each push is
 * its own git invocation; a failure is logged and, when the chain push
 * landed (chainOK), raised as carrier_push_failed (once per repo per job).
 * The credentialed push NEVER runs inside the agent-controlled task repo:
 * carrierSource validates its layout and reads its HEAD, and pushCarrier
 * pushes from a daemon-owned temporary bare repo borrowing its object
 * store. Answers the symlink-resolved repos dir, the repos with a born HEAD
 * that passed carrierSource, and the repos whose carrier was not written.
 */
export async function pushTaskRefsLocked(o: Opts, chainOK: boolean): Promise<{ reposDir: string; srcs: CarrierSrc[]; failed: string[] }> {
  let reposDir = path.join(o.capsuleDir, DirRepos);
  let ents;
  try {
    ents = await readDirSorted(reposDir);
  } catch {
    return { reposDir: '', srcs: [], failed: [] }; // no repos/ tree: nothing to carry
  }
  // ONE symlink-resolved repos dir for every check and push
  try {
    reposDir = await fsp.realpath(reposDir);
  } catch (err) {
    return { reposDir: '', srcs: [], failed: ['repos/ (' + errorText(err) + ')'] };
  }
  const srcs: CarrierSrc[] = [];
  const failed: string[] = [];
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    if (expired(o)) {
      process.stderr.write(`gitops: ${o.workItemID}: task-ref push for repo ${e.name} skipped: ${ended(o)}\n`);
      carrierFailed(o, e.name, chainOK, ended(o));
      failed.push(e.name);
      continue;
    }
    const src = await carrierSourceT(o, reposDir, e.name);
    let reason = src.reason;
    if (reason !== '' && expired(o)) reason = ended(o) + ' (' + reason + ')';
    if (reason !== '') {
      process.stderr.write(`gitops: ${o.workItemID}: task-ref push for repo ${e.name} refused (task-repo state may not survive a re-claim): ${reason}\n`);
      carrierFailed(o, e.name, chainOK, 'carrier push refused: ' + reason);
      failed.push(e.name);
      continue;
    }
    if (src.sha === '') continue; // unborn HEAD: nothing to carry yet
    srcs.push({ name: e.name, objects: src.objects, sha: src.sha });
  }
  if (srcs.length === 0) return { reposDir, srcs, failed };
  let cred: Credential;
  try {
    cred = await credentialEnv(o);
  } catch (cerr) {
    process.stderr.write(`gitops: ${o.workItemID}: task-ref push skipped (credential prep failed): ${errorText(cerr)}\n`);
    for (const s of srcs) failed.push(s.name);
    return { reposDir, srcs, failed };
  }
  try {
    for (const s of srcs) {
      const r = await pushCarrier(o, reposDir, s.objects, s.sha, s.name, cred.additions);
      if (r.behind) {
        // The worktree sits on an ancestor of the carried head: the
        // carrier already holds a superset — not a divergence, never a
        // backwards push.
        process.stderr.write(`gitops: ${o.workItemID}: task-ref push for repo ${s.name}: HEAD ${s.sha} is behind the carried head — nothing to carry, carrier kept\n`);
      }
      if (!r.err) {
        o.carrierAlerts?.clear(taskRefName(s.name));
        continue;
      }
      let detail = r.err.message;
      if (expired(o)) detail = ended(o) + ': ' + detail;
      process.stderr.write(`gitops: ${o.workItemID}: task-ref push for repo ${s.name} failed (task-repo state may not survive a re-claim): ${detail}: ${r.out.trim()}\n`);
      carrierFailed(o, s.name, chainOK, detail);
      failed.push(s.name);
      // A non-fast-forward rejection that is not "behind" and whose stale
      // tip is not contained in this head means the carrier and this
      // worktree DIVERGED: raised as an error event, once per repo per job.
      if (
        isNonFastForward(r.err, r.out) && chainOK && !laneCancelled(o) && o.eventSink &&
        firstDiverged(o.carrierAlerts, taskRefName(s.name))
      ) {
        o.eventSink(EventTaskRefDiverged, { repo: s.name, ref: taskRefName(s.name), error: eventDetail(r.err.message) });
      }
    }
  } finally {
    await cred.cleanup();
  }
  return { reposDir, srcs, failed };
}

/**
 * carrierEnv is the ONE environment of every git call on the carrier lane:
 * the daemon's environment minus every GIT_* variable, no system config, the
 * global config read from the daemon-owned empty file, and repository
 * discovery fenced at reposDir.
 */
export async function carrierEnv(o: Opts, reposDir: string): Promise<string[]> {
  const global = await emptyGlobalConfig(o);
  const env: string[] = [];
  for (const kv of environ()) {
    if (!kv.startsWith('GIT_')) env.push(kv);
  }
  env.push('GIT_CONFIG_NOSYSTEM=1', 'GIT_CONFIG_GLOBAL=' + global, 'GIT_CEILING_DIRECTORIES=' + reposDir);
  return env;
}

/** carrierFlags lead every git call on the carrier lane: no credential helper, no http proxy. */
export const carrierFlags: readonly string[] = ['-c', 'credential.helper=', '-c', 'http.proxy='];

/**
 * carrierSourceT validates the task repo repos/<name> and reads its HEAD.
 * It answers the repo's object directory and the HEAD commit SHA ("" =
 * unborn: nothing to carry), or a refusal reason. A repo that borrows
 * objects from another local store is made self-contained first
 * (carrierSelfContainBorrowedStore).
 */
export async function carrierSourceT(o: Opts, reposDir: string, name: string): Promise<{ objects: string; sha: string; reason: string }> {
  const dir = path.join(reposDir, name);
  const gitDir = path.join(dir, '.git');
  let env: string[];
  try {
    env = await carrierEnv(o, reposDir);
  } catch (err) {
    return { objects: '', sha: '', reason: 'repos/' + name + ': ' + errorText(err) };
  }
  // safe.directory: the repo may be owned by another uid (#135).
  const flags = [...carrierFlags, '-c', 'safe.directory=' + dir];
  let reason = await carrierLayoutRefusal(gitDir);
  if (reason === carrierAlternatesRefusal) {
    reason = await carrierSelfContainBorrowedStore(o, dir, gitDir, env, flags);
    if (reason === '') reason = await carrierLayoutRefusal(gitDir);
  }
  if (reason !== '') return { objects: '', sha: '', reason: 'repos/' + name + ': ' + reason };
  const objects = path.join(gitDir, 'objects');
  const abs = await gitT(o, seams.carrierCheckTimeoutMs, env, dir, ...flags, 'rev-parse', '--absolute-git-dir');
  if (abs.err || abs.out.trim() !== gitDir) {
    return { objects: '', sha: '', reason: 'git does not resolve repos/' + name + ' to its own .git directory' };
  }
  const h = await gitT(o, seams.carrierCheckTimeoutMs, env, dir, ...flags, 'rev-parse', '--verify', '-q', 'HEAD^{commit}');
  if (h.err) return { objects, sha: '', reason: '' }; // unborn HEAD
  return { objects, sha: h.out.trim(), reason: '' };
}

/** carrierAlternatesRefusal is the carrierLayoutRefusal reason for a task repo whose object store is borrowed. */
export const carrierAlternatesRefusal = 'borrows objects from another store (objects/info/alternates)';

/** carrierHealAside is the suffix the alternates file is renamed to while the borrow is cut for the connectivity check. */
export const carrierHealAside = '.pf-heal';

async function lstatOrNull(p: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fsp.lstat(p);
  } catch {
    return null;
  }
}

function isNotExist(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/**
 * carrierSelfContainBorrowedStore makes a task repo that borrows its object
 * store from another local store own those objects, then drops the
 * objects/info/alternates reference (polyforge#264). Order: repack first,
 * then cut the borrow (rename aside), then `fsck --connectivity-only`; a
 * failed check puts the record back. Answers "" when the repo is (now)
 * self-contained, else carrierAlternatesRefusal.
 */
async function carrierSelfContainBorrowedStore(o: Opts, dir: string, gitDir: string, env: string[], flags: string[]): Promise<string> {
  const altPath = path.join(gitDir, 'objects', 'info', 'alternates');
  const aside = altPath + carrierHealAside;
  // A crash after the borrow was cut left the record aside and no
  // alternates file: put it back and heal (idempotently) again.
  try {
    await fsp.lstat(altPath);
  } catch (err) {
    if (isNotExist(err)) {
      if (!(await lstatOrNull(aside))) return ''; // not borrowed after all
      try {
        await fsp.rename(aside, altPath);
      } catch {
        return carrierAlternatesRefusal;
      }
    }
  }
  const rp = await gitT(o, seams.carrierPushTimeoutMs, env, dir, ...flags, 'repack', '-a', '-d');
  if (rp.err) {
    process.stderr.write(`gitops: ${o.workItemID}: cannot self-contain ${dir} (repack): ${rp.err.message}: ${rp.out.trim()}\n`);
    return carrierAlternatesRefusal;
  }
  try {
    await fsp.rename(altPath, aside);
  } catch {
    return carrierAlternatesRefusal;
  }
  if (seams.carrierHealCut) await seams.carrierHealCut(dir);
  const fsck = await gitT(o, seams.carrierPushTimeoutMs, env, dir, ...flags, 'fsck', '--connectivity-only');
  if (fsck.err) {
    process.stderr.write(`gitops: ${o.workItemID}: cannot self-contain ${dir} (still incomplete without the borrowed store): ${fsck.err.message}: ${fsck.out.trim()}\n`);
    try {
      await fsp.rename(aside, altPath);
    } catch (rerr) {
      process.stderr.write(`gitops: ${o.workItemID}: cannot restore the borrowed store of ${dir}: ${errorText(rerr)}\n`);
    }
    return carrierAlternatesRefusal;
  }
  try {
    await fsp.rm(aside);
  } catch (err) {
    process.stderr.write(`gitops: ${o.workItemID}: cannot drop the borrowed-store record of ${dir}: ${errorText(err)}\n`);
    return carrierAlternatesRefusal;
  }
  return '';
}

/**
 * walkRefs is filepath.WalkDir over refs for carrierLayoutRefusal: the
 * first symlink in lexical walk order, or "cannot read .git/refs" when a
 * directory cannot be read.
 */
async function walkRefs(gitDir: string, dir: string): Promise<string> {
  let ents;
  try {
    ents = await readDirSorted(dir);
  } catch {
    return 'cannot read .git/refs';
  }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) return '.git/' + path.relative(gitDir, p) + ' is a symlink';
    if (e.isDirectory()) {
      const bad = await walkRefs(gitDir, p);
      if (bad !== '') return bad;
    }
  }
  return '';
}

/**
 * carrierLayoutRefusal answers why the git dir at gitDir does not own its
 * storage outright ("" = it does): .git a real directory, no commondir, no
 * symlink at HEAD, packed-refs, under refs/, at any entry of objects/ or
 * objects/pack/, and no (http-)alternates or an interrupted heal's aside.
 */
export async function carrierLayoutRefusal(gitDir: string): Promise<string> {
  const st = await lstatOrNull(gitDir);
  if (!st || !st.isDirectory()) return '.git is not a real directory (missing, a symlink or a gitfile)';
  if (await lstatOrNull(path.join(gitDir, 'commondir'))) return '.git/commondir redirects to another repository';
  for (const rel of ['HEAD', 'packed-refs']) {
    const s = await lstatOrNull(path.join(gitDir, rel));
    if (s?.isSymbolicLink()) return '.git/' + rel + ' is a symlink';
  }
  const refs = path.join(gitDir, 'refs');
  const rs = await lstatOrNull(refs);
  if (rs) {
    if (!rs.isDirectory()) return '.git/refs is not a real directory';
    const bad = await walkRefs(gitDir, refs);
    if (bad !== '') return bad;
  }
  const objects = path.join(gitDir, 'objects');
  const os_ = await lstatOrNull(objects);
  if (!os_ || !os_.isDirectory()) return '.git/objects is not a real directory';
  for (const dir of [objects, path.join(objects, 'pack')]) {
    let ents;
    try {
      ents = await readDirSorted(dir);
    } catch (err) {
      if (isNotExist(err)) continue;
      return 'cannot read ' + dir;
    }
    for (const e of ents) {
      if (e.isSymbolicLink()) return '.git/' + path.relative(gitDir, path.join(dir, e.name)) + ' is a symlink';
    }
  }
  const info = path.join(objects, 'info');
  if (await lstatOrNull(path.join(info, 'http-alternates'))) return 'borrows objects from another store (objects/info/http-alternates)';
  if (await lstatOrNull(path.join(info, 'alternates'))) return carrierAlternatesRefusal;
  if (await lstatOrNull(path.join(info, 'alternates' + carrierHealAside))) return carrierAlternatesRefusal;
  return '';
}

/**
 * pushCarrier pushes sha to refs/pf-task/<name> on the WI's bare repo from a
 * daemon-owned temporary bare repo whose only object source is the task
 * repo's object store, confining the ref's reachable history to the WI's
 * own line through a shallow boundary (carrierBoundary). behind reports a
 * non-fast-forward whose sha is an ancestor of the hub's tip (answered as
 * done). A same-line rewind whose stale tip's tree is contained in the new
 * head is replaced under a lease on the observed tip.
 */
async function pushCarrier(
  o: Opts,
  reposDir: string,
  objects: string,
  sha: string,
  name: string,
  credAdditions: readonly string[],
): Promise<{ out: string; behind: boolean; err: Error | null }> {
  let env: string[];
  try {
    env = await carrierEnv(o, reposDir);
  } catch (err) {
    return { out: '', behind: false, err: asError(err) };
  }
  const t = await carrierTempRepo(o, env, objects);
  try {
    if (t.err) return { out: t.out, behind: false, err: t.err };
    const tmp = t.tmp;
    const u = await gitT(o, seams.carrierCheckTimeoutMs, env, tmp, ...carrierTmpFlags(tmp), 'update-ref', 'refs/pf-carrier/tmp', sha);
    if (u.err) return { out: u.out, behind: false, err: u.err };
    const ref = taskRefName(name);
    const boundary = await carrierBoundary(o, env, tmp, reposDir, name, sha, credAdditions);
    if (boundary !== '') {
      // The shallow file names the commits the send side treats as roots.
      try {
        await fsp.writeFile(path.join(tmp, 'shallow'), boundary + '\n', { mode: 0o600 });
      } catch (err) {
        return { out: '', behind: false, err: asError(err) };
      }
    }
    const p = await carrierPush(o, env, tmp, sha + ':' + ref, credAdditions);
    if (!p.err || !isNonFastForward(p.err, p.out)) return { out: p.out, behind: false, err: p.err };
    const tip = await carrierTip(o, env, tmp, ref, credAdditions);
    if (tip === '') return { out: p.out, behind: false, err: p.err };
    if (await carrierIsAncestor(o, env, tmp, sha, tip)) return { out: p.out, behind: true, err: null };
    if (!(await carrierContainsTip(o, env, tmp, tip, sha))) return { out: p.out, behind: false, err: p.err };
    const rp = await carrierReconcilePush(o, env, tmp, sha, ref, tip, credAdditions);
    return { out: rp.out, behind: false, err: rp.err };
  } finally {
    if (t.tmp !== '') await fsp.rm(t.tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * carrierBoundary answers the shallow boundary of one carrier push, or "" to
 * send the full history: the WI line's upstream boundary, else the hub's
 * own carrier tip when head descends from it, else the recorded baseline,
 * else the head itself.
 */
async function carrierBoundary(
  o: Opts,
  env: string[],
  tmp: string,
  reposDir: string,
  name: string,
  sha: string,
  credAdditions: readonly string[],
): Promise<string> {
  const up = await carrierUpstreamBoundary(o, reposDir, name, sha);
  if (up.usable && up.roots !== '') return up.roots;
  const tip = await carrierTip(o, env, tmp, taskRefName(name), credAdditions);
  if (tip !== '' && tip !== sha && (await carrierIsAncestor(o, env, tmp, tip, sha))) return tip;
  const base = await carrierBaselineBoundary(o, env, tmp, name, sha);
  if (base !== '') return base;
  return sha;
}

/**
 * carrierUpstreamBoundary answers the commits the WI line rests on: the "-"
 * boundary commits of the task repo's `rev-list --boundary <head> --not
 * --exclude=origin/polyforge/* --remotes=origin`. usable is false when the
 * origin refs are unusable.
 */
async function carrierUpstreamBoundary(o: Opts, reposDir: string, name: string, headSha: string): Promise<{ roots: string; usable: boolean }> {
  const dir = path.join(reposDir, name);
  const flags = [...carrierFlags, '-c', 'safe.directory=' + dir];
  let env: string[];
  try {
    env = await carrierEnv(o, reposDir);
  } catch {
    return { roots: '', usable: false };
  }
  const refs = await gitT(o, seams.carrierCheckTimeoutMs, env, dir, ...flags, 'for-each-ref', '--format=%(objectname)', 'refs/remotes/origin');
  if (refs.err || refs.out.trim() === '') return { roots: '', usable: false };
  const r = await gitT(o, seams.carrierCheckTimeoutMs, env, dir, ...flags, 'rev-list', '--boundary', headSha, '--not', '--exclude=origin/polyforge/*', '--remotes=origin');
  if (r.err) return { roots: '', usable: false };
  const found: string[] = [];
  for (let line of r.out.split('\n')) {
    line = line.trim();
    if (!line.startsWith('-')) continue;
    const s = line.slice(1);
    if (s !== '') found.push(s);
  }
  return { roots: found.join('\n'), usable: true };
}

/** carrierBaselineBoundary answers the recorded per-repo baseline (capsule.json repos) when it is an ancestor of head, or "". */
async function carrierBaselineBoundary(o: Opts, env: string[], tmp: string, name: string, headSha: string): Promise<string> {
  const baseline = await capsuleRepoBaseline(o.capsuleDir, name);
  if (baseline === '' || baseline === headSha || !(await carrierIsAncestor(o, env, tmp, baseline, headSha))) return '';
  return baseline;
}

/** carrierIsAncestor reports whether ancestor is reachable from commit in the temporary repo's borrowed object store. */
async function carrierIsAncestor(o: Opts, env: string[], tmp: string, ancestor: string, commit: string): Promise<boolean> {
  const r = await gitT(o, seams.carrierCheckTimeoutMs, env, tmp, ...carrierTmpFlags(tmp), 'merge-base', '--is-ancestor', ancestor, commit);
  return r.err === null;
}

/** capsuleRepoBaseline reads the per-repo checkout SHA capsule.json records ("" when the file or the repo entry is absent). */
async function capsuleRepoBaseline(capsuleDir: string, name: string): Promise<string> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(capsuleDir, CapsuleJSON), 'utf8');
  } catch {
    return '';
  }
  try {
    const repos = decode(Identity, raw).repos;
    if (!repos) return '';
    const v = repos instanceof Map ? repos.get(name) : Object.hasOwn(repos, name) ? (repos as Record<string, string>)[name] : undefined;
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/** carrierTip reads the hub's current tip of ref with one ls-remote from tmp ("" when the hub holds no such ref or the read fails). */
async function carrierTip(o: Opts, env: string[], tmp: string, ref: string, credAdditions: readonly string[]): Promise<string> {
  const r = await gitT(o, seams.carrierPushTimeoutMs, [...env, ...credAdditions], tmp, ...carrierTmpFlags(tmp), ...carrierProtocolFlags(o), 'ls-remote', o.remoteURL, ref);
  if (r.err) return '';
  for (const line of r.out.split('\n')) {
    const f = fields(line);
    if (f.length === 2 && f[1] === ref) return f[0]!;
  }
  return '';
}

/** carrierContainsTip reports whether every entry of the hub tip's tree is present unchanged in head's tree. */
async function carrierContainsTip(o: Opts, env: string[], tmp: string, tip: string, headSha: string): Promise<boolean> {
  const tipEntries = await carrierTreeEntries(o, env, tmp, tip);
  if (!tipEntries) return false;
  const headEntries = await carrierTreeEntries(o, env, tmp, headSha);
  if (!headEntries) return false;
  for (const [p, entry] of tipEntries) {
    if (headEntries.get(p) !== entry) return false;
  }
  return true;
}

/** carrierTreeEntries answers every non-tree entry of commit's tree as path -> "mode type object", or null when it cannot be read. */
async function carrierTreeEntries(o: Opts, env: string[], tmp: string, commit: string): Promise<Map<string, string> | null> {
  const r = await gitT(o, seams.carrierCheckTimeoutMs, env, tmp, ...carrierTmpFlags(tmp), 'ls-tree', '-r', '-z', commit);
  if (r.err) return null;
  const entries = new Map<string, string>();
  for (const rec of r.out.split('\x00')) {
    const i = rec.indexOf('\t');
    if (i >= 0 && rec.length > i + 1) entries.set(rec.slice(i + 1), rec.slice(0, i));
  }
  return entries;
}

/**
 * carrierTempRepo creates the daemon-owned temporary bare repo of one
 * carrier-lane push (next to the external git-dirs, never inside the
 * capsule), borrowing objects ("" = none) through objects/info/alternates.
 * The caller removes tmp (also on error, when it is non-empty).
 */
export async function carrierTempRepo(o: Opts, env: string[], objects: string): Promise<{ tmp: string; out: string; err: Error | null }> {
  const base = o.gitDir !== '' ? path.dirname(o.gitDir) : os.tmpdir();
  let tmp: string;
  try {
    tmp = await fsp.mkdtemp(path.join(base, 'pf-carrier-'));
  } catch (err) {
    return { tmp: '', out: '', err: asError(err) };
  }
  const r = await gitT(o, seams.carrierCheckTimeoutMs, env, tmp, 'init', '-q', '--bare', '--template=', tmp);
  if (r.err) return { tmp, out: r.out, err: r.err };
  if (objects === '') return { tmp, out: '', err: null };
  try {
    await fsp.mkdir(path.join(tmp, 'objects', 'info'), { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(tmp, 'objects', 'info', 'alternates'), objects + '\n', { mode: 0o600 });
  } catch (err) {
    return { tmp, out: '', err: asError(err) };
  }
  return { tmp, out: '', err: null };
}

/** carrierTmpFlags leads every git call against the temporary repo: the explicit --git-dir plus carrierFlags. */
export function carrierTmpFlags(tmp: string): string[] {
  return ['--git-dir=' + tmp, ...carrierFlags];
}

/** carrierProtocolFlags allow exactly the remote's own transport scheme. */
export function carrierProtocolFlags(o: Opts): string[] {
  let scheme = 'file';
  const i = o.remoteURL.indexOf('://');
  if (i > 0) scheme = o.remoteURL.slice(0, i);
  return ['-c', 'protocol.allow=never', '-c', 'protocol.' + scheme + '.allow=always'];
}

/** carrierPush runs the credentialed push of one refspec from the temporary repo tmp. */
export function carrierPush(o: Opts, env: string[], tmp: string, refspec: string, credAdditions: readonly string[]): Promise<GitResult> {
  return carrierPushWithOpts(o, env, tmp, refspec, credAdditions);
}

/** carrierReconcilePush replaces ref with the rewritten head sha, guarded by a lease on the tip the containment check read. */
function carrierReconcilePush(o: Opts, env: string[], tmp: string, sha: string, ref: string, tip: string, credAdditions: readonly string[]): Promise<GitResult> {
  return carrierPushWithOpts(o, env, tmp, sha + ':' + ref, credAdditions, '--force-with-lease=' + ref + ':' + tip);
}

/** carrierPushWithOpts is carrierPush with extra push options before the remote and refspec. */
function carrierPushWithOpts(o: Opts, env: string[], tmp: string, refspec: string, credAdditions: readonly string[], ...opts: string[]): Promise<GitResult> {
  const args = [...carrierTmpFlags(tmp), ...carrierProtocolFlags(o), 'push', '--no-recurse-submodules', ...opts, o.remoteURL, refspec];
  return gitT(o, seams.carrierPushTimeoutMs, [...env, ...credAdditions], tmp, ...args);
}

/** carrierFailed raises carrier_push_failed for repo — only when the chain push landed, once since the repo's last success. */
export function carrierFailed(o: Opts, repo: string, chainOK: boolean, detail: string): void {
  carrierRefFailed(o, repo, taskRefName(repo), chainOK, detail);
}

/** carrierRefFailed is carrierFailed for any carrier-lane ref (the task carrier or the WIP ref); a cancelled lane raises nothing. */
export function carrierRefFailed(o: Opts, repo: string, ref: string, chainOK: boolean, detail: string): void {
  if (laneCancelled(o)) return;
  if (!chainOK || !o.eventSink || !first(o.carrierAlerts, ref)) return;
  o.eventSink(EventCarrierPushFailed, { repo, ref, error: eventDetail(detail) });
}

/** eventDetailMax bounds the free-text detail an event body carries (bytes). */
export const eventDetailMax = 2048;

/** Truncates an event body's free-text detail to eventDetailMax UTF-8 bytes, cut on a rune boundary. */
export function eventDetail(s: string): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= eventDetailMax) return s;
  let cut = eventDetailMax;
  while (cut > 0 && (b[cut]! & 0xc0) === 0x80) cut--;
  return b.subarray(0, cut).toString('utf8') + '…(truncated)';
}

/**
 * Fetches refs/pf-task/<name> from the WI's bare repo into the task worktree
 * at dir and answers the SHA it names; "" when the hub holds none yet (the
 * normal first-claim shape). Takes the per-WI lock; signal kills the remote
 * calls.
 */
export function fetchTaskRef(signal: AbortSignal | null, o: Opts, dir: string, name: string): Promise<string> {
  return fetchCarrierRef(signal, o, dir, taskRefName(name));
}

/** fetchCarrierRef is fetchTaskRef for any carrier-lane ref: "" when the hub holds no such ref. */
export async function fetchCarrierRef(signal: AbortSignal | null, o: Opts, dir: string, ref: string): Promise<string> {
  if (o.remoteURL === '') return ''; // no capsule remote: nowhere a carrier could exist
  const release = await lock(o.workItemID);
  try {
    const cred = await credentialEnv(o);
    try {
      const env = await hubEnv(o, false, cred.additions);
      // ls-remote --exit-code answers 2 when no ref matches: the
      // language-independent "no carrier yet" signal.
      const bounded = bound(o, signal);
      const ls = await seams.gitTimedCtx(bounded, seams.chainRemoteTimeoutMs, env, dir, 'ls-remote', '--exit-code', o.remoteURL, ref);
      if (ls.err) {
        if (exitCode(ls.err) === 2) return '';
        throw ls.err;
      }
      // The carrier is rooted at a shallow boundary: --update-shallow lets
      // the fetch record it.
      const f = await seams.gitTimedCtx(bounded, seams.chainRemoteTimeoutMs, env, dir, 'fetch', '--quiet', '--no-tags', '--update-shallow', o.remoteURL, ref);
      if (f.err) throw f.err;
      const r = await seams.git(env, dir, 'rev-parse', 'FETCH_HEAD');
      if (r.err) throw r.err;
      return r.out.trim();
    } finally {
      await cred.cleanup();
    }
  } finally {
    release();
  }
}

/**
 * refCasRejected reports whether a failed push's output is the
 * ref-transaction compare-and-swap rejection (an overlapping push of the
 * same ref won the race): never a permanent rejection.
 */
export function refCasRejected(out: string): boolean {
  return out.includes('cannot lock ref') && out.includes('failed to update ref');
}

// ---------------------------------------------------------------------------
// Clone and adopt

/**
 * Materializes a fresh capsule worktree from the hub bare repo with its
 * git-dir external at o.gitDir (`clone --separate-git-dir`), working branch
 * pinned to main. An existing git-dir target is a STALE git-dir: refused
 * loudly, nothing touched. Takes the per-WI lock; signal kills the clone.
 */
export async function clone(signal: AbortSignal | null, o: Opts): Promise<void> {
  const release = await lock(o.workItemID);
  try {
    let exists = false;
    try {
      await fsp.lstat(o.gitDir);
      exists = true;
    } catch (err) {
      if (!isNotExist(err)) throw err;
    }
    if (exists) {
      throw new Error(`gitops: refusing to clone ${o.capsuleDir}: git-dir target ${o.gitDir} already exists (stale git-dir from a previous session; quarantine it first)`);
    }
    await fsp.mkdir(path.dirname(o.gitDir), { recursive: true, mode: 0o755 });
    const cred = await credentialEnv(o);
    try {
      const env = await hubEnv(o, false, cred.additions);
      const r = await runGitCtx(signal, seams.chainRemoteTimeoutMs, env, '', 'clone', '--separate-git-dir=' + o.gitDir, o.remoteURL, o.capsuleDir);
      if (r.err) throw r.err;
      const s = await seams.git(optsEnv(o), o.capsuleDir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      if (s.err) throw new Error(`git symbolic-ref: ${s.err.message}`, { cause: s.err });
    } finally {
      await cred.cleanup();
    }
  } finally {
    release();
  }
}

/** Reports whether the git-dir gitDir holds sha as a commit (read-only). */
export async function hasCommit(o: Opts, gitDir: string, sha: string): Promise<boolean> {
  let env: string[];
  try {
    env = await hubEnv(o, false, null);
  } catch {
    return false;
  }
  const r = await seams.git([...env, 'GIT_DIR=' + gitDir], '', 'cat-file', '-e', sha + '^{commit}');
  return r.err === null;
}

/**
 * Moves a freshly cloned capsule's chain to sha, taking the commit from the
 * local git-dir src (a fetch from a path: nothing leaves the machine). The
 * worktree is reset to sha. Takes the per-WI lock; signal bounds the fetch.
 */
export async function adoptCommit(signal: AbortSignal | null, o: Opts, sha: string, src: string): Promise<void> {
  const release = await lock(o.workItemID);
  try {
    let env: string[];
    try {
      env = await hubEnv(o, true, null);
    } catch (err) {
      throw wrapError(`gitops: fetching ${sha} from ${src}: `, asError(err));
    }
    const f = await runGitCtx(signal, seams.chainRemoteTimeoutMs, env, o.capsuleDir, 'fetch', '--no-tags', '--quiet', src, sha);
    if (f.err) throw wrapError(`gitops: fetching ${sha} from ${src}: `, f.err);
    const r = await seams.git(env, o.capsuleDir, 'reset', '--quiet', '--hard', sha);
    if (r.err) throw wrapError(`gitops: moving the chain to ${sha}: `, r.err);
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Credential delivery: one-shot GIT_ASKPASS (never argv, never persistent)

/** staleLockAge is how old an index.lock must be before cleanStaleLocks removes it (ms). */
export const staleLockAgeMs = 10 * 60 * 1000;

/** A prepared one-shot credential: the env additions for ONE git invocation and the cleanup that removes the script. */
export interface Credential {
  additions: string[];
  cleanup: () => Promise<void>;
}

const noCredential: Credential = { additions: [], cleanup: async () => {} };

/**
 * credentialEnv prepares the one-shot credential delivery for an http(s)
 * remote: a GIT_ASKPASS helper script written OUTSIDE the capsule, in a 0700
 * directory sibling of the external git-dir (<gitRoot>/askpass), holding the
 * username/password answers. The secret never appears in argv nor in a
 * persistent environment. Non-http remotes (local bare repos, file://)
 * consult no credential: no helper is written.
 */
export async function credentialEnv(o: Opts): Promise<Credential> {
  if (o.username === '' || o.secret === '') return noCredential;
  if (!o.remoteURL.startsWith('http://') && !o.remoteURL.startsWith('https://')) return noCredential;
  const base = path.dirname(o.gitDir);
  if (o.gitDir === '' || base === '.') {
    throw new Error(`gitops: credential delivery for ${o.workItemID} needs the external git-dir (Opts.GitDir is ${JSON.stringify(o.gitDir)})`);
  }
  const dir = path.join(base, 'askpass');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir keeps an existing dir's mode: pin 0700 every time.
  await fsp.chmod(dir, 0o700);
  const suffix = randomBytes(8).toString('hex');
  const script = path.join(dir, 'askpass-' + o.workItemID + '-' + suffix);
  const body =
    '#!/bin/sh\n' +
    'case "$1" in\n' +
    "  Username*) printf '%s\\n' " + shellQuote(o.username) + ' ;;\n' +
    "  *) printf '%s\\n' " + shellQuote(o.secret) + ' ;;\n' +
    'esac\n';
  await fsp.writeFile(script, body, { mode: 0o700 });
  return {
    additions: ['GIT_ASKPASS=' + script, 'GIT_TERMINAL_PROMPT=0'],
    cleanup: async () => {
      await fsp.rm(script, { force: true }).catch(() => {});
      await fsp.rmdir(dir).catch(() => {}); // best-effort: another WI's script may keep it alive
    },
  };
}

/** shellQuote single-quotes s for /bin/sh. */
export function shellQuote(s: string): string {
  return "'" + s.split("'").join("'\\''") + "'";
}

/**
 * Removes the one-shot askpass scripts a killed process left under
 * <gitRoot>/askpass. Call it ONCE at daemon start with the directory that
 * holds the external git-dirs, holding the data-dir lock. Best-effort: the
 * first removal error is reported after the sweep.
 */
export async function sweepAskpass(gitRoot: string): Promise<void> {
  const dir = path.join(gitRoot, 'askpass');
  let ents;
  try {
    ents = await readDirSorted(dir);
  } catch (err) {
    if (isNotExist(err)) return;
    throw err;
  }
  let firstErr: unknown = null;
  for (const e of ents) {
    if (e.isDirectory() || !e.name.startsWith('askpass-')) continue;
    try {
      await fsp.unlink(path.join(dir, e.name));
    } catch (rerr) {
      firstErr ??= rerr;
    }
  }
  if (firstErr) throw firstErr;
}

/**
 * Removes the pf-carrier-* temporary bare repos a killed process left next
 * to the external git-dirs. Call it ONCE at daemon start with the same
 * gitRoot as sweepAskpass. Best-effort: the first removal error is reported
 * after the sweep.
 */
export async function sweepCarrierTemps(gitRoot: string): Promise<void> {
  let ents;
  try {
    ents = await readDirSorted(gitRoot);
  } catch (err) {
    if (isNotExist(err)) return;
    throw err;
  }
  let firstErr: unknown = null;
  for (const e of ents) {
    if (!e.isDirectory() || !e.name.startsWith('pf-carrier-')) continue;
    try {
      await fsp.rm(path.join(gitRoot, e.name), { recursive: true, force: true });
    } catch (rerr) {
      firstErr ??= rerr;
    }
  }
  if (firstErr) throw firstErr;
}

// ---------------------------------------------------------------------------
// Stale lock handling

/** tempFilePattern matches atomicfile's in-flight temp files (".<name>.<rand>.tmp"). */
export const tempFilePattern = '.*.tmp';

/**
 * excludeTempFiles keeps those temp files out of `git add -A` through the
 * capsule git-dir's info/exclude (never the tracked .gitignore).
 */
async function excludeTempFiles(o: Opts): Promise<void> {
  const p = infoExcludePath(o);
  try {
    const st = await fsp.stat(path.dirname(path.dirname(p)));
    if (!st.isDirectory()) return;
  } catch {
    return; // no git-dir: the git call itself reports it
  }
  let raw = Buffer.alloc(0);
  try {
    raw = await fsp.readFile(p);
  } catch (err) {
    if (!isNotExist(err)) throw err;
  }
  for (const line of raw.toString('utf8').split('\n')) {
    if (line.trim() === tempFilePattern) return;
  }
  const parts = [raw];
  if (raw.length > 0 && raw[raw.length - 1] !== 0x0a) parts.push(Buffer.from('\n'));
  parts.push(Buffer.from(tempFilePattern + '\n'));
  await fsp.mkdir(path.dirname(p), { recursive: true, mode: 0o755 });
  await writeAsync(p, Buffer.concat(parts), 0o644);
}

/**
 * cleanStaleLocks removes an index.lock only after it has outlived
 * staleLockAge. git's index.lock holds the in-progress index, not a holder
 * PID, so age is the only safe signal: our own locks are short-lived by
 * construction (the per-WI mutex), so an older lock is stale by any honest
 * reading — and a YOUNG lock is left for git to report loudly.
 */
export async function cleanStaleLocks(gitDir: string): Promise<void> {
  if (gitDir === '') return;
  const lockPath = path.join(gitDir, 'index.lock');
  let st;
  try {
    st = await fsp.stat(lockPath);
  } catch {
    return; // absent or unreadable: git reports loudly if it matters
  }
  if (Date.now() - st.mtimeMs < staleLockAgeMs) return;
  await fsp.unlink(lockPath);
}

/**
 * Removes the work item's index.lock files whatever their age: the capsule
 * git-dir's and each task repo's under capsuleDir/repos. Only for a caller
 * that has just reaped every step process of the work item; the per-WI
 * mutex excludes the daemon's own git calls. Answers the removed paths.
 */
export async function clearIndexLocks(workItemID: string, gitDir: string, capsuleDir: string): Promise<string[]> {
  const release = await lock(workItemID);
  try {
    const paths: string[] = [];
    if (gitDir !== '') paths.push(path.join(gitDir, 'index.lock'));
    if (capsuleDir !== '') {
      // filepath.Glob(<capsule>/repos/*/.git/index.lock): every name (dot names too), sorted, existing (lstat)
      const reposDir = path.join(capsuleDir, DirRepos);
      let names: string[] = [];
      try {
        names = (await fsp.readdir(reposDir)).sort(byteCompare);
      } catch {
        // no repos/
      }
      for (const n of names) {
        const p = path.join(reposDir, n, '.git', 'index.lock');
        if (await lstatOrNull(p)) paths.push(p);
      }
    }
    const removed: string[] = [];
    for (const p of paths) {
      try {
        await fsp.unlink(p);
        removed.push(p);
      } catch {
        // not there (or not removable): nothing removed
      }
    }
    return removed;
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Events and alerts

/** The error event raised when a task repo's carrier and worktree diverged. */
export const EventTaskRefDiverged = 'task_ref_diverged';

/** The event raised when a task repo's carrier push fails (a human decision, polyforge#158). */
export const EventCarrierPushFailed = 'carrier_push_failed';

/**
 * One job's in-memory record of the carrier-lane refs (refs/pf-task/<name>,
 * refs/pf-wip/<name>) whose failure has already been raised; a successful
 * push of that ref clears it. A new instance is ready; null/undefined in
 * Opts raises every failure. The divergence event has its own
 * once-until-success state.
 */
export class CarrierAlerts {
  private readonly m = new Set<string>();
  private readonly diverged = new Set<string>();

  /** Records a failure of ref; true when it is the first since the ref's last success. */
  first(ref: string): boolean {
    if (this.m.has(ref)) return false;
    this.m.add(ref);
    return true;
  }

  /** Records a task_ref_diverged failure of ref; true when it is the first since the ref's last success. */
  firstDiverged(ref: string): boolean {
    if (this.diverged.has(ref)) return false;
    this.diverged.add(ref);
    return true;
  }

  /** Forgets ref's raised failures after a successful carrier push. */
  clear(ref: string): void {
    this.m.delete(ref);
    this.diverged.delete(ref);
  }
}

/** first is (*CarrierAlerts).first with Go's nil receiver: a missing record raises every failure. */
function first(a: CarrierAlerts | null | undefined, ref: string): boolean {
  return a ? a.first(ref) : true;
}

function firstDiverged(a: CarrierAlerts | null | undefined, ref: string): boolean {
  return a ? a.firstDiverged(ref) : true;
}

// ---------------------------------------------------------------------------
// Push failure classifiers (git's C-locale output, as carried in the error)

/**
 * Reports a push the server answered and refused for a reason no retry can
 * change: the pre-receive hook declined it or the ref moved
 * non-fast-forward. A transport failure is NOT permanent, nor is a lost
 * ref-transaction race (refCasRejected).
 */
export function isPermanentPushRejection(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  const msg = errorText(err);
  if (refCasRejected(msg)) return false;
  return msg.includes('[remote rejected]') || msg.includes('pre-receive hook declined') || isNonFastForward(err, '');
}

/**
 * Reports a remote git call that failed for a reason a retry can change: the
 * hub unreachable, the connection cut, a timeout, or a 5xx answer. Walks the
 * cause chain as Go's errors.Unwrap loop does.
 */
export function isTransientRemoteFailure(err: unknown): boolean {
  let text = '';
  for (let e: unknown = err; e !== null && e !== undefined; e = e instanceof Error ? e.cause : undefined) {
    text += ' ' + errorText(e).toLowerCase();
  }
  for (const m of [
    'timed out', 'could not resolve host', 'connection refused', 'connection reset',
    'failed to connect', "couldn't connect", 'early eof', 'remote end hung up',
    'empty reply from server', 'recv failure', 'send failure', 'returned error: 5',
  ]) {
    if (text.includes(m)) return true;
  }
  return false;
}

/** Reports a remote git call the git face refused for its credential (HTTP 401/403). */
export function isCredentialRefused(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  const msg = errorText(err);
  return msg.includes('Authentication failed') || msg.includes('returned error: 401') || msg.includes('returned error: 403');
}

/** Reports a push refused non-fast-forward; err may be null, out is the push output. */
export function isNonFastForward(err: unknown, out: string): boolean {
  let msg = out;
  if (err !== null && err !== undefined) msg += ' ' + errorText(err);
  return msg.includes('non-fast-forward') || msg.includes('(fetch first)');
}
