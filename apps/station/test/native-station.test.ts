// carries: packages/host/src/host-update.ts apps/station/src/src.ts packages/settings/src/config.ts apps/station/src/station.ts, apps/station/src/maintenance.ts packages/workspace/src/workspaces.ts packages/files/src/files.ts apps/station/src/engine/*, apps/station/src/production.ts apps/pf/src/verbs/exec/**
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostUpdateProgress } from '@polyforge/contract';
import { eventually, later, stop } from '../../../test/fixtures/teardown.ts';
import { updateChannel } from '../../../test/fixtures/update-channel.ts';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const version = '0.3.0-rc.5';
const minClient = '0.3.0-rc.4';
const fixtureKey = 'fixture-only-host-key';

async function ports(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = 20_000 + 2 * Math.floor(Math.random() * 5_000);
    const pair = [port, port + 1].map(at => createServer().listen(at, '127.0.0.1'));
    try { await Promise.all(pair.map(server => once(server, 'listening'))); return port; }
    catch {}
    finally { for (const server of pair) server.close(); }
  }
  throw new Error('no consecutive loopback ports available');
}

function call(socketPath: string, path: string, method = 'GET', body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {} }, res => {
      let response = '';
      res.setEncoding('utf8').on('data', chunk => { response += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: response }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function nativeHost(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-native-station-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const install = join(dir, 'install');
  const release = join(install, 'releases', version);
  const home = join(dir, 'home');
  const config = join(home, '.config/polyforge');
  const state = join(dir, 'state');
  const socket = join(home, '.local/share/polyforge/daemon.sock');
  const current = join(install, 'current');
  for (const path of ['bin', 'runtime/bin', 'station', 'web']) await mkdir(join(release, path), { recursive: true });
  await mkdir(config, { recursive: true });
  await mkdir(join(state, 'host'), { recursive: true });
  await symlink(release, current);
  await symlink(process.execPath, join(release, 'runtime/bin/node'));
  await symlink(join(repo, 'workflows'), join(release, 'workflows'));
  await writeFile(join(release, 'web/index.html'), '<!doctype html>native page');
  await writeFile(join(release, '.release.json'), JSON.stringify({ version, minClient }));
  await writeFile(join(state, 'host/host-key'), fixtureKey + '\n', { mode: 0o600 });
  const ws = join(home, 'workspace');
  await mkdir(ws);
  await writeFile(join(config, 'config.toml'), `[hub.default]\nserver = "http://127.0.0.1:9"\napi_key = "fixture"\nuser_id = "usr_owner"\n[workspace."${ws}"]\nname = "fixture"\n[workspace."${ws}".project.fixture]\nhub = "default"\n`, { mode: 0o600 });
  const env = { HOME: home, PATH: `${join(current, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`, PF_STATION_STATE: state,
    PF_STATION_ORIGIN: 'https://fixture.example.ts.net', PF_STATION_PREVIEW_ORIGIN: 'https://fixture.example.ts.net:8443', PF_STATION_PORT: String(await ports()) };
  execFileSync(process.execPath, [join(repo, 'apps/station/bundle/build-station.mjs'), '--out', join(release, 'station'), '--version', version]);
  execFileSync(process.execPath, [join(repo, 'apps/pf/scripts/build.mjs'), '--outfile', join(release, 'bin/pf.mjs'), '--version', version]);
  await writeFile(join(release, 'bin/pf'), '#!/bin/sh\nexec "${0%/*}/../runtime/bin/node" "${0%/*}/pf.mjs" "$@"\n', { mode: 0o755 });
  const start = async (engine = true) => {
    const child = spawn(join(current, 'runtime/bin/node'), [join(current, 'station/station.mjs')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    later(t, () => stop(child));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => { output += data; });
    const until = Date.now() + 30_000;
    for (;;) {
      const status = engine ? await call(socket, '/status').catch(() => undefined)
        : await fetch(`http://127.0.0.1:${env.PF_STATION_PORT}/api/version`).then(async res => ({ status: res.status, body: await res.text() }), () => undefined);
      if (status?.status === 200) { assert.equal(JSON.parse(status.body).version, version); break; }
      assert.ok(child.exitCode === null && Date.now() < until, `native station did not serve its ordinary HOME socket: ${output}`);
      await delay(50);
    }
    return async (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
      const exited = once(child, 'exit');
      child.kill(signal);
      assert.deepEqual(await exited, signal === 'SIGTERM' ? [0, null] : [null, signal], output);
    };
  };
  return { dir, install, release, config, state, current, home, ws, socket, env, start };
}

test('native station boots from a version tree and keeps host admissions paused across a restart', async t => {
  const { dir, install, release, config, state, current, home, ws, socket, env, start } = await nativeHost(t);
  const runPf = (...args: string[]) => spawnSync(join(current, 'bin/pf'), ['--json', ...args], { cwd: dir, env, encoding: 'utf8' });
  const cli = (...args: string[]) => {
    const result = runPf(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const claim = (resume = false) => call(socket, '/jobs/wi_fixture/claim', 'POST', JSON.stringify({ resume }));
  let end = await start();
  const readiness = cli('watch', '--host');
  assert.equal(readiness.version, cli('version').version);
  assert.equal(readiness.shutting_down, false);
  assert.ok(Array.isArray(readiness.jobs) && Array.isArray(readiness.cells));
  for (const args of [['pause'], ['resume'], ['pause', '--host', 'wi_fixture'], ['--profile', 'default', 'resume', '--host']]) {
    assert.equal(runPf(...args).status, 1, args.join(' '));
  }
  assert.equal(runPf('resume', '--host', '--force').status, 2);
  const base = `http://127.0.0.1:${env.PF_STATION_PORT}`;
  const preview = `http://127.0.0.1:${Number(env.PF_STATION_PORT) + 1}`;
  const head = await fetch(`${base}/app/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get('content-length')) > 0);
  assert.deepEqual(await (await fetch(`${base}/api/web-auth`)).json(), { enabled: true, authenticated: false });
  assert.deepEqual(await (await fetch(`${base}/api/version`)).json(), { version, minClient });
  const withHost = (url: string, host: string) => new Promise<number>((resolve, reject) => {
    request(url, { headers: { host } }, res => { res.resume(); resolve(res.statusCode!); }).on('error', reject).end();
  });
  assert.equal(await withHost(`${base}/api/version`, 'fixture.example.ts.net'), 200);
  assert.equal((await fetch(`${preview}/app/`)).status, 404);
  assert.equal((await fetch(`${preview}/api/web-auth`)).status, 404);
  assert.equal((await fetch(`${preview}/frame/`)).status, 401);
  const auth = await fetch(`${base}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: fixtureKey }) });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get('set-cookie')!.split(';', 1)[0];
  assert.equal((await fetch(`${preview}/frame/`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/workspaces/delete?path=${encodeURIComponent(ws)}`, { headers: { cookie } })).status, 404);
  const project = join(dir, 'external-project');
  await mkdir(project);
  await writeFile(join(project, 'marker.txt'), 'native fixture');
  const workspaceWrite = (action: string, headers: Record<string, string>, path = project, origin = base) => fetch(`${origin}/api/workspaces/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ path }),
  });
  for (const action of ['register', 'deregister']) {
    assert.equal((await workspaceWrite(action, { origin: base, authorization: 'Bearer fixture-step-token' })).status, 401);
    assert.equal((await workspaceWrite(action, { cookie, origin: preview })).status, 403);
    assert.equal((await workspaceWrite(action, { cookie, origin: preview }, project, preview)).status, 404);
    for (const path of [dir, install, release, current, state, config]) {
      assert.equal((await workspaceWrite(action, { cookie, origin: base }, path)).status, 403, path);
    }
  }
  const key = { 'idempotency-key': 'register-fixture' };
  const reg = await workspaceWrite('register', { cookie, origin: base, ...key });
  assert.equal(reg.status, 200, `registration: ${reg.status}`);
  const id = `workspace-${createHash('sha256').update(project).digest('hex').slice(0, 32)}`;
  assert.deepEqual(await reg.json(), { workspace: { id, path: project, name: 'external-project', bindings: [] } });
  const files = () => fetch(`${base}/api/sessions/${id}/file-download?path=marker.txt`, { headers: { cookie } });
  const download = await files();
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'native fixture');
  const dereg = await workspaceWrite('deregister', { cookie, origin: base });
  assert.equal(dereg.status, 200, `deregistration: ${dereg.status}`);
  assert.deepEqual(await dereg.json(), { deregistered: true, sessions: 0 });
  assert.equal((await files()).status, 404);
  assert.ok((await stat(project)).isDirectory());
  assert.equal(await readFile(join(project, 'marker.txt'), 'utf8'), 'native fixture');
  assert.deepEqual(cli('pause', '--host'), { paused: true, running: 0, idle: true, busyCells: [] });
  assert.deepEqual(cli('pause', '--host'), { paused: true, running: 0, idle: true, busyCells: [] });
  assert.equal((await claim()).status, 409);
  await writeFile(join(state, 'host/host-op.json'), '');
  await end();
  const journal = join(home, '.local/share/polyforge/cells/default/capsules/.claims');
  await mkdir(journal, { recursive: true });
  await writeFile(join(journal, 'wi_queued'), JSON.stringify({ project: 'fixture', session: 'test', settings: {},
    pin: { name: 'develop', version: 1, source: 'factory', hash: `sha256:${'0'.repeat(64)}` } }), { mode: 0o600 });
  end = await start();
  for (const resume of [false, true]) {
    const barred = await claim(resume);
    assert.equal(barred.status, 409, barred.body);
    assert.match(barred.body, /Host is paused/);
  }
  assert.equal(JSON.parse((await call(socket, '/status')).body).queue.pending, 1);
  assert.deepEqual(cli('pause', '--host'), { paused: true, running: 0, idle: true, busyCells: [] });
  assert.deepEqual(cli('resume', '--host'), { paused: false });
  assert.deepEqual(cli('resume', '--host'), { paused: false });
  const after = await call(socket, '/jobs/wi_fixture/session-claim', 'POST');
  assert.doesNotMatch(after.body, /Host is paused/);
  await end();
  for (const { kind, held } of [{ kind: 'upgrade', held: true }, { kind: 'readdress', held: false }]) {
    const record = join(state, 'host/host-op.json');
    await writeFile(record, JSON.stringify({ v: 1, id: 'op_fixture', kind, phase: 'running', step: 'claim' }));
    end = await start();
    await rm(record);
    const { body } = await call(socket, '/jobs/wi_fixture/session-claim', 'POST');
    assert.equal(/Host is paused/.test(body), held, `${kind}: ${body}`);
    await end();
  }
});

test('a download in flight does not hold the station\'s exit', async t => {
  const { release, env, start } = await nativeHost(t);
  const channel = updateChannel(), bytes = Buffer.alloc(1024 * 1024);
  const server = createServer((req, res) => {
    if (req.url!.endsWith('.tar')) res.writeHead(200, { 'content-length': bytes.length }).write(bytes.subarray(0, bytes.length / 2));
    else if (req.url!.startsWith('/channels/rc/')) res.end(channel.manifest('rc', '0.3.0-rc.6', bytes));
    else res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  later(t, () => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  channel.redirect(join(release, 'station'), `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const end = await start();
  const base = `http://127.0.0.1:${env.PF_STATION_PORT}`;
  const auth = await fetch(`${base}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: fixtureKey }) });
  const headers = { cookie: auth.headers.get('set-cookie')!.split(';', 1)[0], origin: base };
  const click = await fetch(`${base}/api/host/update`, { method: 'POST', headers });
  assert.deepEqual([click.status, await click.json()], [200, { ok: true }]);
  for (const until = Date.now() + 20_000; ; await delay(20)) {
    const { status, download } = await (await fetch(`${base}/api/host/update`, { headers })).json() as HostUpdateProgress;
    if (download?.received === bytes.length / 2) { assert.deepEqual([status, download!.total], ['running', bytes.length]); break; }
    assert.ok(Date.now() < until, 'the download did not start');
  }
  await Promise.race([end(), delay(5_000, undefined, { ref: false }).then(() => assert.fail('the station still runs 5 s after SIGTERM'))]);
  assert.deepEqual(await readdir(join(release, '../.dl')), []);
});

test('a session goes on after an update and after the way back; not after a stop without a pause, nor a crash', async t => {
  const { dir, config, state, ws, socket, env, start } = await nativeHost(t);
  const log = join(dir, 'claude.log'), claude = join(dir, 'claude'), record = join(state, 'host/host-op.json');
  await writeFile(claude, `#!/bin/sh\nPF_STATION_CLAUDE_FIXTURE_LOG='${log}' exec '${process.execPath}' '${join(repo, 'packages/session/src/adapters/fixtures/claude.mjs')}' "$@"\n`, { mode: 0o755 });
  Object.assign(env, { PF_STATION_CLAUDE: claude });
  const base = `http://127.0.0.1:${env.PF_STATION_PORT}`;
  let headers: Record<string, string> = {};
  const post = async (path: string, body: unknown) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
    return res;
  };
  const boot = async (engine = true) => {
    const end = await start(engine);
    headers = {};
    headers = { cookie: (await post('/api/web-auth', { password: fixtureKey })).headers.get('set-cookie')!.split(';', 1)[0] };
    return end;
  };
  const prompts = async () => {
    const rows = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const session = new Map(rows.filter(row => row.kind === 'launch').map(({ pid, args }) => [pid, args.at(-1)]));
    return rows.filter(row => row.frame?.type === 'user').map(row => ({ id: session.get(row.pid), text: row.frame.message.content as string }));
  };
  const count = async (id: string, words: string) => (await prompts()).filter(prompt => prompt.id === id && prompt.text.includes(words)).length;
  let held = 0;
  const hold = async (id: string) => {
    await eventually(() => post(`/api/agent/${id}`, { type: 'prompt', message: 'hold' }));
    held++;
    await eventually(async () => assert.equal(await count(id, 'hold'), held));
  };
  const session = async () => (await (await post('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd: ws })).json() as { sessionId: string }).sessionId;
  const told = (...times: number[]) => eventually(async () => assert.deepEqual(await Promise.all([busy, idle].map(id => count(id, '主机刚重启过'))), times));

  let end = await boot();
  const idle = await session(), busy = await session();
  await post(`/api/agent/${idle}`, { type: 'prompt', message: 'hi' });
  await eventually(async () => assert.equal(await count(idle, 'hi'), 1));
  await hold(busy);
  await writeFile(record, JSON.stringify({ v: 1, id: 'op_fixture', kind: 'upgrade', phase: 'running', step: 'stop' }));
  await end();
  end = await boot();
  await told(1, 0);
  await hold(busy);
  await end();
  await rm(record);
  end = await boot();
  await told(2, 0);

  await hold(busy);
  await end();
  end = await boot();
  await hold(busy);
  assert.equal((await call(socket, '/ops/pause', 'POST')).status, 200);
  await end('SIGKILL');

  const file = join(config, 'config.toml'), kept = await readFile(file, 'utf8');
  await writeFile(file, `${kept}[workspace."${join(dir, 'gone')}"]\nname = "gone"\n[workspace."${join(dir, 'gone')}".project.gone]\nhub = "default"\n`);
  await writeFile(record, JSON.stringify({ v: 1, id: 'op_fixture', kind: 'upgrade', phase: 'running', step: 'health' }));
  end = await boot(false);
  await assert.rejects(call(socket, '/status'), 'the engine did not start');
  await hold(busy);
  await told(2, 0);
  await end();
  await writeFile(file, kept);
  await rm(record);
  end = await boot();
  await told(3, 0);

  await hold(busy);
  assert.equal((await call(socket, '/ops/pause', 'POST')).status, 200);
  await end();
  end = await boot();
  await told(4, 0);
  await end();
});
