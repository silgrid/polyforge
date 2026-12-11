// carries: apps/workstation/service/host-aihub.ts apps/workstation/service/station.ts apps/workstation/service/projects.ts apps/workstation/service/workspaces.ts apps/workstation/service/settings-service.ts apps/workstation/service/config.ts apps/workstation/service/test/station-fake.ts apps/workstation/service/test/projects-hub.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostAihub } from '@polyforge/shared';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import {
  createHostAihub, defaultCellFacts, defaultCellIdentity, hostAihubRoute, isBuiltinServer, readBuiltinRecord, statusFrom,
} from '../host-aihub.ts';
import type { DefaultCell } from '../host-aihub.ts';
import { HttpError, json } from '../http.ts';
import { createProjectsRoute } from '../projects.ts';
import { createSettingsService } from '../settings-service.ts';
import { createStation } from '../station.ts';
import { listFile as systemPackagesList } from '../system-packages.ts';
import { createWorkspaces } from '../workspaces.ts';
import { serveRoute } from './data-routes.ts';
import { projectsHub } from './projects-hub.ts';
import { fakeStation, ok } from './station-fake.ts';

const linux = { skip: process.platform !== 'linux', timeout: 30_000 };
const password = 'host-aihub-fixture';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
const admin = { userId: 'usr_owner', displayName: '张三', login: 'zhang' };
const running = { enabled: true, state: 'running', admin, address: '127.0.0.1:8420',
  usage: { dataBytes: 1_048_576, snapshotBytes: 524_288, measuredAt: '2026-12-02T01:00:00Z' },
  snapshots: [{ name: '20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25', createdAt: '2026-12-01T00:00:00Z', kind: 'upgrade',
    from: '0.3.0-dev.24', to: '0.3.0-dev.25' }] };
/** The default Cell's file (cli.toml): a key set or not, its server. */
type DefaultFile = { key: boolean; server: string };
const config = (key: boolean, server = 'http://localhost:8420'): DefaultFile => ({ key, server });
/** cli.toml as a DefaultFile says, or a file pf cannot parse (pf's view of the default Cell cannot be read). */
const defaultToml = (file: DefaultFile | 'unreadable') => file === 'unreadable' ? 'server = [unterminated\n'
  : `server = ${JSON.stringify(file.server)}\n${file.key ? 'api_key = "fixture-key"\n' : ''}`;
/** The users of a fake AIHub whose key is the admin's. */
const owner = [{ id: 'usr_owner', display_name: '张三', user_type: 'human', role: 'admin' }];
const projectRows = (names: string[]) => names.map(name => ({ id: `prj_${name}`, name, status: 'active', members: [] }));

type Answer = Record<string, unknown> | ((input: Record<string, unknown>) => Promise<Record<string, unknown>>);

/**
 * A Bundle host's state directory: the bootstrap file, the supervisor's control socket (answering `answers[action]`,
 * recording each request), the in-process station whose default Cell file is `defaultConfig`, and aihub/state.json when
 * given. `pf`: the Bundle's pf path the station is configured with (nothing runs it).
 */
async function bundleHost(t: TestContext, { record, defaultConfig, answers = {} }: {
  record?: unknown; defaultConfig: DefaultFile | 'unreadable'; answers?: Record<string, Answer>;
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-host-aihub-')));
  const state = join(root, 'state');
  const workspace = join(root, 'work');
  for (const dir of [join(state, 'components'), join(state, 'aihub'), workspace]) await mkdir(dir, { recursive: true });
  const bootstrap = join(root, 'bundle.mjs');
  await writeFile(bootstrap, '// fake bootstrap\n');
  const pf = join(root, 'bin', 'pf');
  const station = fakeStation({ root: join(root, 'station'), cells: {} });
  /** Rewrites the default Cell's file. */
  const writeDefault = (file: DefaultFile | 'unreadable') => writeFile(join(station.configDir, 'cli.toml'), defaultToml(file), { mode: 0o600 });
  await writeDefault(defaultConfig);
  if (record) await writeFile(join(state, 'aihub', 'state.json'), JSON.stringify(record), { mode: 0o600 });
  const requests: Record<string, unknown>[] = [];
  const sockets = new Set<Socket>();
  const control = createSocketServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let input = '';
    socket.on('data', chunk => {
      input += chunk;
      if (!input.endsWith('\n')) return;
      const request = JSON.parse(input);
      requests.push(request);
      const answer = answers[request.action] ?? { error: 'invalid-command' };
      void (typeof answer === 'function' ? answer(request) : Promise.resolve(answer)).then(value => socket.end(`${JSON.stringify(value)}\n`));
    });
  });
  control.listen(join(state, 'components', 'control.sock'));
  await once(control, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    control.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, state, workspace, bootstrap, pf, station, writeDefault, requests, answers, control };
}

async function serveAihub(t: TestContext, host: Awaited<ReturnType<typeof bundleHost>>, options: { stateHost?: string | null;
  answerWait?: number; bootstrap?: string; env?: NodeJS.ProcessEnv } = {}) {
  const origin = new URL('http://127.0.0.1');
  let changed = 0;
  const aihub = createHostAihub({ state: host.state, pf: host.station.pf, cwd: host.workspace, bootstrap: options.bootstrap ?? host.bootstrap,
    env: options.env ?? { PF_STATION_LAUNCHER: 'm1' },
    stateHost: options.stateHost === undefined ? '/srv/polyforge/station' : options.stateHost, answerWait: options.answerWait ?? 2000, onChanged: () => { changed++; } });
  const server = createServer((req, res) => {
    aihub.handle(req, res, new URL(req.url!, origin), { token: 'fixture', verify() {}, origin }).then(handled => {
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
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(origin.origin + hostAihubRoute, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: origin.origin, ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const get = async () => {
    const response = await fetch(origin.origin + hostAihubRoute);
    assert.equal(response.status, 200);
    return await response.json() as HostAihub;
  };
  return { origin, aihub, post, get, changed: () => changed };
}

test('the default Cell\'s identity: builtin, placeholder, foreign, or unknown without evidence', () => {
  const record = { enabled: true, identity: admin };
  const local = { apiKey: true, server: 'http://localhost:8420/' };
  assert.equal(defaultCellIdentity(record, local), 'builtin');
  assert.equal(defaultCellIdentity(record, {}), 'builtin');
  // The owner pointed the root table elsewhere after the built-in AIHub was made: it is someone else's now.
  assert.equal(defaultCellIdentity(record, { apiKey: true, server: 'https://hub.example.test' }), 'foreign');
  assert.equal(defaultCellIdentity(undefined, { apiKey: false, server: 'http://localhost:8420' }), 'placeholder');
  assert.equal(defaultCellIdentity({ enabled: false }, { apiKey: false }), 'placeholder');
  // A key without the built-in AIHub's record (a hand-made Cell, a dist workstation's) or another server: foreign.
  assert.equal(defaultCellIdentity(undefined, local), 'foreign');
  assert.equal(defaultCellIdentity(undefined, { apiKey: false, server: 'https://hub.example.test/' }), 'foreign');
  assert.equal(defaultCellIdentity(undefined, { server: 'http://127.0.0.1:8420' }), 'foreign');
  // pf did not report the key: no evidence either way.
  assert.equal(defaultCellIdentity(undefined, { server: 'http://localhost:8420' }), undefined);
  assert.equal(defaultCellIdentity(undefined, {}), undefined);

  for (const server of ['http://localhost:8420', 'http://localhost:8420/', 'http://LOCALHOST:8420']) assert.ok(isBuiltinServer(server), server);
  for (const server of ['https://localhost:8420', 'http://localhost:8421', 'http://127.0.0.1:8420', 'http://localhost:8420/x', 'nope']) {
    assert.ok(!isBuiltinServer(server), server);
  }
  // pf's rows: api_key's `set` is omitted when no key is set; a document without the row reports nothing.
  const listed = (key: boolean) => ({ file: { exists: true, sha256: 'a'.repeat(64) }, items: [{ key: 'server', value: 'http://localhost:8420', source: 'file' },
    { key: 'api_key', ...(key ? { set: true } : {}), source: key ? 'file' : 'default' }] });
  assert.deepEqual(defaultCellFacts(listed(true)), { apiKey: true, server: 'http://localhost:8420' });
  assert.deepEqual(defaultCellFacts(listed(false)), { apiKey: false, server: 'http://localhost:8420' });
  assert.deepEqual(defaultCellFacts({ items: [] }, 'https://hub.example.test/'), { server: 'https://hub.example.test/' });
  assert.deepEqual(defaultCellFacts(undefined), {});
});

test('state.json is read only as the supervisor wrote it: a regular file, the identity fields, never anything else', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-aihub-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'aihub'));
  const file = join(root, 'aihub', 'state.json');
  assert.equal(readBuiltinRecord(root), undefined);
  assert.equal(readBuiltinRecord(undefined), undefined);
  await writeFile(file, JSON.stringify({ enabled: true, identity: { ...admin, createdAt: '2026-12-01T00:00:00Z', key: 'must-not-travel' }, extra: 1 }));
  assert.deepEqual(readBuiltinRecord(root), { enabled: true, identity: { ...admin, createdAt: '2026-12-01T00:00:00Z' } });
  await writeFile(file, JSON.stringify({ enabled: false }));
  assert.deepEqual(readBuiltinRecord(root), { enabled: false });
  await writeFile(file, JSON.stringify({ enabled: true, identity: { userId: 'bad id', displayName: 'x' } }));
  assert.deepEqual(readBuiltinRecord(root), { enabled: true });
  await writeFile(file, '{not json');
  assert.equal(readBuiltinRecord(root), undefined);
  // A symlink is not followed.
  await rm(file);
  await writeFile(join(root, 'elsewhere.json'), JSON.stringify({ enabled: true, identity: admin }));
  await symlink(join(root, 'elsewhere.json'), file);
  assert.equal(readBuiltinRecord(root), undefined);
});

test('the supervisor\'s status is checked field by field: unknown states and malformed rows are dropped, the log is printable', () => {
  assert.equal(statusFrom({ state: 'sleeping' }), undefined);
  assert.equal(statusFrom(null), undefined);
  assert.deepEqual(statusFrom({ enabled: false, state: 'disabled' }), { enabled: false, state: 'disabled', snapshots: [] });
  const failed = statusFrom({ enabled: true, state: 'failed', reason: 'aihub-schema-newer', admin: { userId: 'usr_x', displayName: '' },
    address: 'bad address!', usage: { dataBytes: -1, snapshotBytes: 2 },
    snapshots: [{ name: '../escape' }, { name: 'ok-1', kind: 'other', from: 'nope', createdAt: 'x' }],
    log: ['line \x1b[31mred\x1b[0m', 7, '', 'x'.repeat(400), ...Array.from({ length: 60 }, (_, index) => `tail ${index}`)] });
  assert.ok(failed);
  assert.equal(failed.reason, 'aihub-schema-newer');
  assert.equal(failed.admin, undefined);
  assert.equal(failed.address, undefined);
  assert.deepEqual(failed.usage, { snapshotBytes: 2 });
  assert.deepEqual(failed.snapshots, [{ name: 'ok-1', createdAt: 'x' }]);
  assert.equal(failed.log?.length, 50);
  assert.equal(failed.log?.at(-1), 'tail 59');
  assert.ok(failed.log?.every(line => !/[\x00-\x1f]/.test(line) && line.length <= 300));
  assert.equal(statusFrom({ state: 'running', reason: 'Not A Code' })?.reason, undefined);
});

// AHREV L4: the stores the supervisor moved aside (launcher/hub.mjs listQuarantine, never deleted) reach the page, checked
// field by field, so 设置 → AIHub can say where they went; no list, an empty one or only malformed rows leave the key out.
test('the supervisor\'s quarantine list reaches GET checked field by field, and is left out when empty', linux, async t => {
  const aside = { name: '20261203T010203Z-before-20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3', createdAt: '2026-12-03T01:02:03Z' };
  for (const quarantine of [undefined, [], 'x', [{ name: '../escape' }, { createdAt: aside.createdAt }]]) {
    assert.equal(statusFrom({ enabled: true, state: 'running', quarantine })?.quarantine, undefined, JSON.stringify(quarantine));
  }
  assert.deepEqual(statusFrom({ enabled: true, state: 'running', quarantine: [{ name: 'by-hand', createdAt: 7 }, aside,
    { name: `x${'y'.repeat(300)}` }] })?.quarantine, [{ name: 'by-hand' }, aside]);
  // The newest 20 by name (the names start with their UTC time).
  const many = Array.from({ length: 25 }, (_, index) => ({ name: `202612${String(index + 1).padStart(2, '0')}T000000Z-enable-0.3.0` }));
  assert.deepEqual(statusFrom({ enabled: true, state: 'running', quarantine: many })?.quarantine, many.slice(-20));
  const host = await bundleHost(t, { record: { enabled: true, identity: admin }, defaultConfig: config(true),
    answers: { status: { value: { ...running, quarantine: [aside] } } } });
  const route = await serveAihub(t, host);
  assert.deepEqual(await route.get(), { supported: true, identity: 'builtin', dataPath: '/srv/polyforge/station/aihub/data', ...running,
    quarantine: [aside] });
});

test('GET reports the supervisor\'s status, the identity and the host data path; a host without the Bundle has none', linux, async t => {
  const host = await bundleHost(t, { record: { enabled: true, identity: admin }, defaultConfig: config(true),
    answers: { status: { value: running } } });
  const route = await serveAihub(t, host);
  assert.deepEqual(await route.get(), { supported: true, identity: 'builtin', dataPath: '/srv/polyforge/station/aihub/data', ...running });
  assert.deepEqual(host.requests, [{ command: 'aihub', action: 'status' }]);

  // The supervisor does not answer a status: the state is unknown with its code.
  host.answers.status = { error: 'operation-in-progress' };
  await delay(1100);
  const busy = await route.get();
  assert.equal(busy.state, 'unknown');
  assert.equal(busy.reason, 'operation-in-progress');
  host.answers.status = { value: { state: 'nonsense' } };
  await delay(1100);
  assert.equal((await route.get()).reason, 'supervisor-response-invalid');

  // Without the bootstrap (a development station, an image before the Bundle): nothing to start, the socket is not asked.
  const bare = await serveAihub(t, host, { bootstrap: join(host.root, 'absent.mjs'), stateHost: null });
  const before = host.requests.length;
  assert.deepEqual(await bare.get(), { supported: false, identity: 'builtin', dataPath: null, enabled: false, state: 'disabled', snapshots: [] });
  assert.equal(host.requests.length, before);
});

test('a launcher that does not know aihub (dev.22–24, no PF_STATION_LAUNCHER) is launcher-outdated: unsupported, a start refused', linux, async t => {
  // The supervisor answers every aihub command with invalid-command (bundleHost's default answer).
  const host = await bundleHost(t, { record: { enabled: true, identity: admin }, defaultConfig: config(true) });
  const old = await serveAihub(t, host, { env: {} });
  assert.deepEqual(await old.get(), { supported: false, identity: 'builtin', dataPath: '/srv/polyforge/station/aihub/data',
    enabled: false, state: 'disabled', reason: 'launcher-outdated', snapshots: [] });
  assert.deepEqual(await old.aihub.defaultCell(), { identity: 'builtin', state: 'unsupported' });
  const refused = await old.post({ action: 'start' });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: '主机镜像太旧，不支持内置 AIHub。请先更新主机镜像。', code: 'launcher-outdated' });
  // Under the two-stage launcher stage 1 knows aihub: the same answer is a fault, its state unknown.
  const current = await serveAihub(t, host, { env: { PF_STATION_LAUNCHER: 'm1' } });
  const unknown = await current.get();
  assert.deepEqual([unknown.supported, unknown.state, unknown.reason], [true, 'unknown', 'invalid-command']);
  assert.deepEqual(await current.aihub.defaultCell(), { identity: 'builtin', state: 'unknown' });
});

test('GET names a foreign default Cell\'s server; a placeholder has no record and no key', linux, async t => {
  const foreign = await bundleHost(t, { defaultConfig: config(true, 'https://hub.example.test'),
    answers: { status: { value: { enabled: false, state: 'disabled' } } } });
  const view = await (await serveAihub(t, foreign)).get();
  assert.equal(view.identity, 'foreign');
  assert.equal(view.defaultServer, 'https://hub.example.test');
  const placeholder = await bundleHost(t, { defaultConfig: config(false), answers: { status: { value: { enabled: false, state: 'disabled' } } } });
  const empty = await (await serveAihub(t, placeholder)).get();
  assert.equal(empty.identity, 'placeholder');
  assert.equal(empty.defaultServer, undefined);
  // pf cannot be read: no identity is claimed.
  const unread = await bundleHost(t, { defaultConfig: 'unreadable', answers: { status: { value: { enabled: false, state: 'disabled' } } } });
  assert.equal((await (await serveAihub(t, unread)).get()).identity, undefined);
});

test('POST start and stop ask the supervisor and answer the status after it; refusals carry their code and counts', linux, async t => {
  let state = { enabled: false, state: 'disabled' } as Record<string, unknown>;
  const host = await bundleHost(t, { defaultConfig: config(false), answers: {
    status: async () => ({ value: state }),
    start: async () => { state = running; return { value: state }; },
  } });
  const route = await serveAihub(t, host);
  const started = await route.post({ action: 'start' });
  assert.equal(started.status, 200);
  assert.equal(started.body.state, 'running');
  assert.equal(started.body.pending, undefined);
  assert.deepEqual(host.requests.filter(request => request.action !== 'status'), [{ command: 'aihub', action: 'start' }]);
  assert.equal(route.changed(), 1);

  host.answers.stop = { error: 'aihub-busy', running: 2, pending: 1 };
  const busy = await route.post({ action: 'stop' });
  assert.equal(busy.status, 409);
  assert.deepEqual(busy.body, { error: '内置 AIHub 还有 2 个运行中、1 个待办的工单，停止会打断它们。请等它们结束后再停止。',
    code: 'aihub-busy', running: 2, pending: 1 });
  // An answer in time is not kept for a later read.
  assert.equal((await route.get()).refused, undefined);
  host.answers.stop = { error: 'operation-in-progress' };
  const other = await route.post({ action: 'stop' });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'operation-in-progress');
  host.answers.start = { error: 'aihub-schema-newer' };
  const failed = await route.post({ action: 'start' });
  assert.deepEqual(failed, { status: 409, body: { error: '内置 AIHub 未能启动（aihub-schema-newer）。', code: 'aihub-schema-newer' } });
  host.answers.start = { error: 'Bad Code!' };
  assert.equal((await route.post({ action: 'start' })).body.code, 'operation-failed');
});

test('a start the supervisor answers late: 202 with pending, one action at a time, a late refusal stays for the next read', linux, async t => {
  let release: (value: Record<string, unknown>) => void = () => {};
  const host = await bundleHost(t, { defaultConfig: config(false), answers: {
    status: { value: { enabled: true, state: 'starting' } },
    start: () => new Promise(resolve => { release = resolve; }),
  } });
  const route = await serveAihub(t, host, { answerWait: 100 });
  const accepted = await route.post({ action: 'start' });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.pending, 'start');
  assert.equal(accepted.body.state, 'starting');
  const second = await route.post({ action: 'stop' });
  assert.equal(second.status, 409);
  assert.deepEqual(second.body, { error: '内置 AIHub 正在启动，请等它结束。', code: 'operation-in-progress' });
  assert.equal((await route.get()).pending, 'start');
  release({ error: 'aihub-integrity-failed' });
  await delay(50);
  const after = await route.get();
  assert.equal(after.pending, undefined);
  assert.deepEqual(after.refused, { action: 'start', code: 'aihub-integrity-failed' });
  // The supervisor's own bound (120 s) answers aihub-not-ready while the start goes on: no refusal, the status tells.
  host.answers.start = { error: 'aihub-not-ready' };
  const slow = await route.post({ action: 'start' });
  assert.equal(slow.status, 202);
  await delay(50);
  assert.equal((await route.get()).refused, undefined);
});

test('a start is refused for a foreign default Cell before the supervisor is asked', linux, async t => {
  const host = await bundleHost(t, { defaultConfig: config(true, 'https://hub.example.test'),
    answers: { status: { value: { enabled: false, state: 'disabled' } }, start: { value: running } } });
  const route = await serveAihub(t, host);
  const refused = await route.post({ action: 'start' });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: '默认连接已指向 https://hub.example.test，请先把它改成命名 AIHub，再启动内置 AIHub。',
    code: 'aihub-default-cell-taken', server: 'https://hub.example.test' });
  assert.ok(!host.requests.some(request => request.action === 'start'));
  // A stop is not about the default Cell: it goes to the supervisor.
  host.answers.stop = { value: { enabled: false, state: 'stopped' } };
  assert.equal((await route.post({ action: 'stop' })).status, 200);
});

test('refuses a malformed action, a query, another method, a missing or foreign Origin, and a host without the bootstrap', linux, async t => {
  const host = await bundleHost(t, { defaultConfig: config(false), answers: { status: { value: running }, start: { value: running } } });
  const route = await serveAihub(t, host);
  for (const body of [{}, { action: 'restart' }, { action: 'start', extra: 1 }, { action: ['start'] }]) {
    assert.equal((await route.post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await route.post({ action: 'start' }, { origin: 'http://evil.test' })).status, 403);
  const bare = await fetch(route.origin.origin + hostAihubRoute, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }) });
  assert.equal(bare.status, 403);
  assert.equal((await fetch(`${route.origin.origin}${hostAihubRoute}?action=start`)).status, 400);
  assert.equal((await fetch(route.origin.origin + hostAihubRoute, { method: 'DELETE' })).status, 405);
  assert.ok(!host.requests.some(request => request.action !== 'status'));
  await rm(join(host.state, 'components', 'control.sock'));
  const refused = await route.post({ action: 'start' });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: '此主机不由 Bundle 引导程序运行，不能在应用内启停内置 AIHub。', code: 'not-supervised' });
});

// polyforge#286 dev.31 (OD-AR §1.2): 设置 › AIHub's restore, delete and purge go to the supervisor as its own commands;
// each action's keys are matched exactly, a purge names 1–20 quarantine entries (so the body bound is 4 KiB), the answer
// is the status after it with the quarantine entry a restore or delete made, and a slow one answers 202 and is polled.
test('POST restore, delete and purge ask the supervisor with exactly their keys; the answer carries the aside', linux, async t => {
  const aside = '20261205T010203Z-before-20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25';
  const host = await bundleHost(t, { defaultConfig: config(true), record: { enabled: true, identity: admin }, answers: {
    status: { value: running },
    restore: async () => ({ value: { ...running, aside, quarantine: [{ name: aside }] } }),
    delete: async () => ({ value: { ...running, snapshots: [], aside: '20261205T010204Z-deleted' } }),
    purge: async () => ({ value: running }),
  } });
  const route = await serveAihub(t, host);
  const restored = await route.post({ action: 'restore', snapshot: '20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25' });
  assert.equal(restored.status, 200);
  // The view is read again after the action (the status the supervisor reports then); the aside rides along.
  assert.deepEqual([restored.body.state, restored.body.aside], ['running', aside]);
  const deleted = await route.post({ action: 'delete' });
  assert.deepEqual([deleted.status, deleted.body.aside], [200, '20261205T010204Z-deleted']);
  // Twenty names of 199 characters: past the old 256-byte bound, inside 4 KiB... and the names go as they were sent.
  const names = Array.from({ length: 20 }, (_, i) => `20261205T0102${String(i).padStart(2, '0')}Z-${'x'.repeat(180)}`);
  const purged = await route.post({ action: 'purge', names });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.equal(purged.body.aside, undefined);
  assert.deepEqual(host.requests.filter(request => request.action !== 'status'), [
    { command: 'aihub', action: 'restore', snapshot: '20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25' },
    { command: 'aihub', action: 'delete' }, { command: 'aihub', action: 'purge', names }]);

  host.answers.delete = { error: 'aihub-busy', running: 1, pending: 0 };
  assert.deepEqual(await route.post({ action: 'delete' }), { status: 409, body: {
    error: '内置 AIHub 还有 1 个运行中、0 个待办的工单，删除数据会打断它们。请等它们结束后再删除数据。', code: 'aihub-busy', running: 1, pending: 0 } });
  host.answers.restore = { error: 'aihub-snapshot-newer' };
  assert.deepEqual(await route.post({ action: 'restore', snapshot: '20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25' }),
    { status: 409, body: { error: '内置 AIHub 未能从快照恢复（aihub-snapshot-newer）。', code: 'aihub-snapshot-newer' } });
  host.answers.purge = { error: 'aihub-quarantine-invalid' };
  assert.deepEqual(await route.post({ action: 'purge', names: names.slice(0, 1) }),
    { status: 409, body: { error: '内置 AIHub 未能清空隔离区（aihub-quarantine-invalid）。', code: 'aihub-quarantine-invalid' } });
});

test('POST restore, delete and purge refuse any other key, a bad snapshot or name list, before the supervisor is asked', linux, async t => {
  const host = await bundleHost(t, { defaultConfig: config(false), answers: { status: { value: running } } });
  const route = await serveAihub(t, host);
  const name = '20261201T000000Z-before-x';
  for (const body of [{ action: 'restore' }, { action: 'restore', snapshot: '' }, { action: 'restore', snapshot: '../x' },
    { action: 'restore', snapshot: 'x', names: [name] }, { action: 'delete', snapshot: 'x' }, { action: 'delete', confirm: true },
    { action: 'purge' }, { action: 'purge', names: [] }, { action: 'purge', names: name }, { action: 'purge', names: [name, name] },
    { action: 'purge', names: ['bad/name'] }, { action: 'purge', names: [7] }, { action: 'purge', names: [name], snapshot: 'x' },
    { action: 'purge', names: Array.from({ length: 21 }, (_, i) => `${name}${i}`) }, { action: 'start', snapshot: 'x' }]) {
    assert.equal((await route.post(body)).status, 400, JSON.stringify(body));
  }
  // Past 4 KiB the body itself is refused.
  assert.equal((await route.post({ action: 'purge', names: Array.from({ length: 20 }, () => 'x'.repeat(250)) })).status, 413);
  assert.ok(!host.requests.some(request => request.action !== 'status'));
});

test('a restore the supervisor answers late: 202 with pending restore, polled; its late refusal stays for the next read', linux, async t => {
  let release: (value: Record<string, unknown>) => void = () => {};
  const host = await bundleHost(t, { defaultConfig: config(false), answers: {
    status: { value: { ...running, state: 'starting' } },
    restore: () => new Promise(resolve => { release = resolve; }),
  } });
  const route = await serveAihub(t, host, { answerWait: 100 });
  const accepted = await route.post({ action: 'restore', snapshot: '20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25' });
  assert.deepEqual([accepted.status, accepted.body.pending], [202, 'restore']);
  assert.deepEqual(await route.post({ action: 'purge', names: ['20261201T000000Z-before-x'] }),
    { status: 409, body: { error: '内置 AIHub 正在从快照恢复，请等它结束。', code: 'operation-in-progress' } });
  release({ error: 'aihub-restore-required' });
  await delay(50);
  const after = await route.get();
  assert.deepEqual([after.pending, after.refused], [undefined, { action: 'restore', code: 'aihub-restore-required' }]);
  // A late answer that did it (review J3): its aside stays for the next reads (the page marks it seen), until the next
  // action starts.
  const second = await route.post({ action: 'restore', snapshot: '20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25' });
  assert.equal(second.status, 202);
  release({ value: { ...running, aside: '20261205T010203Z-before-20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25' } });
  await delay(50);
  const done = await route.get();
  assert.deepEqual([done.pending, done.refused, done.aside],
    [undefined, undefined, '20261205T010203Z-before-20261201T000000Z-0.3.0-dev.24-to-0.3.0-dev.25']);
  host.answers.purge = { value: running };
  await route.post({ action: 'purge', names: ['20261201T000000Z-before-x'] });
  assert.equal((await route.get()).aside, undefined);
});

test('GET passes the check under way, its timeout notice and the quarantine\'s size', linux, async t => {
  const host = await bundleHost(t, { defaultConfig: config(false), answers: { status: { value: { ...running, state: 'starting', checking: true,
    notice: 'aihub-check-timeout', usage: { ...running.usage, quarantineBytes: 2048 } } } } });
  const route = await serveAihub(t, host);
  const view = await route.get();
  assert.deepEqual([view.checking, view.notice, view.usage?.quarantineBytes], [true, 'aihub-check-timeout', 2048]);
  assert.deepEqual(statusFrom({ ...running, checking: 'yes', notice: 'Not A Code' }), statusFrom(running));
});

test('the station serves the route behind its login and Origin, and admits a start as a write (409 during maintenance)', linux, async t => {
  const host = await bundleHost(t, { record: { enabled: true, identity: admin }, defaultConfig: config(true),
    answers: { status: { value: running }, stop: { value: { ...running, enabled: false, state: 'stopped' } } } });
  const env = { PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1', PF_STATION_STATE: host.state,
    PF_STATION_WORKSPACE: host.workspace, PF_STATION_PF: host.pf, PF_STATION_STATE_HOST: '/srv/polyforge/station' };
  const stationConfig = readConfig(env);
  assert.equal(stationConfig.stateHost, '/srv/polyforge/station');
  assert.equal(readConfig({ ...env, PF_STATION_STATE_HOST: 'relative/path' }).stateHost, null);
  stationConfig.bootstrap = host.bootstrap;
  stationConfig.pfCalls = host.station.pf;
  // A fake supervisor must not start real package or gh installs that can hold the lease.
  await writeFile(join(host.state, systemPackagesList), JSON.stringify({ schema: 1, auto: false, packages: [] }));
  const station = createStation(stationConfig, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  stationConfig.origin.port = String((station.server.address() as AddressInfo).port);
  const origin = stationConfig.origin.origin;
  const request = (path: string, method = 'GET', headers: Record<string, string> = {}, body?: unknown) => fetch(origin + path, {
    method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const login = await request('/api/web-auth', 'POST', { origin }, { password });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];

  // No login: refused before the route, and a write's refusal says it wrote nothing.
  assert.equal((await request(hostAihubRoute)).status, 401);
  const anonymous = await request(hostAihubRoute, 'POST', { origin }, { action: 'stop' });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json() as Record<string, unknown>).outcome, 'refused');
  assert.equal((await request(hostAihubRoute, 'POST', { cookie, origin: 'http://evil.test' }, { action: 'stop' })).status, 403);
  assert.equal((await request(hostAihubRoute, 'POST', { cookie }, { action: 'stop' })).status, 403);
  assert.ok(!host.requests.some(item => item.action === 'stop'));
  const view = await (await request(hostAihubRoute, 'GET', { cookie })).json() as HostAihub;
  assert.equal(view.state, 'running');
  assert.equal(view.identity, 'builtin');
  assert.equal(view.dataPath, '/srv/polyforge/station/aihub/data');

  // The Bundle runtime holds the maintenance lease: a start or stop waits for it.
  assert.equal((await request('/api/workstation/maintenance', 'POST', { cookie, origin }, { action: 'enter' })).status, 200);
  const during = await request(hostAihubRoute, 'POST', { cookie, origin }, { action: 'stop' });
  assert.equal(during.status, 409);
  assert.equal((await during.json() as Record<string, unknown>).error, '主机正在维护，请稍后再试。');
  assert.equal((await request('/api/workstation/maintenance', 'POST', { cookie, origin }, { action: 'leave' })).status, 200);
  const stopped = await request(hostAihubRoute, 'POST', { cookie, origin }, { action: 'stop' });
  assert.equal(stopped.status, 200);
  assert.deepEqual(host.requests.filter(item => item.action === 'stop'), [{ command: 'aihub', action: 'stop' }]);
});

test('projects: the placeholder default is left out, the built-in AIHub comes first, and while it is down pf is not asked', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-aihub-projects-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const hub = projectsHub(base, {
    cells: [{ profile: 'public', state: 'serving', server: 'https://public.example.com:443' },
      { profile: 'default', state: 'degraded', server: 'http://localhost:8420' }],
    hubs: { public: { me: 'usr_owner', users: owner, projects: [] }, default: { me: 'usr_owner', users: owner, projects: [] } },
  });
  let cell: DefaultCell = { identity: 'placeholder', state: 'unsupported' };
  const served = await serveRoute(t, createProjectsRoute({ pf: hub.pf, cwd: base, builtin: async () => cell }));
  /** Whether the default Cell's AIHub was asked anything. */
  const askedDefault = () => hub.calls().some(call => call.profile === 'default');

  assert.deepEqual((await served.raw('/api/settings/projects')).body.cells.map((row: { profile: string }) => row.profile), ['public']);
  assert.ok(!askedDefault());

  cell = { identity: 'builtin', state: 'stopped' };
  const stopped = (await served.raw('/api/settings/projects')).body.cells;
  assert.deepEqual(stopped[0], { profile: 'default', state: 'degraded', server: 'http://localhost:8420', builtin: true, canCreate: false,
    createBlock: '内置 AIHub 已停止，启动后可管理项目。', issue: { reason: 'stopped', error: '内置 AIHub 已停止，启动后可管理项目。' } });
  assert.equal(stopped[1].profile, 'public');
  assert.ok(!askedDefault());
  cell = { identity: 'builtin', state: 'starting' };
  assert.equal((await served.raw('/api/settings/projects')).body.cells[0].issue.error, '内置 AIHub 正在启动，就绪后可管理项目。');
  cell = { identity: 'builtin', state: 'failed' };
  assert.equal((await served.raw('/api/settings/projects')).body.cells[0].issue.error, '内置 AIHub 出现故障，可在「连接」页查看原因。');

  // Running: its projects as any Cell's, an admin may create (「还没有项目」 offers 「新建项目」).
  cell = { identity: 'builtin', state: 'running' };
  const up = (await served.raw('/api/settings/projects')).body.cells[0];
  assert.equal(up.profile, 'default');
  assert.equal(up.builtin, true);
  assert.equal(up.canCreate, true);
  assert.deepEqual(up.projects, []);
  assert.equal(up.me.admin, true);
  // A foreign default Cell reads as before.
  cell = { identity: 'foreign', state: 'unsupported' };
  const foreign = (await served.raw('/api/settings/projects')).body.cells.find((row: { profile: string }) => row.profile === 'default');
  assert.equal(foreign.builtin, undefined);
});

test('workspaces: the index marks the built-in AIHub and the placeholder; binding a stopped built-in AIHub is refused', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-aihub-workspaces-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const state = join(base, 'state');
  for (const dir of [root, state, join(root, 'alpha')]) await mkdir(dir, { recursive: true });
  const hub = projectsHub(join(base, 'station'), { cells: [{ profile: 'default', state: 'degraded' }, { profile: 'public', state: 'serving' }],
    hubs: { default: { me: 'usr_owner', users: owner, projects: projectRows(['alpha', 'beta']) } } });
  let cell: DefaultCell = { identity: 'builtin', state: 'stopped' };
  const service = createWorkspaces({ pf: hub.pf, root, state, builtin: async () => cell });
  const served = await serveRoute(t, service.handle);
  const index = async () => { service.invalidate(); return (await served.raw('/api/workspaces')).body; };

  assert.deepEqual((await index()).cells.map((row: Record<string, unknown>) => [row.profile, row.builtin, row.placeholder]),
    [['default', 'stopped', undefined], ['public', undefined, undefined]]);
  // Its project list is not asked for while it is down.
  assert.deepEqual((await served.raw('/api/workspaces/projects?profile=default')).body, { candidates: null, reason: 'stopped' });
  // Adding a workspace bound to it is refused with the reason; nothing is written.
  const add = await served.raw('/api/workspaces', { method: 'POST', body: { name: 'alpha', create: false,
    bindings: [{ profile: 'default', projects: ['alpha'] }] } });
  assert.equal(add.status, 422);
  assert.match(add.body.error, /内置 AIHub 未运行，启动后才能绑定它的项目。/);
  assert.equal((await served.raw('/api/workspaces', { method: 'POST', body: { name: 'alpha', create: false, bindings: [] } })).status, 200);
  const { configHash } = (await index()).cells[0];
  const bind = await served.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'alpha'), profile: 'default',
    projects: ['alpha'], expectHash: configHash } });
  assert.deepEqual([bind.status, bind.body.error], [409, '内置 AIHub 未运行，启动后才能绑定它的项目。']);

  // Running: it binds like any Cell.
  cell = { identity: 'builtin', state: 'running' };
  assert.equal((await index()).cells[0].builtin, 'running');
  const bound = await served.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'alpha'), profile: 'default',
    projects: ['alpha'], expectHash: configHash } });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual((await served.raw('/api/workspaces/projects?profile=default')).body.candidates.map((row: { name: string }) => row.name),
    ['alpha', 'beta']);

  cell = { identity: 'placeholder', state: 'unsupported' };
  assert.equal((await index()).cells[0].placeholder, true);
  const placeholder = await served.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'alpha'), profile: 'default',
    projects: ['beta'], expectHash: (await index()).cells[0].configHash } });
  assert.deepEqual([placeholder.status, placeholder.body.error], [409, '此主机没有默认 AIHub（pf 的 default 未配置），不能绑定它的项目。']);
});

test('settings: the default Cell names its identity, and the built-in AIHub\'s key is not replaced from the page', linux, async t => {
  const host = await bundleHost(t, { defaultConfig: config(false) });
  host.station.route('GET', '/profiles', ok({ dir: '/fixture/config', profiles: [
    { profile: 'default', state: 'degraded', valid: true, server: 'http://localhost:8420', workspaces: [] },
    { profile: 'public', state: 'serving', valid: true, server: 'https://hub.example.test:443', workspaces: [] },
  ] }), 'host');
  const service = createSettingsService({ pf: host.station.pf, bin: host.pf, cwd: host.workspace, state: host.state, selectPi: () => undefined });
  const verify = () => {};
  const identities = async () => (await service.read(verify)).cells?.map(cell => [cell.id, (cell as { identity?: string }).identity]);
  // No record, no key, localhost:8420: pf's placeholder. Another Cell has no mark.
  assert.deepEqual(await identities(), [['default', 'placeholder'], ['public', undefined]]);
  await writeFile(join(host.state, 'aihub', 'state.json'), JSON.stringify({ enabled: true, identity: admin }));
  await host.writeDefault(config(true));
  assert.deepEqual(await identities(), [['default', 'builtin'], ['public', undefined]]);
  await assert.rejects(service.write({ kind: 'cell-rotate-key', id: 'default', apiKey: 'fixture-rotated-key' }, verify),
    (error: HttpError) => error.status === 400 && error.message === '内置 AIHub 的密钥由主机管理，不能更换。');
  assert.ok(!host.station.seen.some(line => line.includes('verify-key')));
  // The owner pointed the default Cell elsewhere: foreign, shown and rotated as before.
  await host.writeDefault(config(true, 'https://hub.example.test'));
  assert.deepEqual(await identities(), [['default', undefined], ['public', undefined]]);
  const rotated = await service.write({ kind: 'cell-rotate-key', id: 'default', apiKey: 'fixture-rotated-key' }, verify);
  assert.equal(rotated.kind, 'cell-rotate-key');
});

// P2 (plan-builtin-aihub §10): on the Mac the image runs with PF_STATION_AIHUB_DEFAULT=on, so the supervisor starts the
// hub at the first boot and writes state.json with its identity (the station never reads the variable). Simulated here as
// that host after its first boot — the record, the key rotate-key wrote, the supervisor's running status — the real
// default-Cell judgement drives the project and workspace routes: 「内置 AIHub」 first with no project, an admin may create
// one, and the workspace binds it (the page's 「新建项目并绑定」 is these two writes). D4: nothing is created by itself.
test('Mac first use (PF_STATION_AIHUB_DEFAULT=on): the built-in AIHub runs with no project; create one, then bind it', linux, async t => {
  const host = await bundleHost(t, { record: { enabled: true, identity: { ...admin, createdAt: '2026-12-02T00:00:00Z' } },
    defaultConfig: config(true), answers: { status: { value: running } } });
  const { aihub } = await serveAihub(t, host, { stateHost: null });
  const view = await aihub.view(true);
  assert.deepEqual([view.identity, view.state, view.enabled, view.admin?.displayName, view.dataPath], ['builtin', 'running', true, '张三', null]);
  assert.deepEqual(await aihub.defaultCell(), { identity: 'builtin', state: 'running' });

  const hub = projectsHub(join(host.root, 'projects'), {
    cells: [{ profile: 'default', state: 'serving', server: 'http://localhost:8420' }],
    hubs: { default: { me: 'usr_owner', users: owner, projects: [] } },
  });
  const projects = await serveRoute(t, createProjectsRoute({ pf: hub.pf, cwd: host.workspace, builtin: aihub.defaultCell }));
  const first = (await projects.raw('/api/settings/projects')).body.cells;
  assert.equal(first.length, 1);
  assert.deepEqual([first[0].profile, first[0].builtin, first[0].canCreate, first[0].projects, first[0].me.admin], ['default', true, true, [], true]);
  const created = await projects.raw('/api/settings/projects', { method: 'POST', headers: { origin: 'https://station.test' },
    body: { action: 'create', profile: 'default', name: 'work' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual([created.body.detail.project.name, created.body.detail.project.myRole], ['work', 'maintainer']);
  assert.deepEqual((await projects.raw('/api/settings/projects')).body.cells[0].projects.map((row: { name: string }) => row.name), ['work']);

  // The workspace routes read the same AIHub through the same station: its `projects get` knows the new project.
  const root = join(host.root, 'workspace');
  await mkdir(join(root, 'work'), { recursive: true });
  const service = createWorkspaces({ pf: hub.pf, root, state: host.state, builtin: aihub.defaultCell });
  const workspaces = await serveRoute(t, service.handle);
  assert.equal((await workspaces.raw('/api/workspaces', { method: 'POST', body: { name: 'work', create: false, bindings: [] } })).status, 200);
  const index = (await workspaces.raw('/api/workspaces')).body;
  assert.deepEqual(index.cells.map((row: Record<string, unknown>) => [row.profile, row.builtin, row.placeholder]), [['default', 'running', undefined]]);
  assert.deepEqual(index.workspaces[0].bindings, []);
  // Running, its project list is asked for (not answered `stopped`).
  assert.ok(Array.isArray((await workspaces.raw('/api/workspaces/projects?profile=default')).body.candidates));
  const bound = await workspaces.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'work'), profile: 'default',
    projects: ['work'], expectHash: index.cells[0].configHash } });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  service.invalidate();
  assert.deepEqual((await workspaces.raw('/api/workspaces')).body.workspaces[0].bindings, [{ profile: 'default', projects: ['work'] }]);
  // The station only read and asked: no start, no stop.
  assert.deepEqual(host.requests.map(item => item.action).filter(action => action !== 'status'), []);
});

// A remote host keeps the hub off by default: its installer passes no PF_STATION_AIHUB_DEFAULT, so there is no state.json
// until the owner starts it, and the default Cell is pf's placeholder. P2 changes nothing there.
test('a remote host stays off by default: disabled, the placeholder default is not listed or bindable, pf is not asked about it', linux, async t => {
  const host = await bundleHost(t, { defaultConfig: config(false),
    answers: { status: { value: { enabled: false, state: 'disabled', address: '127.0.0.1:8420', snapshots: [] } } } });
  const { aihub } = await serveAihub(t, host);
  const view = await aihub.view(true);
  assert.deepEqual([view.identity, view.state, view.enabled, view.admin], ['placeholder', 'disabled', false, undefined]);
  assert.deepEqual(await aihub.defaultCell(), { identity: 'placeholder', state: 'unsupported' });

  const hub = projectsHub(join(host.root, 'projects'), {
    cells: [{ profile: 'default', state: 'degraded', server: 'http://localhost:8420' }, { profile: 'public', state: 'serving', server: 'https://hub.example.test:443' }],
    hubs: { public: { me: 'usr_me', users: [{ id: 'usr_me', display_name: '李四', user_type: 'human' }], projects: [] } },
  });
  const projects = await serveRoute(t, createProjectsRoute({ pf: hub.pf, cwd: host.workspace, builtin: aihub.defaultCell }));
  assert.deepEqual((await projects.raw('/api/settings/projects')).body.cells.map((row: { profile: string }) => row.profile), ['public']);
  assert.ok(!hub.calls().some(call => call.profile === 'default'));

  const root = join(host.root, 'workspace');
  await mkdir(join(root, 'work'), { recursive: true });
  const workspaces = await serveRoute(t, createWorkspaces({ pf: hub.pf, root, state: host.state, builtin: aihub.defaultCell }).handle);
  assert.equal((await workspaces.raw('/api/workspaces', { method: 'POST', body: { name: 'work', create: false, bindings: [] } })).status, 200);
  const index = (await workspaces.raw('/api/workspaces')).body;
  assert.deepEqual(index.cells.map((row: Record<string, unknown>) => [row.profile, row.builtin, row.placeholder]),
    [['default', undefined, true], ['public', undefined, undefined]]);
  const refused = await workspaces.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'work'), profile: 'default',
    projects: ['alpha'], expectHash: index.cells[0].configHash } });
  assert.deepEqual([refused.status, refused.body.error], [409, '此主机没有默认 AIHub（pf 的 default 未配置），不能绑定它的项目。']);
  assert.deepEqual(host.requests.map(item => item.action).filter(action => action !== 'status'), []);
});
