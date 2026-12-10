// carries: apps/workstation/launcher/{common,tree,envelope,channel,hub,switch,transition,legacy-home,components}.mjs
// Unit cases without servers: versions, the idle preflight, pf-tree-v1 against the CONTRACT vectors, the vendored
// envelope against channel/envelope.mjs, the image channel.json, the hub journal repair (ported from the dev.25
// runtime.test.mjs), the snapshot space gate, the seed decision, revertHub, transition records, switch outcomes, the
// harness-configuration move, and the state files staying 0600 under stage 1's umask 022.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createConnection, createServer, Socket } from 'node:net';
import { once } from 'node:events';
import * as original from '../../channel/envelope.mjs';
import { bundlePayload, channelsFrom, effectiveOrigins, readChannels, readHostInfo } from '../channel.mjs';
import { newer, writeAtomic } from '../common.mjs';
import { idleStatus, ingress, listen, stationRetryMs } from '../components.mjs';
import * as vendored from '../envelope.mjs';
import { hubSnapshotFits, listQuarantine, repairHub, revertHub } from '../hub.mjs';
import { adoptLegacyHome } from '../legacy-home.mjs';
import { seedRefusal, upgradeAnswer, waitOutcome } from '../switch.mjs';
import { releaseTrees, treeManifest } from '../tree.mjs';
import { readTransition, requestTransition, settleTransition } from '../transition.mjs';
import { directory, fixtureAihub, fixturePf, here } from './fixtures.mjs';
import { needRoot } from '../../test-host.mjs';

const vectors = JSON.parse(readFileSync(join(here, '../../boot/test/vectors/vectors.json'), 'utf8'));

function location(root) {
  const c = join(root, 'components');
  return { state: root, root: c, releases: join(c, 'releases'), selection: join(c, 'selection.json'), transition: join(c, 'transition.json'),
    bootState: join(c, 'boot-state.json'), downloads: join(c, 'downloads'), control: join(c, 'control.sock'),
    config: join(root, 'config/cli.toml'), data: join(root, 'data'), aihub: join(root, 'aihub'), tailscale: join(root, 'tailscale') };
}

// A volume with release `version` (the fixture pf as bin/pf, the fixture AIHub it hands `pf aihub` to); both log to
// log.jsonl and read <root>/fixture.json, as in the dev.25 cases.
async function volume(t, version = '0.3.0-dev.2') {
  const root = await directory(t);
  const paths = location(root);
  const current = { version, id: randomUUID() };
  await mkdir(join(paths.releases, current.id, 'bin'), { recursive: true });
  await writeFile(join(paths.releases, current.id, 'bin/pf'), fixturePf('v0.2.4'), { mode: 0o755 });
  await mkdir(join(paths.releases, current.id, 'station/aihub'), { recursive: true });
  await writeFile(join(paths.releases, current.id, 'station/aihub/aihub'), fixtureAihub, { mode: 0o755 });
  await mkdir(dirnameOf(paths.config), { recursive: true });
  await writeFile(paths.config, '');
  const log = join(root, 'log.jsonl');
  const saved = { FIXTURE_LOG: process.env.FIXTURE_LOG, PF_STATION_STATE: process.env.PF_STATION_STATE };
  Object.assign(process.env, { FIXTURE_LOG: log, PF_STATION_STATE: root });
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const ran = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { root, paths, current, log, ran };
}
const dirnameOf = path => path.slice(0, path.lastIndexOf('/'));

// Materialises vector entries (vectors.json entryFormat: type file|dir|symlink|fifo; path or pathB64 (raw bytes);
// text or b64; mode octal) under dir.
function materialise(dir, entries) {
  for (const entry of entries) {
    const rel = entry.pathB64 !== undefined ? Buffer.from(entry.pathB64, 'base64') : Buffer.from(entry.path);
    const path = Buffer.concat([Buffer.from(`${dir}/`), rel]);
    const parent = path.subarray(0, path.lastIndexOf(0x2f));
    mkdirSync(parent, { recursive: true });
    if (entry.type === 'dir') mkdirSync(path, { recursive: true });
    else if (entry.type === 'symlink') symlinkSync(entry.target, path);
    else if (entry.type === 'fifo') spawnSync('mkfifo', [path.toString()]);
    else {
      writeFileSync(path, entry.b64 !== undefined ? Buffer.from(entry.b64, 'base64') : entry.text ?? '');
      if (entry.mode) chmodSync(path, parseInt(entry.mode, 8));
    }
  }
}

test('the ingress pipes each connection to the station with Nagle off on both legs: small event frames go out at once', async t => {
  const calls = [];
  const original = Socket.prototype.setNoDelay;
  Socket.prototype.setNoDelay = function (on) { calls.push({ socket: this, on }); return original.call(this, on); };
  t.after(() => { Socket.prototype.setNoDelay = original; });
  // A stand-in station on an ephemeral loopback port: the station's own port is never touched.
  const station = createServer(socket => socket.pipe(socket));
  await listen(station, 0, '127.0.0.1');
  const front = ingress({ host: '127.0.0.1', port: station.address().port });
  front.expose();
  await listen(front.proxy, 0, '127.0.0.1');
  t.after(() => { front.hide(); front.proxy.close(); station.close(); });
  const client = createConnection({ host: '127.0.0.1', port: front.proxy.address().port });
  await once(client, 'connect');
  client.write('ping');
  const [echo] = await once(client, 'data');
  assert.equal(String(echo), 'ping');
  client.destroy();
  // The proxy's two sockets (its accepted one and its connection to the station), each set once, to true.
  const own = calls.filter(call => call.socket !== client && call.on === true);
  assert.equal(own.length, 2, `${calls.length} setNoDelay calls`);
  assert.ok(own.some(call => call.socket.remotePort === station.address().port), 'the station leg');
});

test('versions use SemVer precedence and match the publisher syntax', () => {
  assert.equal(newer('0.3.0-dev.10', '0.3.0-dev.2'), true);
  assert.equal(newer('0.3.0', '0.3.0-dev.99'), true);
  assert.equal(newer('v0.3.0+build.2', '0.3.0+build.1'), false);
  assert.equal(newer('0.3.0-dev.3', '0.3.0'), false);
});

test('idle preflight reads v0.2.4 aggregate status and refuses missing evidence', () => {
  const idle = { jobs: [], queue: { pending: 0, running: 0, max_concurrent: 4 }, tasks: { running: 0, limit: 2 },
    background_model_calls: { running: 0, bound: 2 }, cells: [{ profile: 'default', running: 0, pending: 0 }] };
  assert.equal(idleStatus(idle), true);
  assert.equal(idleStatus({ ...idle, jobs: [{ status: 'recovering' }] }), false);
  assert.equal(idleStatus({ ...idle, tasks: { running: 1 } }), false);
  assert.equal(idleStatus({ ...idle, cells: [...idle.cells, { running: 0, pending: 1 }] }), false);
  assert.throws(() => idleStatus({ ...idle, tasks: undefined }), /daemon-idle-unconfirmed/);
  assert.throws(() => idleStatus({ ...idle, cells: [] }), /daemon-idle-unconfirmed/);
});

// A `pf pause`d job keeps its record in jobs[] with status `paused` but holds no agent and no slot, so the counts
// stay 0. Only a settled pause (`pause_settled: true` — its close finished) is idle; the daemon's upgrade drain asks
// the same (G daemon/upgradedrain.go upgradeIdle, runtime JobInfo.PauseSettled).
test('idle preflight lets an upgrade pass when every remaining job is a settled pause', () => {
  const idle = { jobs: [], queue: { pending: 0, running: 0, max_concurrent: 4 }, tasks: { running: 0, limit: 2 },
    background_model_calls: { running: 0, bound: 2 }, cells: [{ profile: 'default', running: 0, pending: 0 }] };
  const paused = { work_item_id: 'wi-1', profile: 'default', status: 'paused', pause_settled: true };
  assert.equal(idleStatus(idle), true);
  assert.equal(idleStatus({ ...idle, jobs: [paused, { ...paused, work_item_id: 'wi-2' }] }), true);
  // a pause still ending (its SessionEnd on the wire, pending, parked) carries no pause_settled
  const { pause_settled: _, ...ending } = paused;
  assert.equal(idleStatus({ ...idle, jobs: [paused, { ...ending, work_item_id: 'wi-2' }] }), false);
  assert.equal(idleStatus({ ...idle, jobs: [{ ...paused, pause_settled: 'true' }] }), false);
  for (const status of ['running', 'claiming', 'recovering', 'sealing', 'end_pending', 'done']) {
    assert.equal(idleStatus({ ...idle, jobs: [paused, { ...paused, work_item_id: 'wi-2', status }] }), false, status);
  }
  assert.equal(idleStatus({ ...idle, jobs: [paused, { work_item_id: 'wi-2' }] }), false);
  assert.equal(idleStatus({ ...idle, jobs: [paused], queue: { ...idle.queue, pending: 1 } }), false);
  assert.equal(idleStatus({ ...idle, jobs: [paused], cells: [{ profile: 'default', running: 0, pending: 1 }] }), false);
});

test('pf-tree-v1 gives every CONTRACT vector its manifest and tree, and rejects every error vector (§I2.5)', async t => {
  const root = await directory(t);
  for (const vector of vectors.tree) {
    const dir = mkdtempSync(join(root, 'v-'));
    materialise(dir, vector.entries);
    const manifest = await treeManifest(dir, vector.root);
    assert.equal(manifest.toString('utf8'), vector.manifest ?? Buffer.from(vector.manifestBase64 ?? '', 'base64').toString('utf8'), vector.name);
    assert.equal((await import('node:crypto')).createHash('sha256').update(manifest).digest('hex'), vector.tree, vector.name);
  }
  for (const vector of vectors.treeErrors) {
    const dir = mkdtempSync(join(root, 'e-'));
    try { materialise(dir, vector.entries); } catch { continue; /* the file system refuses the name itself */ }
    await assert.rejects(treeManifest(dir, vector.root), /release-layout-invalid/, vector.name);
  }
  const release = mkdtempSync(join(root, 'r-'));
  materialise(release, vectors.release.entries);
  writeFileSync(join(release, '.release.json'), vectors.release.releaseJson);
  assert.deepEqual(await releaseTrees(release, { withRelease: true }), vectors.release.trees);
  for (const vector of vectors.releaseErrors) {
    const dir = mkdtempSync(join(root, 'x-'));
    materialise(dir, vector.entries);
    await assert.rejects(releaseTrees(dir), /release-layout-invalid/, vector.name);
  }
});

test('the vendored envelope verifier agrees with channel/envelope.mjs on good and broken envelopes', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const payload = Buffer.from(JSON.stringify({ schema: 2, kind: 'bundle', channel: 'test', version: '0.3.0-dev.3', published: '2026-12-03T00:00:00Z' }));
  const good = original.createEnvelope(payload, privateKey, 'test');
  const parsed = JSON.parse(good);
  const variants = [good, Buffer.from(JSON.stringify({ ...parsed, signature: parsed.signature.replace(/^./, c => c === 'A' ? 'B' : 'A') })),
    Buffer.from(JSON.stringify({ ...parsed, key: 'test-0000000000000000' })), Buffer.from(JSON.stringify({ ...parsed, extra: 1 })),
    Buffer.from('{'), Buffer.from(JSON.stringify({ ...parsed, payload: Buffer.from('{"schema":0}').toString('base64') })),
    Buffer.from(vectors.release.releaseJson ? JSON.stringify(JSON.parse(vectors.release.releaseJson).envelope) : '{}')];
  for (const bytes of variants) {
    for (const key of [publicKey, vectors.release.publicKeyPem]) {
      const outcome = verify => { try { return verify(bytes, key, {}).payloadBytes.toString('hex'); } catch (error) { return `error ${error.message}`; } };
      assert.equal(outcome(vendored.verifyEnvelope), outcome(original.verifyEnvelope));
    }
  }
  assert.equal(vendored.keyIdFor(publicKey, 'dev'), original.keyIdFor(publicKey, 'dev'));
});

test('the image channel.json must be the new format with a key id naming its key (CONTRACT §I6.2)', async t => {
  const root = await directory(t);
  const { publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const good = { channel: 'dev', origins: ['https://dl.example.test', 'http://127.0.0.1:8080'], root: '/channels/dev',
    keyId: vendored.keyIdFor(publicKey, 'dev'), publicKeyPem };
  const read = value => { writeFileSync(join(root, 'channel.json'), JSON.stringify(value)); return readChannels(root, null)[0]; };
  assert.deepEqual(Object.keys(read(good)).sort(), ['arch', 'channel', 'image', 'key', 'keyId', 'origins', 'root']);
  for (const bad of [{ origin: 'http://198.51.100.30:30081', path: '/bundle/dev2', publicKeyPem }, { ...good, keyId: 'dev-0000000000000000' },
    { ...good, extra: true }, { ...good, origins: ['https://dl.example.test/'] }, { ...good, origins: [] }, { ...good, root: 'channels' },
    { ...good, origins: ['ftp://dl.example.test'] }]) {
    assert.throws(() => read(bad), /channel-invalid/, JSON.stringify(bad).slice(0, 80));
  }
  const channel = read(good);
  const payload = { schema: 2, kind: 'bundle', channel: 'dev', version: '0.3.0-dev.3', platform: `linux/${channel.arch}`, requires: { base: 1 },
    components: ['pf', 'runtime', 'station', 'web', 'workflows'].map(name => ({ name, sha256: 'a'.repeat(64), size: 1, expanded: 1, tree: 'b'.repeat(64) })) };
  assert.equal(bundlePayload(payload, channel).requiredBase, 1);
  assert.deepEqual(bundlePayload({ ...payload, origins: ['https://mirror.example.test'] }, channel).origins, ['https://mirror.example.test']);
  // origins override: https only, else ignored (the release stays valid).
  assert.equal(bundlePayload({ ...payload, origins: ['http://mirror.example.test'] }, channel).origins, undefined);
  for (const bad of [{ ...payload, platform: 'linux/riscv64' }, { ...payload, requires: { base: 0 } }, { ...payload, components: payload.components.slice(1) },
    { ...payload, channel: 'stable' }, { ...payload, schema: 1 }, { ...payload, components: [...payload.components.slice(1), { ...payload.components[0], tree: 'x' }] }]) {
    assert.throws(() => bundlePayload(bad, channel), /manifest-invalid/);
  }
  // Given the image's level, a payload that needs a higher one is answered before its components are read: a newer
  // layout is base-required, not manifest-invalid.
  const later = { ...payload, requires: { base: 9 }, components: [{ name: 'tomorrow' }] };
  assert.throws(() => bundlePayload(later, channel), /manifest-invalid/);
  assert.deepEqual(bundlePayload(later, channel, 5), { version: '0.3.0-dev.3', requiredBase: 9, components: [] });
  assert.throws(() => bundlePayload(later, channel, 9), /manifest-invalid/);
});

test('the host\'s channel and every steadier one are read, moving only the root and the payload channel; a running release of any channel keeps its origins', async t => {
  const root = await directory(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = vendored.keyIdFor(publicKey, 'dev');
  writeFileSync(join(root, 'channel.json'), JSON.stringify({ channel: 'rc', origins: ['https://dl.example.test'], root: '/channels/rc', keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) }));
  // host-info.json: exactly {schema 1, dev, channel}, 开发版 only on a dev host (service/host-info.ts writes the same).
  const info = join(root, 'host-info.json');
  assert.equal(readHostInfo(info), undefined);
  for (const [text, expected] of [['{"schema":1,"dev":true,"channel":"dev"}', { dev: true, channel: 'dev' }],
    ['{"schema":1,"dev":false,"channel":"release"}\n', { dev: false, channel: 'release' }], ['{"schema":1,"dev":false,"channel":"dev"}', undefined],
    ['{"schema":2,"dev":true,"channel":"rc"}', undefined], ['{"schema":1,"dev":"no","channel":"rc"}', undefined],
    ['{"schema":1,"dev":true,"channel":"rc","x":1}', undefined], ['{"schema":1,"dev":true,"channel":"stable"}', undefined], ['dev\n', undefined]]) {
    writeFileSync(info, text);
    assert.deepEqual(readHostInfo(info), expected, text);
  }
  assert.deepEqual(['release', 'rc', 'dev'].map(channelsFrom), [['release'], ['rc', 'release'], ['dev', 'rc', 'release']]);
  // null, not undefined: undefined would take the default, this machine's own host-info.json.
  const [image] = readChannels(root, null);
  assert.deepEqual([image.channel, image.root, image.image], ['rc', '/channels/rc', 'rc']);
  const all = readChannels(root, { dev: true, channel: 'dev' });
  assert.deepEqual(all.map(c => [c.channel, c.root, c.image, c.keyId, c.origins]), [['dev', '/channels/dev', 'rc', keyId, ['https://dl.example.test']],
    ['rc', '/channels/rc', 'rc', keyId, ['https://dl.example.test']], ['release', '/channels/release', 'rc', keyId, ['https://dl.example.test']]]);
  assert.deepEqual(readChannels(root, { dev: false, channel: 'release' }).map(c => c.root), ['/channels/release']);
  const dev = all[0];
  const payload = { schema: 2, kind: 'bundle', channel: 'rc', version: '0.3.0-rc.4', platform: `linux/${dev.arch}`, published: '2026-12-09T00:00:00Z',
    requires: { base: 1 }, origins: ['https://mirror.example.test'],
    components: ['pf', 'runtime', 'station', 'web', 'workflows'].map(name => ({ name, sha256: 'a'.repeat(64), size: 1, expanded: 1, tree: 'b'.repeat(64) })) };
  assert.throws(() => bundlePayload(payload, dev), /manifest-invalid/);
  const release = join(root, 'release');
  mkdirSync(release);
  for (const channel of ['rc', 'release', 'beta']) {
    const envelope = JSON.parse(original.createEnvelope(Buffer.from(JSON.stringify({ ...payload, channel })), privateKey, 'dev').toString());
    writeFileSync(join(release, '.release.json'), JSON.stringify({ schema: 1, envelope }));
    assert.deepEqual(effectiveOrigins(dev, release), channel === 'beta' ? ['https://dl.example.test'] : ['https://mirror.example.test', 'https://dl.example.test'], channel);
  }
});

// repairHub at each journal phase a killed container can leave: before the candidate touched the store the
// snapshot goes and the data stays; after, the current pf restores it; a committed switch keeps its snapshot.
for (const [phase, committed] of [['snapshot', false], ['snapshotted', false], ['candidate-touched', false], ['candidate-touched', true]]) {
  test(`repair settles a journal left at ${phase}${committed ? ' after the commit' : ''}`, async t => {
    const { paths, current, ran } = await volume(t);
    const name = '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3';
    const candidate = { version: '0.3.0-dev.3', id: randomUUID() };
    const hub = paths.aihub;
    await mkdir(join(hub, 'data'), { recursive: true });
    await writeFile(join(hub, 'data/aihub.db'), 'store\nmigrated v0.3.1\n');
    await writeFile(join(hub, 'data/schema.json'), JSON.stringify({ versions: ['v0.3.0', 'v0.3.1'] }));
    await mkdir(join(hub, 'snapshots', phase === 'snapshot' ? `${name}.partial` : name), { recursive: true });
    if (phase !== 'snapshot') {
      await writeFile(join(hub, 'snapshots', name, 'aihub.db'), 'store\n');
      await writeFile(join(hub, 'snapshots', name, 'schema.json'), JSON.stringify({ versions: ['v0.3.0'] }));
      await writeFile(join(hub, 'snapshots', name, 'manifest.json'), '{}');
    }
    await writeFile(join(hub, 'upgrade.json'), JSON.stringify({ pending: candidate, from: current, phase, snapshot: name }));
    // The running release: the candidate after a commit, else the one the switch left.
    if (committed) await mkdir(join(paths.releases, candidate.id), { recursive: true });
    await repairHub(paths, committed ? candidate : current);
    const restored = phase === 'candidate-touched' && !committed;
    assert.deepEqual((await ran()).map(entry => entry.restore ? `restore ${entry.restore} aside ${entry.aside}` : JSON.stringify(entry)),
      restored ? [`restore ${name} aside ${name}`] : []);
    await assert.rejects(stat(join(hub, 'upgrade.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(hub, 'restore.json')), { code: 'ENOENT' });
    assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), restored ? 'store\n' : 'store\nmigrated v0.3.1\n');
    assert.deepEqual(await readdir(join(hub, 'snapshots')), phase.startsWith('snapshot') ? [] : [name]);
    if (restored) assert.equal(await readFile(join(hub, 'quarantine', name, 'aihub.db'), 'utf8'), 'store\nmigrated v0.3.1\n');
  });
}

// The same switch killed after the candidate created the store: the next start moves it to quarantine.
test('repair moves aside a store the candidate created when the hub had none before the switch', async t => {
  const { paths, current, ran } = await volume(t);
  const hub = paths.aihub;
  await mkdir(join(hub, 'data'), { recursive: true });
  await writeFile(join(hub, 'data/aihub.db'), 'store\n');
  await writeFile(join(hub, 'data/schema.json'), JSON.stringify({ versions: ['v0.3.0', 'v0.3.1'] }));
  await writeFile(join(hub, 'upgrade.json'), JSON.stringify({ pending: { version: '0.3.0-dev.3', id: randomUUID() },
    from: current, phase: 'candidate-touched', snapshot: null }));
  await repairHub(paths, current);
  assert.deepEqual(await ran(), []);
  await assert.rejects(stat(join(hub, 'upgrade.json')), { code: 'ENOENT' });
  await assert.rejects(stat(join(hub, 'data')), { code: 'ENOENT' });
  const [aside] = await readdir(join(hub, 'quarantine'));
  assert.match(aside, /^\d{8}T\d{6}Z-0\.3\.0-dev\.2-to-0\.3\.0-dev\.3$/);
  assert.deepEqual(JSON.parse(await readFile(join(hub, 'quarantine', aside, 'schema.json'), 'utf8')).versions, ['v0.3.0', 'v0.3.1']);
});

// The room an upgrade needs beside the hub's store: the snapshot and, should the candidate fail, the restore's copy of
// it, i.e. 2.2 × what a snapshot copies plus 64 MiB. On a 200 MiB tmpfs with a sparse store, 50 MiB fits (174 MiB)
// and 64 MiB does not (204.8 MiB; a snapshot alone would take 140.8 MiB).
const fitsScript = String.raw`import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [aihub, module, ...sizes] = process.argv.slice(2);
const { hubSnapshotFits } = await import(module);
mkdirSync(join(aihub, 'data'));
writeFileSync(join(aihub, 'state.json'), '{"enabled":true}');
const answers = [];
for (const mib of sizes) {
  writeFileSync(join(aihub, 'data/aihub.db'), '');
  truncateSync(join(aihub, 'data/aihub.db'), Number(mib) * 1024 * 1024);
  answers.push(await hubSnapshotFits({ aihub }));
}
process.stdout.write(JSON.stringify(answers));
`;
test('an upgrade needs room beside the hub store for its snapshot and for restoring it', async t => {
  const root = await directory(t);
  const aihub = join(root, 'aihub');
  await mkdir(aihub);
  await writeFile(join(root, 'fits.mjs'), fitsScript);
  needRoot('this case (a tmpfs of a fixed size)');
  const answer = spawnSync('unshare', ['--mount', 'sh', '-c',
    'mount -t tmpfs -o size=200m tmpfs "$2" && exec "$0" "$@"', process.execPath, join(root, 'fits.mjs'), aihub,
    new URL('../hub.mjs', import.meta.url).href, '50', '64'], { encoding: 'utf8' });
  assert.equal(answer.status, 0, answer.stderr);
  assert.deepEqual(JSON.parse(answer.stdout), [true, false]);
  assert.equal(typeof hubSnapshotFits, 'function');
});

// Ported from 'cold boot keeps the committed release when the seed is unmarked, invalid, older, equal, or malformed':
// stage 0 decides whether to offer (newer, not rejected, verified); stage 1 still declines a seed that is not newer
// than itself or whose release is not there, and never runs anything for it.
test('stage 1 declines an offered seed that is not newer than itself or missing', async t => {
  const { paths, current, ran } = await volume(t, '0.3.0-dev.2');
  const offered = { version: '0.3.0-dev.3', id: randomUUID() };
  await mkdir(join(paths.releases, offered.id, 'bin'), { recursive: true });
  await writeFile(join(paths.releases, offered.id, 'bin/pf'), 'pf');
  for (const version of ['invalid', '0.3.0-dev.1', '0.3.0-dev.2', 'v0.3.0-dev.3+rebuild', undefined]) {
    assert.equal(await seedRefusal(paths, current, { ...offered, version }), 'seed-not-newer', String(version));
  }
  assert.equal(await seedRefusal(paths, current, { version: '0.3.0-dev.4', id: randomUUID() }), 'seed-missing');
  assert.equal(await seedRefusal(paths, current, offered), null);
  assert.deepEqual(await ran(), []);
});

// Ported from 'a cold boot keeps the committed release while an earlier switch still needs its restore'.
test('stage 1 declines the seed while an earlier switch still needs its restore, and keeps that journal', async t => {
  const { paths, current, ran } = await volume(t);
  const seed = { version: '0.3.0-dev.4', id: randomUUID() };
  await mkdir(join(paths.releases, seed.id, 'bin'), { recursive: true });
  await writeFile(join(paths.releases, seed.id, 'bin/pf'), 'pf');
  await mkdir(join(paths.aihub, 'data'), { recursive: true });
  await writeFile(join(paths.aihub, 'data/aihub.db'), 'store\nmigrated v0.3.1\n');
  await writeFile(join(paths.aihub, 'state.json'), JSON.stringify({ enabled: true }));
  const journal = JSON.stringify({ pending: { version: '0.3.0-dev.3', id: randomUUID() }, from: current,
    phase: 'candidate-touched', snapshot: '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3' });
  await writeFile(join(paths.aihub, 'upgrade.json'), journal);
  assert.equal(await seedRefusal(paths, current, seed), 'aihub-restore-required');
  assert.equal(await readFile(join(paths.aihub, 'upgrade.json'), 'utf8'), journal);
  assert.deepEqual(await ran(), []);
});

// revertHub (AHREV, CONTRACT 附录 C1): the revert or fallback target asks its own pf first (`migrate --check`, read-only).
// It accepts the store (0, or 3 = it would migrate) → the data stays, nothing goes to quarantine, only the switch's
// journal goes; it refuses it as newer (aihub-schema-newer) or cannot tell (no schema.json, an unreadable record) → the
// newest `<self>-to-<from>` snapshot (or the one an online revert named) comes back with self's pf and the store moves
// to quarantine/<UTC>-before-<snapshot>; without a snapshot → aihub-restore-required, nothing changed.
const older = '20261201T000000Z-0.3.0-dev.2-to-0.3.0-dev.3';
const newest = '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3';
const enabled = '20261203T000000Z-enable-0.3.0-dev.3';
const revertCases = [
  { name: 'check 0 keeps the store', schema: { versions: ['v0.3.0'] }, expect: 'kept' },
  { name: 'check 3 keeps the store', schema: { versions: [] }, expect: 'kept' },
  { name: 'a version this pf embeds still applying (check 3) keeps the store', schema: { versions: ['v0.3.0'], applying: 'v0.3.0' }, expect: 'kept' },
  { name: 'a named snapshot is not restored while pf accepts the store', schema: { versions: ['v0.3.0'] }, payload: older, expect: 'kept' },
  { name: 'a newer store restores the newest snapshot of the switch', schema: { versions: ['v0.3.0', 'v0.3.1'] }, expect: newest },
  { name: 'a newer store restores the snapshot an online revert named', schema: { versions: ['v0.3.0', 'v0.3.1'] }, payload: older, expect: older },
  { name: 'a version this pf does not know still applying is newer', schema: { versions: ['v0.3.0', 'v0.3.1'], applying: 'v0.3.1' }, expect: newest },
  { name: 'a newer store without a snapshot is aihub-restore-required', schema: { versions: ['v0.3.0', 'v0.3.1'] }, snapshots: [enabled], expect: 'refused' },
  { name: 'no schema.json restores the snapshot', schema: null, expect: newest },
  { name: 'no schema.json without a snapshot is aihub-restore-required', schema: null, snapshots: [], expect: 'refused' },
  { name: 'an unreadable record restores the snapshot', schema: { versions: ['v0.3.0'] }, mode: { migrate: 'unreadable' }, expect: newest },
];
for (const c of revertCases) {
  test(`revertHub: ${c.name}`, async t => {
    const { root, paths, current, ran } = await volume(t, '0.3.0-dev.2');
    const from = { version: '0.3.0-dev.3', id: randomUUID() };
    const hub = paths.aihub;
    await mkdir(join(hub, 'data'), { recursive: true });
    await writeFile(join(hub, 'state.json'), JSON.stringify({ enabled: true }));
    await writeFile(join(hub, 'data/aihub.db'), 'store\nnew data\n');
    if (c.schema) await writeFile(join(hub, 'data/schema.json'), JSON.stringify(c.schema));
    for (const name of c.snapshots ?? [older, newest, enabled]) {
      await mkdir(join(hub, 'snapshots', name), { recursive: true });
      await writeFile(join(hub, 'snapshots', name, 'aihub.db'), `store ${name}\n`);
      await writeFile(join(hub, 'snapshots', name, 'schema.json'), JSON.stringify({ versions: ['v0.3.0'] }));
      await writeFile(join(hub, 'snapshots', name, 'manifest.json'), '{}');
    }
    if (c.mode) await writeFile(join(root, 'fixture.json'), JSON.stringify(c.mode));
    // The switch's journal its commit cleanup never removed: it would hold the hub (startHub) unless revertHub drops it.
    const journal = JSON.stringify({ pending: from, from: current, phase: 'candidate-touched', snapshot: newest });
    await writeFile(join(hub, 'upgrade.json'), journal);
    const snapshotsBefore = await readdir(join(hub, 'snapshots')).catch(() => []);
    const calls = async () => (await ran()).map(entry => entry.restore ? `restore ${entry.restore}` : entry.migrate);
    if (c.expect === 'refused') {
      await assert.rejects(revertHub(paths, current, from, c.payload), /aihub-restore-required/);
      assert.deepEqual(await calls(), ['check']);
      assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\nnew data\n');
      assert.equal(await readFile(join(hub, 'upgrade.json'), 'utf8'), journal);
      await assert.rejects(stat(join(hub, 'quarantine')), { code: 'ENOENT' });
      return;
    }
    if (c.expect === 'kept') {
      assert.equal(await revertHub(paths, current, from, c.payload), null);
      assert.deepEqual(await calls(), ['check']);
      assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\nnew data\n');
      await assert.rejects(stat(join(hub, 'quarantine')), { code: 'ENOENT' });
      assert.deepEqual(await listQuarantine(paths), []);
    } else {
      assert.equal(await revertHub(paths, current, from, c.payload), c.expect);
      assert.deepEqual(await calls(), ['check', `restore ${c.expect}`]);
      assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), `store ${c.expect}\n`);
      const [aside, ...more] = await readdir(join(hub, 'quarantine'));
      assert.deepEqual(more, []);
      assert.match(aside, new RegExp(`^\\d{8}T\\d{6}Z-before-${c.expect.replaceAll('.', '\\.')}$`));
      assert.equal(await readFile(join(hub, 'quarantine', aside, 'aihub.db'), 'utf8'), 'store\nnew data\n');
      const [, y, mo, d, h, mi, s] = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(aside);
      assert.deepEqual(await listQuarantine(paths), [{ name: aside, createdAt: `${y}-${mo}-${d}T${h}:${mi}:${s}Z` }]);
    }
    // Either way the switch's journal and the restore journal are gone, and no snapshot was used up or deleted.
    for (const file of ['upgrade.json', 'restore.json']) await assert.rejects(stat(join(hub, file)), { code: 'ENOENT' });
    assert.deepEqual(await readdir(join(hub, 'snapshots')), snapshotsBefore);
    // Run again on what it left (a restart): a kept store stays, a restored one is the snapshot, which pf accepts.
    if (!c.mode) assert.equal(await revertHub(paths, current, from, c.payload), null);
  });
}

test('revertHub touches nothing while the hub is disabled or has no store', async t => {
  const { paths, current, ran } = await volume(t, '0.3.0-dev.2');
  const from = { version: '0.3.0-dev.3', id: randomUUID() };
  const hub = paths.aihub;
  await mkdir(join(hub, 'data'), { recursive: true });
  await writeFile(join(hub, 'state.json'), JSON.stringify({ enabled: true }));
  assert.equal(await revertHub(paths, current, from), null);
  await writeFile(join(hub, 'data/aihub.db'), 'store\n');
  await writeFile(join(hub, 'data/schema.json'), JSON.stringify({ versions: ['v0.3.0', 'v0.3.1'] }));
  await writeFile(join(hub, 'state.json'), JSON.stringify({ enabled: false }));
  assert.equal(await revertHub(paths, current, from), null);
  assert.deepEqual(await ran(), []);
});

// aihub status's quarantine list (AHREV L2): every directory under aihub/quarantine by name, with the time its name
// starts with (the switch's or the restore's); nothing when there is none.
test('the quarantine list names every store moved aside, with the time its name carries', async t => {
  const { paths } = await volume(t);
  assert.deepEqual(await listQuarantine(paths), []);
  const q = join(paths.aihub, 'quarantine');
  for (const name of ['20261203T010203Z-before-20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3', '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3',
    'by-hand']) await mkdir(join(q, name), { recursive: true });
  await writeFile(join(q, 'stray-file'), '');
  assert.deepEqual(await listQuarantine(paths), [
    { name: '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3', createdAt: '2026-12-02T00:00:00Z' },
    { name: '20261203T010203Z-before-20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3', createdAt: '2026-12-03T01:02:03Z' },
    { name: 'by-hand' },
  ]);
});

test('stage 1 creates a transition only as requested and only when none exists, and deletes only its own phases', async t => {
  const root = await directory(t);
  const paths = location(root);
  await mkdir(paths.root, { recursive: true });
  const from = { version: '0.3.0-dev.2', id: randomUUID() };
  const to = { version: '0.3.0-dev.3', id: randomUUID() };
  const t1 = await requestTransition(paths, { kind: 'upgrade', from, to, payload: { hubRan: true, snapshot: null } });
  assert.deepEqual({ ...t1, id: 'x', createdAt: 'x', updatedAt: 'x' }, { schema: 1, id: 'x', kind: 'upgrade', from, to, phase: 'requested',
    reason: null, createdAt: 'x', updatedAt: 'x', trialStartedAt: null, payload: { hubRan: true, snapshot: null } });
  assert.deepEqual(readTransition(paths), t1);
  assert.equal((await stat(paths.transition)).mode & 0o777, 0o600);
  await assert.rejects(requestTransition(paths, { kind: 'upgrade', from, to }), /transition-exists/);
  assert.deepEqual(readTransition(paths), t1);
  assert.deepEqual((await readdir(paths.root)).sort(), ['transition.json']);
  // requested/trial are stage 0's to move on; committed is the candidate's to delete; rolled-back the old release's.
  for (const [phase, by, deletes] of [['requested', from, false], ['trial', to, false], ['committed', from, false], ['committed', to, true]]) {
    await writeFile(paths.transition, JSON.stringify({ ...t1, phase }));
    assert.equal(await settleTransition(paths, t1.id, by), deletes, `${phase} by ${by === from ? 'from' : 'to'}`);
  }
  for (const [phase, by, deletes] of [['rolled-back', to, false], ['rejected', from, true]]) {
    await writeFile(paths.transition, JSON.stringify({ ...t1, phase }));
    assert.equal(await settleTransition(paths, t1.id, by), deletes, phase);
  }
  await writeFile(paths.transition, JSON.stringify({ ...t1, phase: 'committed' }));
  assert.equal(await settleTransition(paths, randomUUID(), to), false);
  await writeFile(paths.transition, '{"schema":2}');
  assert.equal(readTransition(paths), null);
});

test('a CLI learns a switch outcome from boot-state and answers in the dev.25 upgrade shape', async t => {
  const root = await directory(t);
  const paths = location(root);
  await mkdir(paths.root, { recursive: true });
  const from = { version: '0.3.0-dev.2', id: randomUUID() };
  const to = { version: '0.3.0-dev.3', id: randomUUID() };
  const id = randomUUID();
  writeFileSync(paths.bootState, JSON.stringify({ lastOutcome: { transition: randomUUID(), outcome: 'upgraded' } }));
  setTimeout(() => writeFileSync(paths.bootState, JSON.stringify({ running: { id: to.id, ready: false },
    lastOutcome: { transition: id, outcome: 'rolled-back', from, to, reason: 'component-health-failed', notes: [] } })), 150);
  setTimeout(() => writeFileSync(paths.bootState, JSON.stringify({ running: { id: from.id, ready: true },
    lastOutcome: { transition: id, outcome: 'rolled-back', from, to, reason: 'component-health-failed', notes: ['aihub-restore-required'] } })), 400);
  const outcome = await waitOutcome(paths, id, { ms: 5000, settleMs: 5000, pollMs: 20 });
  assert.deepEqual(upgradeAnswer(outcome, from, to), { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'aihub-restore-required' });
  assert.deepEqual(upgradeAnswer({ outcome: 'upgraded' }, from, to), { status: 'upgraded', version: '0.3.0-dev.3' });
  assert.deepEqual(upgradeAnswer({ outcome: 'rejected', reason: 'release-tree-mismatch', notes: [] }, from, to),
    { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'release-tree-mismatch' });
  assert.deepEqual(upgradeAnswer(undefined, from, to), { status: 'recovery-required', version: '0.3.0-dev.2', reason: 'switch-outcome-unknown' });
  assert.equal(await waitOutcome(paths, randomUUID(), { ms: 100, pollMs: 20 }), undefined);
});

// ---- The harness-configuration move ----

async function oldVolume(state) {
  await mkdir(join(state, 'pi'), { recursive: true });
  await writeFile(join(state, 'pi/auth.json'), 'pi credentials');
  await mkdir(join(state, 'claude'));
  await writeFile(join(state, 'claude/.credentials.json'), 'claude credentials');
  await writeFile(join(state, 'claude/.claude.json'), 'claude state');
}
const gone = path => assert.rejects(lstat(path), { code: 'ENOENT' });
async function assertMigrated(state, home) {
  assert.equal(await readFile(join(home, '.pi/agent/auth.json'), 'utf8'), 'pi credentials');
  assert.equal(await readFile(join(home, '.claude/.credentials.json'), 'utf8'), 'claude credentials');
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  await gone(join(home, '.claude/.claude.json'));
  await gone(join(state, 'pi'));
  await gone(join(state, 'claude'));
}
function captureStderr(t) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = chunk => { lines.push(String(chunk)); return true; };
  t.after(() => { process.stderr.write = write; });
  return { text: () => lines.join(''), restore: () => { process.stderr.write = write; } };
}

test('moves the old harness configuration to its defaults once and never replaces adopted configuration', async t => {
  const state = await directory(t);
  const home = join(state, 'home');
  await mkdir(home, { mode: 0o700 });
  await oldVolume(state);
  await adoptLegacyHome(state, home);
  assert.equal((await stat(join(home, '.pi'))).mode & 0o777, 0o700);
  await assertMigrated(state, home);
  await mkdir(join(state, 'pi'));
  await writeFile(join(state, 'pi/auth.json'), 'stale');
  await mkdir(join(state, 'claude'));
  await writeFile(join(state, 'claude/.claude.json'), 'stale');
  await adoptLegacyHome(state, home);
  assert.equal(await readFile(join(home, '.pi/agent/auth.json'), 'utf8'), 'pi credentials');
  assert.equal(await readFile(join(state, 'pi/auth.json'), 'utf8'), 'stale');
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  assert.equal(await readFile(join(state, 'claude/.claude.json'), 'utf8'), 'stale');
  // A fresh volume: nothing to move, nothing created.
  const fresh = await directory(t);
  await mkdir(join(fresh, 'home'));
  await adoptLegacyHome(fresh, join(fresh, 'home'));
  assert.deepEqual(await readdir(join(fresh, 'home')), []);
});

// The host's HOME is /root with <state>/home bound there (polyforge#321): a rename from <state> into HOME would cross
// mount points (EXDEV), so the moves go through <state>/home, the same directory on the state's own mount.
test('HOME bound to the state\'s home elsewhere: the moves go through <state>/home and do not cross mount points', { timeout: 30_000 }, async t => {
  needRoot('this case');
  const root = await directory(t);
  const state = join(root, 'state');
  await mkdir(join(state, 'home'), { recursive: true, mode: 0o700 });
  await mkdir(join(root, 'alias'));
  await oldVolume(state);
  const probe = join(root, 'probe.mjs');
  await writeFile(probe, `import { adoptLegacyHome } from ${JSON.stringify(new URL('../legacy-home.mjs', import.meta.url).href)};
await adoptLegacyHome(process.argv[2], process.argv[3]);
`);
  const run = spawnSync('unshare', ['--mount', '--propagation', 'private', 'sh', '-ec', 'mount --bind "$1/home" "$2"; shift 2; exec "$@"', 'sh',
    state, join(root, 'alias'), process.execPath, probe, state, join(root, 'alias')], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
  await assertMigrated(state, join(state, 'home'));
});

test('moves .claude.json out of ~/.claude where an earlier start moved the directory without it', async t => {
  const state = await directory(t);
  const home = join(state, 'home');
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude/.credentials.json'), 'claude credentials');
  await writeFile(join(home, '.claude/.claude.json'), 'claude state');
  await adoptLegacyHome(state, home);
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  await gone(join(home, '.claude/.claude.json'));
  await writeFile(join(home, '.claude/.claude.json'), 'older state');
  await adoptLegacyHome(state, home);
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  assert.equal(await readFile(join(home, '.claude/.claude.json'), 'utf8'), 'older state');
});

test('a start interrupted after any of the three renames finishes the move on the next one', async t => {
  // The three intermediate states a kill after rename 1, 2 and 3 leaves.
  for (const after of [1, 2, 3]) {
    const state = await directory(t);
    const home = join(state, 'home');
    await mkdir(home);
    await oldVolume(state);
    const { rename } = await import('node:fs/promises');
    await mkdir(join(home, '.pi'), { mode: 0o700 });
    await rename(join(state, 'pi'), join(home, '.pi/agent'));
    if (after >= 2) await rename(join(state, 'claude/.claude.json'), join(home, '.claude.json'));
    if (after >= 3) await rename(join(state, 'claude'), join(home, '.claude'));
    await adoptLegacyHome(state, home);
    await assertMigrated(state, home);
  }
});

test('a symbolic link is never moved or followed into another tree, only logged', async t => {
  const left = (text, from, link) => assert.ok(text.includes(`launcher: left ${from} in place: ${link} is a symbolic link\n`), text);
  {
    const state = await directory(t);
    const home = join(state, 'home');
    await mkdir(home);
    const elsewhere = join(state, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, '.claude.json'), 'outside state');
    await mkdir(join(state, 'claude'));
    await writeFile(join(state, 'claude/.credentials.json'), 'claude credentials');
    await symlink(join(elsewhere, '.claude.json'), join(state, 'claude/.claude.json'));
    const err = captureStderr(t);
    await adoptLegacyHome(state, home);
    err.restore();
    left(err.text(), join(state, 'claude/.claude.json'), join(state, 'claude/.claude.json'));
    await gone(join(home, '.claude.json'));
    assert.equal(await readlink(join(home, '.claude/.claude.json')), join(elsewhere, '.claude.json'));
  }
  {
    const state = await directory(t);
    const home = join(state, 'home');
    await mkdir(home);
    const elsewhere = join(state, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, '.claude.json'), 'outside state');
    await symlink(elsewhere, join(state, 'claude'));
    const err = captureStderr(t);
    await adoptLegacyHome(state, home);
    err.restore();
    left(err.text(), join(state, 'claude/.claude.json'), join(state, 'claude'));
    left(err.text(), join(state, 'claude'), join(state, 'claude'));
    await gone(join(home, '.claude'));
    assert.equal(await readFile(join(elsewhere, '.claude.json'), 'utf8'), 'outside state');
  }
});

// The dev.28 stage 1 (fixtures-dev28.mjs: a legacy release under the stage 0 stand-in) is v0.3.0-dev.28's
// station/launcher/ byte for byte: a frozen release, never edited here.
for (const release of ['dev28']) test(`the vendored ${release.replace('dev', 'dev.')} stage 1 is the frozen one (SHA256SUMS)`, async () => {
  const dir = join(here, 'fixtures', `${release}-launcher`);
  const sums = (await readFile(join(dir, 'SHA256SUMS'), 'utf8')).trim().split('\n').map(line => line.split(/\s+/));
  const names = (await readdir(dir)).filter(name => name !== 'SHA256SUMS').sort();
  assert.deepEqual(sums.map(([, name]) => name).sort(), names);
  for (const [sum, name] of sums) assert.equal(createHash('sha256').update(await readFile(join(dir, name))).digest('hex'), sum, name);
});

// A committed release whose station failed its readiness starts it again after 1 s, doubling to 60 s at most.
test('the station retry delay doubles from 1 s to 60 s', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 30].map(stationRetryMs), [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
});

// The bounds a release runs with; the launcher's own tests shorten both through PF_LAUNCHER_TEST_READY_MS (hub-run.mjs).
test('the station and tailscaled get 20 s to be ready unless PF_LAUNCHER_TEST_READY_MS names a positive bound', () => {
  const bounds = value => {
    const env = { ...process.env };
    delete env.PF_LAUNCHER_TEST_READY_MS;
    if (value !== undefined) env.PF_LAUNCHER_TEST_READY_MS = value;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const { stationReadyMs } = await import(${JSON.stringify(new URL('../components.mjs', import.meta.url).href)});
      const { tsReadyMs } = await import(${JSON.stringify(new URL('../tailscale.mjs', import.meta.url).href)});
      process.stdout.write(JSON.stringify([stationReadyMs, tsReadyMs]));`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(bounds(undefined), [20_000, 20_000]);
  assert.deepEqual(bounds('3000'), [3000, 3000]);
  for (const ignored of ['', '0', '-5', 'soon']) assert.deepEqual(bounds(ignored), [20_000, 20_000], ignored);
});

test('stage 1\'s state files (selection, transition, AIHub state) are 0600 under its umask 022', { timeout: 10_000 }, async t => {
  const dir = await directory(t);
  const previous = process.umask(0o022);
  try {
    await writeAtomic(join(dir, 'state.json'), '{"enabled":true}\n');
    await requestTransition({ root: dir, transition: join(dir, 'transition.json') }, { kind: 'upgrade',
      from: { version: '0.3.0-dev.2', id: randomUUID() }, to: { version: '0.3.0-dev.3', id: randomUUID() } });
  } finally { process.umask(previous); }
  assert.equal((await stat(join(dir, 'state.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'transition.json'))).mode & 0o777, 0o600);
});
