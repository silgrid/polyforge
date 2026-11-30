import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const launcher = new URL('./start.mjs', import.meta.url);
const dockerFixture = fileURLToPath(new URL('./fixtures/docker.mjs', import.meta.url));
const imageId = `sha256:${'a'.repeat(64)}`;
const container = 'b'.repeat(64);
const platform = 'linux/arm64';
const password = 'fixture secret with spaces';
const seed = Buffer.from('synthetic archive bytes\n');
const sha256 = createHash('sha256').update(seed).digest('hex');
const overrides = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM'];

async function fixture(t, { manifestChanges, response, portBindings, ...changes } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-kiri-test-'));
  const docker = join(dir, 'docker');
  const manifest = join(dir, 'trusted manifest.json');
  const archive = join(dir, 'initial seed.tar');
  const calls = join(dir, 'calls.jsonl');
  const config = join(dir, 'docker.json');
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, host: req.headers.host, cookie: req.headers.cookie });
    if (response && response(req, res, requests.length)) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ enabled: true, authenticated: false }));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await writeFile(docker, '#!/bin/sh\nexec "$KIRI_FIXTURE_NODE" "$KIRI_FIXTURE_DOCKER" "$@"\n');
  await chmod(docker, 0o700);
  await Promise.all([
    writeFile(manifest, JSON.stringify({ sha256, imageId, platform, ...manifestChanges })),
    writeFile(archive, seed),
    writeFile(calls, ''),
    writeFile(config, JSON.stringify({
      archive, calls, password, overrides, platform, imageId, container,
      endpoint: 'unix:///fixture/kiri.sock',
      ports: portBindings ? portBindings(port) : { '30141/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] },
      ...changes,
    })),
  ]);
  const env = {
    ...process.env,
    ...Object.fromEntries(overrides.map(key => [key, 'fixture-override'])),
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    PF_STATION_PASSWORD: password,
    KIRI_FIXTURE: config,
    KIRI_FIXTURE_NODE: process.execPath,
    KIRI_FIXTURE_DOCKER: dockerFixture,
  };
  return {
    archive, port, requests,
    run: () => exec(process.execPath, [fileURLToPath(launcher), manifest, archive, String(port)], { env }),
    runWithShortDeadline: () => exec(process.execPath, ['--input-type=module', '-e', `
      import { startLocal } from ${JSON.stringify(launcher.href)};
      try {
        await startLocal({ manifest: process.argv[1], archive: process.argv[2], port: Number(process.argv[3]),
          password: process.env.PF_STATION_PASSWORD, healthTimeoutMs: 400 });
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    `, manifest, archive, String(port)], { env }),
    calls: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean).map(JSON.parse),
  };
}

async function expectFailure(run, message) {
  await assert.rejects(run, error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, message);
    assert.ok(!error.stderr.includes(password));
    return true;
  });
}

test('launches only the verified snapshot and waits for loopback workstation auth', async t => {
  const f = await fixture(t, { replaceSource: true, response: (_req, res, count) => {
    if (count !== 1) return false;
    res.writeHead(503);
    res.end();
    return true;
  } });
  const origin = `http://127.0.0.1:${f.port}`;
  const result = await f.run();
  assert.deepEqual(JSON.parse(result.stdout), { container, origin, url: `${origin}/app/` });
  assert.equal(result.stderr, '');
  const calls = await f.calls();
  assert.deepEqual(calls.map(c => c.args[0]), ['context', 'load', 'image', 'run', 'container']);
  assert.ok(calls.every(c => c.contextFlag === '--context' && c.context === 'kiri' && !c.overridesPresent));
  assert.deepEqual(calls.map(c => c.passwordPresent), [false, false, false, true, false]);
  assert.deepEqual(calls[0].args, ['context', 'inspect', 'kiri', '--format', '{{.Endpoints.docker.Host}}']);
  const load = calls[1];
  assert.deepEqual(load.args.slice(0, 2), ['load', '--input']);
  assert.notEqual(load.args[2], f.archive);
  assert.deepEqual([load.hash, load.fileMode, load.dirMode], [sha256, 0o600, 0o700]);
  assert.equal(await readFile(f.archive, 'utf8'), 'replaced after staging');
  await assert.rejects(stat(load.args[2]), { code: 'ENOENT' });
  assert.deepEqual(calls[2].args, ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', imageId]);
  assert.deepEqual(calls[3].args, ['run', '--detach', '--rm', '--init', '--name', 'polyforge-kiri-workstation',
    '--platform', platform, '--pull', 'never', '--publish', `127.0.0.1:${f.port}:30141/tcp`,
    '--mount', 'type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station',
    '--mount', 'type=volume,src=polyforge-kiri-workspace,dst=/workspace',
    '--env', `PF_STATION_ORIGIN=${origin}`, '--env', 'PF_STATION_PASSWORD', imageId]);
  assert.deepEqual(calls[4].args, ['container', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', container]);
  assert.deepEqual(f.requests, Array(2).fill({ url: '/api/web-auth', host: `127.0.0.1:${f.port}`, cookie: undefined }));
});

for (const [name, changes, message] of [
  ['wrong digest', { manifestChanges: { sha256: '0'.repeat(64) } }, /SHA-256 mismatch/],
  ['unsupported seed platform', { manifestChanges: { platform: 'linux/amd64' } }, /linux\/arm64 image ID/],
  ['mutable image reference', { manifestChanges: { imageId: 'station:latest' } }, /linux\/arm64 image ID/],
]) {
  test(`rejects ${name} before contacting Docker`, async t => {
    const f = await fixture(t, changes);
    await expectFailure(f.run, message);
    assert.deepEqual(await f.calls(), []);
    assert.deepEqual(f.requests, []);
  });
}

for (const [name, changes, message, commands] of [
  ['remote context', { endpoint: 'ssh://remote' }, /local Unix socket/, ['context']],
  ['load failure', { fail: 'load' }, /load failed/, ['context', 'load']],
  ['wrong image ID', { reportedImageId: `sha256:${'c'.repeat(64)}` }, /image ID or platform/, ['context', 'load', 'image']],
  ['wrong image platform', { platform: 'linux/amd64' }, /image ID or platform/, ['context', 'load', 'image']],
  ['run failure', { fail: 'run' }, /run failed/, ['context', 'load', 'image', 'run']],
]) {
  test(`stops on ${name}`, async t => {
    const f = await fixture(t, changes);
    await expectFailure(f.run, message);
    const calls = await f.calls();
    assert.deepEqual(calls.map(c => c.args[0]), commands);
    const load = calls.find(c => c.args[0] === 'load');
    if (load) await assert.rejects(stat(load.args[2]), { code: 'ENOENT' });
    assert.deepEqual(f.requests, []);
  });
}

for (const [description, portBindings] of [
  ['a wildcard mapping', port => ({ '30141/tcp': [{ HostIp: '0.0.0.0', HostPort: String(port) }] })],
  ['an additional published port', port => ({
    '30141/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }],
    '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }],
  })],
]) {
  test(`stops the new container when Kiri reports ${description}`, async t => {
    const f = await fixture(t, { portBindings });
    await expectFailure(f.run, /loopback-only port mapping/);
    assert.deepEqual((await f.calls()).at(-1).args, ['container', 'stop', container]);
    assert.deepEqual(f.requests, []);
  });
}

test('stops the new container when the loopback HTTP response is not workstation auth', async t => {
  const f = await fixture(t, { response: (_req, res) => {
    res.writeHead(200);
    res.end('hello from an unrelated listener');
    return true;
  } });
  await expectFailure(f.runWithShortDeadline, /did not become healthy/);
  assert.ok(f.requests.length > 0);
  assert.deepEqual((await f.calls()).at(-1).args, ['container', 'stop', container]);
});
