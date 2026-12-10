// carries: apps/workstation/kiri/base/native-smoke.mjs
// base/native-smoke.mjs on this machine with fake git and ssh. A module of the other architecture needs that machine's
// image; here any .node that does not load stands in for it.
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

async function fixture(t, { git = 'echo "git version 2.43.0"', ssh = 'echo "OpenSSH_9.6p1, OpenSSL 3.0.13" >&2' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'native-smoke-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'bin'));
  await mkdir(join(dir, 'bundle'));
  for (const [name, body] of [['git', git], ['ssh', ssh]]) {
    if (body !== null) await writeFile(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: join(dir, 'bin') } });
  return { bundle: join(dir, 'bundle'), run };
}

test('a Bundle without native modules on this architecture passes: git, ssh and node -e checked', { skip: !arch && `no Docker name for ${process.arch}` }, async t => {
  const { bundle, run } = await fixture(t);
  const r = run(arch, bundle);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok {3}git --version: git version 2\.43\.0$/m);
  assert.match(r.stdout, /^ok {3}ssh -V: OpenSSH_9\.6p1/m);
  assert.match(r.stdout, new RegExp(`^ok {3}node -e: process.arch ${process.arch}, want ${process.arch}$`, 'm'));
  assert.match(r.stdout, /^native: 0 native modules, 0 of 3 checks failed$/m);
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
  assert.match(r.stdout, /^native: 1 native modules, 1 of 4 checks failed$/m);
});

test('node -e of another architecture than the image says, a missing git and a foreign ssh fail', { skip: !arch && `no Docker name for ${process.arch}` }, async t => {
  const { bundle, run } = await fixture(t, { git: null, ssh: 'echo "Dropbear v2022.83" >&2' });
  const r = run(other, bundle);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^FAIL git --version: /m);
  assert.match(r.stdout, /^FAIL ssh -V: Dropbear/m);
  assert.match(r.stdout, new RegExp(`^FAIL node -e: process.arch ${process.arch}, want ${other === 'amd64' ? 'x64' : 'arm64'}$`, 'm'));
  assert.match(r.stdout, /^native: 0 native modules, 3 of 3 checks failed$/m);
});

test('usage errors exit 2', async t => {
  const { bundle, run } = await fixture(t);
  for (const args of [[], ['amd64'], ['x64', bundle], ['arm64', bundle, 'extra']]) {
    assert.equal(run(...args).status, 2, args.join(' '));
  }
});
