// Stage 1's own implementation of the release tree digest pf-tree-v1 (boot/CONTRACT.md §I2.3). Asynchronous, so the
// ALIVE heartbeat keeps going while a downloaded release is hashed. test/tree.test.mjs checks it against every case of
// boot/test/vectors/vectors.json, as CONTRACT §I2.5 requires of each implementation.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Failure } from './common.mjs';

/** Component name → release root directory (frozen, CONTRACT §I2.1). */
export const COMPONENT_ROOTS = Object.freeze({ pf: 'bin', runtime: 'runtime', station: 'station', web: 'web', workflows: 'workflows' });
export const LAUNCHER_ENTRIES = Object.freeze(['supervise.mjs', 'cli.mjs', 'settle.mjs']);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const invalid = () => new Failure('release-layout-invalid');

function checkName(name) {
  let text;
  try { text = utf8.decode(name); } catch { throw invalid(); }
  if (text === '' || text === '.' || text === '..' || name.some(byte => byte < 0x20 || byte === 0x7f)) throw invalid();
}

async function collect(dir, root) {
  const files = [];
  async function walk(absolute, relative) {
    for (const name of await readdir(absolute, { encoding: 'buffer' })) {
      checkName(name);
      const path = Buffer.concat([relative, Buffer.from('/'), name]);
      const child = join(absolute, name.toString());
      const info = await lstat(child);
      if (info.isDirectory()) await walk(child, path);
      else if (info.isFile()) files.push({ path, file: child, exec: (info.mode & 0o111) !== 0 });
      else throw invalid();
    }
  }
  let info;
  try { info = await lstat(join(dir, root)); } catch { throw invalid(); }
  if (!info.isDirectory()) throw invalid();
  await walk(join(dir, root), Buffer.from(root));
  return files.sort((a, b) => Buffer.compare(a.path, b.path));
}

async function fileDigest(file) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { digest: hash.digest('hex'), size };
}

/** The manifest bytes of DIR/ROOT: `<sha256> <x|-> <size> <path>\n` per regular file, by path bytes. */
export async function treeManifest(dir, root) {
  const lines = [];
  for (const { path, file, exec } of await collect(dir, root)) {
    const { digest, size } = await fileDigest(file);
    lines.push(Buffer.from(`${digest} ${exec ? 'x' : '-'} ${size} `), path, Buffer.from('\n'));
  }
  return Buffer.concat(lines);
}

export async function treeDigest(dir, root) {
  return createHash('sha256').update(await treeManifest(dir, root)).digest('hex');
}

/**
 * The five trees of a release directory after the layout rules of §I2.1 and §I1.7 step 7: the top level holds exactly
 * bin/ runtime/ station/ web/ workflows/ (and .release.json when `withRelease`), bin/ exactly the regular files pf and
 * pf.mjs, runtime/bin/node is an executable regular file and the stage 1 entries exist. Throws
 * Failure('release-layout-invalid').
 */
export async function releaseTrees(dir, { withRelease = false } = {}) {
  const expected = [...Object.values(COMPONENT_ROOTS), ...(withRelease ? ['.release.json'] : [])].sort();
  if ((await readdir(dir)).sort().join('\n') !== expected.join('\n')) throw invalid();
  if (withRelease && !(await lstat(join(dir, '.release.json'))).isFile()) throw invalid();
  const trees = {};
  for (const [component, root] of Object.entries(COMPONENT_ROOTS)) trees[component] = await treeDigest(dir, root);
  const bin = (await readdir(join(dir, 'bin'))).sort();
  if (bin.join() !== 'pf,pf.mjs') throw invalid();
  for (const name of bin) if (!(await lstat(join(dir, 'bin', name))).isFile()) throw invalid();
  let node;
  try { node = await lstat(join(dir, 'runtime/bin/node')); } catch { throw invalid(); }
  if (!node.isFile() || !(node.mode & 0o100)) throw invalid();
  for (const name of LAUNCHER_ENTRIES) {
    let info;
    try { info = await lstat(join(dir, 'station/launcher', name)); } catch { throw invalid(); }
    if (!info.isFile()) throw invalid();
  }
  return trees;
}
