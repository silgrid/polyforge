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
const saved = Buffer.from('fixture docker save archive\n'.repeat(1000));
const exporter = fileURLToPath(new URL('./export-base.mjs', import.meta.url));
const zstd = spawnSync('sh', ['-c', 'command -v zstd'], { encoding: 'utf8' }).stdout.trim();
const labels = { 'ai.silgrid.polyforge.base': '1', 'ai.silgrid.polyforge.base.level': '1' };

/** A fake docker on PATH: inspect answers for `base:test`, save writes `saved`. */
async function setup(t, { withZstd = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-export-base-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'docker'), `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, 'calls.jsonl'))}, JSON.stringify(args) + '\\n');
if (args[1] === 'inspect' && args[3] === '{{.Id}} {{.Os}}/{{.Architecture}}' && args[4] === 'base:test') {
  console.log('${imageId} ' + (process.env.PF_FIXTURE_PLATFORM ?? 'linux/arm64'));
} else if (args[1] === 'inspect' && args[3] === '{{json .Config.Labels}}' && args[4] === '${imageId}') {
  console.log(process.env.PF_FIXTURE_LABELS ?? ${JSON.stringify(JSON.stringify(labels))});
} else if (args[1] === 'save' && args.length === 5 && args[2] === '--output' && args[4] === '${imageId}') {
  if (process.env.PF_FIXTURE_SAVE_FAILURE) process.exit(1);
  writeFileSync(args[3], ${JSON.stringify(saved.toString())});
} else process.exit(2);
`, { mode: 0o700 });
  if (withZstd) await symlink(zstd, join(bin, 'zstd'));
  const run = (args, extra = {}) => {
    const result = spawnSync(process.execPath, [exporter, ...args], {
      env: { ...process.env, PATH: bin, ...extra }, encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(result.error);
    return result;
  };
  return { root, run, calls: () => readFileSync(join(root, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) };
}

test('exports the inspected arm64 ID as base.tar.zst with a base.json start.mjs accepts', { skip: !zstd && 'zstd is not installed' }, async t => {
  const f = await setup(t);
  const target = join(f.root, 'output');
  const result = f.run(['base:test', '0.3.0-dev.26', target]);
  assert.equal(result.status, 0, result.stderr);
  const files = JSON.parse(result.stdout);
  assert.deepEqual(files, { manifest: join(target, 'base.json'), archive: join(target, 'base.tar.zst') });
  assert.deepEqual((await readdir(target)).sort(), ['base.json', 'base.tar.zst']);
  const archive = readFileSync(files.archive);
  assert.deepEqual(zstdDecompressSync(archive), saved);
  const manifest = JSON.parse(readFileSync(files.manifest, 'utf8'));
  assert.deepEqual(manifest, { schema: 1, platform: 'linux/arm64', version: '0.3.0-dev.26', level: 1, imageId,
    sha256: createHash('sha256').update(archive).digest('hex'), size: archive.length, rawSize: saved.length });
  assert.deepEqual(await readBase(files.manifest), manifest);
  assert.equal((await stat(target)).mode & 0o777, 0o700);
  assert.equal((await stat(files.manifest)).mode & 0o777, 0o600);
  // The save is by the inspected ID, never by the tag.
  assert.deepEqual(f.calls().find(args => args[1] === 'save').slice(-1), [imageId]);
  // An existing output directory is never reused.
  const again = f.run(['base:test', '0.3.0-dev.26', target]);
  assert.equal(again.status, 1);
  assert.deepEqual(readFileSync(files.archive), archive);
});

test('a seedless image\'s stage 0 label (ai.silgrid.polyforge.stage0) becomes base.json stage0', { skip: !zstd && 'zstd is not installed' }, async t => {
  const f = await setup(t);
  const target = join(f.root, 'output');
  const result = f.run(['base:test', '0.3.0-dev.27', target], { PF_FIXTURE_LABELS: JSON.stringify({ ...labels, 'ai.silgrid.polyforge.base.level': '2', 'ai.silgrid.polyforge.stage0': '2' }) });
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(target, 'base.json'), 'utf8'));
  assert.deepEqual([manifest.level, manifest.stage0, manifest.version], [2, 2, '0.3.0-dev.27']);
  assert.deepEqual(await readBase(join(target, 'base.json')), manifest);
});

for (const [name, args, extra, message] of [
  ['a stage 0 label that is not a positive integer', ['base:test', '0.3.0-dev.27'],
    { PF_FIXTURE_LABELS: '{"ai.silgrid.polyforge.base":"1","ai.silgrid.polyforge.base.level":"2","ai.silgrid.polyforge.stage0":"x"}' }, /stage0/],
  ['an amd64 image', ['base:test', '0.3.0-dev.26'], { PF_FIXTURE_PLATFORM: 'linux/amd64' }, /linux\/arm64/],
  ['an image without the base label', ['base:test', '0.3.0-dev.26'], { PF_FIXTURE_LABELS: '{"ai.silgrid.polyforge.base.level":"1"}' }, /labels/],
  ['an image without labels', ['base:test', '0.3.0-dev.26'], { PF_FIXTURE_LABELS: 'null' }, /labels/],
  ['a level that is not a positive integer', ['base:test', '0.3.0-dev.26'],
    { PF_FIXTURE_LABELS: '{"ai.silgrid.polyforge.base":"1","ai.silgrid.polyforge.base.level":"01"}' }, /labels/],
  ['a version that is not one', ['base:test', 'latest'], {}, /Polyforge version/],
  ['a bad image reference', ['-base', '0.3.0-dev.26'], {}, /image reference/],
  ['a failed save', ['base:test', '0.3.0-dev.26'], { PF_FIXTURE_SAVE_FAILURE: '1' }, /./],
]) {
  test(`exits 1 on ${name} and leaves no output`, async t => {
    const f = await setup(t);
    const target = join(f.root, 'output');
    const result = f.run([...args, target], extra);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal(existsSync(target), false);
  });
}

test('exits 1 without zstd and removes the partial output', async t => {
  const f = await setup(t, { withZstd: false });
  const target = join(f.root, 'output');
  const result = f.run(['base:test', '0.3.0-dev.26', target]);
  assert.equal(result.status, 1);
  assert.equal(existsSync(target), false);
});

test('exits 2 on usage errors', async t => {
  const f = await setup(t);
  for (const args of [[], ['base:test'], ['base:test', '0.3.0-dev.26'], ['base:test', '0.3.0-dev.26', 'out', 'extra']]) {
    const result = f.run(args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^Usage: node export-base\.mjs IMAGE VERSION NEW_OUTPUT_DIRECTORY/);
  }
});
