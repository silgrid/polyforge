// carries: v0.3.0/workstation/service/host-update.ts v0.3.0/workstation/service/station.ts
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createHostUpdate, hostUpdateRoute } from '../host-update.ts';
import type { HostUpdateStatus } from '../host-update.ts';
import { HttpError, json } from '../http.ts';
import { createStation } from '../station.ts';

const linux = { skip: process.platform !== 'linux', timeout: 30_000 };
const password = 'host-update-fixture';
const fakeBundle = fileURLToPath(new URL('./fixtures/host-update-bundle.mjs', import.meta.url));
const stationFixture = fileURLToPath(new URL('./fixtures/host-update-station.ts', import.meta.url));
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
type Plan = { wait?: boolean; stdout?: unknown; stderr?: string; exit?: number };
type Call = { argv: string[]; pid: number; session: number; env: string[] };

/** A state directory whose components/control.sock is a listening socket, as under the Bundle supervisor. */
async function supervisedState(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-update-'));
  const state = join(root, 'state');
  await mkdir(join(state, 'components'), { recursive: true });
  const control = createSocketServer(socket => socket.destroy());
  control.listen(join(state, 'components', 'control.sock'));
  await once(control, 'listening');
  t.after(async () => {
    control.close();
    // A runner a test left waiting ends with its go file.
    await writeFile(join(state, 'fake-bundle-go'), '').catch(() => {});
    await delay(100);
    await rm(root, { recursive: true, force: true });
  });
  const plan = (value: Plan) => writeFile(join(state, 'fake-bundle.json'), JSON.stringify(value));
  const go = () => writeFile(join(state, 'fake-bundle-go'), '');
  const calls = async (): Promise<Call[]> => {
    try { return (await readFile(join(state, 'fake-bundle-calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
    catch { return []; }
  };
  return { root, state, plan, go, calls };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) assert.fail(`Condition not met: ${JSON.stringify(value)}`);
    await delay(25);
  }
}

/** The route alone behind a server that authorizes every request, with terminals and maintenance the test controls. */
async function serveRoute(t: TestContext, state: string, terminals = { running: 0, closed: 0 }, maintaining = { held: false }) {
  const origin = new URL('http://127.0.0.1');
  const update = createHostUpdate({ state, bootstrap: fakeBundle, maintaining: () => maintaining.held, terminals: {
    get running() { return terminals.running; },
    async closeAll() {
      await delay(50);
      terminals.closed += terminals.running;
      terminals.running = 0;
      return terminals.closed;
    },
  } });
  const server = createServer((req, res) => {
    update.handle(req, res, new URL(req.url!, origin), { token: 'fixture', verify() {}, origin }).then(handled => {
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
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(origin.origin + hostUpdateRoute, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: origin.origin, ...headers }, body: JSON.stringify(body) });
  const get = async () => {
    const response = await fetch(origin.origin + hostUpdateRoute);
    assert.equal(response.status, 200);
    return await response.json() as HostUpdateStatus;
  };
  return { origin, post, get, update };
}

const done = (status: HostUpdateStatus) => status.phase === 'done';
/** A JSON object reply; the assertions check its fields. */
const body = async (response: Response): Promise<Record<string, any>> => await response.json() as Record<string, any>;

test('runs the bootstrap\'s upgrade detached in its own session, without service secrets, and reports its outcome', linux, async t => {
  const f = await supervisedState(t);
  const route = await serveRoute(t, f.state);
  assert.deepEqual(await route.get(), { phase: 'idle' });
  await f.plan({ wait: true, stdout: { status: 'upgraded', version: '0.3.0-dev.24' } });
  const previous = process.env.PF_STATION_PASSWORD;
  process.env.PF_STATION_PASSWORD = 'synthetic-secret';
  let started: Response;
  try { started = await route.post({ version: '0.3.0-dev.24' }); }
  finally {
    if (previous === undefined) delete process.env.PF_STATION_PASSWORD;
    else process.env.PF_STATION_PASSWORD = previous;
  }
  assert.equal(started.status, 202);
  const accepted = await started.json() as HostUpdateStatus;
  assert.equal(accepted.phase, 'running');
  assert.ok(accepted.phase === 'running' && accepted.step === 'downloading' && accepted.version === '0.3.0-dev.24');
  assert.match(accepted.log[0], /host update to 0\.3\.0-dev\.24$/);
  const [call] = await until(f.calls, calls => calls.length === 1);
  assert.deepEqual(call.argv, ['upgrade', '0.3.0-dev.24']);
  // setsid: the runner leads a session of its own, outside the station's process group.
  assert.equal(call.session, call.pid);
  assert.ok(!call.env.includes('PF_STATION_PASSWORD'), call.env.join(','));
  assert.ok(call.env.includes('PF_STATION_STATE'));
  const run = JSON.parse(await readFile(join(f.state, 'host-update', 'run.json'), 'utf8'));
  assert.equal(run.pid, call.pid);
  await f.go();
  const finished = await until(route.get, done);
  assert.deepEqual(finished.phase === 'done' && finished.result, { status: 'upgraded', version: '0.3.0-dev.24' });
  assert.equal(finished.phase === 'done' && finished.id, accepted.phase === 'running' && accepted.id);
});

test('one update at a time: a second start is refused while one closes terminals or runs; the next one may start after it', linux, async t => {
  const f = await supervisedState(t);
  const terminals = { running: 1, closed: 0 };
  const route = await serveRoute(t, f.state, terminals);
  await f.plan({ wait: true, stdout: { status: 'unchanged', version: '0.3.0-dev.23', reason: 'maintenance-busy' } });
  // Two starts at once: the one closing the terminals holds the other off.
  const [first, second] = await Promise.all([route.post({ version: '0.3.0-dev.24', closeTerminals: true }),
    delay(10).then(() => route.post({ version: '0.3.0-dev.24', closeTerminals: true }))]);
  assert.equal(first.status, 202);
  assert.equal(second.status, 409);
  assert.equal((await body(second)).error, '主机正在更新，请等这次更新结束。');
  // While it runs, another start is refused with the running update.
  const again = await route.post({ version: '0.3.0-dev.25' });
  assert.equal(again.status, 409);
  const refusal = await body(again);
  assert.equal(refusal.update.phase, 'running');
  assert.equal(refusal.update.version, '0.3.0-dev.24');
  await until(f.calls, calls => calls.length === 1);
  await f.go();
  const finished = await until(route.get, done);
  assert.deepEqual(finished.phase === 'done' && finished.result, { status: 'unchanged', version: '0.3.0-dev.23', reason: 'maintenance-busy' });
  // Ended: the next update starts.
  await rm(join(f.state, 'fake-bundle-go'));
  await f.plan({ stdout: { status: 'upgraded', version: '0.3.0-dev.24' } });
  assert.equal((await route.post({ version: '0.3.0-dev.24' })).status, 202);
  assert.equal((await until(f.calls, calls => calls.length === 2)).length, 2);
});

test('running terminals: the start asks first (409 with their count) and closes them only with closeTerminals', linux, async t => {
  const f = await supervisedState(t);
  const terminals = { running: 2, closed: 0 };
  const route = await serveRoute(t, f.state, terminals);
  await f.plan({ stdout: { status: 'upgraded', version: '0.3.0-dev.24' } });
  for (const body of [{ version: '0.3.0-dev.24' }, { version: '0.3.0-dev.24', closeTerminals: false }]) {
    const refused = await route.post(body);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: '有 2 个终端在运行，更新会关闭它们。', terminals: 2 });
  }
  assert.equal(terminals.closed, 0);
  assert.deepEqual(await route.get(), { phase: 'idle' });
  assert.deepEqual(await f.calls(), []);
  const started = await route.post({ version: '0.3.0-dev.24', closeTerminals: true });
  assert.equal(started.status, 202);
  assert.equal(terminals.closed, 2);
  await until(route.get, done);
  // Nothing runs any more: the next start needs no flag.
  assert.equal((await route.post({ version: '0.3.0-dev.24' })).status, 202);
});

test('reports a refusal, a rollback, a bootstrap failure, a lost runner and the switch step; sanitizes the log', linux, async t => {
  const f = await supervisedState(t);
  const maintaining = { held: false };
  const route = await serveRoute(t, f.state, undefined, maintaining);
  const outcome = async (plan: Plan) => {
    await f.plan(plan);
    assert.equal((await route.post({ version: '0.3.0-dev.24' })).status, 202);
    return await until(route.get, done) as Extract<HostUpdateStatus, { phase: 'done' }>;
  };
  assert.deepEqual((await outcome({ stdout: { status: 'rolled-back', version: '0.3.0-dev.23', reason: 'component-health-failed' } })).result,
    { status: 'rolled-back', version: '0.3.0-dev.23', reason: 'component-health-failed' });
  // The bootstrap's own failure line when its supervisor does not answer: the outcome, and the code in the log.
  const unavailable = await outcome({ stdout: { status: 'recovery-required', version: null, reason: 'supervisor-unavailable' },
    stderr: 'supervisor-unavailable', exit: 1 });
  assert.deepEqual(unavailable.result, { status: 'recovery-required', version: null, reason: 'supervisor-unavailable' });
  assert.equal(unavailable.log.at(-1), 'supervisor-unavailable');
  // No outcome line: the last code it wrote is the reason.
  assert.deepEqual((await outcome({ stderr: 'channel-invalid', exit: 1 })).result, { status: 'unknown', version: null, reason: 'channel-invalid' });
  // An outcome this route does not know, or a reason that is no code, is no outcome; control characters leave the log.
  const odd = await outcome({ stdout: { status: 'upgraded', version: '0.3.0-dev.24', reason: 'Not a code!' }, stderr: 'line\u001b[31m red\u0007' });
  assert.deepEqual(odd.result, { status: 'unknown', version: null, reason: 'runner-lost' });
  assert.equal(odd.log.at(-1), 'line[31m red');
  // A runner killed before it answered.
  await f.plan({ wait: true, stdout: { status: 'upgraded', version: '0.3.0-dev.24' } });
  assert.equal((await route.post({ version: '0.3.0-dev.24' })).status, 202);
  const runner = (await until(f.calls, calls => calls.length === 5))[4];
  assert.equal((await route.get() as { step: string }).step, 'downloading');
  // The update holds the maintenance lease: it switches.
  maintaining.held = true;
  assert.equal((await route.get() as { step: string }).step, 'switching');
  process.kill(runner.pid, 'SIGKILL');
  const lost = await until(route.get, done) as Extract<HostUpdateStatus, { phase: 'done' }>;
  assert.deepEqual(lost.result, { status: 'unknown', version: null, reason: 'runner-lost' });
});

test('a start that gets no process leaves the last update\'s outcome and log as they were', linux, async t => {
  const f = await supervisedState(t);
  const route = await serveRoute(t, f.state);
  await f.plan({ stdout: { status: 'upgraded', version: '0.3.0-dev.24' } });
  assert.equal((await route.post({ version: '0.3.0-dev.24' })).status, 202);
  const last = await until(route.get, done);
  assert.deepEqual(last.phase === 'done' && last.result, { status: 'upgraded', version: '0.3.0-dev.24' });
  // The next start's spawn fails before the runner has a pid (as when the system cannot start a process).
  const original = childProcess.spawn;
  childProcess.spawn = ((_command: string, args: readonly string[], options: object) =>
    original(join(f.root, 'no-such-node'), args, options)) as typeof childProcess.spawn;
  syncBuiltinESMExports();
  let refused: Response;
  try { refused = await route.post({ version: '0.3.0-dev.25' }); }
  finally {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  }
  assert.equal(refused.status, 500);
  assert.equal((await body(refused)).error, '无法启动主机更新。');
  assert.deepEqual(await route.get(), last);
});

test('refuses a malformed start, another method, a query, a missing or foreign Origin and a host without the bootstrap', linux, async t => {
  const f = await supervisedState(t);
  const route = await serveRoute(t, f.state);
  for (const body of [{}, { version: 'latest' }, { version: 'v0.3.0' }, { version: '0.3.0', extra: 1 }, { version: '0.3.0', closeTerminals: 'yes' }]) {
    assert.equal((await route.post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await route.post({ version: '0.3.0' }, { origin: 'http://evil.test' })).status, 403);
  assert.equal((await fetch(route.origin.origin + hostUpdateRoute, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: '0.3.0' }) })).status, 403);
  assert.equal((await fetch(`${route.origin.origin}${hostUpdateRoute}?version=0.3.0`)).status, 400);
  assert.equal((await fetch(route.origin.origin + hostUpdateRoute, { method: 'DELETE' })).status, 405);
  assert.deepEqual(await f.calls(), []);
  // No supervisor socket: not a host the bootstrap runs.
  await rm(join(f.state, 'components', 'control.sock'));
  const refused = await route.post({ version: '0.3.0-dev.24' });
  assert.equal(refused.status, 409);
  assert.equal((await body(refused)).error, '此主机不由 Bundle 引导程序运行，不能在应用内更新。');
});

test('the station admits the route as a write: a login and the workstation Origin are required, maintenance refuses a start', linux, async t => {
  const f = await supervisedState(t);
  const workspace = join(f.root, 'work');
  await mkdir(workspace);
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1', PF_STATION_STATE: f.state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(f.root, 'absent-pf') });
  config.bootstrap = fakeBundle;
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  config.origin.port = String((station.server.address() as AddressInfo).port);
  const origin = config.origin.origin;
  const request = (path: string, method = 'GET', headers: Record<string, string> = {}, body?: unknown) => fetch(origin + path, {
    method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const login = await request('/api/web-auth', 'POST', { origin }, { password });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  await f.plan({ wait: true, stdout: { status: 'upgraded', version: '0.3.0-dev.24' } });

  // No login: refused before the route, a write's refusal says it wrote nothing.
  assert.equal((await request(hostUpdateRoute)).status, 401);
  const anonymous = await request(hostUpdateRoute, 'POST', { origin }, { version: '0.3.0-dev.24' });
  assert.equal(anonymous.status, 401);
  assert.equal((await body(anonymous)).outcome, 'refused');
  // A foreign Origin is refused for every route; the start also needs the Origin present.
  assert.equal((await request(hostUpdateRoute, 'POST', { cookie, origin: 'http://evil.test' }, { version: '0.3.0-dev.24' })).status, 403);
  assert.equal((await request(hostUpdateRoute, 'POST', { cookie }, { version: '0.3.0-dev.24' })).status, 403);
  assert.deepEqual(await f.calls(), []);
  assert.deepEqual(await (await request(hostUpdateRoute, 'GET', { cookie })).json(), { phase: 'idle' });

  const started = await request(hostUpdateRoute, 'POST', { cookie, origin }, { version: '0.3.0-dev.24' });
  assert.equal(started.status, 202, await started.clone().text());
  // The bootstrap takes the maintenance lease (as stage 1 does, launcher/supervise.mjs): the status says it switches, a start is refused.
  const lease = await request('/api/workstation/maintenance', 'POST', { cookie, origin }, { action: 'enter' });
  assert.equal(lease.status, 200);
  const switching = await body(await request(hostUpdateRoute, 'GET', { cookie }));
  assert.equal(switching.phase, 'running');
  assert.equal(switching.step, 'switching');
  const during = await request(hostUpdateRoute, 'POST', { cookie, origin }, { version: '0.3.0-dev.24' });
  assert.equal(during.status, 409);
  assert.equal((await body(during)).error, '主机正在维护，请稍后再试。');
  await f.go();
  const finished = await until(async () => await (await request(hostUpdateRoute, 'GET', { cookie })).json() as HostUpdateStatus, done);
  assert.deepEqual(finished.phase === 'done' && finished.result, { status: 'upgraded', version: '0.3.0-dev.24' });
});

/** Starts the station fixture in a process group of its own; resolves its port and its sentinel child's pid. */
async function startStation(t: TestContext, env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess; port: number; sentinel: number }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', stationFixture], {
    env, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });
  let output = '';
  for await (const chunk of child.stdout!) {
    output += chunk;
    if (output.includes('\n')) break;
  }
  const { port, sentinel } = JSON.parse(output);
  return { child, port, sentinel };
}

/** Whether a process still runs (a zombie has ended). */
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]);
  } catch { return false; }
}

test('the update outlives its station: a kill of the station\'s process group spares it, the next station reports the outcome', linux, async t => {
  const f = await supervisedState(t);
  const workspace = join(f.root, 'work');
  await mkdir(workspace);
  const env = { PATH: process.env.PATH, HOME: f.root, PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: f.state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(f.root, 'absent-pf'), HOST_UPDATE_BOOTSTRAP: fakeBundle };
  await f.plan({ wait: true, stdout: { status: 'upgraded', version: '0.3.0-dev.24' } });
  const first = await startStation(t, env);
  const at = (port: number) => `http://127.0.0.1:${port}`;
  const login = await fetch(`${at(first.port)}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin: at(first.port) },
    body: JSON.stringify({ password }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  const started = await fetch(at(first.port) + hostUpdateRoute, { method: 'POST',
    headers: { cookie, origin: at(first.port), 'content-type': 'application/json' }, body: JSON.stringify({ version: '0.3.0-dev.24' }) });
  assert.equal(started.status, 202);
  const { id } = await body(started);
  const [call] = await until(f.calls, calls => calls.length === 1);
  assert.ok(running(call.pid));

  // The supervisor stops the station; here its whole process group dies at once, harder than the supervisor's SIGTERM.
  process.kill(-first.child.pid!, 'SIGKILL');
  await until(async () => running(first.sentinel), alive => !alive);
  assert.ok(running(call.pid), 'the update must outlive the station');

  // The next station (same state, so the same login) finds the update running, past its restart, then its outcome.
  const second = await startStation(t, env);
  const status = async () => await (await fetch(at(second.port) + hostUpdateRoute, { headers: { cookie } })).json() as HostUpdateStatus;
  const resumed = await status();
  assert.equal(resumed.phase, 'running');
  assert.equal(resumed.phase === 'running' && resumed.step, 'switching');
  assert.equal(resumed.phase === 'running' && resumed.id, id);
  await f.go();
  const finished = await until(status, done);
  assert.deepEqual(finished.phase === 'done' && finished.result, { status: 'upgraded', version: '0.3.0-dev.24' });
  assert.equal(existsSync(join(f.state, 'host-update', 'update.log')), true);
});

test('GET names the old channel (channel.legacy) only for an old image under the old launcher, with the way to the new one', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-update-channel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'legacy.json');
  const current = join(root, 'current.json');
  const otherOld = join(root, 'other-old.json');
  const pem = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n';
  await writeFile(legacy, JSON.stringify({ origin: 'http://34.84.200.247:30081', path: '/bundle/dev2', publicKeyPem: pem }));
  await writeFile(otherOld, JSON.stringify({ origin: 'http://127.0.0.1:30081', path: '/bundle/dev2', publicKeyPem: pem }));
  await writeFile(current, JSON.stringify({ channel: 'dev', origins: ['https://dl.polyforge.silgrid.ai'], root: '/channels/dev',
    keyId: 'dev-1a312310322d2bf5', publicKeyPem: pem }));
  const terminals = { running: 0, async closeAll() { return 0; } };
  const status = (options: { channelFile: string; launcher?: string; stateHost?: string | null; workspaceHost?: string | null }) =>
    createHostUpdate({ state: root, terminals, maintaining: () => false, bootstrap: fakeBundle, channelFile: options.channelFile,
      env: options.launcher === undefined ? {} : { PF_STATION_LAUNCHER: options.launcher },
      host: { stateHost: options.stateHost ?? null, workspaceHost: options.workspaceHost ?? null } }).status();

  // The Mac app's old image (no host directories) under its old launcher: the one-line install of the new app.
  assert.deepEqual(status({ channelFile: legacy }), { phase: 'idle', channel: { legacy: {
    origin: 'http://34.84.200.247:30081', home: 'https://polyforge.silgrid.ai', platform: 'mac',
    command: 'curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh', dataDir: null } } });
  // A Linux host: the upgrade run in the new installer, with the data directory its state directory sits in.
  assert.deepEqual(status({ channelFile: legacy, stateHost: '/srv/polyforge/data/station', workspaceHost: '/srv/polyforge/work' }),
    { phase: 'idle', channel: { legacy: { origin: 'http://34.84.200.247:30081', home: 'https://polyforge.silgrid.ai', platform: 'linux',
      command: './install-workstation.sh --upgrade --data-dir /srv/polyforge/data --key-stdin', dataDir: '/srv/polyforge/data' } } });
  assert.equal((status({ channelFile: legacy, stateHost: "/home/o'k/data/station" }) as { channel: { legacy: { command: string } } })
    .channel.legacy.command, `./install-workstation.sh --upgrade --data-dir '/home/o'\\''k/data' --key-stdin`);
  assert.equal((status({ channelFile: legacy, workspaceHost: '/w' }) as { channel: { legacy: { command: string } } })
    .channel.legacy.command, './install-workstation.sh --upgrade --data-dir <安装时的数据目录> --key-stdin');
  // The two-stage launcher (any value of PF_STATION_LAUNCHER), the new channel.json, another old origin, no file: no banner.
  for (const options of [{ channelFile: legacy, launcher: 'm1' }, { channelFile: legacy, launcher: 'm2x' }, { channelFile: current },
    { channelFile: otherOld }, { channelFile: join(root, 'absent.json') }]) {
    assert.deepEqual(status(options), { phase: 'idle' }, JSON.stringify(options));
  }
});
