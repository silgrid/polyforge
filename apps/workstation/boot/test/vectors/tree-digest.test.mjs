// node --test workstation/boot/test/vectors/
// Checks the reference tree digest (tree-digest.mjs) against vectors.json, recomputes every expected manifest without
// touching the file system (a second, independent implementation of CONTRACT.md §I2.3), cross-checks with coreutils
// sha256sum, and verifies the release vector's envelope with the channel's envelope.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyEnvelope } from '../../../channel/envelope.mjs';
import { materialize, renderVectors, VECTORS_FILE } from './make-vectors.mjs';
import { COMPONENT_ROOTS, releaseTrees, treeDigest, treeManifest, TreeError } from './tree-digest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'tree-digest.mjs');
const vectors = JSON.parse(readFileSync(VECTORS_FILE, 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function withTree(entries, fn) {
  const base = mkdtempSync(join(tmpdir(), 'pf-tree-test-'));
  try { materialize(base, entries); return fn(base); } finally { rmSync(base, { recursive: true, force: true }); }
}

/** CONTRACT.md §I2.3 straight from the entry list: no directory walk, no lstat. */
function expectedManifest(entries, root) {
  const lines = entries
    .filter(entry => entry.type === 'file' && entry.path.startsWith(`${root}/`))
    .map(entry => {
      const content = entry.b64 !== undefined ? Buffer.from(entry.b64, 'base64') : Buffer.from(entry.text, 'utf8');
      const path = Buffer.from(entry.path, 'utf8');
      const exec = Number.parseInt(entry.mode, 8) & 0o111 ? 'x' : '-';
      return { path, line: Buffer.concat([Buffer.from(`${sha256(content)} ${exec} ${content.length} `), path, Buffer.from('\n')]) };
    })
    .sort((a, b) => Buffer.compare(a.path, b.path));
  return Buffer.concat(lines.map(item => item.line));
}

test('vectors.json is exactly what make-vectors.mjs generates (no drift)', () => {
  assert.equal(readFileSync(VECTORS_FILE, 'utf8'), renderVectors());
});

for (const vector of vectors.tree) {
  test(`tree vector ${vector.name}`, () => {
    const independent = expectedManifest(vector.entries, vector.root);
    assert.equal(independent.toString('utf8'), vector.manifest, 'independent manifest = expected');
    assert.equal(sha256(independent), vector.tree, 'tree = sha256(manifest)');
    withTree(vector.entries, base => {
      assert.equal(treeManifest(base, vector.root).toString('utf8'), vector.manifest);
      assert.equal(treeDigest(base, vector.root), vector.tree);
      // coreutils cross-check of the per-file digests and of the final digest
      const manifestFile = join(base, '..', `${base.split('/').pop()}.manifest`);
      writeFileSync(manifestFile, vector.manifest);
      try {
        assert.equal(execFileSync('sha256sum', [manifestFile], { encoding: 'utf8' }).split(' ')[0], vector.tree);
      } finally { rmSync(manifestFile, { force: true }); }
      for (const line of vector.manifest.split('\n').filter(Boolean)) {
        const [digest, , , ...rest] = line.split(' ');
        assert.equal(execFileSync('sha256sum', ['--', join(base, rest.join(' '))], { encoding: 'utf8' }).slice(0, 64), digest);
      }
    });
  });
}

test('the empty manifest has the sha256 of the empty string', () => {
  assert.equal(vectors.tree.find(v => v.name === 'empty-root').tree, sha256(Buffer.alloc(0)));
});

test('the exec bit alone changes the tree', () => {
  const off = vectors.tree.find(v => v.name === 'exec-bit-off');
  const on = vectors.tree.find(v => v.name === 'exec-bit-on');
  assert.notEqual(off.tree, on.tree);
  assert.match(on.manifest, / x 16 web\/index\.html\n$/);
});

for (const vector of vectors.treeErrors) {
  test(`tree error vector ${vector.name} → ${vector.error}`, () => {
    withTree(vector.entries, base => {
      assert.throws(() => treeDigest(base, vector.root), error => error instanceof TreeError && error.code === vector.error);
    });
  });
}

for (const vector of vectors.releaseErrors) {
  test(`release error vector ${vector.name} → ${vector.error}`, () => {
    withTree(vector.entries, base => {
      assert.throws(() => releaseTrees(base), error => error instanceof TreeError && error.code === vector.error);
    });
  });
}

test('release vector: trees, .release.json envelope and payload trees agree', () => {
  const { release } = vectors;
  withTree(release.entries, base => {
    writeFileSync(join(base, '.release.json'), release.releaseJson);
    const trees = releaseTrees(base);
    assert.deepEqual(trees, release.trees);
    for (const [component, root] of Object.entries(COMPONENT_ROOTS)) {
      assert.equal(sha256(expectedManifest(release.entries, root)), trees[component]);
    }
    const file = JSON.parse(readFileSync(join(base, '.release.json'), 'utf8'));
    assert.deepEqual(Object.keys(file).sort(), ['envelope', 'schema']);
    assert.equal(file.schema, 1);
    const { keyId, payloadBytes, payload } = verifyEnvelope(Buffer.from(JSON.stringify(file.envelope)), release.publicKeyPem,
      { keyId: release.keyId, kind: 'bundle' });
    assert.equal(keyId, release.keyId);
    assert.equal(payloadBytes.toString('utf8'), release.payloadText);
    assert.deepEqual(Object.fromEntries(payload.components.map(c => [c.name, c.tree])), release.trees);
    assert.deepEqual(payload.components.map(c => c.name), ['pf', 'runtime', 'station', 'web', 'workflows']);
    // a one-byte change in any file of a component changes exactly that component's tree
    writeFileSync(join(base, 'web', 'index.html'), '<!doctype html>!\n');
    const changed = releaseTrees(base);
    assert.notEqual(changed.web, release.trees.web);
    assert.deepEqual({ ...changed, web: release.trees.web }, release.trees);
  });
});

test('CLI: trees JSON, manifest, invalid tree exit 1, usage exit 2', () => {
  const { release } = vectors;
  withTree(release.entries, base => {
    const ok = spawnSync(process.execPath, [script, base], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), release.trees);
    const manifest = spawnSync(process.execPath, [script, '--manifest', base, 'bin'], { encoding: 'utf8' });
    assert.equal(manifest.status, 0);
    assert.equal(sha256(Buffer.from(manifest.stdout)), release.trees.pf);
    writeFileSync(join(base, 'stray'), 'x');
    const bad = spawnSync(process.execPath, [script, base], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^release-layout-invalid/m);
  });
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [script, '--manifest', '/tmp', 'etc'], { encoding: 'utf8' }).status, 2);
});
