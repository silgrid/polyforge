// carries: packages/host/src/host-release.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareHostRelease, type HostRelease } from '../src/host-release.ts';

const version = '0.3.0-rc.6', platform = 'linux/amd64' as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pf-host-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const releases = join(root, 'releases');
  mkdirSync(releases);
  /** A package whose files belong to another account, as a build machine's may. */
  function pack(meta: object = {}, page = 'page') {
    const tree = mkdtempSync(join(root, 'tree-')), tar = `${tree}.tar`;
    mkdirSync(join(tree, 'web'));
    writeFileSync(join(tree, 'web/index.html'), page);
    writeFileSync(join(tree, '.release.json'), JSON.stringify({ version, platform, minClient: '0.3.0-rc.5', ...meta }));
    execFileSync('tar', ['-cf', tar, '--owner=54321', '--group=54321', '--numeric-owner', '-C', tree, ...readdirSync(tree)]);
    const bytes = readFileSync(tar);
    const release: HostRelease = { version, platform, sha256: createHash('sha256').update(bytes).digest('hex'), url: 'https://dl.example.test/host.tar' };
    return { bytes, release };
  }
  /** What is left under releases/: the published versions, then the downloads. */
  const left = () => [readdirSync(releases).filter(name => name !== '.dl'), readdirSync(join(releases, '.dl'))];
  return { releases, pack, left };
}
const serve = (bytes: Uint8Array) => (async () =>
  new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } })) as typeof fetch;
const unused = (async () => { throw new Error('unexpected download'); }) as typeof fetch;
const options = (request: typeof fetch, signal = new AbortController().signal) => ({ request, signal, progress: () => {} });

test('a package becomes its release with the source stamped, downloaded once', { timeout: 20_000 }, async t => {
  const { releases, pack, left } = fixture(t);
  const { bytes, release } = pack();
  const seen: [number, number?][] = [];
  const dir = await prepareHostRelease(releases, release, { ...options(serve(bytes)), progress: (...at) => seen.push(at) });
  assert.equal(dir, join(releases, version));
  assert.equal(readFileSync(join(dir, 'web/index.html'), 'utf8'), 'page');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.release.json'), 'utf8')),
    { version, platform, minClient: '0.3.0-rc.5', source: { type: 'channel', sha256: release.sha256 } });
  assert.deepEqual(seen[0], [0, bytes.length]);
  assert.equal(seen.at(-1)![0], bytes.length);
  assert.deepEqual(left(), [[version], []]);
  assert.equal(await prepareHostRelease(releases, release, options(unused)), dir);
});

test('the same version published again with other bytes replaces the release already there', { timeout: 20_000 }, async t => {
  const { releases, pack, left } = fixture(t);
  const first = pack(), second = pack({}, 'fixed page');
  await prepareHostRelease(releases, first.release, options(serve(first.bytes)));
  const dir = await prepareHostRelease(releases, second.release, options(serve(second.bytes)));
  assert.equal(readFileSync(join(dir, 'web/index.html'), 'utf8'), 'fixed page');
  assert.equal(JSON.parse(readFileSync(join(dir, '.release.json'), 'utf8')).source.sha256, second.release.sha256);
  assert.deepEqual(left(), [[version], []]);
});

test('the files of a preparation a client runs over SSH meanwhile are left alone', { timeout: 20_000 }, async t => {
  const { releases, pack } = fixture(t);
  const { bytes, release } = pack();
  const theirs = [join(releases, '.dl', `${version}.tar.partial`), join(releases, `${version}.partial`, 'file')];
  for (const file of theirs) { mkdirSync(dirname(file)); writeFileSync(file, 'theirs'); }
  await prepareHostRelease(releases, release, options(serve(bytes)));
  for (const file of theirs) assert.equal(readFileSync(file, 'utf8'), 'theirs');
});

test('a wrong digest, version or platform is refused and leaves no release', { timeout: 20_000 }, async t => {
  const { releases, pack, left } = fixture(t);
  const good = pack(), version7 = pack({ version: '0.3.0-rc.7' }), arm = pack({ platform: 'linux/arm64' });
  const cases = [
    [{ ...good.release, sha256: 'a'.repeat(64) }, good.bytes, '主机安装包校验失败，已拒绝更新。'],
    [version7.release, version7.bytes, '主机安装包的版本或平台不对，已拒绝更新。'],
    [arm.release, arm.bytes, '主机安装包的版本或平台不对，已拒绝更新。'],
  ] as const;
  for (const [release, bytes, message] of cases) {
    await assert.rejects(prepareHostRelease(releases, release, options(serve(bytes))), { message });
    assert.deepEqual(left(), [[], []]);
  }
});

test('an aborted download ends at once and leaves no release', { timeout: 20_000 }, async t => {
  const { releases, pack, left } = fixture(t);
  const { bytes, release } = pack();
  const stop = new AbortController();
  const half = (async (_url, init) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true });
      controller.enqueue(new Uint8Array(bytes.subarray(0, 512)));
    },
  }))) as typeof fetch;
  let stopped = 0;
  await assert.rejects(prepareHostRelease(releases, release, { ...options(half, stop.signal),
    progress: received => { if (received) { stopped = Date.now(); stop.abort(); } } }), { name: 'AbortError' });
  assert.ok(stopped && Date.now() - stopped < 2000);
  assert.deepEqual(left(), [[], []]);
});

test('unpacked files belong to the account that unpacks them', { timeout: 20_000 }, async t => {
  const { releases, pack } = fixture(t);
  const { bytes, release } = pack();
  const dir = await prepareHostRelease(releases, release, options(serve(bytes)));
  const { uid, gid } = statSync(join(dir, 'web/index.html'));
  assert.deepEqual([uid, gid], [process.getuid!(), process.getgid!()]);
});
