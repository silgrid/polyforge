#!/usr/bin/env node
// Reference implementation of the release tree digest "pf-tree-v1" (boot/CONTRACT.md §I2.3). It is the
// specification in code: stage 0 (internal/bootloader/tree.go), package.mjs and stage 1 each carry their own implementation and
// MUST produce the same bytes as this file for every case in vectors.json. Keep it dependency-free and obvious.
//
// CLI (exit 0 = ok, 1 = invalid tree, 2 = usage):
//   node tree-digest.mjs RELEASE_DIR                 one JSON line {"pf":"<64hex>","runtime":…,"station":…,"web":…,"workflows":…}
//   node tree-digest.mjs --manifest RELEASE_DIR ROOT the manifest bytes of ROOT (bin|runtime|station|web|workflows)
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Component name → root directory of the release (CONTRACT.md §I2.1). */
export const COMPONENT_ROOTS = Object.freeze({ pf: 'bin', runtime: 'runtime', station: 'station', web: 'web', workflows: 'workflows' });
export const RELEASE_FILE = '.release.json';

export class TreeError extends Error {
  constructor(code, detail) {
    super(`${code}${detail ? `: ${detail}` : ''}`);
    this.code = code;
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** A directory entry name (raw bytes) is acceptable: valid UTF-8, not "."/"..", no byte 0x00–0x1F or 0x7F. */
function checkName(name, where) {
  let text;
  try { text = utf8.decode(name); } catch { throw new TreeError('release-layout-invalid', `${where}: name is not UTF-8`); }
  if (text === '' || text === '.' || text === '..' || name.some(byte => byte < 0x20 || byte === 0x7f)) {
    throw new TreeError('release-layout-invalid', `${where}: invalid name ${JSON.stringify(text)}`);
  }
}

/** Every regular file below RELEASE_DIR/ROOT as {path: Buffer, file: string}; throws on anything else. */
function collect(releaseDir, root) {
  const out = [];
  const walk = (absolute, relative) => {
    for (const name of readdirSync(absolute, { encoding: 'buffer' })) {
      const path = Buffer.concat([relative, Buffer.from('/'), name]);
      checkName(name, path.toString());
      const child = join(absolute, name.toString());   // valid UTF-8 checked above, so the round trip is exact
      const info = lstatSync(child);
      if (info.isDirectory()) walk(child, path);
      else if (info.isFile()) out.push({ path, file: child, mode: info.mode, size: info.size });
      else throw new TreeError('release-layout-invalid', `${path}: not a regular file or directory`);
    }
  };
  const top = join(releaseDir, root);
  let info;
  try { info = lstatSync(top); } catch { throw new TreeError('release-layout-invalid', `${root}: missing`); }
  if (!info.isDirectory()) throw new TreeError('release-layout-invalid', `${root}: not a directory`);
  walk(top, Buffer.from(root));
  return out;
}

/** The manifest of ROOT: one line per regular file, sorted by path bytes. */
export function treeManifest(releaseDir, root) {
  const files = collect(releaseDir, root).sort((a, b) => Buffer.compare(a.path, b.path));
  return Buffer.concat(files.map(({ path, file, mode }) => {
    const content = readFileSync(file);
    const digest = createHash('sha256').update(content).digest('hex');
    return Buffer.concat([Buffer.from(`${digest} ${mode & 0o111 ? 'x' : '-'} ${content.length} `), path, Buffer.from('\n')]);
  }));
}

/** tree = lowercase hex sha256 of the manifest. */
export function treeDigest(releaseDir, root) {
  return createHash('sha256').update(treeManifest(releaseDir, root)).digest('hex');
}

/**
 * The five component trees of a release directory, after the layout checks of CONTRACT.md §I2.1: the top level holds
 * exactly bin/ runtime/ station/ web/ workflows/ and (optionally, for this function) .release.json; bin/ holds exactly
 * the regular files pf and pf.mjs.
 */
export function releaseTrees(releaseDir) {
  const allowed = new Set([...Object.values(COMPONENT_ROOTS), RELEASE_FILE]);
  const names = readdirSync(releaseDir);
  for (const name of names) if (!allowed.has(name)) throw new TreeError('release-layout-invalid', `unexpected top-level entry ${JSON.stringify(name)}`);
  if (names.includes(RELEASE_FILE) && !lstatSync(join(releaseDir, RELEASE_FILE)).isFile()) {
    throw new TreeError('release-layout-invalid', `${RELEASE_FILE}: not a regular file`);
  }
  const trees = {};
  for (const [component, root] of Object.entries(COMPONENT_ROOTS)) trees[component] = treeDigest(releaseDir, root);
  const bin = readdirSync(join(releaseDir, 'bin')).sort();
  if (bin.join() !== 'pf,pf.mjs' || bin.some(name => !lstatSync(join(releaseDir, 'bin', name)).isFile())) {
    throw new TreeError('release-layout-invalid', 'bin/ must hold exactly the regular files pf and pf.mjs');
  }
  return trees;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 1 && !args[0].startsWith('--')) {
      process.stdout.write(`${JSON.stringify(releaseTrees(args[0]))}\n`);
    } else if (args.length === 3 && args[0] === '--manifest' && Object.values(COMPONENT_ROOTS).includes(args[2])) {
      process.stdout.write(treeManifest(args[1], args[2]));
    } else {
      process.stderr.write('usage: tree-digest.mjs RELEASE_DIR | --manifest RELEASE_DIR bin|runtime|station|web|workflows\n');
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof TreeError ? error.message : `tree-digest-internal: ${error.message}`}\n`);
    process.exitCode = 1;
  }
}
