import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const imageId = `sha256:${'a'.repeat(64)}`;
const archive = 'fixture docker archive';
const exporter = fileURLToPath(new URL('./export-seed.mjs', import.meta.url));

test('exports only a pinned ARM64 ID and writes a manifest for the saved bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-export-seed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'docker'), `#!${process.execPath}
const { writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (args[1] === 'inspect') {
  assert.deepEqual(args, ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', 'seed:test']);
  console.log('${imageId} ' + (process.env.PF_FIXTURE_PLATFORM ?? 'linux/arm64'));
} else {
  assert.equal(args.length, 5);
  assert.deepEqual(args.slice(0, 3), ['image', 'save', '--output']);
  assert.equal(args[4], '${imageId}');
  if (process.env.PF_FIXTURE_SAVE_FAILURE) process.exit(1);
  writeFileSync(args[3], '${archive}');
}
`, { mode: 0o700 });
  function run(target, extra = {}) {
    const result = spawnSync(process.execPath, [exporter, 'seed:test', target], {
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, ...extra }, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    return result;
  }
  const target = join(root, 'output');
  const saved = run(target);
  assert.equal(saved.status, 0, saved.stderr);
  const files = JSON.parse(saved.stdout);
  assert.equal(await readFile(files.archive, 'utf8'), archive);
  assert.deepEqual(JSON.parse(await readFile(files.manifest, 'utf8')), {
    sha256: createHash('sha256').update(archive).digest('hex'), imageId, platform: 'linux/arm64',
  });
  assert.equal(run(target).status, 1);
  assert.equal(await readFile(files.archive, 'utf8'), archive);
  assert.equal(run(join(root, 'amd64'), { PF_FIXTURE_PLATFORM: 'linux/amd64' }).status, 1);
  const failed = join(root, 'failed');
  assert.equal(run(failed, { PF_FIXTURE_SAVE_FAILURE: '1' }).status, 1);
  await assert.rejects(stat(failed), { code: 'ENOENT' });
});
