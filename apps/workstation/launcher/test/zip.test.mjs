// carries: apps/workstation/launcher/zip.mjs
// Stage 1's ZIP extractor against the vectors stage 0 also passes (boot/test/vectors/zip-vectors.json), and the header
// checks of its own. It needs no python3, unzip or network: the in-image runner runs it on the bare base image.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ZIP_VECTORS_FILE } from '../../boot/test/vectors/make-zip-vectors.mjs';
import { zipBytes } from '../../boot/test/zip-writer.mjs';
import { extractZip } from '../zip.mjs';

const vectors = JSON.parse(await readFile(ZIP_VECTORS_FILE, 'utf8'));

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-zip-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function extract(t, bytes, root, limit = vectors.limit) {
  const dir = await scratch(t);
  await writeFile(join(dir, 'c.zip'), bytes);
  await extractZip(join(dir, 'c.zip'), join(dir, 'tree'), root, limit);
  return join(dir, 'tree');
}

for (const vector of vectors.cases) {
  test(`vector: ${vector.ok ? 'accepts' : 'refuses'} ${vector.name}`, async t => {
    const bytes = Buffer.from(vector.zip, 'base64');
    if (!vector.ok) {
      await assert.rejects(extract(t, bytes, vector.root, vector.limit));
      return;
    }
    const tree = await extract(t, bytes, vector.root, vector.limit);
    for (const { path, mode, text } of vector.files) {
      assert.equal(await readFile(join(tree, path), 'utf8'), text, path);
      assert.equal((await stat(join(tree, path))).mode & 0o777, mode, path);
    }
    const written = (await readdir(tree, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).length;
    assert.equal(written, vector.files.length);
  });
}

test('refuses a local header that names another member than the central directory', async t => {
  await assert.rejects(extract(t, zipBytes([{ name: 'station/a', data: 'x', localName: 'station/b' }]), 'station'));
});

test('refuses bytes after the end record and an archive cut short', async t => {
  const good = zipBytes([{ name: 'station/a', data: 'hello' }]);
  await extract(t, good, 'station');
  await assert.rejects(extract(t, Buffer.concat([good, Buffer.from('trailing')]), 'station'));
  await assert.rejects(extract(t, good.subarray(0, good.length - 5), 'station'));
  await assert.rejects(extract(t, good.subarray(10), 'station'));
});

test('refuses a member whose local header lies inside another member\'s data', async t => {
  // B's local header and data are A's stored data; the central directory lists both.
  const b = zipBytes([{ name: 'station/b', data: 'y', method: 'store' }]);
  const bEnd = b.length - 22;
  const bLocal = b.subarray(0, b.readUInt32LE(bEnd + 16));
  const bEntry = Buffer.from(b.subarray(b.readUInt32LE(bEnd + 16), bEnd));
  const a = zipBytes([{ name: 'station/a', data: bLocal, method: 'store' }]);
  const aEnd = a.length - 22;
  const aDirectory = a.readUInt32LE(aEnd + 16);
  bEntry.writeUInt32LE(30 + 'station/a'.length, 42);
  const record = Buffer.from(a.subarray(aEnd));
  record.writeUInt16LE(2, 8);
  record.writeUInt16LE(2, 10);
  record.writeUInt32LE(aEnd - aDirectory + bEntry.length, 12);
  const nested = Buffer.concat([a.subarray(0, aEnd), bEntry, record]);
  await assert.rejects(extract(t, nested, 'station'), /overlapping/);
});
