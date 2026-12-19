// carries: packages/host/src/agy-install.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { StepFailure } from '@polyforge/kernel';
import { createHarnesses, type AgyInstaller } from '@polyforge/session/service';
import { agyManagedLink, createAgyInstaller, minimumAgyVersion, type AgyManifest } from '../index.ts';

const run = promisify(execFile);
let serial = 0;

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-agy-install-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(workspace)]);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, workspace };
}

async function packageBytes(root: string, version: string, options: { binary?: string; output?: string } = {}) {
  const dir = join(root, `pkg-${++serial}`);
  const binary = options.binary ?? 'agy';
  const file = join(dir, binary);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\nprintf "${options.output ?? version}\\n"\n`, { mode: 0o755 });
  const archive = join(root, `pkg-${serial}.tar.gz`);
  await run('tar', ['-czf', archive, '-C', dir, binary]);
  return readFile(archive);
}

const digest = (bytes: Buffer) => createHash('sha512').update(bytes).digest('hex');
function manifestFor(version: string, bytes: Buffer, options: { key?: string; binary?: string; sha512?: string; path?: string } = {}): AgyManifest {
  const key = options.key ?? 'linux-x64';
  return {
    version,
    packages: { [key]: { url: `https://downloads.example.test${options.path ?? `/agy-${version}.tgz`}`,
      sha512: options.sha512 ?? digest(bytes), ...(options.binary ? { binary: options.binary } : {}) } },
  };
}

function fakeFetch(bytes: Buffer, { chunk = bytes.length, hang = false, seen = [] as string[], status = 200 } = {}) {
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += Math.max(1, chunk)) parts.push(bytes.subarray(at, at + Math.max(1, chunk)));
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    seen.push(String(input));
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true }); },
      async pull(controller) {
        if (at < parts.length) return controller.enqueue(parts[at++]);
        if (hang) return new Promise(() => {});
        controller.close();
      },
    });
    return new Response(body, { status, headers: { 'content-length': String(bytes.length) } });
  }) as typeof fetch;
  return { request, seen };
}

const failures = async (promise: Promise<unknown>): Promise<StepFailure> => {
  try { await promise; } catch (error) {
    assert.ok(error instanceof StepFailure, String(error));
    return error;
  }
  assert.fail('expected a StepFailure');
};

async function settled(harnesses: ReturnType<typeof createHarnesses>, action: () => Promise<void>) {
  const done = new Promise<void>(resolve => harnesses.onSettled(resolve));
  await action();
  if (harnesses.busy) await done;
  return harnesses.antigravity.status();
}

const leftovers = async (home: string) => (await readdir(join(home, '.local')).catch(() => []))
  .filter(name => name.startsWith('.pf-agy-'));

test('selects the controlled manifest package by platform and arch and refuses unsupported targets and low versions', async t => {
  const { root, home, workspace } = await scratch(t);
  const bytes = await packageBytes(root, '1.5.31');
  const manifest: AgyManifest = {
    version: '1.5.31',
    packages: {
      'linux-x64': { url: 'https://downloads.example.test/x64.tgz', sha512: digest(bytes) },
      'linux-arm64': { url: 'https://downloads.example.test/arm64.tgz', sha512: digest(bytes) },
    },
  };
  const seen: string[] = [];
  const make = (overrides: Partial<Parameters<typeof createAgyInstaller>[0]> = {}) =>
    createAgyInstaller({ workspace, home, manifest, request: fakeFetch(bytes, { seen }).request, ...overrides });
  const result = await make().install({ home, workspace, signal: new AbortController().signal });
  assert.deepEqual(result, { version: '1.5.31', changed: true });
  assert.deepEqual(seen, ['https://downloads.example.test/x64.tgz']);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.5.31');

  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'ia32']] as const) {
    const error = await failures(make({ platform, arch }).install({ home: join(root, 'unused'), workspace,
      signal: new AbortController().signal }));
    assert.match(error.message, /^此主机平台（.*）没有可安装的 Antigravity。$/);
  }
  const low = await packageBytes(root, '1.5.30');
  const lowManifest = manifestFor('1.5.30', low);
  const lowError = await failures(createAgyInstaller({ workspace, home: join(root, 'low'), manifest: lowManifest,
    request: fakeFetch(low).request }).install({ home: join(root, 'low'), workspace, signal: new AbortController().signal }));
  assert.equal(lowError.message, `Antigravity 的软件包版本 1.5.30 低于最低支持版本 ${minimumAgyVersion}，已拒绝安装。`);
  const missingError = await failures(make({ manifest: manifestFor('1.5.31', bytes, { key: 'linux-arm64' }) })
    .install({ home: join(root, 'missing'), workspace, signal: new AbortController().signal }));
  assert.equal(missingError.message, 'Antigravity 的软件包清单里没有 linux-x64 的安装包。');
  const arm64 = createAgyInstaller({ workspace, home: join(root, 'arm64'), platform: 'linux', arch: 'arm64', manifest,
    request: fakeFetch(bytes, { seen }).request });
  assert.equal((await arm64.install({ home: join(root, 'arm64'), workspace, signal: new AbortController().signal })).version, '1.5.31');
  assert.deepEqual(seen.slice(-1), ['https://downloads.example.test/arm64.tgz']);
});

test('installs agy under the managed directory without Node or npm, distinct from the antigravity id', async t => {
  const { root, home, workspace } = await scratch(t);
  const bytes = await packageBytes(root, '1.5.31');
  const manifest = manifestFor('1.5.31', bytes);
  const { request, seen } = fakeFetch(bytes, { chunk: 16 });
  const emptyPath = join(root, 'empty-path');
  await mkdir(emptyPath);
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, {
    env: { PATH: emptyPath }, agyInstaller: createAgyInstaller({ workspace, home, manifest, request }),
  });
  t.after(() => harnesses.close());
  assert.deepEqual(await harnesses.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'missing' });
  const ready = await settled(harnesses, () => harnesses.antigravity.initialize(() => {}));
  assert.deepEqual(ready, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.5.31', source: 'managed' });
  assert.deepEqual(seen, ['https://downloads.example.test/agy-1.5.31.tgz']);
  assert.equal(harnesses.executable('antigravity' as never), undefined);
  const snapshot = await harnesses.snapshot();
  assert.deepEqual(snapshot.harnesses.map(row => row.id), ['pi', 'claude']);
  assert.equal(await readlink(join(home, '.local/bin/agy')), agyManagedLink);
  assert.match(harnesses.antigravity.executable() ?? '', /\/\.local\/share\/pf-antigravity\/versions\//);
  const current = await readlink(join(home, '.local/share/pf-antigravity/current'));
  assert.match(current, /^versions\/1\.5\.31-/);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'], { env: { PATH: emptyPath } })).stdout.trim(), '1.5.31');
  assert.deepEqual(await leftovers(home), []);
  // A nested binary is exposed through the stable current/agy link.
  const nested = await packageBytes(root, '1.5.31', { binary: 'bin/agy' });
  const nestedHome = join(root, 'nested-home');
  await mkdir(nestedHome);
  const nestedInstaller = createAgyInstaller({ workspace, home: nestedHome,
    manifest: manifestFor('1.5.31', nested, { binary: 'bin/agy' }), request: fakeFetch(nested).request });
  await nestedInstaller.install({ home: nestedHome, workspace, signal: new AbortController().signal });
  assert.equal((await run(join(nestedHome, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.5.31');
  assert.equal(await readlink(join(nestedHome, '.local/bin/agy')), agyManagedLink);
});

test('upgrades atomically, keeps the previous version on a bad package, and cleans failed attempts', async t => {
  const { root, home, workspace } = await scratch(t);
  t.mock.method(console, 'error', () => {});
  const first = await packageBytes(root, '1.5.31');
  const second = await packageBytes(root, '1.6.0');
  let manifest = manifestFor('1.5.31', first);
  const fetchState = { bytes: first, seen: [] as string[] };
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchState.seen.push(String(input));
    return fakeFetch(fetchState.bytes).request(input, init);
  }) as typeof fetch;
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, {
    agyInstaller: createAgyInstaller({ workspace, home, manifest: () => manifest, request }),
  });
  t.after(() => harnesses.close());
  assert.equal((await settled(harnesses, () => harnesses.antigravity.initialize(() => {}))).state, 'ready');
  const currentPath = join(home, '.local/share/pf-antigravity/current');
  const oldCurrent = await readlink(currentPath);
  const versions = join(home, '.local/share/pf-antigravity/versions');
  const countBefore = (await readdir(versions)).length;

  // SHA512 mismatch.
  manifest = manifestFor('1.6.0', second, { sha512: '0'.repeat(128) });
  fetchState.bytes = second;
  let row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual({ ...row, detail: undefined }, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.5.31',
    source: 'managed', updateStatus: 'failed', error: 'Antigravity 1.6.0 的安装包 SHA512 不匹配，已拒绝安装。', detail: undefined });
  assert.match(row.detail ?? '', /^地址：https:\/\/downloads\.example\.test\/agy-1\.6\.0\.tgz\n期望 sha512：0{128}\n实际 sha512：[0-9a-f]{128}$/);
  assert.equal(await readlink(currentPath), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.5.31');
  assert.deepEqual(await leftovers(home), []);
  assert.equal((await readdir(versions)).length, countBefore);

  // Corrupted archive with a matching digest.
  const corrupt = Buffer.from('not a gzip archive');
  manifest = manifestFor('1.6.0', corrupt);
  fetchState.bytes = corrupt;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.equal(row.updateStatus, 'failed');
  assert.match(row.error ?? '', /^解压 Antigravity 安装包失败/);
  assert.equal(await readlink(currentPath), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.5.31');
  assert.deepEqual(await leftovers(home), []);
  assert.equal((await readdir(versions)).length, countBefore);

  // The archive reports another version than the manifest.
  const wrong = await packageBytes(root, '1.6.0', { output: '1.6.1' });
  manifest = manifestFor('1.6.0', wrong);
  fetchState.bytes = wrong;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.equal(row.updateStatus, 'failed');
  assert.equal(row.error, '下载的 Antigravity 报告版本 1.6.1，不是 1.6.0，已拒绝安装。');
  assert.equal(await readlink(currentPath), oldCurrent);
  assert.deepEqual(await leftovers(home), []);

  // A good package switches current and the command link together; the old version directory stays.
  manifest = manifestFor('1.6.0', second);
  fetchState.bytes = second;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual(row, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.6.0', source: 'managed',
    updateStatus: 'updated' });
  assert.notEqual(await readlink(currentPath), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.6.0');
  assert.ok((await readdir(versions)).length >= countBefore + 1);
  assert.deepEqual(await leftovers(home), []);
  const fetched = fetchState.seen.length;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual(row, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.6.0', source: 'managed',
    updateStatus: 'up-to-date' });
  assert.equal(fetchState.seen.length, fetched);
});

test('cancels a stalled download, cleans its scratch directory, and closing harnesses aborts an install', async t => {
  const { root, home, workspace } = await scratch(t);
  const bytes = await packageBytes(root, '1.5.31');
  const manifest = manifestFor('1.5.31', bytes);
  const progress: [number, number | undefined][] = [];
  const installer = createAgyInstaller({ workspace, home, manifest,
    request: fakeFetch(bytes, { chunk: 8, hang: true }).request });
  const abort = new AbortController();
  const pending = installer.install({ home, workspace, signal: abort.signal,
    progress: (received, total) => progress.push([received, total]) });
  for (const end = Date.now() + 3000; !progress.length && Date.now() < end;) await delay(10);
  assert.ok(progress.length > 0);
  assert.equal(progress[0][0], 0);
  abort.abort();
  await assert.rejects(pending, (error: Error) => error.name === 'AbortError' && !(error instanceof StepFailure));
  assert.deepEqual(await leftovers(home), []);
  await assert.rejects(lstat(join(home, '.local/bin/agy')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(home, '.local/share/pf-antigravity/current')), { code: 'ENOENT' });

  const port: AgyInstaller = {
    owns: () => false,
    install: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  };
  t.mock.method(console, 'error', () => {});
  const harnesses = createHarnesses({ workspace }, undefined, undefined, join(root, 'closing'), { agyInstaller: port });
  await harnesses.antigravity.initialize(() => {});
  assert.equal(harnesses.busy, true);
  assert.equal((await harnesses.antigravity.status()).state, 'installing');
  await harnesses.close();
  assert.equal(harnesses.busy, false);
  assert.equal(harnesses.antigravity.busy, false);
});

test('reports an external agy and never replaces its file, whether at ~/.local/bin or on PATH', async t => {
  const { root, home, workspace } = await scratch(t);
  t.mock.method(console, 'error', () => {});
  const bytes = await packageBytes(root, '1.5.31');
  const manifest = manifestFor('1.6.0', bytes);
  const bin = join(home, '.local/bin');
  await mkdir(bin, { recursive: true });
  const external = join(bin, 'agy');
  const script = '#!/bin/sh\nprintf "1.5.40\\n"\n';
  await writeFile(external, script, { mode: 0o755 });
  const seen: string[] = [];
  const installer = createAgyInstaller({ workspace, home, manifest, request: fakeFetch(bytes, { seen }).request });
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, { agyInstaller: installer });
  t.after(() => harnesses.close());
  assert.deepEqual(await harnesses.antigravity.status(),
    { id: 'antigravity', command: 'agy', state: 'ready', version: '1.5.40', source: 'external' });
  await harnesses.antigravity.initialize(() => {});
  assert.equal(harnesses.busy, false);
  const update = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual(update, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.5.40', source: 'external',
    updateStatus: 'failed', error: '~/.local/bin/agy 不是主机安装的，请按原方式更新，或移走后由主机安装。' });
  assert.equal(await readFile(external, 'utf8'), script);
  assert.deepEqual(seen, []);
  const direct = await failures(installer.install({ home, workspace, signal: new AbortController().signal }));
  assert.equal(direct.message, '~/.local/bin/agy 不是主机安装的，请按原方式更新，或移走后由主机安装。');

  // An older external binary is reported too old and is not replaced either.
  const oldHome = join(root, 'old-external');
  await mkdir(join(oldHome, '.local/bin'), { recursive: true });
  await writeFile(join(oldHome, '.local/bin/agy'), '#!/bin/sh\nprintf "1.5.30\\n"\n', { mode: 0o755 });
  const oldHarnesses = createHarnesses({ workspace }, undefined, undefined, oldHome,
    { agyInstaller: createAgyInstaller({ workspace, home: oldHome, manifest, request: fakeFetch(bytes, { seen }).request }) });
  t.after(() => oldHarnesses.close());
  assert.deepEqual(await oldHarnesses.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'failed',
    source: 'external', error: '已安装的 Antigravity 1.5.30 低于最低支持版本 1.5.31。' });
  assert.equal((await settled(oldHarnesses, () => oldHarnesses.antigravity.initialize(() => {}))).error,
    '~/.local/bin/agy 不是主机安装的，请按原方式更新，或移走后由主机安装。');
  assert.equal(await readFile(join(oldHome, '.local/bin/agy'), 'utf8'), '#!/bin/sh\nprintf "1.5.30\\n"\n');

  // An external command found only on PATH is reported and left untouched.
  const pathBin = join(root, 'path-bin');
  const pathHome = join(root, 'path-home');
  await mkdir(pathBin, { recursive: true });
  await mkdir(pathHome);
  await writeFile(join(pathBin, 'agy'), '#!/bin/sh\nprintf "agy 1.5.40\\n"\n', { mode: 0o755 });
  const pathHarnesses = createHarnesses({ workspace }, undefined, undefined, pathHome, {
    env: { PATH: pathBin }, agyInstaller: createAgyInstaller({ workspace, home: pathHome, manifest,
      request: fakeFetch(bytes, { seen }).request }),
  });
  t.after(() => pathHarnesses.close());
  assert.deepEqual(await pathHarnesses.antigravity.status(),
    { id: 'antigravity', command: 'agy', state: 'ready', version: '1.5.40', source: 'external' });
  const pathUpdate = await settled(pathHarnesses, () => pathHarnesses.antigravity.update(() => {}));
  assert.equal(pathUpdate.updateStatus, 'failed');
  assert.match(pathUpdate.error ?? '', /^PATH 上的 agy（.*）不是主机安装的/);
  await assert.rejects(lstat(join(pathHome, '.local/bin/agy')), { code: 'ENOENT' });
  assert.deepEqual(seen, []);
});
