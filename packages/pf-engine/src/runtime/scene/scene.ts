// scene.ts — Go: internal/polyforge/runtime/scene.go (polyforge#286 dev.29 D1f): the capsule scene on disk — the
// clone into the external git-dir layout, the quarantine of a previous scene, the materialized layout and
// work-item file, and the read-only seal of a closed scene.

import type { JobCore, RuntimeCore } from '../state/index.ts';
import type { SceneHost } from './host.ts';

/**
 * Runtime.prepareCapsule: quarantines whatever scene sits at the capsule path, then clones the hub's bare repo
 * into the external git-dir layout. Rejects DAEMON-516 when no remote URL is configured or the clone fails.
 */
export async function prepareCapsule(r: RuntimeCore, signal: AbortSignal | null, j: JobCore): Promise<void> {
  throw new Error('unimplemented: prepareCapsule');
}

/** dirExists: p is a directory (os.Stat follows a symlink). */
export async function dirExists(p: string): Promise<boolean> {
  throw new Error('unimplemented: dirExists');
}

/**
 * quarantineCapsule moves the worktree and its external git-dir aside as one unit (`<path>.quarantined.<ts36>`),
 * never deleting; all-or-nothing (a failed second move puts the first back). Crash point `quarantine.between`.
 */
export async function quarantineCapsule(capsuleDir: string, gitDir: string): Promise<void> {
  throw new Error('unimplemented: quarantineCapsule');
}

/** quarantinedGitDirs lists gitDir's quarantined generations (`<gitDir>.quarantined.<ts36>`), newest first. */
export async function quarantinedGitDirs(gitDir: string): Promise<string[]> {
  throw new Error('unimplemented: quarantinedGitDirs');
}

/**
 * Runtime.materialize lays the freshly cloned capsule out: the directories, .gitignore, the target branch, the
 * epic's children, the task-repo clones, capsule.json, work-item.json, the recall and memory-policy files, the
 * bundle copy with its completion marker, the skipped steps, step modes, pending overlay and claimed params.
 */
export async function materialize(r: RuntimeCore, host: SceneHost, signal: AbortSignal | null, j: JobCore): Promise<void> {
  throw new Error('unimplemented: materialize');
}

/** writeCapsuleGitignore writes the capsule .gitignore (capsule.GitignoreContent + "/sync/\n") unless it reads so. */
export async function writeCapsuleGitignore(capsuleDir: string): Promise<void> {
  throw new Error('unimplemented: writeCapsuleGitignore');
}

/**
 * Runtime.ensureWorkItemFile repairs a missing runtime-state/work-item.json from the claim snapshot (j.item) or the
 * hub. Best-effort: never rejects (a failure is logged).
 */
export async function ensureWorkItemFile(r: RuntimeCore, j: JobCore): Promise<void> {
  throw new Error('unimplemented: ensureWorkItemFile');
}

/**
 * sealReadOnly makes the preserved scene read-only: a regular file loses its write bits, a directory becomes 0555,
 * a symlink is untouched. Rejects with the walk's first hard error.
 */
export async function sealReadOnly(root: string): Promise<void> {
  throw new Error('unimplemented: sealReadOnly');
}
