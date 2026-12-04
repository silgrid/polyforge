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
//     GIT_ASKPASS helper (never in argv, never in a persistent env);
//   - an index.lock that has outlived the stale bound is removed at
//     acquisition (cleanStaleLocks); once the step processes are reaped,
//     clearIndexLocks removes them whatever their age;
//   - no gitlink and no blob over capsule.MaxBlobBytes ever enters local
//     history (checkLocalGitlink, oversize.ts);
//   - the task-repo carrier lane mirrors each repos/<name> HEAD into
//     refs/pf-task/<name> of the WI's bare repo on every publish.
//
// git-dir is ALWAYS external to the capsule. All git access goes through the
// real git binary, started asynchronously (taskrepo.command).
//
// TS shape (F1): Go's context.Context is an AbortSignal (null = Background);
// a Go method on Opts is a function taking the Opts first; a Go function that
// answers values beside an error that stay meaningful on failure (commitPush)
// answers an object with an `err` field, every other one rejects.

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

/** Acquires the per-WI git mutex and answers the release func. */
export async function lock(workItemID: string): Promise<() => void> {
  void workItemID;
  throw new Error('unimplemented: lock');
}

/** Go's Opts.Env: the inherited environ + the external git-dir binding (GIT_DIR, GIT_WORK_TREE). */
export function optsEnv(o: Opts): string[] {
  void o;
  throw new Error('unimplemented: optsEnv');
}

/** Answers env (null = the process environment) pinned to the C locale: LC_ALL=C and no LANGUAGE. */
export function cEnv(env: readonly string[] | null): string[] {
  void env;
  throw new Error('unimplemented: cEnv');
}

/** The typed error for a clean tree with no standing HEAD (not retry-worthy); commitPush's err has it as its cause. */
export const ErrEmptyHistory: Error = new Error('gitops: empty capsule history (clean tree with no standing HEAD)');

/** Reports whether err is the local precheck's typed gitlink refusal (GIT-412 with the LOCAL_GITLINK_DETECTED sentinel). */
export function isLocalGitlink(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: isLocalGitlink');
}

/**
 * Stages everything, commits (only when the tree is dirty; no trailer) and
 * pushes HEAD to the aihub bare repo's main. Takes the per-WI lock itself. A
 * clean tree pushes the standing HEAD. signal is checked once the lock is
 * held and bounds the chain push; the task-repo carrier lane follows the
 * push when signal has not ended.
 */
export async function commitPush(signal: AbortSignal | null, o: Opts, message: string): Promise<CommitPushResult> {
  void signal, o, message;
  throw new Error('unimplemented: commitPush');
}

/** Answers the capsule's current HEAD commit SHA (rejects for an unborn branch / unreadable repo). Takes the per-WI lock. */
export async function head(o: Opts): Promise<string> {
  void o;
  throw new Error('unimplemented: head');
}

/** Pushes the capsule's standing HEAD to the hub's main (the seal retry). Takes the per-WI lock; answers true or rejects. */
export async function push(o: Opts): Promise<boolean> {
  void o;
  throw new Error('unimplemented: push');
}

/** The carrier ref namespace inside the WI's bare repo (polyforge#108). */
export const TaskCarrierNamespace = 'refs/pf-task/';

/** Answers the carrier ref for one task repo. */
export function taskRefName(repo: string): string {
  return TaskCarrierNamespace + repo;
}

/** Truncates an event body's free-text detail to 2048 UTF-8 bytes, cut on a rune boundary. */
export function eventDetail(s: string): string {
  void s;
  throw new Error('unimplemented: eventDetail');
}

/**
 * Fetches refs/pf-task/<name> from the WI's bare repo into the task worktree
 * at dir and answers the SHA it names; "" when the hub holds none yet. Takes
 * the per-WI lock; signal kills the remote calls.
 */
export async function fetchTaskRef(signal: AbortSignal | null, o: Opts, dir: string, name: string): Promise<string> {
  void signal, o, dir, name;
  throw new Error('unimplemented: fetchTaskRef');
}

/**
 * Materializes a fresh capsule worktree from the hub bare repo with its
 * git-dir external at o.gitDir (`clone --separate-git-dir`), working branch
 * main. Refuses an existing git-dir target. Takes the per-WI lock; signal
 * kills the clone.
 */
export async function clone(signal: AbortSignal | null, o: Opts): Promise<void> {
  void signal, o;
  throw new Error('unimplemented: clone');
}

/** Reports whether the git-dir gitDir holds sha as a commit (read-only). */
export async function hasCommit(o: Opts, gitDir: string, sha: string): Promise<boolean> {
  void o, gitDir, sha;
  throw new Error('unimplemented: hasCommit');
}

/** Moves a freshly cloned capsule's chain to sha, fetched from the local git-dir src; the worktree is reset to it. Takes the per-WI lock. */
export async function adoptCommit(signal: AbortSignal | null, o: Opts, sha: string, src: string): Promise<void> {
  void signal, o, sha, src;
  throw new Error('unimplemented: adoptCommit');
}

/** Removes the askpass-* scripts a killed process left under <gitRoot>/askpass (daemon start, data-dir lock held). Rejects with the first removal error after sweeping everything. */
export async function sweepAskpass(gitRoot: string): Promise<void> {
  void gitRoot;
  throw new Error('unimplemented: sweepAskpass');
}

/** Removes the pf-carrier-* temporary bare repos a killed process left in gitRoot. Rejects with the first removal error after sweeping everything. */
export async function sweepCarrierTemps(gitRoot: string): Promise<void> {
  void gitRoot;
  throw new Error('unimplemented: sweepCarrierTemps');
}

/**
 * Removes the work item's index.lock files whatever their age (the capsule
 * git-dir's and each repos/<name>/.git's). Only for a caller that has just
 * reaped every step process of the work item; takes the per-WI lock. Answers
 * the removed paths.
 */
export async function clearIndexLocks(workItemID: string, gitDir: string, capsuleDir: string): Promise<string[]> {
  void workItemID, gitDir, capsuleDir;
  throw new Error('unimplemented: clearIndexLocks');
}

/** The error event raised when a task repo's carrier and worktree diverged. */
export const EventTaskRefDiverged = 'task_ref_diverged';

/** The event raised when a task repo's carrier push fails (a human decision, polyforge#158). */
export const EventCarrierPushFailed = 'carrier_push_failed';

/**
 * One job's in-memory record of the carrier-lane refs whose failure has
 * already been raised; a successful push of that ref clears it. A new
 * instance is ready; null/undefined in Opts raises every failure.
 */
export class CarrierAlerts {
  /** Records a failure of ref; true when it is the first since the ref's last success. */
  first(ref: string): boolean {
    void ref;
    throw new Error('unimplemented: CarrierAlerts.first');
  }

  /** Records a task_ref_diverged failure of ref; true when it is the first since the ref's last success. */
  firstDiverged(ref: string): boolean {
    void ref;
    throw new Error('unimplemented: CarrierAlerts.firstDiverged');
  }

  /** Forgets ref's raised failures after a successful carrier push. */
  clear(ref: string): void {
    void ref;
    throw new Error('unimplemented: CarrierAlerts.clear');
  }
}

/** Reports a push the server refused for a reason no retry can change (hook declined, non-fast-forward; not a lost ref CAS race). */
export function isPermanentPushRejection(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: isPermanentPushRejection');
}

/** Reports a remote git call that failed for a reason a retry can change (unreachable, cut, timeout, 5xx). Walks the cause chain. */
export function isTransientRemoteFailure(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: isTransientRemoteFailure');
}

/** Reports a remote git call refused for its credential (HTTP 401/403). */
export function isCredentialRefused(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: isCredentialRefused');
}

/** Reports a push refused non-fast-forward; err may be null, out is the push output. */
export function isNonFastForward(err: unknown, out: string): boolean {
  void err, out;
  throw new Error('unimplemented: isNonFastForward');
}
