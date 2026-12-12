// repos.ts — Go: internal/polyforge/runtime/repos.go (polyforge#286 dev.29 D1f): the task-repo half of the claim
// contract. Claim answers the task-repo inventory (api.SessionClaimResponse.repos); materialize turns it into real
// git clones under the capsule's repos/<name> BEFORE the agent spawns, and capsule.json records each clone's
// claim-time HEAD SHA as the baseline (name → SHA).
//
// Credentials: cloning uses the machine's default git credential context — the station's own environment, nothing
// injected — and happens strictly before the agent starts. Every later git call in a clone runs through
// taskrepo.command (the clone is agent-written, so no program its config names runs) with the system config
// ignored and the inherited GIT_* stripped (taskGitEnv).
//
// Durability (polyforge#108): when the previous session published a head to the WI's carrier ref
// (refs/pf-task/<name>), the fresh clone is MOVED there before the baseline is recorded, and the previous session's
// uncommitted work (refs/pf-wip/<name>, polyforge#167) comes back on top as uncommitted changes.

import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CapsuleJSON, DirRepos, Identity } from '@polyforge/pf-core/capsule';
import { ERROR_CODES, decode, type api } from '@polyforge/pf-core/contract';
import { PfError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import { abortableSleep } from '@polyforge/pf-core/wait';
import {
  CarrierAlerts, EventTaskWIPNotApplied, eventDetail, fetchTaskRef, fetchTaskWIP, isTransientRemoteFailure,
  snapshotTaskRepos, taskRefName, taskWIPRefName, type Opts,
} from '../../gitops/index.ts';
import { command, env as taskrepoEnv } from '../../taskrepo/index.ts';
import type { JobCore, RuntimeCore } from '../state/index.ts';
import { logf, removeAll } from './goutil.ts';
import { compareGo, formatDurationMs, fields, goQuote, trimSpace } from '@polyforge/pf-core/gostd';

/** Test seams (Go's package variables): not part of the frozen surface. */
export const reposSeams = {
  /** snapshotTaskReposFn: sealedTaskStore's carrier-lane run (the store-failure test). */
  snapshotTaskRepos: (o: Opts): Promise<{ want: string[]; failed: string[] }> => snapshotTaskRepos(o),
  /** fetchTaskRefFn: the carrier read (the hub-blip test). */
  fetchTaskRef: (signal: AbortSignal | null, o: Opts, dir: string, name: string): Promise<string> => fetchTaskRef(signal, o, dir, name),
  /** carrierFetchBackoff: the first wait of the carrier read's retries of a transient failure (then doubled, three retries in all). */
  carrierFetchBackoffMs: 1000,
  /** pushTargetBranchFn: the two-claims race test parks both pushes here. */
  pushTargetBranch: (signal: AbortSignal | null, dir: string, name: string): Promise<void> => pushTargetBranch(signal, dir, name),
};

/** A git run's stdout and its failure (Go's `(string, error)` where the output stays meaningful on failure). */
type GitOut = [stdout: string, err: Error | null];

/**
 * Runtime.cloneTaskRepos materializes the claim's task-repo inventory into repos/<name> and answers the
 * capsule.json Repos map (repo name → claim-time baseline SHA). Any clone failure is the typed DAEMON-507 refusal.
 */
export async function cloneTaskRepos(r: RuntimeCore, signal: AbortSignal | null, j: JobCore): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  // The prior capsule.json (the previous session's, carried by the clone) is read BEFORE materialize overwrites it.
  const prior = await readCapsuleRepos(j.capsuleDir);
  // The required set is the claim inventory UNION the repos the prior capsule.json recorded.
  const repos: api.ProjectRepo[] = [...(j.repos ?? [])];
  const inInventory = new Set(repos.map((pr) => pr.name));
  const recorded = Object.keys(prior ?? {}).filter((n) => !inInventory.has(n)).sort(compareGo);
  for (const name of recorded) repos.push({ name, url: '' });
  // The carrier store the restores read: aihub's bare repo, or — for a continue of a blocked seal on the sealing
  // machine — the sealed scene's own task-repo state.
  let store: Opts = j.git;
  let local = '';
  try {
    if (j.sealedScene !== '') {
      const res = await sealedTaskStore(j);
      local = res.store;
      if (res.err !== null) {
        throw new PfError(ERROR_CODES.ErrDaemonSpawnFail,
          `task_repo_restore_failed: snapshotting the task repos of the sealed scene ${j.sealedScene} failed: ${errorText(res.err)} (the scene is kept; fix the cause and resume)`);
      }
      store = { ...j.git, remoteURL: local, username: '', secret: '' };
    }
    for (const pr of repos) {
      if (!safeRepoName(pr.name)) throw repoCloneErr(j.wi, pr, `repo name ${goQuote(pr.name)} is not a single safe path element`);
      const dir = path.join(j.capsuleDir, DirRepos, pr.name);
      if (pr.url === '') throw repoCloneErr(j.wi, pr, 'recorded in the prior capsule.json but absent from the claim inventory: no URL to clone from');
      try {
        await gitClone(signal, pr.url, dir);
      } catch (err) {
        throw repoCloneErr(j.wi, pr, `clone failed: ${errorText(err)}`);
      }
      // The fixed target branch (targetbranch.go): the fresh clone moves onto it before anything reads the tree.
      if (j.targetBranch !== '') {
        try {
          await checkoutTargetBranch(signal, j, dir);
        } catch (err) {
          await removeAll(dir).catch(() => {});
          throw repoCloneErr(j.wi, pr, `the fixed target branch ${j.targetBranch} could not be checked out: ${errorText(err)}`);
        }
      }
      // A clone of a history-less remote has no HEAD: the baseline is then empty, which is honest.
      let sha = '';
      try {
        sha = await gitHeadSHA(signal, dir);
      } catch (err) {
        logf(`runtime: ${j.wi}: repo ${pr.name}: fresh clone has no HEAD (empty remote?): ${errorText(err)}`);
      }
      // Durability lane (polyforge#108): a carrier that exists but cannot be restored FAILS the claim and the
      // half-restored clone is removed so a retry re-clones it cleanly.
      let restored: string;
      try {
        restored = await restoreTaskRepoState(r, signal, j, store, pr.name, dir);
      } catch (err) {
        await removeAll(dir).catch(() => {});
        throw repoCloneErr(j.wi, pr, `task_repo_restore_failed: ${errorText(err)} (the WI's commits are safe on ${taskRefName(pr.name)} at aihub; fix the cause and resume)`);
      }
      if (restored !== '') sha = restored;
      // The previous session's uncommitted work (polyforge#167): checked out on top, never committed.
      await restoreTaskWIP(r, signal, j, store, pr.name, dir, sha);
      out[pr.name] = sha;
    }
    return out;
  } finally {
    if (local !== '') await removeAll(local).catch(() => {});
  }
}

/**
 * sealedTaskStore records the sealed scene's task-repo state in a station-owned local bare repo, in aihub's carrier
 * layout, so the claim-time restore reads it exactly as it reads aihub. Every task repo of the scene with a born
 * HEAD must land there, or the claim is refused (the seal stays). The caller removes the store (answered even on
 * a failure).
 */
async function sealedTaskStore(j: JobCore): Promise<{ store: string; err: Error | null }> {
  let store: string;
  try {
    store = await fsp.mkdtemp(path.join(path.dirname(j.git.gitDir), 'pf-carrier-sealed-'));
  } catch (err) {
    return { store: '', err: err as Error };
  }
  let [out, err] = await gitTask(null, store, 'init', '--quiet', '--bare', '--template=', store);
  if (err !== null) return { store, err: new Error(`${err.message}: ${trimSpace(out)}`) };
  // The carrier lane pushes shallow; the local store takes a shallow update exactly as the aihub bare repo does.
  [out, err] = await gitTask(null, store, '--git-dir=' + store, 'config', 'receive.shallowUpdate', 'true');
  if (err !== null) return { store, err: new Error(`${err.message}: ${trimSpace(out)}`) };
  const { want, failed } = await reposSeams.snapshotTaskRepos({
    workItemID: j.wi,
    capsuleDir: j.sealedScene,
    gitDir: j.git.gitDir,
    remoteURL: store,
    username: '',
    secret: '',
    eventSink: j.git.eventSink,
    carrierAlerts: new CarrierAlerts(),
  });
  if (failed.length > 0) return { store, err: new Error(`the task-repo state of ${failed.join(', ')} could not be recorded`) };
  // Fail closed: a carrier missing from the store would read as "first claim".
  for (const name of want) {
    const [, rerr] = await gitTask(null, store, '--git-dir=' + store, 'rev-parse', '--verify', '-q', taskRefName(name));
    if (rerr !== null) return { store, err: new Error(`repos/${name} has a born HEAD but its carrier ${taskRefName(name)} was not recorded`) };
  }
  return { store, err: null };
}

/**
 * Runtime.restoreTaskRepoState moves a FRESH task-repo clone to the head the previous session left in the WI's
 * carrier ref: "" means no carrier is recorded (first claim); a repo that HAS a carrier never proceeds on a clone
 * lacking the WI's commits, and a carrier that cannot be read is not evidence there is none.
 */
export async function restoreTaskRepoState(r: RuntimeCore, signal: AbortSignal | null, j: JobCore, store: Opts, name: string, dir: string): Promise<string> {
  const ref = taskRefName(name);
  let sha = '';
  let err: unknown = null;
  const fetch = async (): Promise<void> => {
    try {
      sha = await reposSeams.fetchTaskRef(signal, store, dir, name);
      err = null;
    } catch (e) {
      sha = '';
      err = e;
    }
  };
  await fetch();
  // a hub blip must not park the work item blocked: a transient failure is retried with backoff; a refusal fails at once
  const base = reposSeams.carrierFetchBackoffMs;
  for (let wait = base; err !== null && isTransientRemoteFailure(err) && wait <= 4 * base; wait *= 2) {
    logf(`runtime: ${j.wi}: repo ${name}: carrier ${ref} fetch failed, retrying in ${formatDurationMs(wait)}: ${errorText(err)}`);
    await abortableSleep(wait, signal ?? undefined).catch(() => {
      throw new WrappedError(`carrier ${ref} fetch failed: `, err);
    });
    await fetch();
  }
  if (err !== null) throw new WrappedError(`carrier ${ref} fetch failed: `, err);
  if (sha === '') return ''; // no carrier recorded: first claim, nothing to restore
  try {
    if ((await gitHeadSHA(signal, dir)) === sha) return sha; // the origin clone already stands on the carried head
  } catch {
    // no HEAD: restored below
  }
  let [out, gerr] = await gitTask(signal, dir, 'cat-file', '-e', sha + '^{commit}');
  if (gerr !== null) throw new Error(`carrier ${ref} names ${sha}, which is not a readable commit: ${gerr.message}: ${trimSpace(out)}`);
  let branch = carrierFallbackBranch;
  if (j.targetBranch !== '') {
    // the carried head lands on the branch the work item works on, never on the clone's default branch name
    branch = j.targetBranch;
  } else {
    const [b, berr] = await gitTask(signal, dir, 'symbolic-ref', '--short', 'HEAD');
    if (berr === null && trimSpace(b) !== '') branch = trimSpace(b);
  }
  // checkout --force -B: attaches HEAD to the branch and syncs index+worktree to it.
  [out, gerr] = await gitTask(signal, dir, 'checkout', '--force', '--quiet', '-B', branch, sha);
  if (gerr !== null) throw new Error(`carrier ${ref} restore failed (checkout ${branch}): ${gerr.message}: ${trimSpace(out)}`);
  let cur = '';
  let herr: Error | null = null;
  try {
    cur = await gitHeadSHA(signal, dir);
  } catch (e) {
    herr = e as Error;
  }
  if (herr !== null || cur !== sha) {
    throw new Error(`carrier ${ref} restore failed: HEAD is ${goQuote(cur)} after restore, want ${sha} (${herr === null ? '<nil>' : herr.message})`);
  }
  logf(`runtime: ${j.wi}: repo ${name}: restored the previous session's head ${sha} from the capsule carrier ref (branch ${branch})`);
  return sha;
}

/**
 * Runtime.restoreTaskWIP applies the previous session's uncommitted work to a FRESH task-repo clone whose HEAD is
 * head, when the WIP commit's single parent is head: the work shows up as uncommitted changes. Any other shape is
 * not applied (task_wip_not_applied). Best-effort: never rejects; every failure is loud (stderr + the event).
 */
async function restoreTaskWIP(r: RuntimeCore, signal: AbortSignal | null, j: JobCore, store: Opts, name: string, dir: string, head: string): Promise<void> {
  const ref = taskWIPRefName(name);
  const notApplied = (reason: string, extra?: Record<string, unknown>): void => {
    logf(`runtime: ${j.wi}: repo ${name}: ${ref} not applied: ${reason}`);
    const sink = j.git.eventSink;
    if (!sink) return;
    sink(EventTaskWIPNotApplied, { repo: name, ref, head, reason: eventDetail(reason), ...extra });
  };
  let wip: string;
  try {
    wip = await fetchTaskWIP(signal, store, dir, name);
  } catch (err) {
    notApplied('fetch failed: ' + errorText(err));
    return;
  }
  if (wip === '') return; // no uncommitted work was saved
  const [out, err] = await gitTask(signal, dir, 'rev-list', '--parents', '-n', '1', wip);
  if (err !== null) {
    notApplied('unreadable WIP commit: ' + err.message, { wip });
    return;
  }
  const f = fields(out);
  const parent = f.length > 1 ? f.slice(1).join(' ') : '';
  if (f.length !== 2 || head === '' || parent !== head) {
    notApplied(`its parent ${goQuote(parent)} is not the restored head ${goQuote(head)}`, { wip, wip_parent: parent });
    return;
  }
  try {
    await checkoutWIPTree(signal, dir, head, wip);
  } catch (e) {
    notApplied('checkout failed: ' + errorText(e), { wip });
    return;
  }
  logf(`runtime: ${j.wi}: repo ${name}: restored the previous session's uncommitted work from ${ref} (${wip}) onto ${head}`);
}

/**
 * checkoutWIPTree applies wip on top of head to dir's working tree without touching HEAD or the repo's index: a COPY
 * of the fresh clone's index becomes a temporary GIT_INDEX_FILE and git carries the change over (`read-tree -m -u
 * <head> <wip>`), never following a symlink out of the work tree.
 */
export async function checkoutWIPTree(signal: AbortSignal | null, dir: string, head: string, wip: string): Promise<void> {
  const [gitDir, gerr] = await gitTask(signal, dir, 'rev-parse', '--absolute-git-dir');
  if (gerr !== null) throw gerr;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-wip-index-'));
  try {
    const index = path.join(tmp, 'index');
    const b = await fsp.readFile(path.join(trimSpace(gitDir), 'index'));
    await fsp.writeFile(index, b, { mode: 0o600 });
    const [, err] = await gitTaskEnv(signal, [...taskGitEnv(), 'GIT_INDEX_FILE=' + index], dir, 'read-tree', '-m', '-u', head, wip);
    if (err !== null) throw err;
  } finally {
    await removeAll(tmp).catch(() => {});
  }
}

/** carrierFallbackBranch names the local branch a carrier is restored onto when the clone has none checked out. */
const carrierFallbackBranch = 'pf-carrier';

/**
 * checkoutTargetBranch moves a FRESH task-repo clone onto the work item's fixed target branch: the branch the origin
 * carries is checked out at its tip; one it does not carry is created at the default branch tip and pushed
 * create-only (polyforge#80) — a push another claim won loses to the remote's copy.
 */
async function checkoutTargetBranch(signal: AbortSignal | null, j: JobCore, dir: string): Promise<void> {
  const name = j.targetBranch;
  let [out, err] = await gitTask(signal, dir, 'rev-parse', '-q', '--verify', 'refs/remotes/origin/' + name);
  if (err === null) {
    [out, err] = await gitTask(signal, dir, 'checkout', '--force', '--quiet', '-B', name, 'refs/remotes/origin/' + name);
    if (err !== null) throw new Error(`checkout ${name} failed: ${err.message}: ${trimSpace(out)}`);
    return;
  }
  [out, err] = await gitTask(signal, dir, 'checkout', '--force', '--quiet', '-B', name, 'HEAD');
  if (err !== null) throw new Error(`branch ${name} could not be created at the default branch tip: ${err.message}: ${trimSpace(out)}`);
  try {
    await reposSeams.pushTargetBranch(signal, dir, name);
  } catch (perr) {
    // rejected: the remote may carry the branch another claim created and pushed first — its copy wins.
    const [, ferr] = await gitTask(signal, dir, 'fetch', '--quiet', 'origin', 'refs/heads/' + name);
    if (ferr === null) {
      const [, verr] = await gitTask(signal, dir, 'rev-parse', '-q', '--verify', 'FETCH_HEAD');
      if (verr === null) {
        const [cout, cerr] = await gitTask(signal, dir, 'checkout', '--force', '--quiet', '-B', name, 'FETCH_HEAD');
        if (cerr !== null) throw new Error(`checkout ${name} of the remote's copy failed: ${cerr.message}: ${trimSpace(cout)}`);
        return; // the remote's branch wins
      }
    }
    throw new Error(`push failed: ${errorText(perr)} (and the origin carries no readable branch ${name})`, { cause: perr });
  }
}

/**
 * pushTargetBranch pushes the locally created target branch as a CREATE-ONLY, non-forced push
 * (--force-with-lease with an empty expectation), in the clone's own credential context (cloneGitEnv).
 */
async function pushTargetBranch(signal: AbortSignal | null, dir: string, name: string): Promise<void> {
  const [out, err] = await gitTaskEnv(signal, cloneGitEnv(), dir, 'push',
    `--force-with-lease=refs/heads/${name}:`, 'origin', `refs/heads/${name}:refs/heads/${name}`);
  if (err !== null) throw new Error(`${err.message}: ${trimSpace(out)}`);
}

/**
 * gitTask runs one git command inside a task-repo worktree through taskrepo.command, in the environment taskGitEnv
 * answers, bounded by signal. Answers stdout beside the failure (`git <args>: <stderr>`).
 */
export async function gitTask(signal: AbortSignal | null, dir: string, ...args: string[]): Promise<GitOut> {
  return gitTaskEnv(signal, taskGitEnv(), dir, ...args);
}

/** gitLowSpeed is the team default of each HTTP low-speed threshold: below 1 KB/s for 60 s aborts. */
const gitLowSpeed = ['GIT_HTTP_LOW_SPEED_LIMIT=1000', 'GIT_HTTP_LOW_SPEED_TIME=60'];

/** withLowSpeed answers env plus each low-speed threshold env does not set: the operator's value, else the default. */
export function withLowSpeed(env: string[]): string[] {
  for (const kv of gitLowSpeed) {
    const i = kv.indexOf('=');
    const key = kv.slice(0, i);
    let val = kv.slice(i + 1);
    if (env.some((e) => e.startsWith(key + '='))) continue;
    const op = process.env[key];
    if (op !== undefined) val = op;
    env = [...env, key + '=' + val];
  }
  return env;
}

/**
 * taskGitEnv is the environment of every task-repo git call after the clone: the station's environ made a task-repo
 * read by taskrepo.env (system config ignored, inherited GIT_* stripped, the credential prompt off) plus the
 * low-speed abort; an operator's explicit low-speed setting wins.
 */
export function taskGitEnv(): string[] {
  return withLowSpeed(taskrepoEnv(null));
}

/** gitTaskEnv is gitTask with an explicit environment. */
async function gitTaskEnv(signal: AbortSignal | null, env: string[], dir: string, ...args: string[]): Promise<GitOut> {
  const res = await command(signal, env, dir, ...args).run();
  if (res.err !== null) {
    let msg = trimSpace(res.stderr);
    if (msg === '') msg = res.err.message;
    return [res.stdout, new Error(`git ${args.join(' ')}: ${msg}`, { cause: res.err })];
  }
  return [res.stdout, null];
}

/** safeRepoName keeps the inventory-served name inside repos/: one path element, no separators, no control bytes. */
export function safeRepoName(name: string): boolean {
  if (name === '' || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || cp === 0x7f) return false;
  }
  return true;
}

/** repoCloneErr builds the typed DAEMON-507 claim-lane failure. */
function repoCloneErr(wi: string, pr: api.ProjectRepo, detail: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonSpawnFail, `work item ${wi}: task repo ${pr.name} (${pr.url}): ${detail}`);
}

/**
 * gitClone runs a plain full clone with the station's own environment, made non-interactive (cloneGitEnv). It does
 * not go through taskrepo.command: before it the task repo does not exist, so there is no repo config to plant. An
 * ended signal kills the whole process group (a remote helper would otherwise keep the output pipe open); after the
 * kill the output is waited for 5 s at most (Go's WaitDelay).
 */
async function gitClone(signal: AbortSignal | null, url: string, dir: string): Promise<void> {
  // Go answers the trimmed combined output as the whole error, whatever failed (a start failure: empty)
  if (signal?.aborted) throw new Error('');
  const env: Record<string, string> = {};
  for (const kv of cloneGitEnv()) {
    const i = kv.indexOf('=');
    if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['clone', '--', url, dir], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    child.stdout!.on('data', (b: Buffer) => out.push(b));
    child.stderr!.on('data', (b: Buffer) => out.push(b));
    let delay: NodeJS.Timeout | null = null;
    let settled = false;
    const onAbort = (): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      delay = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, 'SIGKILL');
      }, 5000);
    };
    const finish = (code: number | null, sig: NodeJS.Signals | null, spawnErr?: Error): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (delay !== null) clearTimeout(delay);
      if (spawnErr) {
        reject(spawnErr);
        return;
      }
      if (code === 0 && sig === null) {
        resolve();
        return;
      }
      reject(new Error(trimSpace(Buffer.concat(out).toString('utf8'))));
    };
    child.on('error', () => finish(null, null, new Error(trimSpace(Buffer.concat(out).toString('utf8')))));
    child.on('close', (code, sig) => finish(code, sig));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** cloneGitEnv: the station's own environ, the credential prompt off and the low-speed abort, unless the operator set them. */
function cloneGitEnv(): string[] {
  let env: string[] = [];
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env.push(k + '=' + v);
  if (process.env.GIT_TERMINAL_PROMPT === undefined) env.push('GIT_TERMINAL_PROMPT=0');
  env = withLowSpeed(env);
  return env;
}

/** gitHeadSHA answers the worktree's HEAD SHA (rejects when it has none). */
async function gitHeadSHA(signal: AbortSignal | null, dir: string): Promise<string> {
  const [out, err] = await gitTask(signal, dir, 'rev-parse', 'HEAD');
  if (err !== null) throw err;
  return trimSpace(out);
}

/** readCapsuleRepos loads the Repos map of the capsule.json on disk (null when absent or unparsable). */
async function readCapsuleRepos(capsuleDir: string): Promise<Record<string, string> | null> {
  try {
    const idn = decode(Identity, await fsp.readFile(path.join(capsuleDir, CapsuleJSON), 'utf8'));
    const repos = idn.repos;
    if (repos === null || repos === undefined) return null;
    return repos instanceof Map ? Object.fromEntries(repos) : (repos as Record<string, string>);
  } catch {
    return null;
  }
}
