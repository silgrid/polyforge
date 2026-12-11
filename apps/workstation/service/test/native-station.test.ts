// carries: apps/workstation/service/src.ts apps/workstation/service/config.ts apps/workstation/service/station.ts apps/workstation/service/workspaces.ts apps/workstation/service/files.ts packages/pf-station/src/engine/** packages/pf-cli/src/verbs/exec/**
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { later, stop } from './fixtures/teardown.ts';

const repo = fileURLToPath(new URL('../../../..', import.meta.url));
const version = '0.3.0-rc.5';
const minClient = '0.3.0-rc.4';
const fixtureKey = 'fixture-only-host-key';

async function ports(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const first = createServer().listen(0, '127.0.0.1');
    await once(first, 'listening');
    const { port } = first.address() as AddressInfo;
    const second = createServer().listen(port + 1, '127.0.0.1');
    try { await once(second, 'listening'); return port; }
    catch { /* try another pair */ }
    finally { first.close(); second.close(); }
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

test('native station boots from a version tree and keeps host admissions paused across a restart', async t => {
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
  await writeFile(join(config, 'cli.toml'), `server = "http://127.0.0.1:9"\napi_key = "fixture"\nuser_id = "usr_owner"\n[workspace."${ws}"]\nprojects = ["fixture"]\n`, { mode: 0o600 });
  const env = { HOME: home, PATH: `${join(current, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`, PF_STATION_STATE: state,
    PF_STATION_ORIGIN: 'https://fixture.example.ts.net', PF_STATION_PREVIEW_ORIGIN: 'https://fixture.example.ts.net:8443', PF_STATION_PORT: String(await ports()) };
  execFileSync(process.execPath, [join(repo, 'apps/workstation/bundle/build-station.mjs'), '--out', join(release, 'station'), '--version', version]);
  execFileSync(process.execPath, [join(repo, 'packages/pf-cli/scripts/build.mjs'), '--outfile', join(release, 'bin/pf.mjs'), '--version', version]);
  await writeFile(join(release, 'bin/pf'), '#!/bin/sh\nexec "${0%/*}/../runtime/bin/node" "${0%/*}/pf.mjs" "$@"\n', { mode: 0o755 });
  const runPf = (...args: string[]) => spawnSync(join(current, 'bin/pf'), ['--json', ...args], { cwd: dir, env, encoding: 'utf8' });
  const cli = (...args: string[]) => {
    const result = runPf(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const start = async () => {
    const child = spawn(join(current, 'runtime/bin/node'), [join(current, 'station/station.mjs')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    later(t, () => stop(child));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => { output += data; });
    const until = Date.now() + 12_000;
    for (;;) {
      const status = await call(socket, '/status').catch(() => undefined);
      if (status?.status === 200) { assert.equal(JSON.parse(status.body).version, version); break; }
      assert.ok(child.exitCode === null && Date.now() < until, `native station did not serve its ordinary HOME socket: ${output}`);
      await delay(50);
    }
    return async () => {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      assert.deepEqual(await exited, [0, null], output);
    };
  };
  const claim = (resume = false) => call(socket, '/jobs/wi_fixture/claim', 'POST', JSON.stringify({ resume }));
  let end = await start();
  const readiness = cli('ops', 'status');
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
  assert.equal(await withHost(`${preview}/api/version`, 'fixture.example.ts.net'), 403);
  assert.equal((await fetch(`${preview}/api/web-auth`)).status, 404);
  assert.equal((await fetch(`${preview}/frame/`)).status, 401);
  assert.equal(await withHost(`${base}/frame/`, new URL(preview).host), 403);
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
    assert.equal((await workspaceWrite(action, { cookie })).status, 403);
    assert.equal((await workspaceWrite(action, { cookie, origin: preview })).status, 403);
    assert.equal((await workspaceWrite(action, { cookie, origin: preview }, project, preview)).status, 404);
    for (const path of [dir, install, release, current, state, config]) {
      assert.equal((await workspaceWrite(action, { cookie, origin: base }, path)).status, 403, path);
    }
  }
  const key = { 'idempotency-key': 'register-fixture' };
  const reg = await workspaceWrite('register', { cookie, origin: base, ...key });
  assert.equal(reg.status, 200, `registration: ${reg.status}`);
  assert.equal((await workspaceWrite('register', { cookie, ...key })).status, 403);
  assert.equal((await workspaceWrite('register', { cookie, origin: preview, ...key })).status, 403);
  assert.deepEqual(await reg.json(), { workspace: { path: project, name: 'external-project', bindings: [] } });
  const id = `workspace-${createHash('sha256').update(project).digest('hex').slice(0, 32)}`;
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
  assert.deepEqual(cli('pause', '--host'), { paused: true, idle: true, busyCells: [] });
  assert.deepEqual(cli('pause', '--host'), { paused: true, idle: true, busyCells: [] });
  assert.equal((await claim()).status, 409);
  await writeFile(join(state, 'host/host-op.json'), '');
  await end();
  await writeFile(join(home, '.local/share/polyforge/cells/default/submit-queue.json'), JSON.stringify({
    version: 1, entries: [{ work_item_id: 'wi_queued' }],
  }));
  end = await start();
  for (const resume of [false, true]) {
    const barred = await claim(resume);
    assert.equal(barred.status, 409, barred.body);
    assert.match(barred.body, /Host is paused/);
  }
  assert.equal(JSON.parse((await call(socket, '/status')).body).queue.pending, 1);
  assert.deepEqual(cli('pause', '--host'), { paused: true, idle: false, busyCells: ['default'] });
  assert.deepEqual(cli('resume', '--host'), { paused: false });
  assert.deepEqual(cli('resume', '--host'), { paused: false });
  // A session claim reaches its Hub lookup after reopening; it cannot succeed against the fixture's dead Hub.
  const after = await call(socket, '/jobs/wi_fixture/session-claim', 'POST');
  assert.doesNotMatch(after.body, /Host is paused/);
  await end();
});
