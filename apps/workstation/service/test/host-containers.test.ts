// carries: apps/workstation/service/host-containers.ts, apps/workstation/service/station.ts
// The container engine route against a fake launcher on the control socket (the `containers` commands of
// launcher/container-engine.mjs) and a test package (container-engine-fixture.ts).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readlinkSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createHostContainers } from '../host-containers.ts';
import type { ContainersView } from '../host-containers.ts';
import { HttpError } from '../http.ts';
import type { Data } from '../http.ts';
import { createStation } from '../station.ts';
import { kiriPackage, serve } from './container-engine-fixture.ts';

const linux = { skip: (process.platform !== 'linux' || spawnSync('dpkg-deb', ['--version']).status !== 0) && 'needs Linux, dpkg-deb and GNU tar',
  timeout: 60_000 };
const verify = () => {};

type Fake = { enabled: boolean; support?: string; failStart?: string; running?: string; asked: string[] };

/** A launcher answering `containers` commands from `fake` and <state>/containers/current, as container-engine.mjs does. */
async function fakeLauncher(t: TestContext, state: string, fake: Fake) {
  await mkdir(join(state, 'components'), { recursive: true });
  const current = () => { try { return readFileSync(join(state, 'containers', 'current'), 'utf8').trim(); } catch { return undefined; } };
  const status = () => {
    const installed = current();
    const value: Data = { enabled: fake.enabled };
    if (fake.support) value.state = 'unsupported';
    else if (!installed && !fake.running) value.state = 'not-installed';
    else if (!fake.enabled) value.state = 'disabled';
    else if (fake.failStart) Object.assign(value, { state: 'failed', reason: fake.failStart, log: ['launcher: kiri 0.3.0 starting', 'boom'] });
    else value.state = fake.running ? 'running' : 'starting';
    if (fake.support) value.support = fake.support;
    const version = fake.running ?? installed;
    if (version) value.version = version;
    return value;
  };
  const server = createServer(socket => {
    let input = '';
    socket.on('data', chunk => {
      input += chunk;
      if (!input.endsWith('\n')) return;
      const { command, action } = JSON.parse(input) as { command: string; action: string };
      fake.asked.push(action);
      let answer: Data;
      if (command !== 'containers') answer = { error: 'invalid-command' };
      else if (action === 'status') answer = { value: status() };
      else if (action === 'start' || action === 'restart') {
        if (fake.support) answer = { error: `engine-${fake.support}` };
        else if (!current()) answer = { error: 'engine-not-installed' };
        else {
          fake.enabled = true;
          if (fake.failStart) answer = { error: fake.failStart };
          else {
            fake.running = current();
            answer = { value: status() };
          }
        }
      } else if (action === 'stop') {
        fake.enabled = false;
        fake.running = undefined;
        answer = { value: status() };
      } else answer = { error: 'invalid-command' };
      socket.end(`${JSON.stringify(answer)}\n`);
    });
  });
  server.listen(join(state, 'components', 'control.sock'));
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
}

async function fixture(t: TestContext, fake: Partial<Fake> = {}, { supervised = true, stall = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-containers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const home = join(root, 'home');
  const bootstrap = join(root, 'bundle.mjs');
  if (supervised) await writeFile(bootstrap, '');
  const launcher: Fake = { enabled: false, asked: [], ...fake };
  await fakeLauncher(t, state, launcher);
  const { release, bytes } = kiriPackage(root);
  const calls: string[] = [];
  const containers = createHostContainers({ state, bootstrap, home, release, request: serve(release.url, bytes, { calls, stall }),
    fixup: fileURLToPath(new URL('../adapters/oci-fixup.mjs', import.meta.url)) });
  t.after(() => containers.close());
  return { root, state, home, launcher, release, calls, containers };
}

async function until(read: () => Promise<ContainersView>, done: (view: ContainersView) => boolean, ms = 20_000): Promise<ContainersView> {
  const deadline = Date.now() + ms;
  for (;;) {
    const view = await read();
    if (done(view)) return view;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(view)}`);
    await delay(50);
  }
}

async function refused(promise: Promise<unknown>): Promise<HttpError> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    return error;
  }
  throw new Error('not refused');
}

test('enable installs the pinned package, links docker and buildx, then has the launcher start the engine; disable stops it', linux, async t => {
  const { state, home, launcher, release, calls, containers } = await fixture(t);
  const off = await containers.view();
  assert.deepEqual(off, { state: 'off', enabled: false, socket: '/var/run/docker.sock', pinned: '0.3.0' });
  const first = await containers.act({ action: 'enable' }, verify);
  assert.ok(first.state === 'installing' || first.state === 'starting', JSON.stringify(first));
  const running = await until(() => containers.view(), view => view.state === 'running');
  assert.deepEqual(running, { state: 'running', enabled: true, socket: '/var/run/docker.sock', pinned: '0.3.0', installed: '0.3.0',
    cli: '~/.local/bin/docker', buildx: '~/.docker/cli-plugins/docker-buildx', version: '0.3.0' });
  assert.deepEqual(calls, [release.url]);
  assert.equal(readFileSync(join(state, 'containers', 'current'), 'utf8'), '0.3.0\n');
  assert.equal(readlinkSync(join(home, '.local/bin/docker')), join(state, 'containers/bin/0.3.0/docker-pf'));
  assert.match(readFileSync(join(state, 'containers/bin/0.3.0/docker-pf'), 'utf8'), /^#!\/bin\/sh\n/);
  assert.equal(readlinkSync(join(home, '.docker/cli-plugins/docker-buildx')), join(state, 'containers/bin/0.3.0/docker-buildx'));
  assert.ok(launcher.asked.includes('start'));
  assert.equal(containers.busy, false);
  // Enabled again: installed already, no download; the launcher's start answers at once.
  await containers.act({ action: 'enable' }, verify);
  await until(() => containers.view(), view => view.state === 'running' && !containers.busy);
  assert.equal(calls.length, 1);
  const stopped = await containers.act({ action: 'disable' }, verify);
  assert.deepEqual([stopped.state, stopped.enabled, stopped.installed], ['off', false, '0.3.0']);
  assert.equal(launcher.asked.at(-2), 'stop');
});

test('a host that cannot run the engine says why, and enable is refused before anything is downloaded', linux, async t => {
  const outdated = await fixture(t, { support: 'image-outdated' });
  const view = await outdated.containers.view();
  assert.deepEqual([view.state, view.reason, view.message], ['unsupported', 'image-outdated', '主机镜像太旧，没有运行容器引擎所需的组件。请先更新主机镜像。']);
  const refusal = await refused(outdated.containers.act({ action: 'enable' }, verify));
  assert.deepEqual([refusal.status, refusal.extra.code], [409, 'image-outdated']);
  const privileged = await fixture(t, { support: 'not-privileged' });
  assert.match((await privileged.containers.view()).message ?? '', /^主机容器没有以特权方式启动/);
  assert.deepEqual((await refused(privileged.containers.act({ action: 'enable' }, verify))).extra.code, 'not-privileged');
  const unsupervised = await fixture(t, {}, { supervised: false });
  assert.deepEqual([(await unsupervised.containers.view()).state, (await unsupervised.containers.view()).reason], ['unsupported', 'not-supervised']);
  assert.deepEqual((await refused(unsupervised.containers.act({ action: 'enable' }, verify))).extra.code, 'not-supervised');
  for (const run of [outdated, privileged, unsupervised]) {
    assert.deepEqual(run.calls, []);
    assert.equal(existsSync(join(run.state, 'containers', 'bin')), false);
  }
});

test('a start the launcher refuses shows its reason and the engine\'s log; a bad action is a 400', linux, async t => {
  const { containers } = await fixture(t, { failStart: 'engine-not-ready' });
  await containers.act({ action: 'enable' }, verify);
  const failed = await until(() => containers.view(), view => view.state === 'error' && !containers.busy);
  assert.deepEqual([failed.reason, failed.message, failed.enabled], ['engine-not-ready', '容器引擎启动后没有就绪。', true]);
  assert.match(failed.detail ?? '', /launcher: kiri 0\.3\.0 starting\nboom/);
  assert.equal((await refused(containers.act({ action: 'start' }, verify))).status, 400);
  assert.equal((await refused(containers.act({ action: 'enable', version: '1.0.0' }, verify))).status, 400);
});

test('cancel stops a download under way: nothing installed, the launcher never asked to start', linux, async t => {
  const { state, launcher, containers } = await fixture(t, {}, { stall: true });
  await containers.act({ action: 'enable' }, verify);
  const installing = await until(() => containers.view(), view => view.state === 'installing' && (view.job?.download?.received ?? 0) > 0);
  assert.deepEqual([installing.job?.step, installing.job?.download?.total !== undefined], ['download', true]);
  assert.equal((await refused(containers.act({ action: 'enable', extra: 1 }, verify))).status, 400);
  const cancelled = await containers.act({ action: 'cancel' }, verify);
  assert.deepEqual([cancelled.state, cancelled.enabled], ['off', false]);
  assert.equal(containers.busy, false, 'a cancelled install lets maintenance go');
  assert.deepEqual(readdirSync(join(state, 'containers', 'bin')), []);
  assert.equal(launcher.asked.includes('start'), false);
  assert.deepEqual((await refused(containers.act({ action: 'cancel' }, verify))).extra.code, 'no-job');
});

test('the station serves /api/host/containers to a signed-in page only (registration in station.ts)', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-containers-station-'));
  const previous = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'workspace'));
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(root, 'workspace'),
    PF_STATION_STATE: join(root, 'state') });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object) => new Promise<{ code: number; body: Data; cookie: string }>((done, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      host: config.origin.host, origin, cookie, ...(data && { 'content-type': 'application/json' }),
    } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('end', () => done({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  assert.equal((await api('/api/host/containers')).code, 401);
  const unsigned = await api('/api/host/containers', '', { action: 'enable' });
  assert.deepEqual([unsigned.code, unsigned.body.outcome], [401, 'refused']);
  const { cookie } = await api('/api/web-auth', '', { password });
  const read = await api('/api/host/containers', cookie);
  assert.equal(read.code, 200);
  // This development host has no Bundle bootstrap: unsupported, and enable is refused.
  assert.equal(read.body.state, 'unsupported');
  assert.equal((await api('/api/host/containers?x=1', cookie)).code, 400);
  assert.equal((await api('/api/host/containers', cookie, { action: 'nope' })).code, 400);
  assert.equal((await api('/api/host/containers', cookie, { action: 'enable' })).code, 409);
});
