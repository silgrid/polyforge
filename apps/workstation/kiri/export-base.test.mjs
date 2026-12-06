import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { readBase } from './start.mjs';

const imageId = `sha256:${'a'.repeat(64)}`;
const exporter = fileURLToPath(new URL('./export-base.mjs', import.meta.url));
const zstd = spawnSync('sh', ['-c', 'command -v zstd'], { encoding: 'utf8' }).stdout.trim();
const tar = spawnSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
const labels = { 'ai.silgrid.polyforge.base': '1', 'ai.silgrid.polyforge.base.level': '1' };

/**
 * A fake docker on PATH (inspect answers for `base:test`) and `saved`, the image's archive as BuildKit writes it
 * (manifest.json, index.json, blobs/; `config` and `manifests` change them).
 */
async function setup(t, { withZstd = true, config = `blobs/sha256/${imageId.slice(7)}`, manifests = 1 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-export-base-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const layout = join(root, 'layout');
  await mkdir(join(layout, 'blobs', 'sha256'), { recursive: true });
  await writeFile(join(layout, 'blobs', 'sha256', imageId.slice(7)), 'fixture image config\n'.repeat(1000));
  await writeFile(join(layout, 'manifest.json'), JSON.stringify([{ Config: config, RepoTags: null, Layers: [] }]));
  if (manifests !== null) {
    await writeFile(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2,
      manifests: Array.from({ length: manifests }, (_, i) => ({ digest: `sha256:${String(i).repeat(64)}` })) }));
  }
  const saved = join(root, 'saved.tar');
  // entries named as BuildKit names them (no ./ prefix)
  assert.equal(spawnSync(tar, ['-cf', saved, '-C', layout, 'manifest.json', ...(manifests === null ? [] : ['index.json']), 'blobs']).status, 0);
  await writeFile(join(bin, 'docker'), `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, 'calls.jsonl'))}, JSON.stringify(args) + '\\n');
if (args[1] === 'inspect' && args[3] === '{{.Id}} {{.Os}}/{{.Architecture}}' && args[4] === 'base:test') {
  console.log('${imageId} ' + (process.env.PF_FIXTURE_PLATFORM ?? 'linux/arm64'));
} else if (args[1] === 'inspect' && args[3] === '{{json .Config.Labels}}' && args[4] === '${imageId}') {
  console.log(process.env.PF_FIXTURE_LABELS ?? ${JSON.stringify(JSON.stringify(labels))});
} else process.exit(2);
`, { mode: 0o700 });
  if (withZstd) await symlink(zstd, join(bin, 'zstd'));
  await symlink(tar, join(bin, 'tar'));
  const run = (args, extra = {}) => {
    const result = spawnSync(process.execPath, [exporter, ...args], {
      env: { ...process.env, PATH: bin, ...extra }, encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(result.error);
    return result;
  };
  return { root, run, saved, calls: () => readFileSync(join(root, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) };
}

test('exports the inspected arm64 ID\'s saved archive as base.tar.zst with a base.json start.mjs accepts', { skip: !zstd && 'zstd is not installed' }, async t => {
  const f = await setup(t);
  const target = join(f.root, 'output');
  const result = f.run(['base:test', '0.3.0-dev.26', f.saved, target]);
  assert.equal(result.status, 0, result.stderr);
  const files = JSON.parse(result.stdout);
  assert.deepEqual(files, { manifest: join(target, 'base.json'), archive: join(target, 'base.tar.zst') });
  assert.deepEqual((await readdir(target)).sort(), ['base.json', 'base.tar.zst']);
  const archive = readFileSync(files.archive);
  const saved = readFileSync(f.saved);
  assert.deepEqual(zstdDecompressSync(archive), saved);
  const manifest = JSON.parse(readFileSync(files.manifest, 'utf8'));
  assert.deepEqual(manifest, { schema: 1, platform: 'linux/arm64', version: '0.3.0-dev.26', level: 1, imageId,
    sha256: createHash('sha256').update(archive).digest('hex'), size: archive.length, rawSize: saved.length });
  assert.deepEqual(await readBase(files.manifest), manifest);
  assert.equal((await stat(target)).mode & 0o777, 0o700);
  assert.equal((await stat(files.manifest)).mode & 0o777, 0o600);
  // Nothing is saved through the engine (its save may lack index.json); the saved archive stays where it was.
  assert.equal(f.calls().some(args => args.includes('save')), false);
  assert.deepEqual(readFileSync(f.saved), saved);
  // An existing output directory is never reused.
  const again = f.run(['base:test', '0.3.0-dev.26', f.saved, target]);
  assert.equal(again.status, 1);
  assert.deepEqual(readFileSync(files.archive), archive);
});

test('a seedless image\'s stage 0 label (ai.silgrid.polyforge.stage0) becomes base.json stage0', { skip: !zstd && 'zstd is not installed' }, async t => {
  const f = await setup(t);
  const target = join(f.root, 'output');
  const result = f.run(['base:test', '0.3.0-dev.27', f.saved, target], { PF_FIXTURE_LABELS: JSON.stringify({ ...labels, 'ai.silgrid.polyforge.base.level': '2', 'ai.silgrid.polyforge.stage0': '2' }) });
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(target, 'base.json'), 'utf8'));
  assert.deepEqual([manifest.level, manifest.stage0, manifest.version], [2, 2, '0.3.0-dev.27']);
  assert.deepEqual(await readBase(join(target, 'base.json')), manifest);
});

for (const [name, args, extra, message, archiveShape = {}, missing = false] of [
  ['a stage 0 label that is not a positive integer', ['base:test', '0.3.0-dev.27'],
    { PF_FIXTURE_LABELS: '{"ai.silgrid.polyforge.base":"1","ai.silgrid.polyforge.base.level":"2","ai.silgrid.polyforge.stage0":"x"}' }, /stage0/],
  ['an amd64 image', ['base:test', '0.3.0-dev.26'], { PF_FIXTURE_PLATFORM: 'linux/amd64' }, /linux\/arm64/],
  ['an image without the base label', ['base:test', '0.3.0-dev.26'], { PF_FIXTURE_LABELS: '{"ai.silgrid.polyforge.base.level":"1"}' }, /labels/],
  ['an image without labels', ['base:test', '0.3.0-dev.26'], { PF_FIXTURE_LABELS: 'null' }, /labels/],
  ['a level that is not a positive integer', ['base:test', '0.3.0-dev.26'],
    { PF_FIXTURE_LABELS: '{"ai.silgrid.polyforge.base":"1","ai.silgrid.polyforge.base.level":"01"}' }, /labels/],
  ['a version that is not one', ['base:test', 'latest'], {}, /Polyforge version/],
  ['a bad image reference', ['-base', '0.3.0-dev.26'], {}, /image reference/],
  ['a saved archive of another image', ['base:test', '0.3.0-dev.26'], {}, /not this image/, { config: `blobs/sha256/${'b'.repeat(64)}` }],
  ['a saved archive without index.json (an engine\'s save that leaves it out)', ['base:test', '0.3.0-dev.26'], {}, /index\.json/, { manifests: null }],
  ['a saved archive whose index.json names two images', ['base:test', '0.3.0-dev.26'], {}, /index\.json/, { manifests: 2 }],
  ['no saved archive', ['base:test', '0.3.0-dev.26'], {}, /Cannot read the saved archive/, {}, true],
]) {
  test(`exits 1 on ${name} and leaves no output`, async t => {
    const f = await setup(t, archiveShape);
    const target = join(f.root, 'output');
    const result = f.run([...args, missing ? join(f.root, 'missing.tar') : f.saved, target], extra);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal(existsSync(target), false);
  });
}

test('exits 1 without zstd and removes the partial output', async t => {
  const f = await setup(t, { withZstd: false });
  const target = join(f.root, 'output');
  const result = f.run(['base:test', '0.3.0-dev.26', f.saved, target]);
  assert.equal(result.status, 1);
  assert.equal(existsSync(target), false);
});

test('exits 2 on usage errors', async t => {
  const f = await setup(t);
  for (const args of [[], ['base:test'], ['base:test', '0.3.0-dev.26'], ['base:test', '0.3.0-dev.26', f.saved],
    ['base:test', '0.3.0-dev.26', f.saved, 'out', 'extra']]) {
    const result = f.run(args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^Usage: node export-base\.mjs IMAGE VERSION SAVED_ARCHIVE NEW_OUTPUT_DIRECTORY/);
  }
});
