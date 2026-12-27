// carries: packages/host/src/agy-install.ts packages/session/src/harnesses.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { StepFailure } from '@polyforge/kernel';
import { createHarnesses } from '@polyforge/session/service';
import { agyManagedLink, createAgyInstaller, type AgyInstaller } from '@polyforge/host/station';
import { failures, fakeFetch, manifestFor, packageBytes, scratch } from '../../../../packages/host/test/fixtures/agy-package.ts';
import { pathWithout } from '../../../../test/ts/path.mts';

const run = promisify(execFile);
const hostPath = pathWithout('agy');
// The unit runs name an agy that is not there (tools/unit-env.mjs); these tests install and find their own.
delete process.env.PF_STATION_AGY;

async function settled(harnesses: ReturnType<typeof createHarnesses>, action: () => Promise<void>) {
  const done = new Promise<void>(resolve => harnesses.onSettled(resolve));
  await action();
  if (harnesses.busy) await done;
  return harnesses.antigravity.status();
}

const leftovers = async (home: string) => (await readdir(join(home, '.local')).catch(() => []))
  .filter(name => name.startsWith('.pf-agy-'));

test('installs agy under the managed directory without Node or npm, distinct from the antigravity id', async t => {
  const { root, home, workspace } = await scratch(t);
  const bytes = await packageBytes(root, '1.6.1');
  const manifest = manifestFor('1.6.1', bytes);
  const { request, seen } = fakeFetch(bytes, { chunk: 16 });
  const emptyPath = join(root, 'empty-path');
  await mkdir(emptyPath);
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, {
    env: { PATH: emptyPath }, agyInstaller: createAgyInstaller({ workspace, home, manifest, request }),
  });
  t.after(() => harnesses.close());
  assert.deepEqual(await harnesses.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'missing' });
  const ready = await settled(harnesses, () => harnesses.antigravity.initialize(() => {}));
  assert.deepEqual(ready, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.6.1', source: 'managed' });
  assert.deepEqual(seen, ['https://downloads.example.test/agy-1.6.1.tgz']);
  assert.match(harnesses.executable('antigravity') ?? '', /\/\.local\/share\/pf-antigravity\/versions\//);
  const snapshot = await harnesses.snapshot();
  assert.deepEqual(snapshot.harnesses.map(row => row.id), ['pi', 'claude', 'antigravity']);
  assert.equal(await readlink(join(home, '.local/bin/agy')), agyManagedLink);
  assert.match(harnesses.antigravity.executable() ?? '', /\/\.local\/share\/pf-antigravity\/versions\//);
  const current = await readlink(join(home, '.local/share/pf-antigravity/current'));
  assert.match(current, /^versions\/1\.6\.1-/);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'], { env: { PATH: emptyPath } })).stdout.trim(), '1.6.1');
  assert.deepEqual(await leftovers(home), []);
  // A nested binary is exposed through the stable current/agy link.
  const nested = await packageBytes(root, '1.6.1', { binary: 'bin/agy' });
  const nestedHome = join(root, 'nested-home');
  await mkdir(nestedHome);
  const nestedInstaller = createAgyInstaller({ workspace, home: nestedHome,
    manifest: manifestFor('1.6.1', nested, { binary: 'bin/agy' }), request: fakeFetch(nested).request });
  await nestedInstaller.install({ home: nestedHome, workspace, signal: new AbortController().signal });
  assert.equal((await run(join(nestedHome, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.6.1');
  assert.equal(await readlink(join(nestedHome, '.local/bin/agy')), agyManagedLink);
});

test('upgrades atomically, keeps the previous version on a bad package, and cleans failed attempts', async t => {
  const { root, home, workspace } = await scratch(t);
  t.mock.method(console, 'error', () => {});
  const first = await packageBytes(root, '1.6.1');
  const second = await packageBytes(root, '1.7.0');
  let manifest = manifestFor('1.6.1', first);
  const fetchState = { bytes: first, seen: [] as string[] };
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchState.seen.push(String(input));
    return fakeFetch(fetchState.bytes).request(input, init);
  }) as typeof fetch;
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, {
    env: { PATH: hostPath }, agyInstaller: createAgyInstaller({ workspace, home, manifest: () => manifest, request }),
  });
  t.after(() => harnesses.close());
  assert.equal((await settled(harnesses, () => harnesses.antigravity.initialize(() => {}))).state, 'ready');
  const currentPath = join(home, '.local/share/pf-antigravity/current');
  const oldCurrent = await readlink(currentPath);
  const versions = join(home, '.local/share/pf-antigravity/versions');
  const countBefore = (await readdir(versions)).length;

  // SHA512 mismatch.
  manifest = manifestFor('1.7.0', second, { sha512: '0'.repeat(128) });
  fetchState.bytes = second;
  let row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual({ ...row, detail: undefined }, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.6.1',
    source: 'managed', updateStatus: 'failed', error: 'Antigravity 1.7.0 的安装包 SHA512 不匹配，已拒绝安装。', detail: undefined });
  assert.match(row.detail ?? '', /^地址：https:\/\/downloads\.example\.test\/agy-1\.7\.0\.tgz\n期望 sha512：0{128}\n实际 sha512：[0-9a-f]{128}$/);
  assert.equal(await readlink(currentPath), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.6.1');
  assert.deepEqual(await leftovers(home), []);
  assert.equal((await readdir(versions)).length, countBefore);

  // Corrupted archive with a matching digest.
  const corrupt = Buffer.from('not a gzip archive');
  manifest = manifestFor('1.7.0', corrupt);
  fetchState.bytes = corrupt;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.equal(row.updateStatus, 'failed');
  assert.match(row.error ?? '', /^解压 Antigravity 安装包失败/);
  assert.equal(await readlink(currentPath), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.6.1');
  assert.deepEqual(await leftovers(home), []);
  assert.equal((await readdir(versions)).length, countBefore);

  // The archive reports another version than the manifest.
  const wrong = await packageBytes(root, '1.7.0', { output: '1.7.1' });
  manifest = manifestFor('1.7.0', wrong);
  fetchState.bytes = wrong;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.equal(row.updateStatus, 'failed');
  assert.equal(row.error, '下载的 Antigravity 报告版本 1.7.1，不是 1.7.0，已拒绝安装。');
  assert.equal(await readlink(currentPath), oldCurrent);
  assert.deepEqual(await leftovers(home), []);

  // A good package switches current and the command link together; the old version directory stays.
  manifest = manifestFor('1.7.0', second);
  fetchState.bytes = second;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual(row, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.7.0', source: 'managed',
    updateStatus: 'updated' });
  assert.notEqual(await readlink(currentPath), oldCurrent);
  assert.equal((await run(join(home, '.local/bin/agy'), ['--version'])).stdout.trim(), '1.7.0');
  assert.ok((await readdir(versions)).length >= countBefore + 1);
  assert.deepEqual(await leftovers(home), []);
  const fetched = fetchState.seen.length;
  row = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual(row, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.7.0', source: 'managed',
    updateStatus: 'up-to-date' });
  assert.equal(fetchState.seen.length, fetched);
});

test('cancels a stalled download, cleans its scratch directory, and closing harnesses aborts an install', async t => {
  const { root, home, workspace } = await scratch(t);
  const bytes = await packageBytes(root, '1.6.1');
  const manifest = manifestFor('1.6.1', bytes);
  const progress: [number, number | undefined][] = [];
  const installer = createAgyInstaller({ workspace, home, manifest,
    request: fakeFetch(bytes, { chunk: 8, hang: true }).request });
  const abort = new AbortController();
  t.after(() => abort.abort());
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
  const harnesses = createHarnesses({ workspace }, undefined, undefined, join(root, 'closing'),
    { env: { PATH: hostPath }, agyInstaller: port });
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
  const bytes = await packageBytes(root, '1.6.1');
  const manifest = manifestFor('1.7.0', bytes);
  const bin = join(home, '.local/bin');
  await mkdir(bin, { recursive: true });
  const external = join(bin, 'agy');
  const script = '#!/bin/sh\nprintf "1.6.4\\n"\n';
  await writeFile(external, script, { mode: 0o755 });
  const seen: string[] = [];
  const installer = createAgyInstaller({ workspace, home, manifest, request: fakeFetch(bytes, { seen }).request });
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: hostPath }, agyInstaller: installer });
  t.after(() => harnesses.close());
  assert.deepEqual(await harnesses.antigravity.status(),
    { id: 'antigravity', command: 'agy', state: 'ready', version: '1.6.4', source: 'external' });
  await harnesses.antigravity.initialize(() => {});
  assert.equal(harnesses.busy, false);
  const update = await settled(harnesses, () => harnesses.antigravity.update(() => {}));
  assert.deepEqual(update, { id: 'antigravity', command: 'agy', state: 'ready', version: '1.6.4', source: 'external',
    updateStatus: 'failed', error: '~/.local/bin/agy 不是主机安装的，请按原方式更新，或移走后由主机安装。' });
  assert.equal(await readFile(external, 'utf8'), script);
  assert.deepEqual(seen, []);
  const direct = await failures(installer.install({ home, workspace, signal: new AbortController().signal }));
  assert.equal(direct.message, '~/.local/bin/agy 不是主机安装的，请按原方式更新，或移走后由主机安装。');

  // An older external binary is reported too old and is not replaced either.
  const oldHome = join(root, 'old-external');
  await mkdir(join(oldHome, '.local/bin'), { recursive: true });
  await writeFile(join(oldHome, '.local/bin/agy'), '#!/bin/sh\nprintf "1.6.0\\n"\n', { mode: 0o755 });
  const oldHarnesses = createHarnesses({ workspace }, undefined, undefined, oldHome,
    { env: { PATH: hostPath }, agyInstaller: createAgyInstaller({ workspace, home: oldHome, manifest, request: fakeFetch(bytes, { seen }).request }) });
  t.after(() => oldHarnesses.close());
  assert.deepEqual(await oldHarnesses.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'failed',
    source: 'external', error: '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。' });
  assert.equal((await settled(oldHarnesses, () => oldHarnesses.antigravity.initialize(() => {}))).error,
    '~/.local/bin/agy 不是主机安装的，请按原方式更新，或移走后由主机安装。');
  assert.equal(await readFile(join(oldHome, '.local/bin/agy'), 'utf8'), '#!/bin/sh\nprintf "1.6.0\\n"\n');

  // An external command found only on PATH is reported and left untouched.
  const pathBin = join(root, 'path-bin');
  const pathHome = join(root, 'path-home');
  await mkdir(pathBin, { recursive: true });
  await mkdir(pathHome);
  await writeFile(join(pathBin, 'agy'), '#!/bin/sh\nprintf "agy 1.6.4\\n"\n', { mode: 0o755 });
  const pathHarnesses = createHarnesses({ workspace }, undefined, undefined, pathHome, {
    env: { PATH: pathBin }, agyInstaller: createAgyInstaller({ workspace, home: pathHome, manifest,
      request: fakeFetch(bytes, { seen }).request }),
  });
  t.after(() => pathHarnesses.close());
  assert.deepEqual(await pathHarnesses.antigravity.status(),
    { id: 'antigravity', command: 'agy', state: 'ready', version: '1.6.4', source: 'external' });
  const pathUpdate = await settled(pathHarnesses, () => pathHarnesses.antigravity.update(() => {}));
  assert.equal(pathUpdate.updateStatus, 'failed');
  assert.match(pathUpdate.error ?? '', /^PATH 上的 agy（.*）不是主机安装的/);
  await assert.rejects(lstat(join(pathHome, '.local/bin/agy')), { code: 'ENOENT' });
  assert.deepEqual(seen, []);
});
