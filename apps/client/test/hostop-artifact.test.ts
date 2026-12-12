// carries: apps/client/src/main/hostop-artifact.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chownSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareHostOpRelease, type HostOpArtifact } from '../src/main/hostop-artifact.ts';
import type { HostOpTransport } from '../src/main/hostop-transport.ts';

const version = '0.3.0-rc.5-local.20261211T1730';
const platform = 'linux/amd64';
const meta = { version, platform, minClient: '0.3.0-rc.4', commit: 'a'.repeat(40) };
const archiveName = `polyforge-host-${version}-linux-amd64.tar`;

function fixture(t: TestContext, ordinary = false) {
  const drop = ordinary && process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};
  const dir = mkdtempSync(join(ordinary ? '/tmp' : tmpdir(), 'hostop-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (drop.uid !== undefined) chownSync(dir, drop.uid, drop.gid);
  const root = ordinary ? join(dir, '.local/lib/polyforge/releases') : join(dir, "release O'Brien $HOME; space", 'releases');
  const devDir = join(dir, ...(ordinary ? [] : ['dev builds']), '.polyforge', 'dev-builds', 'host');
  mkdirSync(devDir, { recursive: true });
  const archive = join(devDir, archiveName);
  const content = join(dir, 'contents');
  mkdirSync(join(content, 'hostop'), { recursive: true });
  mkdirSync(join(content, 'runtime', 'bin'), { recursive: true });
  writeFileSync(join(content, '.release.json'), JSON.stringify(meta));
  writeFileSync(join(content, 'manifest.json'), JSON.stringify({ algorithm: 'pf-tree-v1', files: 3, expanded: 100, tree: 'b'.repeat(64) }));
  writeFileSync(join(content, 'hostop', 'hostop.mjs'), '');
  if (drop.uid !== undefined) {
    const node = join(dir, 'fixture-node');
    copyFileSync(process.execPath, node);
    writeFileSync(join(content, 'runtime', 'bin', 'node'), `#!/bin/sh\nexec '${node}' "$@"\n`, { mode: 0o755 });
  } else writeFileSync(join(content, 'runtime', 'bin', 'node'), '#!/bin/sh\nexec node "$@"\n', { mode: 0o755 });
  function pack(): HostOpArtifact {
    const result = spawnSync('tar', ['-cf', archive, '-C', content, '.'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return { version, platform, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'), source: { type: 'dev', path: archive } };
  }
  const transport: HostOpTransport = {
    async exec(argv, stdin) {
      assert.equal(stdin, null);
      assert.equal(argv[3], 'hostop-prepare');
      assert.equal(argv[8], 'dev');
      const result = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', ...drop });
      if (result.status === null) throw result.error ?? new Error('fixture command interrupted');
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
  return { root, archive, pack, transport, release: join(root, version), home: dir, uid: String(drop.uid ?? process.getuid?.()) };
}

const linux = process.platform === 'linux' ? {} : { skip: 'Linux host shell and tools' };

test('stages a verified dev archive, records provenance and reuses the exact release without the archive', linux, async t => {
  const { root, archive, pack, transport, release } = fixture(t);
  const artifact = pack();
  assert.equal(await prepareHostOpRelease(transport, root, artifact), release);
  assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')), {
    ...meta, source: { type: 'dev', sha256: artifact.sha256 },
  });
  assert.deepEqual(readdirSync(join(root, '.dl')), []);
  rmSync(archive);
  assert.equal(await prepareHostOpRelease(transport, root, artifact), release);
  await assert.rejects(prepareHostOpRelease(transport, root, { ...artifact, sha256: '0'.repeat(64) }), /provenance/);
  await assert.rejects(prepareHostOpRelease(transport, root, { ...artifact, platform: 'linux/arm64', source: {
    type: 'dev', path: archive.replace('linux-amd64.tar', 'linux-arm64.tar'),
  } }), /provenance/);
});

test('preparation for a notification rechecks dev bytes on a matching staged release', linux, async t => {
  const { root, pack, transport, release, archive } = fixture(t);
  const artifact = pack();
  assert.equal(await prepareHostOpRelease(transport, root, artifact), release);
  assert.equal(await prepareHostOpRelease(transport, root, artifact, undefined, 'verify-dev-bytes'), release);
  writeFileSync(archive, 'different fixture bytes');
  await assert.rejects(prepareHostOpRelease(transport, root, artifact, undefined, 'verify-dev-bytes'), /digest mismatch/);
  assert.equal(await prepareHostOpRelease(transport, root, artifact), release);
  assert.deepEqual(readdirSync(join(root, '.dl')), []);
});

test('digest or package metadata failure does not publish a release', linux, async t => {
  const { root, pack, transport, release, archive } = fixture(t);
  const artifact = pack();
  await assert.rejects(prepareHostOpRelease(transport, root, { ...artifact, sha256: '0'.repeat(64) }), /digest mismatch/);
  assert.equal(existsSync(release), false);
  const armArchive = archive.replace('linux-amd64.tar', 'linux-arm64.tar');
  writeFileSync(armArchive, readFileSync(archive));
  await assert.rejects(prepareHostOpRelease(transport, root, { ...artifact, platform: 'linux/arm64', source: {
    type: 'dev', path: armArchive,
  } }), /layout or metadata/);
  assert.equal(existsSync(release), false);
  assert.deepEqual(readdirSync(join(root, '.dl')), []);
});

test('staging refuses a symlinked releases ancestor before creating staging files', linux, async t => {
  const { root, pack, transport } = fixture(t);
  const alias = join(dirname(dirname(root)), 'redirected');
  const elsewhere = join(dirname(dirname(root)), 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, alias);
  await assert.rejects(prepareHostOpRelease(transport, join(alias, 'releases'), pack()), /cannot be published/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('first install requires the exact ordinary UID and archive, and refuses to reuse a published release', linux, async t => {
  const { root, home, uid, pack, transport, release } = fixture(t, true);
  const artifact = pack();
  assert.equal(artifact.source.type, 'dev');
  const binding = { home, uid, minClient: meta.minClient };
  await assert.rejects(prepareHostOpRelease({ async exec() { assert.fail('mixed preparation modes reached transport'); } },
    root, artifact, binding, 'verify-dev-bytes'), /byte recheck requires a developer upgrade archive/);
  await assert.rejects(prepareHostOpRelease(transport, root, artifact, { ...binding, uid: uid === '1000' ? '1001' : '1000' }), /cannot be published/);
  await assert.rejects(prepareHostOpRelease(transport, root, { ...artifact, source: { type: 'dev',
    path: artifact.source.path.replace('/.polyforge/', '/other/.polyforge/') } }, binding), /invalid ordinary/);
  await assert.rejects(prepareHostOpRelease(transport, root, { ...artifact, sha256: '0'.repeat(64) }, binding), /digest mismatch/);
  await assert.rejects(prepareHostOpRelease(transport, root, artifact, { ...binding, minClient: '0.3.0-rc.5' }), /layout or metadata/);
  assert.equal(existsSync(release), false);
  assert.equal(await prepareHostOpRelease(transport, root, artifact, binding), release);
  assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')).source, { type: 'dev', sha256: artifact.sha256 });
  await assert.rejects(prepareHostOpRelease(transport, root, artifact, binding), /cannot be published/);
});

test('ordinary upgrade rechecks the archive bytes on reuse and refuses a different UID', linux, async t => {
  const { root, home, uid, pack, transport, release, archive } = fixture(t, true);
  const binding = { home, uid, upgrade: true } as const;
  const artifact = pack();
  await assert.rejects(prepareHostOpRelease(transport, root, artifact, { ...binding, uid: uid === '1000' ? '1001' : '1000' }), /cannot be published/);
  assert.equal(await prepareHostOpRelease(transport, root, artifact, binding), release);
  assert.equal(await prepareHostOpRelease(transport, root, artifact, binding), release);
  writeFileSync(archive, 'different fixture bytes');
  await assert.rejects(prepareHostOpRelease(transport, root, artifact, binding), /digest mismatch/);
});

test('channel descriptors go over argv, and non-HTTPS, proxy credentials and invalid paths do not reach the transport', async () => {
  const calls: string[][] = [];
  const transport: HostOpTransport = {
    async exec(argv, stdin) {
      assert.equal(stdin, null);
      calls.push([...argv]);
      return { code: 0, stdout: JSON.stringify({ ...meta, source: { type: 'channel', sha256: 'a'.repeat(64) } }), stderr: '' };
    },
  };
  const artifact = { version, platform, sha256: 'a'.repeat(64), source: {
    type: 'channel', url: `https://dl.example.invalid/${archiveName}`, proxy: 'http://proxy.example.invalid:8080',
  } } as const;
  assert.equal(await prepareHostOpRelease(transport, '/opt/polyforge/releases', artifact), `/opt/polyforge/releases/${version}`);
  assert.deepEqual(calls[0]?.slice(3, 11), ['hostop-prepare', '/opt/polyforge/releases', version, platform, artifact.sha256,
    'channel', artifact.source.url, `${artifact.source.proxy}/`]);
  for (const source of [
    { ...artifact.source, url: 'file:///etc/passwd' },
    { ...artifact.source, url: `${artifact.source.url}\n` },
    { ...artifact.source, url: `${artifact.source.url}?token=secret` },
    { ...artifact.source, url: 'https://dl.example.invalid/wrong-name.tar' },
    { ...artifact.source, proxy: 'https://name:secret@proxy.example.invalid' },
    { type: 'dev', path: '/dev-builds/../other.tar' },
  ] as const) await assert.rejects(prepareHostOpRelease(transport, '/opt/polyforge/releases', { ...artifact, source }), /invalid/);
  assert.equal(calls.length, 1);
});
