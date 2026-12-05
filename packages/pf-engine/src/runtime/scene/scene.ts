// scene.ts — Go: internal/polyforge/runtime/scene.go (polyforge#286 dev.29 D1f): the capsule scene on disk — the
// clone into the external git-dir layout, the quarantine of a previous scene, the materialized layout and
// work-item file, and the read-only seal of a closed scene.

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import {
  CapsuleJSON, DirArtifacts, DirLogs, DirRepos, DirRuntimeState, DirSession, DirWorkflows, GitignoreContent, Identity,
  WorkItemDoc, WorkItemJSON,
} from '@polyforge/pf-core/capsule';
import { ERROR_CODES, marshalIndent, type api } from '@polyforge/pf-core/contract';
import { at } from '@polyforge/pf-core/crashpoint';
import { PfError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import { clone } from '../../gitops/index.ts';
import { nowStamp, type JobCore, type RuntimeCore } from '../state/index.ts';
import { writeEpicChildren } from './epicchildren.ts';
import {
  logf, nanoStamp36, walk,
} from './goutil.ts';
import { mkdirAllAsync, clean, parseInt, trimSpace, renameAsync, pathError } from '@polyforge/pf-core/gostd';
import type { SceneHost } from './host.ts';
import { gitignoreSyncLine, materializeBundle } from './materialize.ts';
import { cloneTaskRepos } from './repos.ts';

/** api.PriorityNormal (internal/common/api/types.go:148). */
const PriorityNormal = 'normal';

/** Test seams (Go's package variables): not part of the frozen surface. */
export const sceneSeams = {
  /** renameFn: the filesystem move quarantineCapsule uses (the injected-failure test). */
  rename: (from: string, to: string): Promise<void> => renameAsync(from, to),
};

/**
 * Runtime.prepareCapsule: quarantines whatever scene sits at the capsule path, then clones the hub's bare repo
 * into the external git-dir layout. Rejects DAEMON-516 when no remote URL is configured or the clone fails.
 */
export async function prepareCapsule(r: RuntimeCore, signal: AbortSignal | null, j: JobCore): Promise<void> {
  const o = j.git;
  await quarantineCapsule(o.capsuleDir, o.gitDir);
  if (o.remoteURL === '') {
    // A capsule whose origin cannot be resolved is never silently init'ed locally and restarted from step 1:
    // aihub always supplies the remote at claim. Loud and typed: the caller abandons the claim.
    throw new PfError(ERROR_CODES.ErrDaemonCapsuleClone,
      `capsule clone failed: no remote URL is configured for ${j.wi} — aihub always supplies one at claim; refusing a local init`);
  }
  try {
    await clone(signal, o);
  } catch (err) {
    // aihub creates the bare repo at claim, so a clone failure is never "nothing published yet".
    throw new PfError(ERROR_CODES.ErrDaemonCapsuleClone, `capsule clone failed: ${errorText(err)}`, undefined, { cause: err });
  }
}

/** dirExists: p is a directory (os.Stat follows a symlink). */
export async function dirExists(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * quarantineCapsule moves the worktree and its external git-dir aside as one unit (`<path>.quarantined.<ts36>`),
 * never deleting; all-or-nothing (a failed second move puts the first back). Crash point `quarantine.between`.
 */
export async function quarantineCapsule(capsuleDir: string, gitDir: string): Promise<void> {
  const ts = nanoStamp36();
  // The external git-dir moves under the same timestamp, as a sibling of the original. The two moves are
  // all-or-nothing: a failed second move puts the first back, so the scene is never split between a
  // quarantined git-dir and a live worktree pointing at it.
  let movedGit = '';
  if (gitDir !== '' && (await dirExists(gitDir))) {
    movedGit = gitDir + '.quarantined.' + ts;
    await sceneSeams.rename(gitDir, movedGit);
  }
  if (!(await dirExists(capsuleDir))) return; // nothing to move (a capsule never materialized)
  // The worktree's .git pointer follows the git-dir BEFORE the worktree moves: left in place it would name the
  // fresh clone's git-dir that takes the old path.
  try {
    await repointWorktree(capsuleDir, gitDir, movedGit);
  } catch (err) {
    if (movedGit !== '') {
      try {
        await sceneSeams.rename(movedGit, gitDir);
      } catch (rerr) {
        throw new Error(`quarantine split the scene: repointing the worktree failed (${errorText(err)}) and restoring the git-dir from ${movedGit} failed (${errorText(rerr)})`, { cause: err });
      }
    }
    throw new WrappedError('quarantine of the capsule failed, git-dir restored: ', err);
  }
  at('quarantine.between');
  try {
    await sceneSeams.rename(capsuleDir, capsuleDir + '.quarantined.' + ts);
  } catch (err) {
    if (movedGit !== '') {
      try {
        await sceneSeams.rename(movedGit, gitDir);
      } catch (rerr) {
        throw new Error(`quarantine split the scene: moving the worktree failed (${errorText(err)}) and restoring the git-dir from ${movedGit} failed (${errorText(rerr)})`, { cause: err });
      }
      await repointWorktree(capsuleDir, movedGit, gitDir).catch(() => {});
    }
    throw new WrappedError('quarantine of the capsule failed, git-dir restored: ', err);
  }
}

/** quarantinedGitDirs lists gitDir's quarantined generations (`<gitDir>.quarantined.<ts36>`), newest first. */
export async function quarantinedGitDirs(gitDir: string): Promise<string[]> {
  const prefix = path.basename(gitDir) + '.quarantined.';
  const parent = path.dirname(gitDir);
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await fsp.readdir(parent, { withFileTypes: true });
  } catch {
    // os.ReadDir's error is dropped: what was read (nothing) answers
  }
  const qs: { path: string; ts: bigint }[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(prefix)) continue;
    const ts = parseInt(e.name.slice(prefix.length), 36, 64);
    if (ts.err !== null) continue;
    qs.push({ path: path.join(parent, e.name), ts: ts.v });
  }
  qs.sort((a, b) => (a.ts > b.ts ? -1 : a.ts < b.ts ? 1 : 0));
  return qs.map((q) => q.path);
}

/** samePath compares two absolute paths whose last element may not exist (git records the git-dir resolved). */
async function samePath(a: string, b: string): Promise<boolean> {
  if (clean(a) === clean(b)) return true;
  const resolve = async (p: string): Promise<string> => {
    try {
      return path.join(await fsp.realpath(path.dirname(p)), path.basename(p));
    } catch {
      return clean(p);
    }
  };
  return (await resolve(a)) === (await resolve(b));
}

/**
 * repointWorktree rewrites a worktree's .git pointer that names the git-dir from to the git-dir to; an empty to
 * removes the pointer. A pointer naming anything else is left alone.
 */
async function repointWorktree(worktree: string, from: string, to: string): Promise<void> {
  const pointer = path.join(worktree, '.git');
  let raw: string;
  try {
    raw = await fsp.readFile(pointer, 'utf8');
  } catch {
    return;
  }
  const named = trimSpace(raw.startsWith('gitdir:') ? raw.slice('gitdir:'.length) : raw);
  if (from === '' || !(await samePath(named, from))) return;
  if (to === '') {
    try {
      await fsp.unlink(pointer);
    } catch (e) {
      throw pathError('remove', pointer, e);
    }
    return;
  }
  await writeAsync(pointer, Buffer.from('gitdir: ' + to + '\n'), 0o644);
}

/**
 * Runtime.materialize lays the freshly cloned capsule out: the directories, .gitignore, the target branch, the
 * epic's children, the task-repo clones, capsule.json, work-item.json, the recall and memory-policy files, the
 * bundle copy with its completion marker, the skipped steps, step modes, pending overlay and claimed params.
 */
export async function materialize(r: RuntimeCore, host: SceneHost, signal: AbortSignal | null, j: JobCore): Promise<void> {
  for (const d of [DirArtifacts, DirLogs, DirRepos, DirRuntimeState, DirSession, DirWorkflows, DirLogs + '/session']) {
    await mkdirAllAsync(path.join(j.capsuleDir, d), 0o755);
  }
  await writeCapsuleGitignore(j.capsuleDir);
  // The target branch is fixed BEFORE the task repos are cloned (targetbranch.go).
  j.targetBranch = await host.fixTargetBranch(j);
  // the epic's children snapshot (polyforge#117), before the task repos are cloned, so a hub the snapshot
  // cannot read refuses the claim here
  await writeEpicChildren(r, host, j);
  // Task repos land before capsule.json so the identity below records their claim-time HEAD SHAs.
  const repoSHAs = await cloneTaskRepos(r, signal, j);
  const idn: Identity = {
    work_item_id: j.wi,
    capsule_id: 'cap_' + j.wi,
    project: j.project,
    bundle_name: j.bundleName,
    repos: repoSHAs,
    created_at: nowStamp(),
  };
  await writeAsync(path.join(j.capsuleDir, CapsuleJSON), Buffer.from(marshalIndent(Identity, idn, '', '  ')), 0o644);
  // The materialized work-item.json is the ONE authoritative statement of the ask inside the capsule.
  await writeWorkItemDoc(j, j.item);
  // F6-A: the claim-time memory snapshot and policy (best-effort by design).
  await host.writeRecalledMemories(j);
  await host.writeMemoryPolicy(j);
  // F7: the bundle lands under workflows/<bundle> and sync/materialized.json is written last.
  await materializeBundle(r, host, j);
  await host.writeSkippedSteps(j);
  await host.writeStepModes(j);
  await host.writePendingStepOverrides(signal, j);
  await host.writeClaimedStepParams(signal, j);
}

/** writeCapsuleGitignore writes the capsule .gitignore (capsule.GitignoreContent + "/sync/\n") unless it reads so. */
export async function writeCapsuleGitignore(capsuleDir: string): Promise<void> {
  const p = path.join(capsuleDir, '.gitignore');
  const want = GitignoreContent + gitignoreSyncLine;
  try {
    if ((await fsp.readFile(p, 'utf8')) === want) return;
  } catch {
    // unreadable or missing: written below
  }
  await writeAsync(p, Buffer.from(want), 0o644);
}

/**
 * Runtime.ensureWorkItemFile repairs a missing runtime-state/work-item.json from the claim snapshot (j.item) or the
 * hub. Best-effort: never rejects (a failure is logged).
 */
export async function ensureWorkItemFile(r: RuntimeCore, j: JobCore): Promise<void> {
  try {
    await fsp.stat(path.join(j.capsuleDir, WorkItemJSON));
    return;
  } catch {
    // missing (or unreadable): repaired below
  }
  let item = j.item;
  if (item === null) {
    try {
      item = await r.hub.getWorkItem(j.wi);
    } catch (err) {
      logf(`runtime: ${j.wi}: work-item.json missing and aihub lookup failed: ${errorText(err)}`);
      return;
    }
  }
  try {
    await writeWorkItemDoc(j, item);
  } catch (err) {
    logf(`runtime: ${j.wi}: work-item.json repair failed: ${errorText(err)}`);
  }
}

/** Runtime.writeWorkItemDoc: runtime-state/work-item.json from item (nothing when item is null). */
async function writeWorkItemDoc(j: JobCore, item: api.WorkItem | null): Promise<void> {
  if (item === null) return;
  await mkdirAllAsync(path.join(j.capsuleDir, DirRuntimeState), 0o755);
  const doc: WorkItemDoc = {
    id: j.wi,
    slug: item.slug,
    project: j.project,
    goal: item.goal,
    content: item.content,
    labels: item.labels ?? [],
    priority: item.priority === '' ? PriorityNormal : item.priority,
    milestone: item.milestone,
    bundle_name: j.bundleName,
    attrs: item.attrs,
    updated_at: nowStamp(),
  };
  await writeAsync(path.join(j.capsuleDir, WorkItemJSON), Buffer.from(marshalIndent(WorkItemDoc, doc, '', '  ')), 0o644);
}

/**
 * sealReadOnly makes the preserved scene read-only: a regular file keeps its permission bits with only the write
 * bits cleared (Perm() &^ 0o222), a directory is set to 0555 whatever its mode was, a symlink is untouched (chmod
 * never follows a link out of the scene). Rejects with the walk's first hard error.
 */
export async function sealReadOnly(root: string): Promise<void> {
  await walk(root, async (p, info, err) => {
    if (err !== null) throw err;
    if (info!.isSymbolicLink()) return;
    try {
      if (info!.isDirectory()) await fsp.chmod(p, 0o555);
      else if (info!.isFile()) await fsp.chmod(p, info!.mode & 0o777 & ~0o222);
    } catch (e) {
      throw pathError('chmod', p, e);
    }
  });
}

