// carries: apps/desktop/src/main/darwin-host-release.ts, apps/desktop/src/main/hostop-artifact.ts
// The Mac's own host preparation (TypeScript on this machine) and a remote host's (a shell over the transport) take
// different steps, not just different sources: Electron's fetch against curl, the archive's .release.json read against
// the release's own node, a deleted archive against one kept for root setup. Both stay, and both run the same damaged
// inputs here: a tampered archive, a wrong version inside, and the leftovers of an interrupted run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { darwinHostPaths, MAC_HOST_PORT } from '../src/main/darwin-host.ts';
import { darwinOp, macAihubPort, prepareDarwinRelease } from '../src/main/darwin-host-release.ts';
import { prepareHostOpRelease, type HostOpArtifact } from '../src/main/hostop-artifact.ts';
import type { HostOpTransport } from '../src/main/hostop-transport.ts';

const version = '0.3.0-dev.20261211.1';
const CURL_SHIM = "#!/bin/sh\nout=''\nurl=''\nwhile [ $# -gt 0 ]; do\n  case \"$1\" in\n    -o) out=$2; shift 2 ;;\n    --retry) shift 2 ;;\n    --) shift ;;\n    -*) shift ;;\n    *) url=$1; shift ;;\n  esac\ndone\ncase \"$url\" in\n  file://*) cp \"${url#file://}\" \"$out\" ;;\n  *) exit 22 ;;\nesac\n";
type Source = HostOpArtifact['source']['type'];

/** A host archive whose .release.json is `meta`, with the files both preparations read. */
function pack(dir: string, meta: object): { file: string; sha256: string } {
  const content = mkdtempSync(join(dir, 'content-'));
  mkdirSync(join(content, 'hostop'));
  mkdirSync(join(content, 'runtime', 'bin'), { recursive: true });
  writeFileSync(join(content, '.release.json'), JSON.stringify(meta));
  writeFileSync(join(content, 'hostop', 'hostop.mjs'), '');
  writeFileSync(join(content, 'runtime', 'bin', 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const file = `${content}.tar`;
  const result = spawnSync('tar', ['-cf', file, '-C', content, '.release.json', 'hostop', 'runtime'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return { file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
}

type Prepared = {
  releases: string;
  /** Where an interrupted download of a `source` archive is left; undefined when that source is read in place. */
  partialArchive(source: Source): string | undefined;
  prepare(artifact: HostOpArtifact): Promise<string>;
};

const paths: { name: string; platform: string; skip?: string; refused: { digest: RegExp; metadata: RegExp }; setup(dir: string): Prepared }[] = [
  {
    name: 'Mac',
    platform: 'darwin/arm64',
    refused: { digest: /本机主机包校验失败/, metadata: /本机主机包校验失败/ },
    setup(dir) {
      const host = darwinHostPaths(dir);
      mkdirSync(host.releases, { recursive: true });
      return {
        releases: host.releases,
        partialArchive: () => join(host.releases, '.dl', `polyforge-host-${version}-darwin-arm64.tar.partial`),
        prepare: artifact => prepareDarwinRelease(host, artifact, async url => new Response(readFileSync(fileURLToPath(url)))),
      };
    },
  },
  {
    name: 'remote',
    platform: 'linux/amd64',
    ...(process.platform === 'linux' ? {} : { skip: 'Linux host shell and tools' }),
    refused: { digest: /digest mismatch/, metadata: /layout or metadata/ },
    setup(dir) {
      const releases = join(dir, 'releases');
      const bin = join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'curl'), CURL_SHIM, { mode: 0o755 });
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      const transport: HostOpTransport = {
        async exec(argv) {
          const run = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env });
          if (run.status === null) throw run.error ?? new Error('fixture command interrupted');
          return { code: run.status, stdout: run.stdout, stderr: run.stderr };
        },
      };
      return {
        releases,
        partialArchive: () => join(releases, '.dl', `${version}.tar.partial`),
        prepare: artifact => prepareHostOpRelease(transport, releases, artifact),
      };
    },
  },
];

function fixture(t: TestContext, path: typeof paths[number]) {
  const dir = mkdtempSync(join(tmpdir(), 'host-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const meta = { version, platform: path.platform, minClient: '0.3.0-rc.4', commit: 'a'.repeat(40) };
  const artifact = (source: Source, { file, sha256 }: { file: string; sha256: string }): HostOpArtifact =>
    ({ version, sha256, source: { type: source as 'channel', url: pathToFileURL(file).href } });
  return { dir, meta, artifact, ...path.setup(dir) };
}

/** Nothing published at <releases>/<version> and no download half-written in .dl. */
function nothingPublished(releases: string) {
  assert.equal(existsSync(join(releases, version)), false);
  assert.deepEqual(readdirSync(join(releases, '.dl')).filter(name => name.endsWith('.partial')), []);
}

for (const path of paths) {
  for (const source of ['channel'] as const) {
    const options = path.skip ? { skip: path.skip } : {};

    test(`${path.name}, ${source}: a tampered archive is refused and publishes nothing`, options, async t => {
      const f = fixture(t, path);
      const packed = pack(f.dir, f.meta);
      writeFileSync(packed.file, Buffer.concat([readFileSync(packed.file), Buffer.from('tampered')]));
      await assert.rejects(f.prepare(f.artifact(source, packed)), path.refused.digest);
      nothingPublished(f.releases);
    });

    test(`${path.name}, ${source}: an archive with another version inside is refused and publishes nothing`, options, async t => {
      const f = fixture(t, path);
      await assert.rejects(f.prepare(f.artifact(source, pack(f.dir, { ...f.meta, version: '0.3.0-rc.4' }))), path.refused.metadata);
      nothingPublished(f.releases);
    });

    test(`${path.name}, ${source}: the leftovers of an interrupted run are replaced, not published`, options, async t => {
      const f = fixture(t, path);
      const packed = pack(f.dir, f.meta);
      const partial = f.partialArchive(source);
      mkdirSync(join(f.releases, '.dl'), { recursive: true });
      if (partial) writeFileSync(partial, 'half a download');
      mkdirSync(join(f.releases, `${version}.partial`));
      writeFileSync(join(f.releases, `${version}.partial`, 'stale'), '');
      const release = await f.prepare(f.artifact(source, packed));
      assert.equal(release, join(f.releases, version));
      assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')), { ...f.meta, source: { type: source, sha256: packed.sha256 } });
      assert.equal(existsSync(join(release, 'stale')), false);
      assert.equal(existsSync(join(f.releases, `${version}.partial`)), false);
      if (partial) assert.equal(existsSync(partial), false);
    });
  }
}

test('the Mac install request keeps the recorded AIHub port and otherwise moves past busy ones', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-aihub-port-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = darwinHostPaths(dir);
  mkdirSync(host.hostDir, { recursive: true });
  mkdirSync(join(host.releases, '0.3.0-rc.5'), { recursive: true });
  writeFileSync(join(host.releases, '0.3.0-rc.5', '.release.json'), JSON.stringify({ version: '0.3.0-rc.5', source: { type: 'channel', sha256: 'a'.repeat(64) } }));
  const asked: number[] = [];
  const probe = async (port: number) => { asked.push(port); return port === 8420 || port === 8421; };
  assert.equal(await macAihubPort(host, probe), 8422);
  assert.deepEqual(asked, [8420, 8421, 8422]);
  assert.equal(await macAihubPort(host, async () => true).then(() => 'kept', () => 'refused'), 'refused');
  writeFileSync(join(host.hostDir, 'host.json'), JSON.stringify({ port: MAC_HOST_PORT, aihubPort: 8437 }));
  assert.equal(await macAihubPort(host, probe), 8437);
  const install = await darwinOp(host, 'install', '0.3.0-rc.5', async () => 8421);
  assert.deepEqual({ ...install, id: undefined }, { id: undefined, kind: 'install', to: '0.3.0-rc.5',
    releaseDir: join(host.releases, '0.3.0-rc.5'), releaseSource: { type: 'channel', sha256: 'a'.repeat(64) },
    client: 'mac-app', port: MAC_HOST_PORT, aihubPort: 8421 });
});
