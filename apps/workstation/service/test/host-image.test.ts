// carries: apps/workstation/service/host-image.ts apps/workstation/service/station.ts apps/workstation/service/host-info.ts
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createHostImage, hostImageCheckRoute, hostImageRoute, imageUpdateReasons, readImageFacts } from '../host-image.ts';
import type { ChannelImage, ImageChannelIdentity } from '../host-image.ts';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { HttpError, json } from '../http.ts';
import { createStation } from '../station.ts';
import { hostInfoRoute } from '../host-info.ts';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const keyId = 'test-0123456789abcdef';
const other = generateKeyPairSync('ed25519').privateKey;

function envelope(payload: Record<string, unknown>, key = privateKey, id = keyId) {
  const bytes = Buffer.from(JSON.stringify(payload));
  return JSON.stringify({ key: id, payload: bytes.toString('base64'), signature: sign(null, bytes, key).toString('base64') });
}

const installer = (version: string, extra: Record<string, unknown> = {}, base: Record<string, unknown> = {}) => ({
  schema: 2, kind: 'installer', channel: 'test', version, published: '2026-12-03T00:00:00Z',
  base: { version, level: 1, file: `polyforge-base-${version}-amd64.tar.zst`, size: 1, sha256: 'a'.repeat(64), ...base },
  file: `polyforge-host-installer-v${version}.tar.gz`, size: 29120, sha256: 'b'.repeat(64), ...extra,
});
const macApp = (version: string, extra: Record<string, unknown> = {}) => ({
  schema: 2, kind: 'mac-app', channel: 'test', version, published: '2026-12-03T00:00:00Z', arch: 'arm64', baseLevel: 1,
  file: `Polyforge-${version}-arm64.zip`, size: 3, sha256: 'c'.repeat(64), ...extra,
});
/** The channel's arm64 base (MACSPLIT, dev.31): what a Mac host's image check reads. */
const arm64Base = (version: string, extra: Record<string, unknown> = {}) => ({
  schema: 2, kind: 'base', channel: 'test', version, published: '2026-12-05T00:00:00Z', platform: 'linux/arm64', level: 1, stage0: 2,
  security: false, imageId: `sha256:${'e'.repeat(64)}`, rawSize: 9, file: `polyforge-base-${version}-arm64.tar.zst`, size: 3,
  sha256: 'd'.repeat(64), ...extra,
});

/** A channel server (files by path) and an image directory with base.json / channel.json / seed version as asked. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-image-'));
  const files = new Map<string, { status: number; body: string }>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    const file = files.get(req.url!);
    res.writeHead(file?.status ?? 404, { 'content-type': 'application/json' }).end(file?.body ?? '');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); await rm(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const channel: ImageChannelIdentity = { channel: 'test', origins: [origin], root: '/channels/test', keyId, publicKeyPem };
  const paths = { baseFile: join(root, 'base.json'), channelFile: join(root, 'channel.json'), seedVersionFile: join(root, 'seed', 'bundle-version') };
  const mImage = async (level = 1, version = '0.3.0-dev.26') => {
    await writeFile(paths.baseFile, JSON.stringify({ level, version, platform: 'linux/amd64', node: '24.22.2', mise: '2026.12.0' }));
    await writeFile(paths.channelFile, JSON.stringify(channel));
  };
  const legacyImage = async (seed = '0.3.0-dev.25') => {
    await rm(paths.baseFile, { force: true });
    await writeFile(paths.channelFile, JSON.stringify({ origin: 'http://198.51.100.30:30081', path: '/bundle/dev2', publicKeyPem }));
    await mkdir(join(root, 'seed'), { recursive: true });
    await writeFile(paths.seedVersionFile, `${seed}\n`);
  };
  const publish = (path: string, body: string, status = 200, root = 'test') => files.set(`/channels/${root}/${path}`, { status, body });
  return { root, origin, channel, paths, mImage, legacyImage, publish, requests };
}

/** The routes behind a server that authorizes every request, as station.ts mounts them. */
async function serve(t: TestContext, image: ReturnType<typeof createHostImage>) {
  const origin = new URL('http://127.0.0.1');
  const server = createServer((req, res) => {
    image.handle(req, res, new URL(req.url!, origin), { token: 'fixture', verify() {}, origin }).then(handled => {
      if (!handled) json(res, 404, { error: 'Not found.' });
    }, (error: unknown) => {
      if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
      else json(res, 500, { error: String(error) });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  origin.port = String((server.address() as AddressInfo).port);
  return (path: string, init?: RequestInit) => fetch(origin.origin + path, init);
}

const linuxHost = { stateHost: '/srv/pf/data/station', workspaceHost: '/srv/pf/work' };

test('image facts: base.json on an M image, the seed version on a legacy one, nothing on a development station', async t => {
  const f = await fixture(t);
  await f.mImage(1);
  // No `stage0` in base.json (M's): stage 0 version 1. PF_STATION_LAUNCHER plays no part (it stays m1 for good).
  assert.deepEqual(readImageFacts(f.paths), { kind: 'base', version: '0.3.0-dev.26', level: 1, platform: 'linux/amd64', stage0: 1 });
  await writeFile(f.paths.baseFile, JSON.stringify({ level: 1, version: '0.3.0-dev.30', platform: 'linux/amd64', stage0: 2 }));
  assert.deepEqual(readImageFacts(f.paths), { kind: 'base', version: '0.3.0-dev.30', level: 1, platform: 'linux/amd64', stage0: 2 });
  await writeFile(f.paths.baseFile, JSON.stringify({ level: 1, version: '0.3.0-dev.30', platform: 'linux/amd64', stage0: '2' }));
  assert.deepEqual(readImageFacts(f.paths), { kind: 'none' });
  await f.legacyImage('0.3.0-dev.25');
  // Under the old launcher too (no PF_STATION_LAUNCHER): the dev.26 banner's condition is not needed here.
  assert.deepEqual(readImageFacts(f.paths), { kind: 'legacy', version: '0.3.0-dev.25' });
  await writeFile(f.paths.seedVersionFile, 'garbage');
  assert.deepEqual(readImageFacts(f.paths), { kind: 'legacy', version: null });
  await rm(f.paths.channelFile);
  assert.deepEqual(readImageFacts(f.paths), { kind: 'none' });
  // A base.json that is not one: as no image.
  await writeFile(f.paths.baseFile, '{"level":0}');
  assert.deepEqual(readImageFacts(f.paths), { kind: 'none' });
});

test('an image update is due only for a legacy image, a higher base level, a newer stage 0 or a marked security update', () => {
  const image = { kind: 'base', version: '0.3.0-dev.26', level: 1, platform: 'linux/amd64', stage0: 1 } as const;
  const latest = (extra: Partial<ChannelImage> = {}): ChannelImage =>
    ({ version: '0.3.0-dev.30', release: '0.3.0-dev.30', level: 1, stage0: 1, security: false, published: '2026-12-03T00:00:00Z', ...extra });
  // A newer full release alone (its image rebuilt for a new seed): no image update, the Bundle update brings it.
  assert.deepEqual(imageUpdateReasons(image, latest()), []);
  assert.deepEqual(imageUpdateReasons(image, latest({ level: 2 })), ['base-level']);
  assert.deepEqual(imageUpdateReasons(image, latest({ stage0: 2 })), ['stage0']);
  assert.deepEqual(imageUpdateReasons({ ...image, stage0: 2 }, latest({ stage0: 2 })), []);
  assert.deepEqual(imageUpdateReasons(image, latest({ security: true })), ['security']);
  // A security flag on the image the host already runs (or an older one) is no update.
  assert.deepEqual(imageUpdateReasons(image, latest({ security: true, version: '0.3.0-dev.26' })), []);
  assert.deepEqual(imageUpdateReasons(image, latest({ level: 2, stage0: 3, security: true })), ['base-level', 'stage0', 'security']);
  assert.deepEqual(imageUpdateReasons({ kind: 'legacy', version: '0.3.0-dev.25' }, null), ['legacy']);
  assert.deepEqual(imageUpdateReasons(image, null), []);
});

test('GET /api/host/image: the facts without the network; no query, GET only', async t => {
  const f = await fixture(t);
  await f.mImage(1);
  const get = await serve(t, createHostImage({ ...f.paths, host: linuxHost,
    fetchEnvelope: async () => { throw new Error('no network for the facts'); } }));
  const response = await get(hostImageRoute);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { image: { kind: 'base', version: '0.3.0-dev.26', level: 1, platform: 'linux/amd64', stage0: 1 },
    host: { platform: 'linux', dataDir: '/srv/pf/data' } });
  assert.equal((await get(`${hostImageRoute}?for=image`)).status, 400);
  assert.equal((await get(`${hostImageCheckRoute}?x=1`)).status, 400);
  assert.equal((await get(hostImageRoute, { method: 'POST' })).status, 405);
  assert.equal((await get(`${hostImageRoute}/other`)).status, 404);
});

test('check on an M Linux host: the signed installer envelope, the verdict, and the Bundle\'s requires.base gate', async t => {
  const f = await fixture(t);
  await f.mImage(1);
  let bundle: Record<string, unknown> | undefined = { latest: '0.3.0-dev.30', upgradable: true, blocked: undefined };
  const image = createHostImage({ ...f.paths, host: linuxHost, checkBundle: async () => bundle });
  const get = await serve(t, image);
  const check = async () => {
    const response = await get(hostImageCheckRoute);
    return { status: response.status, body: await response.json() as Record<string, any> };
  };

  // A newer full release with the same base level: 「镜像已是最新」.
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.30')));
  let answer = await check();
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.update, { available: false, reasons: [] });
  assert.deepEqual(answer.body.latest, { version: '0.3.0-dev.30', release: '0.3.0-dev.30', level: 1, stage0: 1, security: false,
    published: '2026-12-03T00:00:00Z',
    installer: { url: `${f.origin}/channels/test/installer/polyforge-host-installer-v0.3.0-dev.30.tar.gz`,
      file: 'polyforge-host-installer-v0.3.0-dev.30.tar.gz', sha256: 'b'.repeat(64), size: 29120 } });
  assert.deepEqual(answer.body.bundle, { latest: '0.3.0-dev.30', requiredBase: null, blocked: null });
  assert.deepEqual(answer.body.host, { platform: 'linux', dataDir: '/srv/pf/data' });

  // The newest Bundle needs base level 2 and the channel's image has it: an image update, and why.
  bundle = { latest: '0.3.0-dev.40', upgradable: false, blocked: 'base-required', requiredBase: 2 };
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.40', {}, { level: 2 })));
  answer = await check();
  assert.deepEqual(answer.body.update, { available: true, reasons: ['base-level'] });
  assert.deepEqual(answer.body.bundle, { latest: '0.3.0-dev.40', requiredBase: 2, blocked: 'base-required' });

  // The Bundle needs level 2 but the channel has no such image yet: no image update to offer (the page says it is coming).
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.40')));
  answer = await check();
  assert.deepEqual(answer.body.update, { available: false, reasons: [] });
  assert.equal(answer.body.bundle.requiredBase, 2);

  // The envelope fields base.stage0 and security (SPLIT §4.5).
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.41', { security: true }, { stage0: 2 })));
  assert.deepEqual((await check()).body.update, { available: true, reasons: ['stage0', 'security'] });
  // An installer release that carries an older image (installer version ≠ image version): the image's version shows.
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.42', {}, { version: '0.3.0-dev.26' })));
  answer = await check();
  assert.deepEqual([answer.body.latest.version, answer.body.latest.release, answer.body.update.available], ['0.3.0-dev.26', '0.3.0-dev.42', false]);
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.41', { security: 'yes' })));
  assert.deepEqual(await check(), { status: 502, body: { error: '更新频道的清单无效，已停止检查。', code: 'manifest-invalid' } });

  // A Bundle check that fails is no answer; the image check still answers.
  bundle = undefined;
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.30')));
  answer = await check();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.bundle, null);
});

test('check reads the channel the Bundle check named: its root and payload channel, the image\'s key and origins', async t => {
  const f = await fixture(t);
  await f.mImage(1);
  const get = await serve(t, createHostImage({ ...f.paths, host: linuxHost,
    checkBundle: async () => ({ latest: '0.3.0-rc.3', upgradable: true, blocked: null, requiredBase: 1, channel: 'rc' }) }));
  const check = async () => { const response = await get(hostImageCheckRoute); return { status: response.status, body: await response.json() as Record<string, any> }; };
  f.publish('installer/manifest.json', envelope(installer('0.3.0-rc.3')));
  f.publish('installer/manifest.json', envelope(installer('0.3.0-rc.3')), 200, 'rc');
  // Signed for the image's channel, served under the chosen one: refused.
  assert.equal((await check()).body.code, 'manifest-invalid');
  f.publish('installer/manifest.json', envelope(installer('0.3.0-rc.3', { channel: 'rc' })), 200, 'rc');
  const answer = await check();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.latest.installer.url, `${f.origin}/channels/rc/installer/polyforge-host-installer-v0.3.0-rc.3.tar.gz`);
  assert.ok(f.requests.every(path => path.startsWith('/channels/rc/')), f.requests.join());
});

test('check refuses an envelope signed with another key, a bad signature and an unreachable channel', async t => {
  const f = await fixture(t);
  await f.mImage(1);
  const get = await serve(t, createHostImage({ ...f.paths, host: linuxHost }));
  const check = async () => {
    const response = await get(hostImageCheckRoute);
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.30'), other));
  assert.deepEqual(await check(), { status: 502, body: { error: '更新频道的签名校验失败，已停止检查。', code: 'signature-invalid' } });
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.30'), privateKey, 'other-0123456789abcdef'));
  assert.equal((await check()).body.code, 'signature-invalid');
  // Another channel's payload.
  f.publish('installer/manifest.json', envelope({ ...installer('0.3.0-dev.30'), channel: 'dev' }));
  assert.equal((await check()).body.code, 'manifest-invalid');
  // A file name that does not match the version.
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.30', { file: 'evil.tar.gz' })));
  assert.equal((await check()).body.code, 'manifest-invalid');
  f.publish('installer/manifest.json', 'oops', 500);
  assert.deepEqual(await check(), { status: 502, body: { error: '无法连接更新频道，请稍后重试。', code: 'channel-unavailable' } });
  // No installer published yet: no newer image, nothing to offer.
  f.publish('installer/manifest.json', '', 404);
  const none = await check();
  assert.equal(none.status, 200);
  assert.deepEqual((none.body as Record<string, unknown>).latest, null);
  assert.deepEqual((none.body as Record<string, unknown>).update, { available: false, reasons: [] });
});

test('check on a legacy image: always an update (the migration), read from the new channel the image cannot name', async t => {
  const f = await fixture(t);
  await f.legacyImage('0.3.0-dev.25');
  // The same Bundle as an M host (dev.26 under the old launcher): no PF_STATION_LAUNCHER.
  const get = await serve(t, createHostImage({ ...f.paths, host: linuxHost, migration: f.channel,
    checkBundle: async () => ({ latest: '0.3.0-dev.26', upgradable: false }) }));
  f.publish('installer/manifest.json', envelope(installer('0.3.0-dev.26')));
  const response = await get(hostImageCheckRoute);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, any>;
  assert.deepEqual(body.image, { kind: 'legacy', version: '0.3.0-dev.25' });
  assert.deepEqual(body.update, { available: true, reasons: ['legacy'] });
  assert.equal(body.latest.installer.file, 'polyforge-host-installer-v0.3.0-dev.26.tar.gz');
  assert.ok(f.requests.includes('/channels/test/installer/manifest.json'));
  // The new channel unreachable (a host without the internet, the release smoke's network): still the migration, and why
  // the installer is unknown.
  f.publish('installer/manifest.json', 'down', 503);
  const offline = await get(hostImageCheckRoute);
  assert.equal(offline.status, 200);
  assert.deepEqual(await offline.json(), { image: { kind: 'legacy', version: '0.3.0-dev.25' }, host: { platform: 'linux', dataDir: '/srv/pf/data' },
    latest: null, update: { available: true, reasons: ['legacy'] }, bundle: { latest: '0.3.0-dev.26', requiredBase: null, blocked: null },
    channelError: { code: 'channel-unavailable', message: '无法连接更新频道，请稍后重试。' } });
});

test('check on a Mac host reads the signed base/arm64 envelope (MACSPLIT); a development station has nothing to check', async t => {
  const f = await fixture(t);
  await f.mImage(1);
  const mac = await serve(t, createHostImage({ ...f.paths, host: {} }));
  // The Mac app no longer carries the image: its envelope is not what the image check reads.
  f.publish('mac/manifest.json', envelope(macApp('0.3.0-dev.31', { baseLevel: 9 })));
  let body = await (await mac(hostImageCheckRoute)).json() as Record<string, any>;
  assert.deepEqual(body.host, { platform: 'mac', dataDir: null });
  assert.equal(body.latest, null);
  assert.deepEqual(body.update, { available: false, reasons: [] });
  f.publish('base/arm64/manifest.json', envelope(arm64Base('0.3.0-dev.31', { stage0: 1 })));
  body = await (await mac(hostImageCheckRoute)).json() as Record<string, any>;
  assert.deepEqual(body.latest, { version: '0.3.0-dev.31', release: '0.3.0-dev.31', level: 1, stage0: 1, security: false,
    published: '2026-12-05T00:00:00Z' });
  assert.deepEqual(body.update, { available: false, reasons: [] });
  f.publish('base/arm64/manifest.json', envelope(arm64Base('0.3.0-dev.32', { level: 2 })));
  body = await (await mac(hostImageCheckRoute)).json() as Record<string, any>;
  assert.deepEqual(body.update, { available: true, reasons: ['base-level', 'stage0'] });
  // Only a linux/arm64 base.
  f.publish('base/arm64/manifest.json', envelope(arm64Base('0.3.0-dev.32', { platform: 'linux/amd64' })));
  const wrong = await mac(hostImageCheckRoute);
  assert.equal(wrong.status, 502);
  assert.equal((await wrong.json() as Record<string, unknown>).code, 'manifest-invalid');

  // base.json without a readable channel.json: nothing to check against.
  await rm(f.paths.channelFile);
  const refused = await mac(hostImageCheckRoute);
  assert.equal(refused.status, 502);
  assert.equal((await refused.json() as Record<string, unknown>).code, 'channel-invalid');
  await rm(f.paths.baseFile);
  const response = await mac(hostImageCheckRoute);
  assert.equal(response.status, 502);
  assert.equal((await response.json() as Record<string, unknown>).code, 'no-image');
});

// Inside a host image (its own test runs) the real image files answer instead.
const noImage = { skip: existsSync('/opt/polyforge/bootstrap/base.json') || existsSync('/opt/polyforge/bootstrap/channel.json') };
test('the station mounts both routes behind its login: 401 without it, the facts with it, 400 for a query (the dev.26 banner\'s failure)', noImage, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-image-station-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'state'));
  await mkdir(join(root, 'work'));
  const password = 'host-image-fixture';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1', PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'absent-pf'),
    PF_STATION_STATE_HOST: '/srv/pf/data/station', PF_STATION_WORKSPACE_HOST: '/srv/pf/work' });
  const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  config.origin.port = String((station.server.address() as AddressInfo).port);
  const origin = config.origin.origin;
  const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ password }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  assert.equal((await fetch(origin + hostImageRoute)).status, 401);
  const facts = await fetch(origin + hostImageRoute, { headers: { cookie } });
  assert.equal(facts.status, 200);
  // This test machine has no /opt/polyforge/bootstrap: a development station, on a Linux host by its host directories.
  assert.deepEqual(await facts.json(), { image: { kind: 'none' }, host: { platform: 'linux', dataDir: '/srv/pf/data' } });
  assert.equal((await fetch(`${origin}${hostImageRoute}?for=image`, { headers: { cookie } })).status, 400);
  const check = await fetch(origin + hostImageCheckRoute, { headers: { cookie } });
  assert.equal(check.status, 502);
  assert.equal((await check.json() as Record<string, unknown>).code, 'no-image');
  // 开发版 and the channel: the host login only (a step agent holds none); a POST is admitted as a write; no image, no choice.
  assert.equal((await fetch(origin + hostInfoRoute)).status, 401);
  assert.deepEqual(await (await fetch(origin + hostInfoRoute, { headers: { cookie } })).json(), { dev: null, channel: null, choices: [] });
  const post = (body: unknown, headers: Record<string, string> = { cookie, origin }) => fetch(origin + hostInfoRoute,
    { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ channel: 'rc' }, { origin })).status, 401);
  assert.equal((await post({ channel: 'rc' }, { cookie, origin: 'http://evil.test' })).status, 403);
  assert.equal((await post({ channel: 'stable' })).status, 400);
  assert.equal((await post({ dev: true })).status, 409);
  assert.equal(existsSync(join(root, 'state', 'components', 'host-info.json')), false);
});
