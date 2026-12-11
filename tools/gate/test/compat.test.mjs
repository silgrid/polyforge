import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir, groupsTsv, tempDir } from './helpers.mjs';

const commit = 'c'.repeat(40);
const current = '0.3.0-rc.10';
const previous = '0.3.0-rc.9';
const script = join(gateDir, 'lib/compat.mjs');
const cli = (entry, ...args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
const impl = () => import('../lib/compat.mjs');

function cache(t) {
  const dir = tempDir(t);
  const artifact = (role, version) => {
    const file = `${role}-${version}.tar.gz`;
    const bytes = `fixture ${file}`;
    writeFileSync(join(dir, file), bytes);
    return { version, file, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const release = (version) => ({ client: artifact('client', version), host: artifact('host', version) });
  const data = { schema: 1, commit, current: release(current), previous: release(previous) };
  const path = join(dir, 'compat.json');
  const save = () => writeFileSync(path, JSON.stringify(data));
  save();
  return { dir, data, path, save, release };
}

async function server(t, respond) {
  const http = createServer(respond);
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => http.close(resolve)));
  return `http://127.0.0.1:${http.address().port}`;
}

test('G5 replaces installer; local artifacts are never eligible for tree reuse', () => {
  assert.match(groupsTsv, /^group\tG5\tnever\talways$/m);
  assert.match(groupsTsv, /^item\tG5\thost-native\tcmd\tnetns\tbash tools\/gate\/host-native$/m);
  assert.match(groupsTsv, /^item\tG5\tcompat\tcmd\tnetns\t.*lib\/compat\.mjs.*$/m);
  assert.doesNotMatch(groupsTsv, /^item\tG5\tinstaller\t/m);
});

test('absent provisioning and absent functional driver are blocked, never green', (t) => {
  const { dir, path } = cache(t);
  for (const args of [[], [path + '.missing', commit]]) {
    const result = cli(script, ...args);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /^BLOCKED compat:/m);
    assert.equal(result.stdout, '');
  }
  // Q must exercise the unwired path even after a driver is added to the live tree.
  for (const sub of ['tools/gate/lib', 'packages/shared/src']) mkdirSync(join(dir, sub), { recursive: true });
  const unwired = join(dir, 'tools/gate/lib/compat.mjs');
  copyFileSync(script, unwired);
  copyFileSync(join(gateDir, '../../packages/shared/src/release-order.mjs'), join(dir, 'packages/shared/src/release-order.mjs'));
  const result = cli(unwired, path, commit);
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, /^BLOCKED compat:.*compat-driver\.mjs/m);
  assert.equal(result.stdout, '');
});

test('provisioning binds both release pairs to explicit versions, candidate commit and bytes', async (t) => {
  const { loadArtifacts } = await impl();
  const { dir, data, path, save } = cache(t);
  const releases = await loadArtifacts(path, commit);
  assert.equal(releases.previous.client.path, join(dir, data.previous.client.file));
  await assert.rejects(loadArtifacts(path, 'd'.repeat(40)), /candidate commit/);
  data.previous.client.version = current;
  save();
  await assert.rejects(loadArtifacts(path, commit), /previous client must precede/);
  data.previous.client.version = previous;
  const file = data.previous.host.file;
  data.previous.host.file = '../' + file;
  save();
  await assert.rejects(loadArtifacts(path, commit), /relative file/);
  data.previous.host.file = file;
  save();
  writeFileSync(join(dir, file), 'corrupt');
  await assert.rejects(loadArtifacts(path, commit), /digest mismatch/);
  rmSync(join(dir, file));
  await assert.rejects(loadArtifacts(path, commit), /artifact is missing/);
  symlinkSync(join(dir, data.current.host.file), join(dir, file));
  await assert.rejects(loadArtifacts(path, commit), /regular file/);
});

test('probe requires an explicit installed declaration and the same runtime facts', async (t) => {
  const { probeHost } = await impl();
  const dir = tempDir(t);
  const manifest = join(dir, '.release.json');
  const facts = { version: previous, minClient: previous };
  let reply = facts;
  let status = 200;
  let requests = 0;
  const url = await server(t, (req, res) => {
    requests++;
    assert.equal(req.url, '/api/version');
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(status, { 'Content-Type': 'application/json', Location: 'http://127.0.0.1:1' });
    res.end(JSON.stringify(reply));
  });
  const probe = () => probeHost({ path: manifest, url, expectedVersion: previous });
  await assert.rejects(probe(), /\.release\.json is missing/);
  for (const bad of [
    { version: previous }, { schema: 1, envelope: { payload: 'old container manifest' } },
    { version: previous, minClient: '0.3.0-rc.9-local.20261211T0930' }, { ...facts, version: current },
  ]) {
    writeFileSync(manifest, JSON.stringify(bad));
    await assert.rejects(probe(), /explicit release version|expected host version/);
  }
  assert.equal(requests, 0, 'bad installed declarations stop before the network probe');
  writeFileSync(manifest, JSON.stringify(facts));
  assert.deepEqual(await probe(), facts);
  reply = { version: previous };
  await assert.rejects(probe(), /explicit release version/);
  reply = { ...facts, minClient: current };
  await assert.rejects(probe(), /disagrees/);
  status = 302;
  await assert.rejects(probe(), /HTTP 302/);
  await assert.rejects(probeHost({ path: manifest, url: 'http://localhost:80', expectedVersion: previous }), /literal loopback/);
  assert.equal(requests, 4);
});

test('matrix uses both verified cross-version pairs, checks actual client reports and always closes', async (t) => {
  const { loadArtifacts, runMatrix } = await impl();
  const { dir, path } = cache(t);
  const releases = await loadArtifacts(path, commit);
  const calls = [];
  const openPair = async ({ client, host }) => {
    calls.push(['open', client.path, host.path]);
    const root = join(dir, host.version);
    mkdirSync(root);
    const path = join(root, '.release.json');
    const facts = { version: host.version, minClient: previous };
    writeFileSync(path, JSON.stringify(facts));
    const url = await server(t, (_req, res) => res.end(JSON.stringify(facts)));
    return {
      path, url,
      checkClient: async () => {
        calls.push(['client', client.version]);
        return { version: client.version, minHost: previous, outcome: client.version === current ? 'upgrade-host' : 'connected' };
      },
      close: async () => calls.push(['close', host.version]),
    };
  };
  await assert.rejects(runMatrix(releases, openPair), /N client × N-1 host: expected connected, got upgrade-host/);
  assert.deepEqual(calls, [
    ['open', releases.current.client.path, releases.previous.host.path], ['client', current], ['close', previous],
    ['open', releases.previous.client.path, releases.current.host.path], ['client', previous], ['close', current],
  ]);
});

test('both refusal directions require real prompt text at the driver boundary', async (t) => {
  const { loadArtifacts, runMatrix } = await impl();
  const { dir, data, path, save, release } = cache(t);
  const older = '0.3.0-rc.8';
  data.outside = release(older);
  save();
  const releases = await loadArtifacts(path, commit);
  const manifest = join(dir, '.release.json');
  let facts;
  const url = await server(t, (_req, res) => res.end(JSON.stringify(facts)));
  let wrong = true;
  const openPair = async ({ client, host }) => {
    facts = { version: host.version, minClient: host.version === older ? older : previous };
    writeFileSync(manifest, JSON.stringify(facts));
    const verdict = client.version === older ? 'update-client' : host.version === older ? 'upgrade-host' : 'connected';
    const prompt = verdict === 'update-client' ? '先更新客户端' : '先升级主机';
    return { path: manifest, url, close: async () => {},
      checkClient: async () => ({ version: client.version, minHost: client.version === older ? older : previous,
        outcome: verdict, prompt: wrong ? '版本不兼容' : prompt }) };
  };
  await assert.rejects(runMatrix(releases, openPair), /client below minClient:.*先更新客户端.*\nhost below minHost:.*先升级主机/);
  wrong = false;
  await runMatrix(releases, openPair);
  await assert.rejects(runMatrix({ ...releases, outside: undefined }, openPair), /provide outside-range/);
});
