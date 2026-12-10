// carries: apps/client/src/main/host-base.ts, apps/client/src/main/kiri-pin.mjs
// The Mac's host image from the channel (MACSPLIT, dev.31): the signed base/arm64 pointer, a ranged download that
// resumes, the sha256 check before use, the lowest base level, and the switch to a new image. A throwaway channel key
// and an in-memory channel: no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostBase, HostBaseError } from '../src/main/host-base.ts';
import type { RangeFetch } from '../src/main/host-base.ts';
import { MIN_BASE_LEVEL } from '../src/main/kiri-pin.mjs';
import { testChannel } from './fixtures/channel-keys.ts';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const image = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;

function basePayload(version: string, archive: Buffer, extra: object = {}) {
  return {
    schema: 2, kind: 'base', channel: 'rc', version, published: '2026-12-05T00:00:00Z', platform: 'linux/arm64',
    level: 5, stage0: 3, security: false, rawSize: archive.length * 3, imageId: `sha256:${sha(Buffer.from(version))}`,
    manifestDigest: `sha256:${'d'.repeat(64)}`, node: '24', mise: '1', file: `polyforge-base-${version}-arm64.tar.zst`,
    size: archive.length, sha256: sha(archive), ...extra,
  };
}

/**
 * An in-memory channel: GET of the pointer (an envelope) and ranged GETs of the archive files. `cut` makes the next
 * archive response break off after that many bytes (a dropped connection); `ranges` records every Range asked.
 */
function fakeChannel() {
  const keys = testChannel();
  const files = new Map<string, Buffer>();
  const state = { pointer: null as Buffer | null, cut: [] as number[], ranges: [] as string[], down: false };
  const url = (path: string) => `${keys.channel.origin}${keys.channel.root}/${path}`;
  const envelopeFetch = async (address: string) => {
    if (state.down) throw new Error('offline');
    if (address !== url('base/arm64/manifest.json') || !state.pointer) return { status: 404, body: Buffer.from('no') };
    return { status: 200, body: state.pointer };
  };
  const rangeFetch: RangeFetch = async (address, init) => {
    if (state.down) throw new Error('offline');
    const bytes = files.get(address);
    if (!bytes) return new Response('no', { status: 404 });
    const range = init.headers.range;
    state.ranges.push(range);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!.map(Number);
    const slice = bytes.subarray(from, to + 1);
    const cut = state.cut.shift();
    // A cut answer delivers its first bytes, then breaks on the next read.
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error('connection reset'));
        sent = true;
        controller.enqueue(new Uint8Array(cut === undefined ? slice : slice.subarray(0, cut)));
        if (cut === undefined) controller.close();
      },
    });
    return new Response(body, { status: 206, headers: { 'content-range': `bytes ${from}-${from + slice.length - 1}/${bytes.length}` } });
  };
  return {
    channel: keys.channel, state, envelopeFetch, rangeFetch,
    publish(version: string, archive: Buffer, extra: object = {}, sign = keys.envelope) {
      const payload = basePayload(version, archive, extra);
      files.set(url(`base/arm64/${payload.file}`), archive);
      state.pointer = sign(payload);
      return payload;
    },
  };
}

async function setup(t: { after(fn: () => unknown): void }, options: { minLevel?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-host-base-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const channel = fakeChannel();
  const base = new HostBase({ dir: join(dir, 'host-base'), envelopeFetch: channel.envelopeFetch, rangeFetch: channel.rangeFetch,
    channel: () => channel.channel, segment: 1000, retryDelayMs: 1, ...options });
  return { dir: join(dir, 'host-base'), channel, base };
}

const archiveOf = (size: number, fill = 7) => Buffer.from(Array.from({ length: size }, (_, i) => (i * fill) % 251));
const failsWith = (code: string) => (error: unknown) => error instanceof HostBaseError && error.code === code;

test('the lowest base level the app runs is 5: the first images whose stage 0 is the bootloader the app runs', () => {
  assert.equal(MIN_BASE_LEVEL, 5);
});

test('the channel\'s arm64 base: the signed base/arm64 pointer, as start.mjs\'s trusted base.json and its file URL', async t => {
  const { channel, base } = await setup(t);
  const archive = archiveOf(2500);
  const payload = channel.publish('0.3.0-dev.31', archive);
  const offer = await base.latest();
  assert.deepEqual(offer.base, { schema: 1, platform: 'linux/arm64', version: '0.3.0-dev.31', level: 5, imageId: payload.imageId,
    sha256: payload.sha256, size: archive.length, rawSize: payload.rawSize, stage0: 3 });
  assert.equal(offer.url, 'https://dl.example.test/channels/rc/base/arm64/polyforge-base-0.3.0-dev.31-arm64.tar.zst');
});

test('a pointer that does not verify or does not describe a linux/arm64 base is refused before any download', async t => {
  const { channel, base } = await setup(t);
  const archive = archiveOf(100);
  channel.publish('0.3.0-dev.31', archive, {}, testChannel().envelope);   // another key
  await assert.rejects(base.latest(), failsWith('invalid'));
  for (const extra of [{ platform: 'linux/amd64' }, { kind: 'mac-app' }, { file: 'other.tar.zst' }, { level: 0 },
    { imageId: 'sha256:x' }, { size: 3 * 1024 ** 3 }]) {
    channel.publish('0.3.0-dev.31', archive, extra);
    await assert.rejects(base.latest(), failsWith('invalid'), JSON.stringify(extra));
  }
  assert.deepEqual(channel.state.ranges, []);
});

test('no arm64 base on the channel and no network are told apart; the first one says the first start needs the network', async t => {
  const { channel, base } = await setup(t);
  await assert.rejects(base.latest(), failsWith('missing'));
  channel.state.down = true;
  await assert.rejects(base.latest(), (error: unknown) => failsWith('offline')(error) && /首次启动需要联网/.test((error as Error).message) &&
    /重试/.test((error as Error).message));
});

test('a base below the app\'s lowest level is refused on the channel and asks for an upgrade when stored', async t => {
  const { channel, base, dir } = await setup(t, { minLevel: 6 });
  channel.publish('0.3.0-dev.31', archiveOf(100));
  await assert.rejects(base.latest(), (error: unknown) => failsWith('too-old')(error) && /base level 5/.test((error as Error).message) &&
    /base level 6/.test((error as Error).message));
  const stored = { schema: 1 as const, platform: 'linux/arm64' as const, version: '0.3.0-dev.30', level: 5, imageId: image(1),
    sha256: 'a'.repeat(64), size: 1, rawSize: 1 };
  assert.equal(base.needsUpgrade(null), true);
  assert.equal(base.needsUpgrade(stored), true);
  assert.equal(base.needsUpgrade({ ...stored, level: 6 }), false);
  assert.deepEqual(await readdir(dir).catch(() => []), []);
});

test('the download goes by ranged segments with progress, checks sha256 and size, and stores the trusted base.json', async t => {
  const { channel, base, dir } = await setup(t);
  const archive = archiveOf(2500);
  channel.publish('0.3.0-dev.31', archive);
  const offer = await base.latest();
  const seen: number[] = [];
  const stored = await base.install(offer, { progress: ({ received, total }) => { assert.equal(total, 2500); seen.push(received); } });
  assert.deepEqual(channel.state.ranges, ['bytes=0-999', 'bytes=1000-1999', 'bytes=2000-2499']);
  assert.equal(seen.at(-1), 2500);
  assert.ok(seen.every((value, i) => i === 0 || value >= seen[i - 1]));
  assert.deepEqual(stored, offer.base);
  assert.deepEqual(await base.stored(), offer.base);
  const files = base.files(stored);
  assert.equal(files.base, join(dir, 'base.json'));
  assert.equal(files.archive, join(dir, `${offer.base.sha256}.tar.zst`));
  assert.deepEqual(JSON.parse(await readFile(files.base, 'utf8')), offer.base);
  assert.ok((await readFile(files.archive)).equals(archive));
  assert.deepEqual((await readdir(dir)).sort(), ['base.json', `${offer.base.sha256}.tar.zst`].sort());
});

test('a broken download resumes where it stopped: the next attempt asks only for the rest', async t => {
  const { channel, base, dir } = await setup(t);
  const archive = archiveOf(2500);
  channel.publish('0.3.0-dev.31', archive);
  const offer = await base.latest();
  // The second segment breaks after 300 bytes, then every retry finds no network: the attempt gives up.
  const fetchRange = channel.rangeFetch;
  let calls = 0;
  const flaky = new HostBase({ dir, envelopeFetch: channel.envelopeFetch, channel: () => channel.channel, segment: 1000, retryDelayMs: 1,
    retries: 2, rangeFetch: async (url, init) => {
      calls++;
      if (calls === 2) channel.state.cut = [300];
      if (calls > 2) throw new Error('offline');
      return fetchRange(url, init);
    } });
  await assert.rejects(flaky.install(offer), failsWith('offline'));
  assert.equal((await stat(join(dir, `${offer.base.sha256}.part`))).size, 1300);
  assert.equal(await base.stored(), null);
  channel.state.ranges = [];
  await base.install(offer);
  assert.deepEqual(channel.state.ranges, ['bytes=1300-2299', 'bytes=2300-2499']);
  assert.ok((await readFile(base.files(offer.base).archive)).equals(archive));
});

test('bytes that do not match the signed sha256 are thrown away and never used; the stored base stays', async t => {
  const { channel, base, dir } = await setup(t);
  const first = archiveOf(1500);
  channel.publish('0.3.0-dev.30', first);
  const old = await base.install(await base.latest());
  const good = archiveOf(1200, 11);
  const payload = channel.publish('0.3.0-dev.31', good);
  const offer = await base.latest();
  // The file on the channel is not the one the envelope signed.
  channel.publish('0.3.0-dev.31', archiveOf(1200, 13), { sha256: payload.sha256 });
  await assert.rejects(base.install(offer), (error: unknown) => failsWith('mismatch')(error) && /sha256/.test((error as Error).message));
  assert.deepEqual(await base.stored(), old);
  assert.deepEqual((await readdir(dir)).sort(), ['base.json', `${old.sha256}.tar.zst`].sort());
});

test('upgrading switches the stored base to the new image and drops the old archive and any stale partial download', async t => {
  const { channel, base, dir } = await setup(t);
  channel.publish('0.3.0-dev.30', archiveOf(900));
  const old = await base.install(await base.latest());
  await writeFile(join(dir, `${'e'.repeat(64)}.part`), 'stale');
  const next = archiveOf(1100, 5);
  channel.publish('0.3.0-dev.31', next);
  const offer = await base.latest();
  assert.notEqual(offer.base.imageId, old.imageId);
  const stored = await base.install(offer);
  assert.deepEqual(await base.stored(), stored);
  assert.equal(stored.version, '0.3.0-dev.31');
  assert.deepEqual((await readdir(dir)).sort(), ['base.json', `${stored.sha256}.tar.zst`].sort());
  assert.ok((await readFile(base.files(stored).archive)).equals(next));
});

test('a stored base whose archive is missing, cut short or whose base.json is not start.mjs\'s is no stored base', async t => {
  const { channel, base, dir } = await setup(t);
  channel.publish('0.3.0-dev.31', archiveOf(800));
  const stored = await base.install(await base.latest());
  const { archive, base: manifest } = base.files(stored);
  await writeFile(archive, 'short');
  assert.equal(await base.stored(), null);
  await rm(archive);
  assert.equal(await base.stored(), null);
  await mkdir(dir, { recursive: true });
  for (const bad of ['{', JSON.stringify({ ...stored, extra: 1 }), JSON.stringify({ ...stored, platform: 'linux/amd64' })]) {
    await writeFile(manifest, bad);
    assert.equal(await base.stored(), null, bad.slice(0, 30));
  }
});

test('a cancelled download stops at once, keeps what it has for the next attempt and stores nothing', async t => {
  const { channel, base, dir } = await setup(t);
  channel.publish('0.3.0-dev.31', archiveOf(3000));
  const offer = await base.latest();
  const controller = new AbortController();
  await assert.rejects(base.install(offer, { signal: controller.signal, progress: ({ received }) => {
    if (received >= 1000) controller.abort();
  } }), failsWith('cancelled'));
  assert.equal(await base.stored(), null);
  assert.ok((await stat(join(dir, `${offer.base.sha256}.part`))).size >= 1000);
});

test('a start gets its base: the stored one at or above the lowest level as is, none stored downloads, below it asks first', async t => {
  const { channel, dir } = await setup(t);
  const asked: [number, number][] = [];
  let answer = false;
  const make = (minLevel: number) => new HostBase({ dir, envelopeFetch: channel.envelopeFetch, rangeFetch: channel.rangeFetch,
    channel: () => channel.channel, segment: 1000, retryDelayMs: 1, minLevel });
  const ask = async (current: number, wanted: number) => { asked.push([current, wanted]); return answer; };
  channel.publish('0.3.0-dev.30', archiveOf(700), { level: 1 });
  // Nothing stored: the first start downloads without asking.
  const first = await make(1).ensure({ ask });
  assert.equal(first.version, '0.3.0-dev.30');
  assert.deepEqual(asked, []);
  // Stored and new enough: no channel read at all.
  channel.state.down = true;
  assert.deepEqual(await make(1).ensure({ ask }), first);
  channel.state.down = false;
  // An app that needs level 2: the stored level-1 image asks; declined, the start stops and says why.
  channel.publish('0.3.0-dev.31', archiveOf(900, 3), { level: 2 });
  await assert.rejects(make(2).ensure({ ask }), (error: unknown) => failsWith('declined')(error) &&
    /base level 1/.test((error as Error).message) && /base level 2/.test((error as Error).message) && /升级镜像/.test((error as Error).message));
  assert.deepEqual(asked, [[1, 2]]);
  assert.deepEqual(await make(2).stored(), first);
  answer = true;
  const upgraded = await make(2).ensure({ ask });
  assert.equal(upgraded.level, 2);
  assert.deepEqual(asked, [[1, 2], [1, 2]]);
  assert.deepEqual(await make(2).stored(), upgraded);
});
