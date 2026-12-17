// carries: apps/desktop/src/main/hostop-artifact.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { prepareHostOpRelease, type HostOpArtifact } from '../src/main/hostop-artifact.ts';
import type { HostOpTransport } from '../src/main/hostop-transport.ts';

const version = '0.3.0-dev.20261211.1';
const CURL_SHIM = "#!/bin/sh\nout=''\nurl=''\nwhile [ $# -gt 0 ]; do\n  case \"$1\" in\n    -o) out=$2; shift 2 ;;\n    --retry) shift 2 ;;\n    --) shift ;;\n    -*) shift ;;\n    *) url=$1; shift ;;\n  esac\ndone\ncase \"$url\" in\n  file://*) cp \"${url#file://}\" \"$out\" ;;\n  *) exit 22 ;;\nesac\n";
const meta = { version, platform: 'linux/amd64', minClient: '0.3.0-rc.4', commit: 'a'.repeat(40) };

function fixture(t: TestContext, packed: object = meta) {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "release O'Brien $HOME; space", 'releases');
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
  const calls: string[][] = [];
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'curl'), CURL_SHIM, { mode: 0o755 });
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
  return { root, archive, transport, calls, channel, release: join(root, version) };
}

const linux = process.platform === 'linux' ? {} : { skip: 'Linux host shell and tools' };

test('a channel archive is downloaded to .dl/<version>.tar, kept, and not fetched again', linux, async t => {
  const { root, archive, transport, channel, release, calls } = fixture(t);
  assert.equal(await prepareHostOpRelease(transport, root, channel), release);
  assert.deepEqual(readdirSync(join(root, '.dl')), [`${version}.tar`]);
  assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')).source, { type: 'channel', sha256: channel.sha256 });
  assert.deepEqual(calls[0]?.slice(3), ['hostop-prepare', root, version, channel.sha256, channel.source.url]);
  rmSync(archive);
  rmSync(release, { recursive: true });
  assert.equal(await prepareHostOpRelease(transport, root, channel), release);
  await assert.rejects(prepareHostOpRelease(transport, root, { ...channel, sha256: '0'.repeat(64) }), /different source/);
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
