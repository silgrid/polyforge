// carries: apps/workstation/kiri/base/native-smoke.mjs
// base/native-smoke.mjs on this machine with nothing on PATH (the base image has no git or ssh). A module of the other
// architecture needs that machine's image; here any .node that does not load stands in for it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'base/native-smoke.mjs');
const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const other = arch === 'amd64' ? 'arm64' : 'amd64';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'native-smoke-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'bin'));
  await mkdir(join(dir, 'bundle'));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: join(dir, 'bin') } });
  return { bundle: join(dir, 'bundle'), run };
}

test('a Bundle without native modules on this architecture passes: node -e checked, nothing needed on PATH', { skip: !arch && `no Docker name for ${process.arch}` }, async t => {
  const { bundle, run } = await fixture(t);
  const r = run(arch, bundle);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /git|ssh/);
  assert.match(r.stdout, new RegExp(`^ok {3}node -e: process.arch ${process.arch}, want ${process.arch}$`, 'm'));
  assert.match(r.stdout, /^native: 0 native modules, 0 of 1 checks failed$/m);
});

test('a .node anywhere under the Bundle that does not load fails the run and is named; a link is not followed', { skip: !arch && `no Docker name for ${process.arch}` }, async t => {
  const { bundle, run } = await fixture(t);
  await mkdir(join(bundle, 'station/lib'), { recursive: true });
  await writeFile(join(bundle, 'station/lib/broken.node'), 'not a shared object\n');
  await symlink('station/lib/broken.node', join(bundle, 'link.node'));
  const r = run(arch, bundle);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^FAIL require station\/lib\/broken\.node: /m);
  assert.doesNotMatch(r.stdout, /link\.node/);
  assert.match(r.stdout, /^native: 1 native modules, 1 of 2 checks failed$/m);
});

test('node -e of another architecture than the image says fails', { skip: !arch && `no Docker name for ${process.arch}` }, async t => {
  const { bundle, run } = await fixture(t);
  const r = run(other, bundle);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^FAIL node -e: process.arch ${process.arch}, want ${other === 'amd64' ? 'x64' : 'arm64'}$`, 'm'));
  assert.match(r.stdout, /^native: 0 native modules, 1 of 1 checks failed$/m);
});

test('usage errors exit 2', async t => {
  const { bundle, run } = await fixture(t);
  for (const args of [[], ['amd64'], ['x64', bundle], ['arm64', bundle, 'extra']]) {
    assert.equal(run(...args).status, 2, args.join(' '));
  }
});
