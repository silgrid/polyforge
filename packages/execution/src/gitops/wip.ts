// refs/pf-task/<name> records a task repo's HEAD only. Where the step process is already gone, a dirty repo's uncommitted
// work is pushed as one commit on HEAD to refs/pf-wip/<name>; the next claim applies it.
//
// The snapshot is made from a daemon-owned temporary bare repo that borrows the task repo's objects, with the task repo as
// --work-tree and a temporary index: nothing of the agent's repo is written and its config never takes effect. It stores
// raw working-tree bytes, so files an lfs or git-crypt filter would change are left out, as are embedded repositories and
// files over the size caps; what is left out is reported.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { exitCode, type GitResult } from './exec.ts';
import { seams } from './seams.ts';
import {
  asError,
  carrierEnv,
  carrierPush,
  carrierRefFailed,
  carrierTempRepo,
  carrierTmpFlags,
  credentialEnv,
  eventDetail,
  fetchCarrierRef,
  gitT,
  lock,
  pushTaskRefsLocked,
  type CarrierSrc,
  type Credential,
  type Opts,
} from './gitops.ts';
import { escapeIgnore } from './oversize.ts';
import { errorText } from '@polyforge/kernel';

export const TaskWIPNamespace = 'refs/pf-wip/';

export function taskWIPRefName(repo: string): string {
  return TaskWIPNamespace + repo;
}

/** Raised when the claim finds a WIP ref but does not apply it. */
export const EventTaskWIPNotApplied = 'task_wip_not_applied';

/** The temporary repo has no config to take an identity from. */
const wipIdentity = [
  'GIT_AUTHOR_NAME=polyforge-daemon',
  'GIT_AUTHOR_EMAIL=polyforge-daemon@localhost',
  'GIT_COMMITTER_NAME=polyforge-daemon',
  'GIT_COMMITTER_EMAIL=polyforge-daemon@localhost',
];

export const EventTaskWIPSkipped = 'task_wip_skipped';

const wipMergeInProgress =
  'the whole snapshot: a merge is in progress (MERGE_HEAD) — a re-claim cannot restore one, so the work branch comes back at HEAD (the hub\'s older WIP ref, if any, stands)';

async function mergeInProgress(reposDir: string, name: string): Promise<boolean> {
  try {
    await fsp.lstat(path.join(reposDir, name, '.git', 'MERGE_HEAD'));
    return true;
  } catch {
    return false;
  }
}

const wipSkippedFilters = new Set(['lfs', 'git-crypt']);

/**
 * Only where the step process has exited. keep = false, or a clean repo, deletes the hub's WIP ref; a failed snapshot
 * leaves the older one alone. Never rejects.
 */
export async function pushTaskWIP(o: Opts, keep: boolean, chainOK: boolean): Promise<void> {
  if (o.remoteURL === '') return;
  const release = await lock(o.workItemID);
  try {
    const { reposDir, srcs } = await pushTaskRefsLocked(o, chainOK);
    if (srcs.length === 0) return;
    let cred: Credential;
    try {
      cred = await credentialEnv(o);
    } catch (err) {
      process.stderr.write(`gitops: ${o.workItemID}: task WIP lane skipped (credential prep failed): ${errorText(err)}\n`);
      return;
    }
    try {
      let env: string[];
      try {
        env = await carrierEnv(o, reposDir);
      } catch (err) {
        process.stderr.write(`gitops: ${o.workItemID}: task WIP lane skipped: ${errorText(err)}\n`);
        return;
      }
      for (const s of srcs) {
        const ref = taskWIPRefName(s.name);
        if (keep && (await mergeInProgress(reposDir, s.name))) {
          // it cannot be carried; HEAD has not moved, so the hub's WIP ref, if any, predates the merge and stays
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
            const detail = r.err.message;
            process.stderr.write(`gitops: ${o.workItemID}: WIP push for repo ${s.name} failed (its uncommitted work may not survive a re-claim; the hub's WIP ref, if any, predates this close): ${detail}: ${r.out.trim()}\n`);
            carrierRefFailed(o, s.name, ref, chainOK, detail + " (the hub's WIP ref, if any, predates this close)");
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
    } finally {
      await cred.cleanup();
    }
  } finally {
    release();
  }
}

/** wip "" without an error = nothing to save. skipped names the paths left out ("path (reason)") on every return. */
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
    const gitw: GitW = (timeoutMs, ...args) => gitT(timeoutMs, wenv, dir, ...flags, ...args);
    const rt = await gitw(seams.carrierCheckTimeoutMs, 'read-tree', s.sha);
    if (rt.err) return { wip: '', skipped: [], out: rt.out, err: rt.err };
    // The ignore and attribute sources carrierEnv drops, read as data.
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
    // What is left out is decided before anything is hashed.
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
    // This hashes every changed or untracked file, hence the push timeout; exit 1 under --ignore-errors is a partial
    // snapshot, not a lost one.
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

interface WIPFile {
  path: string;
  /** working copy; -1 = absent or not a regular file */
  size: number;
  /** HEAD blob size; -1 = untracked */
  head: number;
  filter: string;
  untracked: boolean;
}

/** exclude: the untracked paths left out; pin: the tracked ones to keep at HEAD (skip-worktree); skipped: both, with their reasons. */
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
    const f = rec.slice(0, i).match(/\P{White_Space}+/gu) ?? []; // mode type sha size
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
    changed.sort((a, b) => b.size - a.size);
    for (const f of changed) {
      if (total <= seams.wipTotalCap) break;
      leave(f, true, `${f.size} bytes, left out to keep the snapshot under ${seams.wipTotalCap} bytes; not read`);
      total -= f.size;
    }
  }
  return { exclude, pin, skipped, out: '', err: null };
}

/** Each marked as left out; one generic entry when none parse. */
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

/** Bounds each ignore or attribute source the snapshot copies. */
const wipExcludeMax = 1 << 20;

/** The ignore sources carrierEnv drops, as one exclude file. */
async function wipIgnores(o: Opts, dir: string, tmp: string): Promise<string> {
  return (
    (await readIgnoreSource(await effectiveInfoFile(dir, tmp, 'core.excludesFile', 'ignore'), true)) + '\n' +
    (await readIgnoreSource(path.join(dir, '.git', 'info', 'exclude'), false)) + '\n'
  );
}

/** Read only to leave filtered files out. */
async function wipAttributes(o: Opts, dir: string, tmp: string): Promise<string> {
  return (
    (await readIgnoreSource(await effectiveInfoFile(dir, tmp, 'core.attributesFile', 'attributes'), true)) + '\n' +
    (await readIgnoreSource(path.join(dir, '.git', 'info', 'attributes'), false)) + '\n'
  );
}

async function writeWIPInfo(tmp: string, name: string, content: string): Promise<void> {
  await fsp.mkdir(path.join(tmp, 'info'), { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(tmp, 'info', name), content, { mode: 0o600 });
}

/**
 * The file git would use for key in the task repo: the repo config's value (read as a file, no includes), else the
 * operator's global value, else $XDG_CONFIG_HOME/git/<xdgName>. Relative values are taken against the work tree.
 */
export async function effectiveInfoFile(dir: string, tmp: string, key: string, xdgName: string): Promise<string> {
  // all GIT_* but the operator's GIT_CONFIG_GLOBAL, which names the global config to read
  const plain: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const kv = k + '=' + v;
    if (!kv.startsWith('GIT_') || kv.startsWith('GIT_CONFIG_GLOBAL=')) plain.push(kv);
  }
  const get = async (...args: string[]): Promise<string> => {
    const r = await gitT(seams.carrierCheckTimeoutMs, plain, tmp, 'config', '--type=path', '--get', ...args);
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

/** A symlink is none. */
async function regularFile(p: string): Promise<boolean> {
  try {
    return (await fsp.lstat(p)).isFile();
  } catch {
    return false;
  }
}

/** As data: a regular file (through a symlink only with follow), opened non-blocking; "" otherwise, or over wipExcludeMax. */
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

/** A ref the hub does not hold is the normal case and stays quiet; any other failure is logged. */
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

/** Into the task worktree at dir; "" when the hub holds none. */
export function fetchTaskWIP(signal: AbortSignal | null, o: Opts, dir: string, name: string): Promise<string> {
  return fetchCarrierRef(signal, o, dir, taskWIPRefName(name));
}
