// Go: internal/polyforge/gitops/wip.go (polyforge#286 dev.29 D3b).
//
// The uncommitted-work lane of the task-repo carrier (polyforge#167). The
// carrier ref refs/pf-task/<name> records a task repo's HEAD only, so at the
// close points where the step process is already gone (stopOp's seal,
// pause, bounded-fail, graceful shutdown) pushTaskWIP snapshots a dirty task
// repo as ONE WIP commit whose single parent is HEAD and pushes it to
// refs/pf-wip/<name>; the claim-time restore applies it via fetchTaskWIP.
//
// Snapshot method: a daemon-owned temporary bare repo (the pf-carrier-* repo
// the carrier push uses) borrowing the task repo's objects through
// objects/info/alternates, pointed at the task repo as --work-tree, with a
// temporary index file: read-tree HEAD, one pass deciding what is left out
// (planWIP), add -A --ignore-errors, write-tree, commit-tree -p HEAD.
// Nothing of the agent's repo is written and its config is never loaded as
// configuration. The snapshot stores RAW working-tree bytes, so files whose
// attributes name the lfs or git-crypt filter are left out.
//
// Left out and reported (commit message + task_wip_skipped): embedded
// repositories, untracked files over the blob limit or above the total cap,
// tracked files over the blob limit and lfs/git-crypt files (kept at HEAD via
// skip-worktree), files git cannot read. A repo with a merge in progress
// takes no snapshot at all and keeps the hub's older WIP ref.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { exitCode, type GitResult } from './exec.ts';
import { seams } from './seams.ts';
import {
  carrierEnv,
  carrierPush,
  carrierRefFailed,
  carrierTempRepo,
  carrierTmpFlags,
  credentialEnv,
  ended,
  eventDetail,
  expired,
  fetchCarrierRef,
  gitT,
  lock,
  pushTaskRefsLocked,
  type CarrierSrc,
  type Credential,
  type Opts,
} from './gitops.ts';
import { fields } from '@polyforge/pf-core/gostd';
import { escapeIgnore } from './oversize.ts';
import { errorText } from '@polyforge/pf-core/errors';

/** The scratch ref namespace carrying each task repo's uncommitted work across a re-claim. */
export const TaskWIPNamespace = 'refs/pf-wip/';

/** Answers the WIP ref for one task repo. */
export function taskWIPRefName(repo: string): string {
  return TaskWIPNamespace + repo;
}

/** The event the claim-time restore raises when a WIP ref exists but is not applied. */
export const EventTaskWIPNotApplied = 'task_wip_not_applied';

/** wipIdentity is the author/committer of every WIP commit (the temp repo has no config to take one from). */
const wipIdentity = [
  'GIT_AUTHOR_NAME=polyforge-daemon',
  'GIT_AUTHOR_EMAIL=polyforge-daemon@localhost',
  'GIT_COMMITTER_NAME=polyforge-daemon',
  'GIT_COMMITTER_EMAIL=polyforge-daemon@localhost',
];

/** The event the snapshot raises when it left paths of a task repo's uncommitted work out. */
export const EventTaskWIPSkipped = 'task_wip_skipped';

/** wipMergeInProgress is the skipped detail of a repo whose merge is in progress. */
const wipMergeInProgress =
  'the whole snapshot: a merge is in progress (MERGE_HEAD) — a re-claim cannot restore one, so the work branch comes back at HEAD (the hub\'s older WIP ref, if any, stands)';

/** mergeInProgress reports whether the task repo name has a merge in progress (its own .git holds MERGE_HEAD). */
async function mergeInProgress(reposDir: string, name: string): Promise<boolean> {
  try {
    await fsp.lstat(path.join(reposDir, name, '.git', 'MERGE_HEAD'));
    return true;
  } catch {
    return false;
  }
}

/** wipSkippedFilters are the clean/smudge filters whose files the snapshot leaves out. */
const wipSkippedFilters = new Set(['lfs', 'git-crypt']);

/** SnapshotTaskRepos' answer: what should have been carried and what was not written. */
export interface SnapshotResult {
  want: string[];
  failed: string[];
}

/**
 * Runs the WIP lane at a close point where the step process has already
 * exited: mirrors every task-repo HEAD to its carrier ref, then per task
 * repo snapshots (keep, dirty) and force-pushes the WIP commit, or deletes
 * the hub's WIP ref (clean, or keep=false). A failed keep snapshot leaves the
 * hub's older WIP ref alone. Best-effort-loud; never rejects. Takes the
 * per-WI lock.
 */
export async function pushTaskWIP(o: Opts, keep: boolean, chainOK: boolean): Promise<void> {
  await pushTaskWIP0(o, keep, chainOK);
}

/** Runs the WIP lane (keep) and answers what it should have carried and the repos whose carrier or WIP snapshot was not written. */
export function snapshotTaskRepos(o: Opts): Promise<SnapshotResult> {
  return pushTaskWIP0(o, true, false);
}

/** pushTaskWIP0 is pushTaskWIP answering snapshotTaskRepos' lists. */
async function pushTaskWIP0(o: Opts, keep: boolean, chainOK: boolean): Promise<SnapshotResult> {
  if (o.remoteURL === '') return { want: [], failed: [] };
  const release = await lock(o.workItemID);
  try {
    const { reposDir, srcs, failed } = await pushTaskRefsLocked(o, chainOK);
    const want = [...failed];
    for (const s of srcs) want.push(s.name);
    if (srcs.length === 0) return { want, failed };
    let cred: Credential;
    try {
      cred = await credentialEnv(o);
    } catch (err) {
      process.stderr.write(`gitops: ${o.workItemID}: task WIP lane skipped (credential prep failed): ${errorText(err)}\n`);
      for (const s of srcs) failed.push(s.name);
      return { want, failed };
    }
    try {
      let env: string[];
      try {
        env = await carrierEnv(o, reposDir);
      } catch (err) {
        process.stderr.write(`gitops: ${o.workItemID}: task WIP lane skipped: ${errorText(err)}\n`);
        for (const s of srcs) failed.push(s.name);
        return { want, failed };
      }
      for (const s of srcs) {
        const ref = taskWIPRefName(s.name);
        if (expired(o)) {
          process.stderr.write(`gitops: ${o.workItemID}: repo ${s.name}: WIP lane skipped: ${ended(o)}\n`);
          if (keep) {
            carrierRefFailed(o, s.name, ref, chainOK, ended(o) + " before the WIP snapshot (the hub's WIP ref, if any, predates this close)");
            failed.push(s.name);
          }
          continue;
        }
        if (keep && (await mergeInProgress(reposDir, s.name))) {
          // a merge in progress cannot be carried; its HEAD is unmoved, so
          // the hub's WIP ref, if any, predates the merge and stays
          process.stderr.write(`gitops: ${o.workItemID}: repo ${s.name}: a merge is in progress (MERGE_HEAD): no WIP snapshot, the hub's WIP ref, if any, predates the merge\n`);
          o.eventSink?.(EventTaskWIPSkipped, { repo: s.name, ref, skipped: eventDetail(wipMergeInProgress) });
          continue;
        }
        if (keep) {
          const r = await pushTaskWIPRepo(o, env, reposDir, s, cred.additions);
          if (r.skipped.length > 0) {
            process.stderr.write(`gitops: ${o.workItemID}: repo ${s.name}: WIP snapshot left out ${r.skipped.length} path(s): ${r.skipped.join('; ')}\n`);
            o.eventSink?.(EventTaskWIPSkipped, { repo: s.name, ref, skipped: eventDetail(r.skipped.join('\n')) });
          }
          if (r.err) {
            let detail = r.err.message;
            if (expired(o)) detail = ended(o) + ': ' + detail;
            process.stderr.write(`gitops: ${o.workItemID}: WIP push for repo ${s.name} failed (its uncommitted work may not survive a re-claim; the hub's WIP ref, if any, predates this close): ${detail}: ${r.out.trim()}\n`);
            carrierRefFailed(o, s.name, ref, chainOK, detail + " (the hub's WIP ref, if any, predates this close)");
            failed.push(s.name);
            continue;
          }
          if (r.wip !== '') {
            o.carrierAlerts?.clear(ref);
            process.stderr.write(`gitops: ${o.workItemID}: repo ${s.name}: uncommitted work saved as ${r.wip} on ${ref} (parent ${s.sha})\n`);
            continue;
          }
        }
        await dropWIPRef(o, env, ref, cred.additions);
      }
      return { want, failed };
    } finally {
      await cred.cleanup();
    }
  } finally {
    release();
  }
}

/**
 * pushTaskWIPRepo snapshots the working tree of one task repo into a WIP
 * commit (parent s.sha) inside a temporary repo and force-pushes it to the
 * repo's WIP ref. wip "" with no error = the (kept part of the) working tree
 * matches HEAD: nothing to save, nothing pushed. skipped names the paths
 * left out ("path (reason)"), on every return.
 */
async function pushTaskWIPRepo(
  o: Opts,
  env: string[],
  reposDir: string,
  s: CarrierSrc,
  credAdditions: readonly string[],
): Promise<{ wip: string; skipped: string[]; out: string; err: Error | null }> {
  const dir = path.join(reposDir, s.name);
  const t = await carrierTempRepo(o, env, s.objects);
  let skipped: string[] = [];
  try {
    if (t.err) return { wip: '', skipped: [], out: t.out, err: t.err };
    const tmp = t.tmp;
    const wenv = [...env, ...wipIdentity, 'GIT_INDEX_FILE=' + path.join(tmp, 'pf-wip-index')];
    const flags = [...carrierTmpFlags(tmp), '--work-tree=' + dir];
    const gitw: GitW = (timeoutMs, ...args) => gitT(o, timeoutMs, wenv, dir, ...flags, ...args);
    const rt = await gitw(seams.carrierCheckTimeoutMs, 'read-tree', s.sha);
    if (rt.err) return { wip: '', skipped: [], out: rt.out, err: rt.err };
    // The ignore and attribute sources the carrier env drops, as data.
    try {
      await writeWIPInfo(tmp, 'attributes', await wipAttributes(o, dir, tmp));
    } catch (err) {
      return { wip: '', skipped: [], out: '', err: asError(err) };
    }
    const ignore = await wipIgnores(o, dir, tmp);
    try {
      await writeWIPInfo(tmp, 'exclude', ignore);
    } catch (err) {
      return { wip: '', skipped: [], out: '', err: asError(err) };
    }
    // The one pass that decides what is left out, before anything is hashed.
    const plan = await planWIP(gitw, dir, s.sha);
    skipped = plan.skipped;
    if (plan.err) return { wip: '', skipped, out: plan.out, err: plan.err };
    if (plan.exclude.length > 0) {
      try {
        await writeWIPInfo(tmp, 'exclude', ignore + '\n' + plan.exclude.join('\n') + '\n');
      } catch (err) {
        return { wip: '', skipped, out: '', err: asError(err) };
      }
    }
    for (let i = 0; i < plan.pin.length; i += 200) {
      const u = await gitw(seams.carrierCheckTimeoutMs, 'update-index', '--skip-worktree', '--', ...plan.pin.slice(i, i + 200));
      if (u.err) return { wip: '', skipped, out: u.out, err: u.err };
    }
    // add -A hashes every changed or untracked, not-ignored file (the push
    // bound); --ignore-errors: exit 1 is a partial snapshot, not a lost one.
    const add = await gitw(seams.carrierPushTimeoutMs, 'add', '-A', '--ignore-errors');
    if (add.err) {
      if (exitCode(add.err) !== 1) return { wip: '', skipped, out: add.out, err: add.err };
      skipped.push(...unindexedPaths(add.err.message));
    }
    const wt = await gitw(seams.carrierCheckTimeoutMs, 'write-tree');
    if (wt.err) return { wip: '', skipped, out: wt.out, err: wt.err };
    const tree = wt.out.trim();
    const base = await gitw(seams.carrierCheckTimeoutMs, 'rev-parse', s.sha + '^{tree}');
    if (base.err) return { wip: '', skipped, out: base.out, err: base.err };
    if (base.out.trim() === tree) return { wip: '', skipped, out: '', err: null }; // clean: the working tree is HEAD's
    let msg = 'pf-wip: uncommitted work of repos/' + s.name + ' on ' + s.sha;
    if (skipped.length > 0) {
      let list = skipped;
      if (list.length > 50) list = [...list.slice(0, 50), `... and ${skipped.length - 50} more`];
      msg += '\n\nLeft out (tracked paths kept at HEAD, untracked absent):\n' + list.join('\n');
    }
    const ct = await gitw(seams.carrierCheckTimeoutMs, 'commit-tree', tree, '-p', s.sha, '-m', msg);
    if (ct.err) return { wip: '', skipped, out: ct.out, err: ct.err };
    const wip = ct.out.trim();
    const p = await carrierPush(o, env, tmp, '+' + wip + ':' + taskWIPRefName(s.name), credAdditions);
    if (p.err) return { wip: '', skipped, out: p.out, err: p.err };
    return { wip, skipped, out: '', err: null };
  } finally {
    if (t.tmp !== '') await fsp.rm(t.tmp, { recursive: true, force: true }).catch(() => {});
  }
}

type GitW = (timeoutMs: number, ...args: string[]) => Promise<GitResult>;

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

interface WIPFile {
  path: string;
  /** working copy; -1 = absent or not a regular file */
  size: number;
  /** HEAD blob size; -1 = untracked */
  head: number;
  filter: string;
  untracked: boolean;
}

/**
 * planWIP is the snapshot's one pass over the task repo before `add -A`:
 * HEAD's entries with their blob sizes, the untracked not-ignored paths,
 * their sizes (lstat) and filter attributes (check-attr). It answers the
 * extra exclude lines (untracked paths left out), the tracked paths to keep
 * at HEAD (skip-worktree) and the left-out paths with their reasons.
 */
async function planWIP(
  gitw: GitW,
  dir: string,
  sha: string,
): Promise<{ exclude: string[]; pin: string[]; skipped: string[]; out: string; err: Error | null }> {
  const exclude: string[] = [];
  const pin: string[] = [];
  const skipped: string[] = [];
  const tree = await gitw(seams.carrierPushTimeoutMs, 'ls-tree', '-r', '-l', '-z', sha);
  if (tree.err) return { exclude: [], pin: [], skipped: [], out: tree.out, err: tree.err };
  const others = await gitw(seams.carrierPushTimeoutMs, 'ls-files', '-o', '--exclude-standard', '-z');
  if (others.err) return { exclude: [], pin: [], skipped: [], out: others.out, err: others.err };
  const lsize = async (p: string): Promise<number> => {
    try {
      const st = await fsp.lstat(path.join(dir, p));
      return st.isFile() ? st.size : -1;
    } catch {
      return -1;
    }
  };
  const files: WIPFile[] = [];
  for (const rec of tree.out.split('\x00')) {
    const i = rec.indexOf('\t');
    if (i < 0) continue;
    const f = fields(rec.slice(0, i)); // mode type sha size
    if (f.length !== 4 || (f[0] !== '100644' && f[0] !== '100755')) continue;
    const p = rec.slice(i + 1);
    const headSize = /^[0-9]+$/.test(f[3]!) ? Number(f[3]) : 0;
    files.push({ path: p, size: await lsize(p), head: headSize, filter: '', untracked: false });
  }
  for (const p of others.out.split('\x00')) {
    if (p.endsWith('/')) {
      const rel = p.slice(0, -1);
      exclude.push('/' + escapeIgnore(rel) + '/');
      skipped.push(rel + ' (embedded git repository)');
    } else {
      const size = await lsize(p);
      if (size >= 0) files.push({ path: p, size, head: -1, filter: '', untracked: true });
    }
  }
  const byPath = new Map<string, WIPFile>();
  const paths: string[] = [];
  for (const f of files) {
    byPath.set(f.path, f);
    paths.push(f.path);
  }
  for (let i = 0; i < paths.length; i += 500) {
    const r = await gitw(seams.carrierCheckTimeoutMs, 'check-attr', '-z', 'filter', '--', ...paths.slice(i, i + 500));
    if (r.err) return { exclude: [], pin: [], skipped, out: r.out, err: r.err };
    const a = r.out.split('\x00');
    for (let j = 0; j + 2 < a.length; j += 3) {
      const f = byPath.get(a[j]!);
      if (f) f.filter = a[j + 2]!;
    }
  }
  const leave = (f: WIPFile, report: boolean, reason: string): void => {
    if (f.untracked) exclude.push('/' + escapeIgnore(f.path));
    else pin.push(f.path);
    if (report) skipped.push(f.path + ' (' + reason + ')');
  };
  const changed: WIPFile[] = [];
  let total = 0;
  for (const f of files) {
    const visible = f.size !== f.head;
    if (wipSkippedFilters.has(f.filter)) {
      leave(f, visible, 'filter=' + f.filter + ' not applied by the snapshot');
    } else if (f.size > seams.wipBlobCap) {
      leave(f, visible, `${f.size} bytes, over the ${seams.wipBlobCap}-byte blob limit; not read`);
    } else if (visible && f.size > 0) {
      changed.push(f);
      total += f.size;
    }
  }
  if (total > seams.wipTotalCap) {
    changed.sort((a, b) => b.size - a.size); // stable, as sort.SliceStable
    for (const f of changed) {
      if (total <= seams.wipTotalCap) break;
      leave(f, true, `${f.size} bytes, left out to keep the snapshot under ${seams.wipTotalCap} bytes; not read`);
      total -= f.size;
    }
  }
  return { exclude, pin, skipped, out: '', err: null };
}

/** unindexedPaths answers the paths a `git add --ignore-errors` reported it could not index, each marked as left out; one generic entry when none parse. */
export function unindexedPaths(msg: string): string[] {
  const out: string[] = [];
  const marker = "unable to index file '";
  for (const line of msg.split('\n')) {
    const i = line.indexOf(marker);
    if (i < 0) continue;
    let p = line.slice(i + marker.length).trim();
    if (p.endsWith("'")) p = p.slice(0, -1);
    out.push(p + ' (unreadable: git could not index it)');
  }
  if (out.length === 0) {
    const first = msg.trim().split('\n')[0]!;
    out.push('(some paths: git add reported errors: ' + first + ')');
  }
  return out;
}

/** wipExcludeMax bounds each ignore/attribute source the snapshot copies. */
const wipExcludeMax = 1 << 20;

/** wipIgnores answers the ignore sources the carrier env would otherwise drop, as one exclude file. */
async function wipIgnores(o: Opts, dir: string, tmp: string): Promise<string> {
  return (
    (await readIgnoreSource(await effectiveInfoFile(o, dir, tmp, 'core.excludesFile', 'ignore'), true)) + '\n' +
    (await readIgnoreSource(path.join(dir, '.git', 'info', 'exclude'), false)) + '\n'
  );
}

/** wipAttributes is wipIgnores for attributes (read only to leave filtered files out). */
async function wipAttributes(o: Opts, dir: string, tmp: string): Promise<string> {
  return (
    (await readIgnoreSource(await effectiveInfoFile(o, dir, tmp, 'core.attributesFile', 'attributes'), true)) + '\n' +
    (await readIgnoreSource(path.join(dir, '.git', 'info', 'attributes'), false)) + '\n'
  );
}

/** writeWIPInfo writes the temporary repo's info/<name>. */
async function writeWIPInfo(tmp: string, name: string, content: string): Promise<void> {
  await fsp.mkdir(path.join(tmp, 'info'), { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(tmp, 'info', name), content, { mode: 0o600 });
}

/**
 * effectiveInfoFile answers the file git would use for key in the task repo:
 * the repo config's value (read as a file, no includes), else the operator's
 * global value, else $XDG_CONFIG_HOME/git/<xdgName>. Relative values are
 * taken against the work tree.
 */
export async function effectiveInfoFile(o: Opts, dir: string, tmp: string, key: string, xdgName: string): Promise<string> {
  // the daemon's own environment minus GIT_* — except the operator's
  // GIT_CONFIG_GLOBAL, which names the global config to read
  const plain: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const kv = k + '=' + v;
    if (!kv.startsWith('GIT_') || kv.startsWith('GIT_CONFIG_GLOBAL=')) plain.push(kv);
  }
  const get = async (...args: string[]): Promise<string> => {
    const r = await gitT(o, seams.carrierCheckTimeoutMs, plain, tmp, 'config', '--type=path', '--get', ...args);
    return r.err ? '' : r.out.trim();
  };
  let v = '';
  const repoCfg = path.join(dir, '.git', 'config');
  if (await regularFile(repoCfg)) v = await get('--file', repoCfg, key);
  if (v === '') v = await get('--global', key);
  if (v === '') {
    let xdg = process.env.XDG_CONFIG_HOME ?? '';
    if (xdg === '') {
      const home = process.env.HOME ?? '';
      if (home === '') return '';
      xdg = path.join(home, '.config');
    }
    return path.join(xdg, 'git', xdgName);
  }
  if (!path.isAbsolute(v)) v = path.join(dir, v);
  return v;
}

/** regularFile reports whether p is a regular file (no symlink). */
async function regularFile(p: string): Promise<boolean> {
  try {
    return (await fsp.lstat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * readIgnoreSource reads one ignore/attribute file as data: a regular file
 * (when follow, the path may be a symlink to one; otherwise never through a
 * symlink), opened non-blocking and read through a limit of wipExcludeMax
 * bytes; "" otherwise (or when larger).
 */
async function readIgnoreSource(p: string, follow: boolean): Promise<string> {
  if (p === '') return '';
  let flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
  if (!follow) flags |= fs.constants.O_NOFOLLOW;
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(p, flags);
  } catch {
    return '';
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return '';
    const buf = Buffer.alloc(wipExcludeMax + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, null);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    if (n > wipExcludeMax) return '';
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * dropWIPRef deletes ref on the hub (a push of the empty source from an
 * empty temporary repo). A ref the hub does not hold is the normal case and
 * stays quiet; any other failure is logged.
 */
async function dropWIPRef(o: Opts, env: string[], ref: string, credAdditions: readonly string[]): Promise<void> {
  const t = await carrierTempRepo(o, env, '');
  try {
    let out = t.out;
    let err = t.err;
    if (!err) {
      const p = await carrierPush(o, env, t.tmp, ':' + ref, credAdditions);
      out = p.out;
      err = p.err;
    }
    if (!err) return;
    if ((out + ' ' + err.message).includes('remote ref does not exist')) return;
    process.stderr.write(`gitops: ${o.workItemID}: deleting ${ref} failed (a stale WIP may remain): ${err.message}: ${out.trim()}\n`);
  } finally {
    if (t.tmp !== '') await fsp.rm(t.tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Fetches refs/pf-wip/<name> into the task worktree at dir and answers the WIP commit SHA; "" when the hub holds none. */
export function fetchTaskWIP(signal: AbortSignal | null, o: Opts, dir: string, name: string): Promise<string> {
  return fetchCarrierRef(signal, o, dir, taskWIPRefName(name));
}
