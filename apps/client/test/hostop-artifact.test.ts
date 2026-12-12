// carries: apps/client/src/main/hostop-artifact.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { prepareHostOpRelease, type HostOpArtifact } from '../src/main/hostop-artifact.ts';
import type { HostOpTransport } from '../src/main/hostop-transport.ts';

const version = '0.3.0-rc.5-local.20261211T1730';
const meta = { version, platform: 'linux/amd64', minClient: '0.3.0-rc.4', commit: 'a'.repeat(40) };

function fixture(t: TestContext, packed: object = meta) {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "release O'Brien $HOME; space", 'releases');
  const devDir = join(dir, '.polyforge', 'dev-builds', 'host');
  mkdirSync(devDir, { recursive: true });
  const archive = join(devDir, `polyforge-host-${version}-linux-amd64.tar`);
  const content = join(dir, 'contents');
  mkdirSync(join(content, 'hostop'), { recursive: true });
  mkdirSync(join(content, 'runtime', 'bin'), { recursive: true });
  writeFileSync(join(content, '.release.json'), JSON.stringify(packed));
  writeFileSync(join(content, 'hostop', 'hostop.mjs'), '');
  writeFileSync(join(content, 'runtime', 'bin', 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const result = spawnSync('tar', ['-cf', archive, '-C', content, '.'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  const calls: string[][] = [];
  const transport: HostOpTransport = {
    async exec(argv, stdin) {
      assert.equal(stdin, null);
      calls.push([...argv]);
      const run = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' });
      if (run.status === null) throw run.error ?? new Error('fixture command interrupted');
      return { code: run.status, stdout: run.stdout, stderr: run.stderr };
    },
  };
  const dev: HostOpArtifact = { version, sha256, source: { type: 'dev', path: archive } };
  const channel: HostOpArtifact = { version, sha256, source: { type: 'channel', url: pathToFileURL(archive).href } };
  return { root, archive, transport, calls, dev, channel, release: join(root, version) };
}

const linux = process.platform === 'linux' ? {} : { skip: 'Linux host shell and tools' };

test('a dev archive is checked in place, unpacked once and its source recorded', linux, async t => {
  const { root, archive, transport, dev, release } = fixture(t);
  assert.equal(await prepareHostOpRelease(transport, root, dev), release);
  assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')), { ...meta, source: { type: 'dev', sha256: dev.sha256 } });
  assert.deepEqual(readdirSync(join(root, '.dl')), []);
  assert.equal(await prepareHostOpRelease(transport, root, dev), release);
  writeFileSync(archive, 'different fixture bytes');
  await assert.rejects(prepareHostOpRelease(transport, root, dev), /digest mismatch/);
});

test('a channel archive is downloaded to .dl/<version>.tar, kept, and not fetched again', linux, async t => {
  const { root, archive, transport, channel, release, calls } = fixture(t);
  assert.equal(await prepareHostOpRelease(transport, root, channel), release);
  assert.deepEqual(readdirSync(join(root, '.dl')), [`${version}.tar`]);
  assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')).source, { type: 'channel', sha256: channel.sha256 });
  assert.deepEqual(calls[0]?.slice(3), ['hostop-prepare', root, version, channel.sha256, 'channel', (channel.source as { url: string }).url]);
  rmSync(archive);
  rmSync(release, { recursive: true });
  assert.equal(await prepareHostOpRelease(transport, root, channel), release);
  await assert.rejects(prepareHostOpRelease(transport, root, { ...channel, sha256: '0'.repeat(64) }), /different source/);
});

test('a digest or metadata failure publishes nothing and leaves no partial archive', linux, async t => {
  const wrong = fixture(t);
  await assert.rejects(prepareHostOpRelease(wrong.transport, wrong.root, { ...wrong.channel, sha256: '0'.repeat(64) }), /digest mismatch/);
  assert.deepEqual(readdirSync(join(wrong.root, '.dl')), []);
  assert.equal(existsSync(wrong.release), false);
  const other = fixture(t, { ...meta, version: '0.3.0-rc.4' });
  await assert.rejects(prepareHostOpRelease(other.transport, other.root, other.dev), /layout or metadata/);
  assert.equal(existsSync(other.release), false);
});

test('invalid versions, digests and paths do not reach the host', async () => {
  const transport: HostOpTransport = { async exec() { assert.fail('must not run'); } };
  const artifact = { version, sha256: 'a'.repeat(64), source: { type: 'dev', path: '/root/.polyforge/dev-builds/host/a.tar' } } as const;
  for (const bad of [{ ...artifact, version: 'v1' }, { ...artifact, sha256: 'A'.repeat(64) }, { ...artifact, source: { type: 'dev', path: '/a/../b.tar' } }] as const) {
    await assert.rejects(prepareHostOpRelease(transport, '/opt/polyforge/releases', bad), /invalid/);
  }
  await assert.rejects(prepareHostOpRelease(transport, '/opt/polyforge/other', artifact), /invalid/);
});
