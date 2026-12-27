// carries: packages/host/src/host-update.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChannelName } from '@polyforge/contract';
import { createHostUpdate } from '../src/host-update.ts';
import { currentOwner, type HostOpKind, type HostOpOwner, type HostRelease } from '../src/index.ts';
import { hostPayload, testChannel } from './fixtures/channel-keys.ts';

const T = { timeout: 30_000 };
const thisHost: HostRelease['platform'] = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
const [v1, v2] = ['0.3.0-dev.20261226.1', '0.3.0-dev.20261226.2'];
const none = { httpStatus: 409, detail: '没有可更新的版本，请刷新页面。' };
const unfinished = { httpStatus: 409, detail: '主机上有未完成的操作，请先在电脑上处理。' };
const interrupted = '更新中断，请在电脑上续跑。';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const gone = (): HostOpOwner => ({ ...currentOwner(), pid: spawnSync('true').pid });

async function until(what: string, met: () => boolean) {
  for (const end = Date.now() + 20_000; !met(); await delay(10)) assert.ok(Date.now() < end, `timed out: ${what}`);
}

/** An installed host at `current`, the channels it reads, and the records hostop writes. */
function fixture(t: TestContext, current = v1, platform = thisHost) {
  const root = mkdtempSync(join(tmpdir(), 'pf-host-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installRoot = join(root, 'install'), state = join(root, 'state'), host = join(state, 'host'), launched = join(root, 'launched');
  mkdirSync(join(installRoot, 'releases'), { recursive: true });
  mkdirSync(join(host, 'ops'), { recursive: true });
  const { channel: rc, envelope } = testChannel();
  const channel = (name: ChannelName) => ({ ...rc, name, root: `/channels/${name}` });
  const files = new Map<string, Buffer>(), asked: string[] = [];
  /** A package whose `node` only notes how it was started and exits with `code`, in place of running hostop. */
  function pack(version: string, page = '', packed: string = platform, code = 0) {
    const tree = mkdtempSync(join(root, 'tree-'));
    mkdirSync(join(tree, 'runtime/bin'), { recursive: true });
    writeFileSync(join(tree, 'runtime/bin/node'), `#!/bin/sh\necho "$PWD $*" >> ${launched}\nexit ${code}\n`, { mode: 0o755 });
    writeFileSync(join(tree, 'page'), page);
    writeFileSync(join(tree, '.release.json'), JSON.stringify({ version, platform: packed }));
    execFileSync('tar', ['-cf', `${tree}.tar`, '-C', tree, ...readdirSync(tree)]);
    return readFileSync(`${tree}.tar`);
  }
  function publish(name: ChannelName, version: string, bytes = pack(version)) {
    const target = platform.replace('/', '-'), series = `https://dl.example.test/channels/${name}/bundle/${target}`;
    files.set(`${series}/manifest.json`, envelope(hostPayload(version, { channel: name, sha256: digest(bytes) })));
    files.set(`${series}/${version}/polyforge-host-${version}-${target}.tar`, bytes);
    return bytes;
  }
  /** While set, a package's bytes after the first half wait for it. */
  const line: { held?: PromiseWithResolvers<void>; down?: boolean } = {};
  const request = (async (url: string, init: RequestInit) => {
    asked.push(url);
    init.signal!.throwIfAborted();
    if (line.down) throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    const bytes = files.get(url);
    if (!bytes) return new Response(null, { status: 404 });
    const { held } = line;
    if (!held || !url.endsWith('.tar')) return new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } });
    const half = bytes.length / 2;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        controller.enqueue(new Uint8Array(bytes.subarray(0, half)));
        void held.promise.then(() => { controller.enqueue(new Uint8Array(bytes.subarray(half))); controller.close(); });
      },
    }), { headers: { 'content-length': String(bytes.length) } });
  }) as typeof fetch;
  const update = createHostUpdate({ installRoot, state, version: current, platform, request, channel });
  t.after(() => update.close());
  const active = join(host, 'host-op.json'), last = join(host, 'host-op.last.json');
  return {
    update, publish, line, asked, installRoot, pack,
    downloads: () => asked.filter(url => url.endsWith('.tar')).length,
    launches: () => existsSync(launched) ? readFileSync(launched, 'utf8').trimEnd().split('\n') : [],
    /** hostop claims an operation, then writes its events, then archives its record. */
    claim(id: string, { kind = 'upgrade', to = v2, sha256 = 'a'.repeat(64), owner = currentOwner() }:
      { kind?: HostOpKind; to?: string; sha256?: string; owner?: HostOpOwner } = {}) {
      writeFileSync(active, JSON.stringify({ v: 1, id, kind, to, source: { type: 'channel', sha256 }, ...owner, phase: 'running', attempt: 1 }));
    },
    event(id: string, step: string, ev: string, code?: string) {
      appendFileSync(join(host, 'ops', `${id}.jsonl`), `${JSON.stringify({ t: '2026-12-26T00:00:00Z', attempt: 1, step, ev, ...(code ? { code } : {}) })}\n`);
    },
    archive() { renameSync(active, last); },
  };
}
type Fixture = ReturnType<typeof fixture>;
function finished(f: Fixture, id: string, ev: 'committed' | 'rolled-back' | 'failed', sha256?: string) {
  f.claim(id, { sha256 });
  f.event(id, 'commit', ev);
  f.archive();
}

test('a host reads the channels of its own version and is offered only a newer one', T, async t => {
  const cases: [current: string, published: [ChannelName, string][], offered: { version: string; channel: ChannelName } | null, read: ChannelName[]][] = [
    [v1, [['dev', v2], ['rc', '0.4.0-rc.1'], ['release', '0.4.0']], { version: v2, channel: 'dev' }, ['dev']],
    ['0.3.0-rc.5', [['dev', v2], ['rc', '0.3.0-rc.6'], ['release', '0.2.9']], { version: '0.3.0-rc.6', channel: 'rc' }, ['rc', 'release']],
    ['0.3.0-rc.5', [['rc', '0.3.0-rc.6'], ['release', '0.3.0']], { version: '0.3.0', channel: 'release' }, ['rc', 'release']],
    ['0.3.0', [['dev', '0.4.0-dev.20261226.1'], ['rc', '0.4.0-rc.1'], ['release', '0.3.1']], { version: '0.3.1', channel: 'release' }, ['release']],
    [v2, [['dev', v2]], null, ['dev']],
    [v2, [['dev', v1]], null, ['dev']],
    [v1, [], null, ['dev']],
  ];
  for (const [current, published, offered, read] of cases) {
    const f = fixture(t, current);
    for (const [name, version] of published) f.publish(name, version);
    assert.deepEqual(await f.update.candidate(), offered);
    assert.deepEqual(f.asked.map(url => url.split('/')[4]), read);
  }
});

test('the package just rolled back is not offered again, the same version with other bytes is', T, async t => {
  const f = fixture(t), sha256 = digest(f.publish('dev', v2));
  finished(f, 'op_1', 'rolled-back', sha256);
  assert.equal(await f.update.candidate(), null);
  f.publish('dev', v2, f.pack(v2, 'fixed'));
  assert.deepEqual(await f.update.candidate(), { version: v2, channel: 'dev' });
});

test('an update cancelled while it waited for idle is offered again and can be started', T, async t => {
  const f = fixture(t), sha256 = digest(f.publish('dev', v2));
  f.claim('op_cancelled', { sha256 });
  f.event('op_cancelled', 'pause', 'rolled-back', 'cancelled');
  f.archive();
  assert.deepEqual(await f.update.candidate(), { version: v2, channel: 'dev' });
  await f.update.start();
  const { status, op } = f.update.progress()!;
  assert.equal(status, 'running');
  assert.equal(op.to, v2);
  await until('hostop started', () => f.launches().length > 0);
});

test('a click is never answered with the previous update', T, async t => {
  const f = fixture(t);
  f.publish('dev', v2);
  finished(f, 'op_previous', 'committed');
  assert.equal(f.update.progress()?.status, 'committed');
  await f.update.start();
  const { status, op } = f.update.progress()!;
  assert.equal(status, 'running');
  assert.notEqual(op.id, 'op_previous');
  assert.equal(op.to, v2);
  // hostop is started, detached, from the new version and has written nothing yet.
  await until('hostop started', () => f.launches().length > 0);
  const release = join(f.installRoot, 'releases', v2);
  assert.deepEqual(f.launches(), [`/ ${release}/hostop/hostop.mjs upgrade --op ${op.id} --to ${v2} --client page`]);
  assert.deepEqual(f.update.progress()!.op, op);
  f.claim(op.id);
  assert.equal(f.update.progress()?.status, 'running');
  f.event(op.id, 'pause', 'start');
  const running = f.update.progress()!;
  assert.deepEqual([running.status, running.op, running.events.at(-1)?.step], ['running', op, 'pause']);
  f.event(op.id, 'commit', 'committed');
  assert.equal(f.update.progress()?.status, 'running', 'hostop still has to archive its record');
  f.archive();
  const end = f.update.progress()!;
  assert.deepEqual([end.status, end.op], ['committed', op]);
});

test('a Mac host downloads its own package and starts its hostop', T, async t => {
  const f = fixture(t, v1, 'darwin/arm64'), { length } = f.publish('dev', v2);
  f.line.held = Promise.withResolvers();
  await f.update.start();
  await until('half the package', () => f.update.progress()?.download?.received === length / 2);
  assert.equal(f.update.progress()!.download!.total, length);
  f.line.held.resolve();
  await until('hostop started', () => f.launches().length > 0);
  const series = 'https://dl.example.test/channels/dev/bundle/darwin-arm64';
  assert.deepEqual(f.asked, [`${series}/manifest.json`, `${series}/${v2}/polyforge-host-${v2}-darwin-arm64.tar`]);
  const release = join(f.installRoot, 'releases', v2);
  assert.deepEqual(f.launches(), [`/ ${release}/hostop/hostop.mjs upgrade --op ${f.update.progress()!.op.id} --to ${v2} --client page`]);

  const g = fixture(t, v1, 'darwin/arm64');
  g.publish('dev', v2, g.pack(v2, '', 'linux/arm64'));
  await g.update.start();
  await until('the refusal', () => g.update.progress()?.status === 'failed');
  assert.equal(g.update.progress()!.reason, '主机安装包的版本或平台不对，已拒绝更新。');
  assert.deepEqual(g.launches(), []);
});

test('a download shows how far it is and ends with the station, a failure shows its reason, and the next click tries again', T, async t => {
  const f = fixture(t), { length } = f.publish('dev', v2);
  f.line.held = Promise.withResolvers();
  await f.update.start();
  await until('half the package', () => f.update.progress()?.download?.received === length / 2);
  const { op, ...half } = f.update.progress()!;
  assert.deepEqual(half, { status: 'running', download: { received: length / 2, total: length }, events: [] });
  f.update.close();
  await until('its end', () => f.update.progress()?.status === 'failed');
  assert.equal(f.update.progress()!.op.id, op.id);
  assert.deepEqual(f.launches(), []);

  const g = fixture(t);
  g.publish('dev', v2, Buffer.from('not a package'));
  await g.update.start();
  await until('the failure', () => g.update.progress()?.status === 'failed');
  const failed = g.update.progress()!;
  assert.equal(failed.reason, '主机安装包解压失败。');
  assert.equal(failed.interrupted, undefined);
  assert.deepEqual(await g.update.candidate(), { version: v2, channel: 'dev' });
  g.line.down = true;
  await assert.rejects(g.update.start(), { httpStatus: 409, detail: /连接被拒绝/ });
  assert.equal(await g.update.candidate(), null);
  g.line.down = false;
  g.publish('dev', v2);
  await g.update.start();
  assert.notEqual(g.update.progress()!.op.id, failed.op.id);
  await until('hostop started', () => g.launches().length === 1);
});

test('a hostop that ends before its first event shows as failed, and the next click tries again', T, async t => {
  const f = fixture(t);
  f.publish('dev', v2, f.pack(v2, '', undefined, 2));
  await f.update.start();
  await until('the failure', () => f.update.progress()?.status === 'failed');
  const failed = f.update.progress()!;
  assert.equal(failed.reason, '更新程序没有启动成功（退出码 2），请再点一次。');
  assert.equal(failed.interrupted, undefined);
  await f.update.start();
  assert.notEqual(f.update.progress()!.op.id, failed.op.id);
  await until('hostop started again', () => f.launches().length === 2);
});

test('an update whose process is gone is interrupted', T, async t => {
  const f = fixture(t);
  f.publish('dev', v2);
  finished(f, 'op_old', 'failed');
  const old = f.update.progress()!;
  assert.deepEqual([old.status, old.op.id, old.interrupted, old.reason], ['failed', 'op_old', undefined, undefined]);
  f.claim('op_1', { owner: gone() });
  f.event('op_1', 'migrate', 'start');
  const { status, reason, interrupted: mark, events } = f.update.progress()!;
  assert.deepEqual([status, reason, mark, events.at(-1)?.step], ['failed', interrupted, true, 'migrate']);
  await assert.rejects(f.update.start(), { httpStatus: 409, detail: interrupted });
  assert.equal(f.downloads(), 0);
  // Killed between its last event and the archive: the update is over all the same.
  f.event('op_1', 'commit', 'committed');
  assert.equal(f.update.progress()!.status, 'committed');
});

test('a click while an update runs is accepted and starts no second one', T, async t => {
  const f = fixture(t);
  f.publish('dev', v2);
  f.line.held = Promise.withResolvers();
  await Promise.all([f.update.start(), f.update.start()]);
  const { op } = f.update.progress()!;
  await f.update.start();
  await until('the download', () => f.downloads() > 0);
  f.line.held.resolve();
  await until('hostop started', () => f.launches().length > 0);
  await f.update.start();
  f.claim(op.id);
  f.event(op.id, 'pause', 'wait');
  await f.update.start();
  assert.deepEqual(f.update.progress()!.op, op);
  assert.deepEqual([f.downloads(), f.launches().length], [1, 1]);
});

test('a late click after a rollback starts nothing', T, async t => {
  const f = fixture(t), sha256 = digest(f.publish('dev', v2));
  finished(f, 'op_1', 'rolled-back', sha256);
  await assert.rejects(f.update.start(), none);
  assert.equal(f.update.progress()?.op.id, 'op_1');
  assert.equal(f.downloads(), 0);
  // Another device's click, after the update brought the channel's version here.
  const g = fixture(t, v2);
  g.publish('dev', v2);
  finished(g, 'op_2', 'committed');
  await assert.rejects(g.update.start(), none);
  assert.equal(g.downloads(), 0);
});

test('a click while the host has another operation starts nothing', T, async t => {
  const f = fixture(t);
  f.publish('dev', v2);
  for (const owner of [currentOwner(), gone()]) {
    f.claim('op_1', { kind: 'readdress', owner });
    assert.equal(f.update.progress(), null);
    await assert.rejects(f.update.start(), unfinished);
  }
  assert.equal(f.downloads(), 0);
});
