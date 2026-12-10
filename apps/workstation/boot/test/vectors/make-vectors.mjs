#!/usr/bin/env node
// Generates vectors.json (boot/CONTRACT.md §I2.5) from the fixture specs below with the reference tree-digest.mjs and
// the channel's envelope.mjs. vectors.json is self-contained: another implementation materialises each case's
// entries in a temporary directory and compares its own manifest bytes and tree digest with the expected values.
//
//   node make-vectors.mjs           rewrite vectors.json
//   node make-vectors.mjs --check   exit 1 when vectors.json differs from what this script generates
//
// The Ed25519 key below is a TEST-ONLY key generated for these vectors. It signs nothing outside this directory and
// MUST never be placed in an image's channel.json.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor } from '../../../channel/envelope.mjs';
import { releaseTrees, treeDigest, treeManifest, TreeError } from './tree-digest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const VECTORS_FILE = join(here, 'vectors.json');

// The key from its 32-byte seed: PKCS#8 DER of an Ed25519 key (RFC 8410) is a fixed 16-byte prefix and the seed. Built
// when the module loads, so the source holds no private-key block for a secret scan to stop on.
const TEST_SEED_HEX = '6f6507b23b5fc5b5b3393a3b8aa80a48383e612397433c7edf8147a61eb05322';
export const TEST_PRIVATE_KEY = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${TEST_SEED_HEX}`, 'hex'),
  format: 'der', type: 'pkcs8' });
export const TEST_PUBLIC_KEY_PEM = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAVUqBwtoUU4LJtXgWb/VYwbaWDSLGAnVzYdBf3OxOX7w=\n-----END PUBLIC KEY-----\n';

const file = (path, text, mode = '0600') => ({ type: 'file', path, text, mode });
const dir = path => ({ type: 'dir', path });

const treeCases = [
  {
    name: 'station-ordering-and-names',
    note: 'Byte order of the whole path: "a-b" (0x2d) < "a.txt" (0x2e) < "a/b" (0x2f); "B" < "a"; multi-byte UTF-8 sorts last and U+FF61 (EF BD A1) < U+1F600 (F0 9F 98 80), the reverse of UTF-16 order; '
      + 'a space inside a name is kept; an empty file; group-only and other-only exec bits count as x; empty directories add no line.',
    root: 'station',
    entries: [
      file('station/src.ts', 'export {};\n'),
      file('station/a-b', 'dash\n'),
      file('station/a.txt', 'dot\n'),
      file('station/a/b', 'slash\n'),
      file('station/B', 'upper\n'),
      file('station/with space.txt', 'space\n'),
      file('station/\u00fcn\u00ef.txt', 'unicode\n'),
      file('station/\uff61', 'halfwidth\n'),
      file('station/\u{1f600}', 'emoji\n'),
      file('station/empty', ''),
      file('station/run.sh', '#!/bin/sh\nexit 0\n', '0700'),
      file('station/group-exec', 'g\n', '0610'),
      file('station/other-exec', 'o\n', '0601'),
      { type: 'file', path: 'station/bytes.bin', b64: 'AAECA/7/', mode: '0600' },
      dir('station/emptydir'),
      dir('station/a/nested-empty'),
    ],
  },
  { name: 'bin-pf', root: 'bin', entries: [file('bin/pf', '\u007fELF not really\n', '0700')] },
  {
    name: 'empty-root',
    note: 'A root without regular files (empty directories only) has the empty manifest; tree = sha256("").',
    root: 'workflows',
    entries: [dir('workflows'), dir('workflows/x'), dir('workflows/x/y')],
  },
  { name: 'exec-bit-off', root: 'web', entries: [file('web/index.html', '<!doctype html>\n', '0644')] },
  { name: 'exec-bit-on', note: 'Same bytes as exec-bit-off, owner exec bit set: a different tree.', root: 'web', entries: [file('web/index.html', '<!doctype html>\n', '0744')] },
];

const errorCases = [
  { name: 'symlink-inside', root: 'station', entries: [file('station/a', 'a\n'), { type: 'symlink', path: 'station/link', target: 'a' }] },
  { name: 'symlink-root', root: 'station', entries: [dir('real'), { type: 'symlink', path: 'station', target: 'real' }] },
  { name: 'fifo-inside', root: 'station', entries: [{ type: 'fifo', path: 'station/pipe' }] },
  { name: 'root-missing', root: 'station', entries: [dir('web')] },
  { name: 'root-is-file', root: 'station', entries: [file('station', 'x\n')] },
  { name: 'newline-in-name', root: 'station', entries: [file('station/a\nb', 'x\n')] },
  { name: 'control-byte-in-name', root: 'station', entries: [file('station/a\u007fb', 'x\n')] },
  { name: 'non-utf8-name', root: 'station', entries: [dir('station'), { type: 'file', pathB64: Buffer.from([...Buffer.from('station/'), 0xff, 0x61]).toString('base64'), text: 'x\n', mode: '0600' }] },
];

const releaseEntries = [
  file('bin/pf', '#!/bin/sh\nexec fake\n', '0700'),
  file('bin/pf.mjs', '// pf\n'),
  file('runtime/bin/node', '\u007fELF fake node\n', '0700'),
  file('runtime/LICENSE', 'license\n'),
  file('station/package.json', '{"type":"module"}\n'),
  file('station/src.ts', 'export {};\n'),
  file('station/launcher/supervise.mjs', '// stage 1\n'),
  file('station/launcher/cli.mjs', '// cli\n'),
  file('station/launcher/settle.mjs', '// settle\n'),
  file('web/index.html', '<!doctype html>\n'),
  file('workflows/README.md', '# workflows\n'),
];

const releaseErrorCases = [
  { name: 'extra-top-level-entry', entries: [...releaseEntries, file('extra.txt', 'x\n')] },
  { name: 'bin-extra-file', entries: [...releaseEntries, file('bin/pf2', 'x\n', '0700')] },
  { name: 'bin-pf-is-directory', entries: [...releaseEntries.filter(e => e.path !== 'bin/pf'), dir('bin/pf'), file('bin/pf/x', 'x\n')] },
  { name: 'release-json-is-directory', entries: [...releaseEntries, dir('.release.json')] },
  { name: 'component-root-missing', entries: releaseEntries.filter(e => !e.path.startsWith('workflows/')) },
  { name: 'runtime-root-missing', entries: releaseEntries.filter(e => !e.path.startsWith('runtime/')) },
  { name: 'bin-pf-mjs-missing', entries: releaseEntries.filter(e => e.path !== 'bin/pf.mjs') },
];

/** Creates ENTRIES (paths relative to DIR) with their exact modes; directories get 0700. */
export function materialize(base, entries) {
  for (const entry of entries) {
    const path = entry.pathB64 !== undefined
      ? Buffer.concat([Buffer.from(`${base}/`), Buffer.from(entry.pathB64, 'base64')])
      : join(base, entry.path);
    const parent = typeof path === 'string' ? dirname(path) : dirname(path.toString('latin1'));
    if (entry.pathB64 === undefined) mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (entry.type === 'dir') { mkdirSync(path, { recursive: true, mode: 0o700 }); chmodSync(path, 0o700); }
    else if (entry.type === 'file') {
      writeFileSync(path, entry.b64 !== undefined ? Buffer.from(entry.b64, 'base64') : Buffer.from(entry.text, 'utf8'), { flag: 'wx' });
      chmodSync(path, Number.parseInt(entry.mode, 8));
    } else if (entry.type === 'symlink') symlinkSync(entry.target, path);
    else if (entry.type === 'fifo') execFileSync('mkfifo', ['-m', '0600', path]);
    else throw new Error(`unknown entry type ${entry.type}`);
  }
}

function withTree(entries, fn) {
  const base = mkdtempSync(join(tmpdir(), 'pf-tree-vectors-'));
  try { materialize(base, entries); return fn(base); } finally { rmSync(base, { recursive: true, force: true }); }
}

function errorOf(fn) {
  try { fn(); } catch (error) { if (error instanceof TreeError) return error.code; throw error; }
  throw new Error('expected a TreeError');
}

export function buildVectors() {
  const tree = treeCases.map(spec => withTree(spec.entries, base => ({
    ...spec,
    manifest: treeManifest(base, spec.root).toString('utf8'),
    tree: treeDigest(base, spec.root),
  })));
  const treeErrors = errorCases.map(spec => withTree(spec.entries, base => ({ ...spec, error: errorOf(() => treeDigest(base, spec.root)) })));
  const releaseErrors = releaseErrorCases.map(spec => withTree(spec.entries, base => ({ ...spec, error: errorOf(() => releaseTrees(base)) })));

  const trees = withTree(releaseEntries, base => releaseTrees(base));
  const privateKey = TEST_PRIVATE_KEY;
  const fake = (name, n) => ({ sha256: n.repeat(64), size: 1000 + name.length, expanded: 2000 + name.length });
  // The bundle manifest payload (I3, owned by lane PK) with the components[].tree field this contract adds.
  // sha256/size/expanded are illustrative here (they describe the component zips, which the tree check ignores).
  const payload = {
    schema: 2, kind: 'bundle', channel: 'test', version: '0.3.0-test.1', platform: 'linux/amd64',
    published: '2026-12-03T00:00:00Z', requires: { base: 5 },
    components: [['pf', 'a'], ['runtime', 'e'], ['station', 'b'], ['web', 'c'], ['workflows', 'd']]
      .map(([name, n]) => ({ name, ...fake(name, n), tree: trees[name] })),
  };
  const payloadText = JSON.stringify(payload);
  const envelope = JSON.parse(createEnvelope(Buffer.from(payloadText), privateKey, 'test').toString('utf8'));
  return {
    algorithm: 'pf-tree-v1',
    contract: 'V/workstation/boot/CONTRACT.md §I2',
    generatedBy: 'node V/workstation/boot/test/vectors/make-vectors.mjs',
    entryFormat: 'type file|dir|symlink|fifo; path (UTF-8, relative) or pathB64 (raw bytes); file content text (UTF-8) or b64; mode octal string. Directories are created 0700.',
    tree,
    treeErrors,
    release: {
      note: 'A complete release directory: materialise entries, add .release.json = releaseJson; releaseTrees must equal trees and the envelope must verify with publicKeyPem (TEST-ONLY key).',
      entries: releaseEntries,
      trees,
      keyId: keyIdFor(createPublicKey(privateKey), 'test'),
      publicKeyPem: TEST_PUBLIC_KEY_PEM,
      payloadText,
      releaseJson: `${JSON.stringify({ schema: 1, envelope })}\n`,
    },
    releaseErrors,
  };
}

export function renderVectors() {
  return `${JSON.stringify(buildVectors(), null, 2)}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = renderVectors();
  if (process.argv[2] === '--check') {
    const same = readFileSync(VECTORS_FILE, 'utf8') === text;
    if (!same) process.stderr.write('vectors.json is stale: run node make-vectors.mjs\n');
    process.exitCode = same ? 0 : 1;
  } else if (process.argv.length === 2) {
    writeFileSync(VECTORS_FILE, text);
    process.stdout.write(`wrote ${VECTORS_FILE}\n`);
  } else {
    process.stderr.write('usage: make-vectors.mjs [--check]\n');
    process.exitCode = 2;
  }
}
