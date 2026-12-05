// digest.ts — Go: internal/polyforge/runtime/picompat.go piEmbeddedResourceDigest (polyforge#286 dev.29 HX2).
//
// The digest of an extension set's file tree, the self-check cache key's resource dimension: every file under the
// root by its slash-separated relative path, sorted bytewise, each folded in as `<path>\0<length>\0<bytes>`; SHA-256,
// lowercase hex. The tree itself is the authority — a hand-written file list would silently stop covering a new or
// renamed file. Equal to Go's value for the same tree.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The SHA-256 hex digest of root's file tree; rejects when the tree cannot be read. */
export async function extensionTreeDigest(root: string): Promise<string> {
  const files: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(rel ? join(root, rel) : root, { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  };
  await walk('');
  files.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const digest = createHash('sha256');
  for (const path of files) {
    const raw = await readFile(join(root, path));
    digest.update(`${path}\0${raw.length}\0`, 'utf8');
    digest.update(raw);
  }
  return digest.digest('hex');
}
