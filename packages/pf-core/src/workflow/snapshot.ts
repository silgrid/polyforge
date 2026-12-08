// snapshot.ts — the capsule's snapshot of a lane (port of
// internal/common/workflow/snapshot.go, polyforge#286 dev.29 B1): the
// source a claim records and the content hash of the snapshot's files.

import { createHash } from 'node:crypto';
import { join } from '../gostd/filepath.ts';
import { readFile } from '../gostd/fs.ts';
import { sortedGo } from '../gostd/text.ts';

/** SourceInstalled: the snapshot source of a lane of the host's installed lanes (its workflows dir). */
export const SourceInstalled = 'installed';

/**
 * ContentHash: the sha256 of a snapshot's content — its files'
 * root-relative slash paths, sorted, each followed by its bytes, every
 * field length-prefixed (`<len>:<rel>\0<len>:` then the bytes). Throws the
 * GoPathError of an unreadable file.
 */
export function contentHash(root: string, rels: string[]): string {
  const h = createHash('sha256');
  const enc = new TextEncoder();
  for (const rel of sortedGo(rels)) {
    const raw = readFile(join(root, rel));
    const relBytes = enc.encode(rel);
    h.update(enc.encode(`${relBytes.length}:`));
    h.update(relBytes);
    h.update(enc.encode(`\0${raw.length}:`));
    h.update(raw);
  }
  return 'sha256:' + h.digest('hex');
}
