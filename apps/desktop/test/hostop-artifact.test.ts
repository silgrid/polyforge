// carries: apps/desktop/src/main/hostop-artifact.ts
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

const version = '0.3.0-dev.20261211.1';
const CURL_SHIM = "#!/bin/sh\nout=''\nurl=''\nwhile [ $# -gt 0 ]; do\n  case \"$1\" in\n    -o) out=$2; shift 2 ;;\n    --retry) shift 2 ;;\n    --) shift ;;\n    -*) shift ;;\n    *) url=$1; shift ;;\n  esac\ndone\nif [ -n \"$CURL_LOG\" ]; then printf 'curl\\n' >> \"$CURL_LOG\"; fi\ncase \"$url\" in\n  file://*) cp \"${url#file://}\" \"$out\" ;;\n  *) exit 22 ;;\nesac\n";
const meta = { version, platform: 'linux/amd64', minClient: '0.3.0-rc.4', commit: 'a'.repeat(40) };

function archiveOf(dir: string, packed: object = meta) {
  const archive = join(dir, `polyforge-host-${version}-linux-amd64.tar`);
  const content = join(dir, 'contents');
  mkdirSync(join(content, 'hostop'), { recursive: true });
  mkdirSync(join(content, 'runtime', 'bin'), { recursive: true });
  writeFileSync(join(content, '.release.json'), JSON.stringify(packed));
  writeFileSync(join(content, 'hostop', 'hostop.mjs'), '');
  writeFileSync(join(content, 'runtime', 'bin', 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const result = spawnSync('tar', ['-cf', archive, '-C', content, '.'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const sha = createHash('sha256').update(readFileSync(archive)).digest('hex');
  return { archive, sha };
}

function fixture(t: TestContext, options: { slowDownload?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "release O'Brien $HOME; space", 'releases');
  const { archive, sha } = archiveOf(dir);
  const calls: string[][] = [];
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const curl = options.slowDownload
    ? CURL_SHIM.replace('file://*) cp', 'file://*) sleep 0.3; cp')
    : CURL_SHIM;
  writeFileSync(join(bin, 'curl'), curl, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const transport: HostOpTransport = {
    async exec(argv, stdin) {
      assert.equal(stdin, null);
      calls.push([...argv]);
      const run = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env });
      if (run.status === null) throw run.error ?? new Error('fixture command interrupted');
      return { code: run.status, stdout: run.stdout, stderr: run.stderr };
    },
  };
  const channel: HostOpArtifact = { version, sha256: sha, source: { type: 'channel', url: pathToFileURL(archive).href } };
  return { dir, root, archive, transport, calls, channel, release: join(root, version), env };
}

const linux = process.platform === 'linux' ? {} : { skip: 'Linux host shell and tools' };

test('a channel archive is downloaded detached to .dl/<version>.tar, kept, and not fetched again', linux, async t => {
  const { root, archive, transport, channel, release, calls } = fixture(t);
  assert.equal(await prepareHostOpRelease(transport, root, channel, { pollMs: 20 }), release);
  assert.deepEqual(readdirSync(join(root, '.dl')).sort(), [`${version}.lock`, `${version}.status`, `${version}.tar`]);
  assert.equal(readFileSync(join(root, '.dl', `${version}.status`), 'utf8'), 'state=ok\nstage=done\ncode=0\n');
  assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')).source, { type: 'channel', sha256: channel.sha256 });
  assert.deepEqual(calls[0]?.slice(3, 8), ['hostop-prepare-launch', root, version, channel.sha256, channel.source.url]);
  assert.deepEqual(calls[1]?.slice(3), ['hostop-prepare-status', join(root, '.dl', `${version}.status`), join(root, '.dl', `${version}.lock`)]);
  rmSync(archive);
  rmSync(release, { recursive: true });
  rmSync(join(root, '.dl', `${version}.status`));
  assert.equal(await prepareHostOpRelease(transport, root, channel, { pollMs: 20 }), release);
  await assert.rejects(prepareHostOpRelease(transport, root, { ...channel, sha256: '0'.repeat(64) }, { pollMs: 20 }),
    (error: Error & { code?: string }) => error.code === 'layout' && /different source/.test(error.message));
});

test('two concurrent starts run one detached download', linux, async t => {
  const f = fixture(t, { slowDownload: true });
  const log = join(f.dir, 'curl.log');
  const env = { ...f.env, CURL_LOG: log };
  const run: HostOpTransport = { async exec(argv) {
    const result = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  } };
  assert.deepEqual(await Promise.all([prepareHostOpRelease(run, f.root, f.channel, { pollMs: 20 }),
    prepareHostOpRelease(run, f.root, f.channel, { pollMs: 20 })]), [f.release, f.release]);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('the preparation poll reports download, verify and unpack stages in order', async () => {
  const statuses = [
    'state=running\nstage=download\ncode=0\nalive=1\n',
    'state=running\nstage=verify\ncode=0\nalive=1\n',
    'state=running\nstage=unpack\ncode=0\nalive=1\n',
    'state=ok\nstage=done\ncode=0\nalive=0\n',
  ];
  const stages: string[] = [];
  const transport: HostOpTransport = {
    async exec(argv) {
      if (argv[3] === 'hostop-prepare-launch') return { code: 0, stdout: '', stderr: '' };
      if (argv[3] === 'hostop-prepare-status') return { code: 0, stdout: statuses.shift()!, stderr: '' };
      if (argv[0] === 'cat') return { code: 0, stdout: JSON.stringify({ version, source: { type: 'channel', sha256: 'b'.repeat(64) } }), stderr: '' };
      assert.fail('unexpected fixture command');
    },
  };
  await prepareHostOpRelease(transport, '/opt/polyforge/releases', {
    version, sha256: 'b'.repeat(64), source: { type: 'channel', url: 'https://dl.example.invalid/host.tar' },
  }, { pollMs: 1, onStage: (step, state) => stages.push(`${step}:${state}`) });
  assert.deepEqual(stages, ['download:running', 'download:done', 'verify:running', 'verify:done', 'unpack:running', 'unpack:done']);
});

test('a status poll checks liveness before reading the status file', async () => {
  let script = '';
  const transport: HostOpTransport = {
    async exec(argv) {
      if (argv[3] === 'hostop-prepare-launch') return { code: 0, stdout: '', stderr: '' };
      if (argv[3] === 'hostop-prepare-status') { script = argv[2]!; return { code: 0, stdout: 'state=ok\nstage=done\ncode=0\nalive=0\n', stderr: '' }; }
      if (argv[0] === 'cat') return { code: 0, stdout: JSON.stringify({ version, source: { type: 'channel', sha256: 'b'.repeat(64) } }), stderr: '' };
      assert.fail('unexpected fixture command');
    },
  };
  await prepareHostOpRelease(transport, '/opt/polyforge/releases', {
    version, sha256: 'b'.repeat(64), source: { type: 'channel', url: 'https://dl.example.invalid/host.tar' },
  }, { pollMs: 1 });
  // A status read after the process exited must observe a final state, so liveness cannot lag behind the read.
  assert.ok(script.indexOf('kill -0') >= 0);
  assert.ok(script.indexOf('kill -0') < script.indexOf('cat -- "$status"'));
});

test('a dropped poll leaves the detached preparation running and a retry reads its result without downloading again', linux, async t => {
  const f = fixture(t, { slowDownload: true });
  const log = join(f.dir, 'curl.log');
  const env = { ...f.env, CURL_LOG: log };
  const run = (argv: readonly string[]) => {
    const result = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  let dropped = false;
  const dropping: HostOpTransport = { async exec(argv) {
    if (argv[3] === 'hostop-prepare-status' && !dropped) { dropped = true; throw new Error('SSH connection closed while polling'); }
    return run(argv);
  } };
  await assert.rejects(prepareHostOpRelease(dropping, f.root, f.channel, { pollMs: 20 }), /SSH connection closed/);
  const joined: HostOpTransport = { async exec(argv) { return run(argv); } };
  assert.equal(await prepareHostOpRelease(joined, f.root, f.channel, { pollMs: 20 }), f.release);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1, 'the retry joined the live download instead of fetching again');
});

test('download, digest and archive failures keep distinct codes and leave no release', linux, async t => {
  const fetchFail = fixture(t);
  const missingUrl: HostOpArtifact = { ...fetchFail.channel, source: { type: 'channel', url: 'https://dl.example.invalid/missing.tar' } };
  await assert.rejects(prepareHostOpRelease(fetchFail.transport, fetchFail.root, missingUrl, { pollMs: 20 }),
    (error: Error & { code?: string }) => error.code === 'fetch' && /fetch/.test(error.message));
  assert.equal(readFileSync(join(fetchFail.root, '.dl', `${version}.status`), 'utf8'), 'state=fail\nstage=download\ncode=46\n');
  assert.equal(existsSync(fetchFail.release), false);
  assert.equal(await prepareHostOpRelease(fetchFail.transport, fetchFail.root, fetchFail.channel, { pollMs: 20 }), fetchFail.release);
  assert.equal(readFileSync(join(fetchFail.root, '.dl', `${version}.status`), 'utf8'), 'state=ok\nstage=done\ncode=0\n');

  const badDigest = fixture(t);
  await assert.rejects(prepareHostOpRelease(badDigest.transport, badDigest.root, { ...badDigest.channel, sha256: '0'.repeat(64) }, { pollMs: 20 }),
    (error: Error & { code?: string }) => error.code === 'digest' && /digest mismatch/.test(error.message));
  assert.equal(readFileSync(join(badDigest.root, '.dl', `${version}.status`), 'utf8'), 'state=fail\nstage=verify\ncode=47\n');
  assert.equal(existsSync(badDigest.release), false);
  assert.deepEqual(readdirSync(join(badDigest.root, '.dl')).sort(), [`${version}.lock`, `${version}.status`]);

  const badLayout = fixture(t);
  const broken = join(badLayout.dir, 'broken.tar');
  writeFileSync(broken, 'not a tar archive');
  const brokenSha = createHash('sha256').update(readFileSync(broken)).digest('hex');
  await assert.rejects(prepareHostOpRelease(badLayout.transport, badLayout.root,
    { version, sha256: brokenSha, source: { type: 'channel', url: pathToFileURL(broken).href } }, { pollMs: 20 }),
  (error: Error & { code?: string }) => error.code === 'layout' && /layout or metadata/.test(error.message));
  assert.equal(readFileSync(join(badLayout.root, '.dl', `${version}.status`), 'utf8'), 'state=fail\nstage=unpack\ncode=48\n');
  assert.equal(existsSync(badLayout.release), false);
});

test('invalid versions, digests and sources do not reach the host', async () => {
  const transport: HostOpTransport = { async exec() { assert.fail('must not run'); } };
  const artifact = { version, sha256: 'a'.repeat(64), source: { type: 'channel', url: '/tmp/host.tar' } } as const;
  const oldSource = { ...artifact, source: { type: 'dev', path: '/tmp/host.tar' } } as unknown as HostOpArtifact;
  for (const bad of [{ ...artifact, version: 'v1' }, { ...artifact, sha256: 'A'.repeat(64) }, oldSource]) {
    await assert.rejects(prepareHostOpRelease(transport, '/opt/polyforge/releases', bad), /invalid/);
  }
  await assert.rejects(prepareHostOpRelease(transport, '/opt/polyforge/other', artifact), /invalid/);
});
