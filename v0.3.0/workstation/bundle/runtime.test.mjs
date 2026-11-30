// carries: v0.3.0/workstation/bundle/runtime.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { idleStatus, manifest, newer, repair, stage, tryBootSeed } from './runtime.mjs';

const version = '0.3.0-dev.2';
const archive = `bundle-${version}-amd64.zip`;
const members = {
  'bin/pf': ['test executable', 0o100755],
  'station/src.ts': ['// test station', 0o100644],
  'web/index.html': ['<title>Test fixture</title>', 0o100644],
  'workflows/test/workflow.yaml': ['name: test', 0o100644],
};

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'pf-bundle-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function location(root) {
  return { root, releases: join(root, 'releases'), selection: join(root, 'selection.json'),
    config: join(root, 'config/cli.toml'), data: join(root, 'data') };
}

async function serve(t) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const files = new Map();
  const requests = [];
  const server = createServer((req, res) => {
    const bytes = files.get(req.url);
    requests.push(req.url);
    res.writeHead(bytes ? 200 : 404).end(bytes);
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise(resolve => server.close(resolve)));
  function put(info) {
    const raw = Buffer.from(JSON.stringify(info, null, 2) + '\n');
    files.set('/manifest.json', raw);
    files.set('/manifest.sig', sign(null, raw, privateKey));
  }
  return { channel: { url: `http://127.0.0.1:${server.address().port}/`, key: publicKey, arch: 'amd64' }, files, requests, put };
}

async function makeZip(root, entries) {
  const filename = join(root, `${randomUUID()}.zip`);
  execFileSync('python3', ['-I', '-c', `
import json, sys, warnings, zipfile
warnings.filterwarnings('ignore', message='Duplicate name:')
with zipfile.ZipFile(sys.argv[1], 'x') as bundle:
    for name, contents, mode in json.load(sys.stdin):
        entry = zipfile.ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = mode << 16
        bundle.writestr(entry, contents, zipfile.ZIP_DEFLATED)
`, filename], { input: JSON.stringify(entries) });
  return readFile(filename);
}

function describe(zip) {
  return { version, platform: 'linux/amd64', archive, sha256: createHash('sha256').update(zip).digest('hex'), size: zip.length };
}

test('versions use SemVer precedence and match the publisher syntax', () => {
  assert.equal(newer('0.3.0-dev.10', '0.3.0-dev.2'), true);
  assert.equal(newer('0.3.0', '0.3.0-dev.99'), true);
  assert.equal(newer('v0.3.0+build.2', '0.3.0+build.1'), false);
  assert.equal(newer('0.3.0-dev.3', '0.3.0'), false);
});

test('checks signed raw manifest bytes and binds archive and platform', async t => {
  const fixture = await serve(t);
  const info = describe(Buffer.from('test'));
  fixture.put(info);
  assert.deepEqual(await manifest(fixture.channel), info);
  assert.deepEqual(new Set(fixture.requests), new Set(['/manifest.json', '/manifest.sig']));
  fixture.files.set('/manifest.json', Buffer.from(JSON.stringify(info)));
  await assert.rejects(manifest(fixture.channel), /signature-invalid/);
  fixture.put({ ...info, archive: '../release.zip' });
  await assert.rejects(manifest(fixture.channel), /manifest-invalid/);
  fixture.put({ ...info, platform: 'linux/arm64' });
  await assert.rejects(manifest(fixture.channel), /manifest-invalid/);
});

test('stages a signed product tree and rejects unsafe or corrupted archives', async t => {
  const paths = location(await directory(t));
  await mkdir(paths.releases);
  const fixture = await serve(t);
  const entries = Object.entries(members).map(([name, value]) => [name, ...value]);
  const zip = await makeZip(paths.root, entries);
  const info = describe(zip);
  fixture.put(info);
  fixture.files.set(`/${archive}`, zip);
  const installed = await stage(paths, fixture.channel, await manifest(fixture.channel));
  assert.equal(installed.version, version);
  const pf = join(paths.releases, installed.id, 'bin/pf');
  assert.equal(await readFile(pf, 'utf8'), members['bin/pf'][0]);
  assert.equal((await stat(pf)).mode & 0o777, 0o700);

  for (const entry of [
    ['station/../../out', 'outside staging', 0o100644],
    ['web/link', '/etc/passwd', 0o120777],
    ['station/src.ts', 'duplicate', 0o100644],
    ['web\\escape', 'backslash', 0o100644],
  ]) {
    const badZip = await makeZip(paths.root, [...entries, entry]);
    fixture.files.set(`/${archive}`, badZip);
    await assert.rejects(stage(paths, fixture.channel, describe(badZip)), /archive-layout-invalid/);
  }
  fixture.files.set(`/${archive}`, Buffer.concat([zip, Buffer.from('too big')]));
  await assert.rejects(stage(paths, fixture.channel, info), /archive-size-mismatch/);
  const corrupted = Buffer.from(zip);
  corrupted[0] ^= 1;
  fixture.files.set(`/${archive}`, corrupted);
  await assert.rejects(stage(paths, fixture.channel, info), /archive-digest-mismatch/);
  assert.deepEqual(await readdir(paths.releases), [installed.id]);
  assert.equal((await readdir(paths.root)).some(name => name.startsWith('.stage-')), false);
  await assert.rejects(stat(join(paths.root, 'out')), { code: 'ENOENT' });
});

async function writeSeed(seed, version, files = members) {
  for (const [name, [contents, mode]] of Object.entries(files)) {
    await mkdir(join(seed, name, '..'), { recursive: true });
    await writeFile(join(seed, name), contents, { mode: mode & 0o555 });
  }
  if (version !== undefined) await writeFile(join(seed, 'bundle-version'), `${version}\n`);
}

async function readSelection(paths) {
  return JSON.parse(await readFile(paths.selection, 'utf8'));
}

test('copies a read-only image seed and repairs a pending transaction without touching user data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-bundle-test-'));
  const paths = location(join(root, 'components'));
  const seed = join(root, 'seed');
  t.after(async () => {
    for (const dir of [seed, join(seed, 'bin')]) await chmod(dir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await writeSeed(seed, '0.3.0-dev.4');
  for (const dir of [seed, join(seed, 'bin')]) await chmod(dir, 0o555);
  const { selection: initial, trySeed } = await repair(paths, seed);
  assert.equal(trySeed, false);
  assert.equal(initial.current.version, '0.3.0-dev.4');
  const installed = join(paths.releases, initial.current.id);
  assert.equal((await stat(installed)).mode & 0o777, 0o700);
  assert.equal((await stat(join(installed, 'bin'))).mode & 0o777, 0o700);
  await writeFile(paths.config, '# keep config');
  await writeFile(join(paths.data, 'daemon-state'), 'keep state');
  const previous = { version: '0.3.0-dev.3', id: randomUUID() };
  const pending = { version: '0.3.0-dev.5', id: randomUUID() };
  await mkdir(join(paths.releases, previous.id));
  await mkdir(join(paths.releases, pending.id));
  const committed = { ...initial, previous };
  await writeFile(paths.selection, JSON.stringify({ ...committed, pending }));
  const newerSeed = join(root, 'newer-seed');
  await writeSeed(newerSeed, pending.version);
  assert.deepEqual(await repair(paths, newerSeed), { selection: committed, trySeed: false });
  assert.deepEqual(await readSelection(paths), committed);
  assert.deepEqual(new Set(await readdir(paths.releases)), new Set([initial.current.id, previous.id]));
  assert.equal(await readFile(paths.config, 'utf8'), '# keep config');
  assert.equal(await readFile(join(paths.data, 'daemon-state'), 'utf8'), 'keep state');
});

async function existingVolume(t, currentVersion) {
  const root = await directory(t);
  const paths = location(join(root, 'components'));
  const oldSeed = join(root, 'old-seed');
  await writeSeed(oldSeed, currentVersion);
  const { selection } = await repair(paths, oldSeed);
  return { paths, selection, seed: join(root, 'embedded-seed') };
}

for (const healthy of [true, false]) for (const pfChange of ['same', 'changed']) {
  test(`a newer seed with ${pfChange} pf ${healthy ? 'commits after health' : 'rolls back on failed health'}`, async t => {
    const { paths, selection, seed } = await existingVolume(t);
    assert.equal(selection.current.version, '0.3.0-dev.1');
    const previous = { version: '0.3.0-dev.0', id: randomUUID() };
    await mkdir(join(paths.releases, previous.id));
    const committed = { ...selection, previous };
    await writeFile(paths.selection, JSON.stringify(committed));
    const retained = [[paths.config, '# config'], [join(paths.data, 'daemon-state'), 'daemon data'],
      [join(paths.root, '../sessions/history.jsonl'), 'session history']];
    for (const [path, contents] of retained) {
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, contents);
    }
    const oldPf = join(paths.releases, committed.current.id, 'bin/pf');
    assert.equal(await readFile(oldPf, 'utf8'), members['bin/pf'][0]);
    const web = '<title>New fixture</title>';
    const pf = pfChange === 'same' ? members['bin/pf'][0] : 'test executable built from another commit';
    await writeSeed(seed, version, { ...members, 'bin/pf': [pf, 0o100755], 'web/index.html': [web, 0o100644] });
    assert.deepEqual(await repair(paths, seed), { selection: committed, trySeed: true });
    let candidate;
    let stopped = false;
    let observed;
    const next = await tryBootSeed(paths, committed, async incoming => {
      candidate = incoming;
      observed = { selection: await readSelection(paths), web: await readFile(join(paths.releases, incoming.id, 'web/index.html'), 'utf8') };
      if (!healthy) throw new Error('fixture health check failed');
    }, async () => {
      stopped = true;
    }, seed);
    assert.equal(candidate.version, version);
    assert.deepEqual(observed, { selection: { ...committed, pending: candidate }, web });
    assert.equal(stopped, !healthy);
    const expected = healthy ? { current: candidate, previous: committed.current, pending: null } : committed;
    assert.deepEqual(next, healthy ? expected : undefined);
    assert.deepEqual(await readSelection(paths), expected);
    assert.deepEqual(new Set(await readdir(paths.releases)), new Set([expected.current.id, expected.previous.id]));
    if (healthy) {
      assert.equal(await readFile(join(paths.releases, candidate.id, 'bin/pf'), 'utf8'), pf);
      assert.equal(next.previous.version, '0.3.0-dev.1');
    }
    assert.equal(await readFile(oldPf, 'utf8'), members['bin/pf'][0]);
    assert.equal((await readdir(paths.root)).some(name => name.startsWith('.stage-')), false);
    for (const [path, contents] of retained) assert.equal(await readFile(path, 'utf8'), contents);
  });
}

test('cold boot keeps the committed release when the seed is unmarked, invalid, older, equal, or malformed', async t => {
  const { paths, selection, seed } = await existingVolume(t, version);
  for (const [marker, pf, station] of [
    [undefined], ['invalid'], ['0.3.0-dev.1'], [`v${version}+rebuild`],
    ['0.3.0-dev.3', members['bin/pf'][0], ''],
  ]) {
    await rm(seed, { recursive: true, force: true });
    await writeSeed(seed, marker, { ...members, 'bin/pf': [pf ?? members['bin/pf'][0], 0o100755],
      'station/src.ts': [station ?? members['station/src.ts'][0], 0o100644] });
    const unexpected = () => assert.fail('seed must not start');
    assert.equal(await tryBootSeed(paths, selection, unexpected, unexpected, seed), undefined);
    assert.deepEqual(await readSelection(paths), selection);
    assert.deepEqual(await readdir(paths.releases), [selection.current.id]);
  }
});

test('idle preflight reads v0.2.4 aggregate status and refuses missing evidence', () => {
  const idle = { jobs: [], queue: { pending: 0, running: 0, max_concurrent: 4 }, tasks: { running: 0, limit: 2 },
    background_model_calls: { running: 0, bound: 2 }, cells: [{ profile: 'default', running: 0, pending: 0 }] };
  assert.equal(idleStatus(idle), true);
  assert.equal(idleStatus({ ...idle, jobs: [{ status: 'needs_input' }] }), false);
  assert.equal(idleStatus({ ...idle, tasks: { running: 1 } }), false);
  assert.equal(idleStatus({ ...idle, cells: [...idle.cells, { running: 0, pending: 1 }] }), false);
  assert.throws(() => idleStatus({ ...idle, tasks: undefined }), /daemon-idle-unconfirmed/);
  assert.throws(() => idleStatus({ ...idle, cells: [] }), /daemon-idle-unconfirmed/);
});

// The supervisor owns the fixed container ports 30141 (ingress) and 30142
// (station). Run it in a private network namespace so the fixture never meets
// a workstation on this host. Needs unprivileged user namespaces and iproute2.
const isolated = process.platform === 'linux' && spawnSync('unshare', ['--map-root-user', '--net', 'sh', '-c',
  'ip link set lo up'], { stdio: 'ignore' }).status === 0;
const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];

// pf: `--json version`, and `supervise` as a daemon answering /status and /ops/drain.
// A /status version that differs from `--json version` fails the supervisor's health check.
const fixturePf = (version = 'v0.2.4', statusVersion = version) => String.raw`#!/usr/bin/env node
const { appendFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args.join(' ') === '--json version') {
  process.stdout.write('{"version":"${version}"}\n');
} else if (args[0] === 'supervise') {
  const socket = process.env.PF_DAEMON_SOCKET;
  const status = { version: '${statusVersion}', shutting_down: false, jobs: [], queue: { pending: 0, running: 0 },
    tasks: { running: 0 }, background_model_calls: { running: 0 }, cells: [{ profile: 'default', pending: 0, running: 0 }] };
  rmSync(socket, { force: true });
  createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let reply = status;
      let code = 200;
      if (req.url === '/ops/drain') {
        appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: 'daemon', path: req.url, body: JSON.parse(body) }) + '\n');
        [code, reply] = process.env.FIXTURE_DRAIN === 'busy' ? [409, { error: 'busy' }] : [200, { upgrading: true, forced: false }];
      }
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
  }).listen(socket, () => writeFileSync(join(args[args.indexOf('--data-dir') + 1], 'daemon.lock'), process.pid + '\n'));
  process.once('SIGTERM', () => { rmSync(socket, { force: true }); process.exit(0); });
} else {
  process.exit(2);
}
`;

// Station: the production admission rules for Host, Origin, login and the maintenance lease.
const fixtureStation = label => String.raw`import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
const origin = new URL(process.env.PF_STATION_ORIGIN);
const token = '${label}'.padEnd(43, 'x');
const index = readFileSync(join(process.env.PF_STATION_WEB, 'index.html'));
const log = entry => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: '${label}', ...entry }) + '\n');
const json = (res, code, value, headers = {}) =>
  res.writeHead(code, { 'content-type': 'application/json', 'x-fixture-station': '${label}', ...headers }).end(JSON.stringify(value));
createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    if (req.headers.host !== origin.host) return json(res, 403, { error: 'host' });
    if (req.url === '/app/') return res.writeHead(200, { 'content-length': index.length }).end(req.method === 'HEAD' ? undefined : index);
    if (req.headers.origin !== undefined && req.headers.origin !== origin.origin) return json(res, 403, { error: 'origin' });
    const signedIn = req.headers.cookie === 'pi_web_session=' + token;
    if (req.url === '/api/web-auth' && req.method === 'GET') return json(res, 200, { enabled: true, authenticated: signedIn });
    if (req.url === '/api/web-auth' && req.method === 'POST') {
      if (JSON.parse(body).password !== process.env.PF_STATION_PASSWORD) return json(res, 401, { error: 'password' });
      log({ path: req.url, host: req.headers.host, origin: req.headers.origin });
      const secure = origin.protocol === 'https:' ? '; Secure' : '';
      return json(res, 200, { ok: true }, { 'set-cookie': 'pi_web_session=' + token + '; HttpOnly; SameSite=Strict; Path=/' + secure });
    }
    if (req.url === '/api/workstation/maintenance' && req.method === 'POST') {
      const { action } = JSON.parse(body);
      log({ path: req.url, action, host: req.headers.host, origin: req.headers.origin, signedIn });
      if (!signedIn) return json(res, 401, { error: 'login' });
      if (req.headers.origin !== origin.origin) return json(res, 403, { error: 'origin required' });
      return json(res, 200, { maintenance: action === 'enter' });
    }
    json(res, 404, { error: 'not found' });
  });
}).listen(Number(process.env.PF_STATION_PORT), process.env.PF_STATION_HOST);
process.once('SIGTERM', () => process.exit(0));
`;

// Runs inside the namespace: serves the signed channel, starts the supervisor
// with the given origin, requests one upgrade and stops the supervisor.
const fixtureDriver = String.raw`import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const [bootstrap, files, state, origin, version] = process.argv.slice(2);
const channel = createServer(async (req, res) => {
  const name = req.url.split('/').pop();
  try { res.writeHead(200).end(await readFile(join(files, name.replace(/[^\w.-]/g, '')))); }
  catch { res.writeHead(404).end(); }
});
await new Promise(resolve => channel.listen(0, '127.0.0.1', resolve));
await writeFile(join(bootstrap, 'channel.json'), JSON.stringify({ origin: 'http://127.0.0.1:' + channel.address().port,
  path: '/bundle/dev', publicKeyPem: await readFile(join(files, 'public.pem'), 'utf8') }));
const env = { ...process.env, PF_STATION_STATE: state, POLYFORGE_DATA_DIR: join(state, 'polyforge-data'),
  XDG_CONFIG_HOME: join(state, 'polyforge-config'), PF_STATION_ORIGIN: origin, PF_STATION_PASSWORD: 'fixture password' };
const bundle = join(bootstrap, 'bundle.mjs');
const supervisor = spawn(process.execPath, [bundle, 'supervise'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
let diagnostics = '';
supervisor.stderr.on('data', chunk => { diagnostics += chunk; });
const exited = new Promise(resolve => supervisor.once('exit', code => resolve(code)));
const probe = () => new Promise(resolve => request({ host: '127.0.0.1', port: 30141, path: '/api/web-auth',
  headers: { host: new URL(origin).host } }, res => {
  res.resume();
  res.once('end', () => resolve(res.statusCode === 200 ? res.headers['x-fixture-station'] : undefined));
}).once('error', () => resolve()).end());
let before;
for (let i = 0; i < 150 && !before; i++) before = await probe() ?? await delay(100);
const upgrade = await new Promise(resolve => execFile(process.execPath, [bundle, 'upgrade', version], { env },
  (error, stdout) => resolve(stdout ? JSON.parse(stdout) : { error: String(error) })));
const after = await probe();
supervisor.kill('SIGTERM');
const exit = await exited;
channel.close();
process.stdout.write(JSON.stringify({ before, upgrade, after, exit, diagnostics }));
`;

// Runs inside the namespace: starts the supervisor on an existing state volume,
// waits until it publishes a release, probes it and stops the supervisor.
const fixtureColdBoot = String.raw`import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const [bootstrap, state, origin] = process.argv.slice(2);
const env = { ...process.env, PF_STATION_STATE: state, POLYFORGE_DATA_DIR: join(state, 'polyforge-data'),
  XDG_CONFIG_HOME: join(state, 'polyforge-config'), PF_STATION_ORIGIN: origin, PF_STATION_PASSWORD: 'fixture password' };
const supervisor = spawn(process.execPath, [join(bootstrap, 'bundle.mjs'), 'supervise'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
let diagnostics = '';
supervisor.stderr.on('data', chunk => { diagnostics += chunk; });
const exited = new Promise(resolve => supervisor.once('exit', code => resolve(code)));
for (let i = 0; i < 600 && !diagnostics.includes('bundle bootstrap ready'); i++) await delay(100);
const after = await new Promise(resolve => request({ host: '127.0.0.1', port: 30141, path: '/api/web-auth',
  headers: { host: new URL(origin).host } }, res => {
  res.resume();
  res.once('end', () => resolve(res.statusCode === 200 ? res.headers['x-fixture-station'] : undefined));
}).once('error', () => resolve()).end());
supervisor.kill('SIGTERM');
const exit = await exited;
process.stdout.write(JSON.stringify({ after, exit, diagnostics }));
`;

function fixtureTree(label, pf = fixturePf()) {
  return {
    'bin/pf': [pf, 0o100755],
    'station/package.json': ['{"type":"module"}\n', 0o100644],
    'station/src.ts': [fixtureStation(label), 0o100644],
    'web/index.html': [`<title>${label}</title>`, 0o100644],
    'workflows/test/workflow.yaml': ['name: test', 0o100644],
  };
}

async function upgradeBehind(t, origin, drain) {
  const root = await directory(t);
  const bootstrap = join(root, 'bootstrap');
  const files = join(root, 'channel');
  const state = join(root, 'state');
  await mkdir(files, { recursive: true });
  await mkdir(state);
  await mkdir(bootstrap);
  await copyFile(fileURLToPath(new URL('./runtime.mjs', import.meta.url)), join(bootstrap, 'bundle.mjs'));
  await writeSeed(join(bootstrap, 'seed'), '0.3.0-dev.2', fixtureTree('old'));
  const next = '0.3.0-dev.3';
  const zip = await makeZip(root, Object.entries(fixtureTree('new')).map(([name, value]) => [name, ...value]));
  const info = { version: next, platform: `linux/${arch}`, archive: `bundle-${next}-${arch}.zip`,
    sha256: createHash('sha256').update(zip).digest('hex'), size: zip.length };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(JSON.stringify(info));
  await writeFile(join(files, 'manifest.json'), raw);
  await writeFile(join(files, 'manifest.sig'), sign(null, raw, privateKey));
  await writeFile(join(files, info.archive), zip);
  await writeFile(join(files, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  await writeFile(join(root, 'driver.mjs'), fixtureDriver);
  const log = join(root, 'requests.jsonl');
  const child = spawn('unshare', ['--map-root-user', '--net', 'sh', '-c', 'ip link set lo up && exec "$0" "$@"',
    process.execPath, join(root, 'driver.mjs'), bootstrap, files, state, origin, next],
  { env: { ...process.env, FIXTURE_LOG: log, FIXTURE_DRAIN: drain ?? '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(code, 0, output);
  const requests = (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { ...JSON.parse(output), requests, selection: await readSelection({ selection: join(state, 'components/selection.json') }) };
}

const skipIsolation = !isolated && 'needs unshare --map-root-user --net and ip';
// A trailing slash is valid in PF_STATION_ORIGIN. The station compares the normalized origin.
const httpsOrigin = 'https://station.example.test:8443/';
const httpsHeaders = { host: 'station.example.test:8443', origin: 'https://station.example.test:8443' };

// A dev.13 volume whose committed pf is v0.2.4 meets an image seeded with dev.14 and another pf.
async function coldBootSeed(t, seedPf) {
  const root = await directory(t);
  const bootstrap = join(root, 'bootstrap');
  const state = join(root, 'state');
  await mkdir(bootstrap, { recursive: true });
  await copyFile(fileURLToPath(new URL('./runtime.mjs', import.meta.url)), join(bootstrap, 'bundle.mjs'));
  const volume = { root: join(state, 'components'), releases: join(state, 'components/releases'),
    selection: join(state, 'components/selection.json'), config: join(state, 'polyforge-config/polyforge/cli.toml'),
    data: join(state, 'polyforge-data') };
  const oldSeed = join(root, 'old-seed');
  await writeSeed(oldSeed, '0.3.0-dev.13', fixtureTree('old', fixturePf('v0.2.4')));
  const { selection: before } = await repair(volume, oldSeed);
  const retained = [[volume.config, '# config'], [join(volume.data, 'daemon-state'), 'daemon data'],
    [join(state, 'home/.claude/projects/history.jsonl'), 'session history']];
  for (const [path, contents] of retained) {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, contents);
  }
  await writeSeed(join(bootstrap, 'seed'), '0.3.0-dev.14', fixtureTree('new', seedPf));
  await writeFile(join(root, 'driver.mjs'), fixtureColdBoot);
  const child = spawn('unshare', ['--map-root-user', '--net', 'sh', '-c', 'ip link set lo up && exec "$0" "$@"',
    process.execPath, join(root, 'driver.mjs'), bootstrap, state, httpsOrigin],
  { env: { ...process.env, FIXTURE_LOG: join(root, 'requests.jsonl') }, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(code, 0, output);
  for (const [path, contents] of retained) assert.equal(await readFile(path, 'utf8'), contents);
  return { ...JSON.parse(output), before, volume, selection: await readSelection(volume),
    releases: await readdir(volume.releases), entries: await readdir(volume.root) };
}

test('cold boot adopts a newer seed whose pf differs from the committed release', { skip: skipIsolation }, async t => {
  const seedPf = fixturePf('v0.3.0-dev.14');
  const run = await coldBootSeed(t, seedPf);
  assert.match(run.diagnostics, /bundle bootstrap seed-adopted/);
  assert.deepEqual([run.after, run.exit], ['new', 0], run.diagnostics);
  assert.equal(run.selection.current.version, '0.3.0-dev.14');
  assert.deepEqual([run.selection.previous, run.selection.pending], [run.before.current, null]);
  assert.equal(await readFile(join(run.volume.releases, run.selection.current.id, 'bin/pf'), 'utf8'), seedPf);
  assert.equal(await readFile(join(run.volume.releases, run.before.current.id, 'bin/pf'), 'utf8'), fixturePf('v0.2.4'));
});

test('cold boot restores the committed release when the seed pf fails health', { skip: skipIsolation }, async t => {
  const run = await coldBootSeed(t, fixturePf('v0.3.0-dev.14', 'v0.3.0-dev.13'));
  assert.match(run.diagnostics, /bundle bootstrap seed-rolled-back/);
  assert.doesNotMatch(run.diagnostics, /seed-adopted/);
  assert.deepEqual([run.after, run.exit], ['old', 0], run.diagnostics);
  assert.deepEqual(run.selection, run.before);
  assert.deepEqual(run.releases, [run.before.current.id]);
  assert.equal(run.entries.some(name => name.startsWith('.stage-') || name.startsWith('.selection-')), false);
  assert.equal(await readFile(join(run.volume.releases, run.before.current.id, 'bin/pf'), 'utf8'), fixturePf('v0.2.4'));
});

test('upgrades behind an HTTPS origin with an authenticated, renewed maintenance lease', { skip: skipIsolation }, async t => {
  const run = await upgradeBehind(t, httpsOrigin);
  assert.deepEqual(run.upgrade, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([run.before, run.after, run.exit], ['old', 'new', 0]);
  assert.equal(run.selection.current.version, '0.3.0-dev.3');
  assert.equal(run.selection.previous.version, '0.3.0-dev.2');
  assert.deepEqual(run.requests, [
    { from: 'old', path: '/api/web-auth', ...httpsHeaders },
    { from: 'old', path: '/api/workstation/maintenance', action: 'enter', ...httpsHeaders, signedIn: true },
    { from: 'daemon', path: '/ops/drain', body: { upgrade: true, force: false } },
    { from: 'old', path: '/api/workstation/maintenance', action: 'enter', ...httpsHeaders, signedIn: true },
  ]);
});

test('releases the HTTPS maintenance lease when the daemon refuses to drain', { skip: skipIsolation }, async t => {
  const run = await upgradeBehind(t, httpsOrigin, 'busy');
  assert.deepEqual(run.upgrade, { status: 'recovery-required', version: '0.3.0-dev.2', reason: 'daemon-drained-busy' });
  assert.deepEqual([run.before, run.after, run.exit], ['old', 'old', 0]);
  assert.equal(run.selection.current.version, '0.3.0-dev.2');
  assert.deepEqual(run.requests, [
    { from: 'old', path: '/api/web-auth', ...httpsHeaders },
    { from: 'old', path: '/api/workstation/maintenance', action: 'enter', ...httpsHeaders, signedIn: true },
    { from: 'daemon', path: '/ops/drain', body: { upgrade: true, force: false } },
    { from: 'old', path: '/api/workstation/maintenance', action: 'leave', ...httpsHeaders, signedIn: true },
  ]);
});
