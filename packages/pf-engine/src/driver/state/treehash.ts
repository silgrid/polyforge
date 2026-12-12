// treehash.ts — Go: internal/polyforge/driver/treehash.go (polyforge#286 dev.29 D2a). The capsule tree hash: a step
// re-dispatched as a NEW conversation after a step_failed takes the fast path only when the capsule tree equals
// the tree the failed attempt died on. A SHA-256 over a deterministic, length-prefixed byte stream of every task
// worktree (HEAD, tracked working-tree bytes committed or not, non-ignored untracked files) and then artifacts/
// at the capsule root. A symlink is its target string; any other non-regular path is "gone". Every git call goes
// through repoGit (hardened); any git error rejects, and every caller treats that as "no hash".

import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { repoGit, taskRepoNames } from './gitfacts.ts';

/** Go: treeHashFn — the test seam (production: capsuleTreeHash); not a configuration switch. */
export const treeHashSeams: { fn: (capsuleRoot: string) => Promise<string> } = {
  fn: (capsuleRoot) => capsuleTreeHash(capsuleRoot),
};

/**
 * Go: capsuleTreeHash — the capsule's tree hash: hex SHA-256 over every task worktree's HEAD, tracked
 * working-tree bytes and non-ignored untracked files, plus the capsule's artifacts/. Rejects = "no hash".
 */
export async function capsuleTreeHash(capsuleRoot: string): Promise<string> {
  const h = createHash('sha256');
  await hashRepos(h, capsuleRoot);
  // artifacts/: tracked + non-ignored untracked files (artifacts/release-*/ is capsule-gitignored: absent)
  const arts = await repoGit(capsuleRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', capsule.DirArtifacts);
  writeField(h, 'artifacts');
  for (const p of nulSplit(arts)) await writeBlob(h, capsuleRoot, p);
  return h.digest('hex');
}

/** Go: hashRepos — every task worktree's HEAD + tracked + non-ignored untracked content (the repos half). */
async function hashRepos(h: Hash, capsuleRoot: string): Promise<void> {
  const reposDir = join(capsuleRoot, capsule.DirRepos);
  for (const name of await taskRepoNames(reposDir)) {
    const dir = join(reposDir, name);
    const head = await repoGit(dir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
    const tree = await repoGit(dir, 'ls-tree', '-r', '-z', '--name-only', 'HEAD');
    const cached = await repoGit(dir, 'ls-files', '-z', '--cached');
    const others = await repoGit(dir, 'ls-files', '-z', '--others', '--exclude-standard');
    writeField(h, 'repo');
    writeField(h, name);
    writeField(h, 'head');
    writeField(h, gostd.trimSpace(head));
    for (const p of nulSplit(tree + cached + others)) await writeBlob(h, dir, p);
  }
}

/** Go: writeField — the string and a NUL terminator. */
function writeField(h: Hash, s: string): void {
  h.update(Buffer.from(s, 'utf8'));
  h.update(NUL);
}

const NUL = Buffer.from([0]);

/**
 * Go: writeBlob — one path's identity: its path field, then its blob length and bytes, a symlink's target, or the
 * "gone" marker when the working-tree path is not a regular file. Content streams; a link is never followed.
 */
async function writeBlob(h: Hash, root: string, rel: string): Promise<void> {
  writeField(h, 'path');
  writeField(h, rel);
  const full = join(root, rel);
  let fi: Awaited<ReturnType<typeof lstat>>;
  try {
    fi = await lstat(full);
  } catch {
    writeField(h, 'gone');
    return;
  }
  if (fi.isSymbolicLink()) {
    let target: Buffer;
    try {
      target = await readlink(full, { encoding: 'buffer' });
    } catch {
      writeField(h, 'gone');
      return;
    }
    writeField(h, 'link');
    writeField(h, String(target.length));
    h.update(target);
    h.update(NUL);
    return;
  }
  if (!fi.isFile()) {
    writeField(h, 'gone');
    return;
  }
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream(full);
    await new Promise<void>((resolve, reject) => {
      stream.once('open', () => resolve());
      stream.once('error', reject);
    });
  } catch {
    writeField(h, 'gone');
    return;
  }
  writeField(h, 'blob');
  writeField(h, String(fi.size));
  try {
    for await (const chunk of stream) h.update(chunk as Buffer);
  } catch {
    // Go's io.Copy error is ignored: the bytes read so far stay hashed
  }
  h.update(NUL);
}

/**
 * Go: nulSplit — a NUL-terminated git listing's sorted, deduplicated paths (the trailing empty element and any
 * blank entry dropped).
 */
export function nulSplit(s: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of s.split('\x00')) {
    if (p === '' || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out.sort(gostd.compareGo);
}
