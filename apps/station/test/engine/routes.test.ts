// Exercise the mounted router in a network namespace: only the fixture hub should be reachable.
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createEngine, type EngineHost } from '../../src/engine/host.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { headless } from '../../src/headless.ts';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { refusalReason, releaseEvents, type Connection } from '@polyforge/execution';
import { drainRefusal, type HubCore } from '@polyforge/hub/host';
import { refusalWords } from '@polyforge/workitem';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import { assembleCalls } from '../../src/assemble.ts';
import { serveItems } from '../faces/items-fixture.ts';
import { serveRoute, stubScope } from '../data-routes.ts';
import { signedIn } from '../faces/accounts-page.ts';
import { butlerPages } from '../../src/faces/butler.ts';
import { projectSettingsPages } from '../../src/faces/project-settings.ts';
import type { Identity } from '@polyforge/contract/host';
import { configFile, type ConfigFile } from '@polyforge/settings';
import { emptyLocalCardFacts } from '@polyforge/contract';
import { butlerAddress } from '@polyforge/messaging';
import { workflow } from '@polyforge/workflow';
import { eventually } from '../../../../test/fixtures/teardown.ts';

const T = { timeout: 60_000 };
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));

const user = (profile = ''): Identity => ({ kind: 'user', profile });
const agent = (kind: 'step' | 'task', cell: string): Identity => ({ kind, claims: { cell, wi: 'wi_1', step: kind === 'task' ? 'tsk_1' : 'build', round: 1, spawnN: 1, kind } });
const butler = (project: string, wi = ''): Identity => ({ kind: 'butler', claims: { kind: 'butler', cell: 'default', project, wi, step: '', round: 0, spawnN: 1 } });

/** Deleted rows: each one meets the router's 404, as any unknown route. */
const CUT_ROWS: [string, string][] = [
  ['GET', '/ops/unclassified'], ['POST', '/ops/restart'], ['POST', '/shutdown'], ['GET', '/decisions'], ['POST', '/decisions/dismiss'],
  ['PATCH', '/profiles/alpha'], ['DELETE', '/profiles/alpha'], ['POST', '/profiles/alpha/cleanup'], ['GET', '/models'], ['POST', '/machine/role'],
  ['POST', '/messages/msg_1/analyze'], ['POST', '/messages/msg_1/prompt'], ['POST', '/task/spawn'], ['POST', '/ops/drain'], ['POST', '/ops/config'],
];

const key = (r: { scope: string; method: string; path: string }) => `${r.scope} ${r.method} ${r.path}`;

/** Project p's settings on the host whose world is in `dir`. */
const settle = (dir: string, settings: object | string, hub = 'default', project = 'p') => writeProjectSettings(join(dir, 'conf', 'config.toml'), hub, project, settings);

interface World {
  dir: string;
  file: ConfigFile;
  engine: EngineHost;
  services: ReturnType<typeof headless>;
  call(method: string, path: string, id: Identity, body?: string): Promise<{ status: number; headers: Record<string, string>; text: string; json(): any }>;
}

async function world(start = true, server = 'http://127.0.0.1:9', alphaServer = 'http://127.0.0.1:8', kept?: string, settings?: object | string): Promise<World & { remoteBase: string }> {
  const dir = kept ?? await mkdtemp(join(tmpdir(), 'pf-routes-'));
  const home = join(dir, 'home');
  const conf = join(dir, 'conf');
  const workspace = join(dir, 'ws');
  const remoteBase = join(dir, 'remote');
  await mkdir(home, { recursive: true });
  await mkdir(remoteBase, { recursive: true });
  await mkdir(conf, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const file = configFile(join(conf, 'config.toml'));
  if (!kept) for (const [hub, url] of [['default', server], ['alpha', alphaServer]] as const) {
    await file.update({ hub }, { server: url, api_key: `k-${hub}` }, file.read({ hub }));
  }
  if (!kept) await file.update({ workspace }, { name: 'ws', project: { p: { hub: 'default' } } }, file.read({ workspace }));
  if (settings) settle(dir, settings);
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const launch = parseEngineArgs([
    '--socket', join(dir, 'd.sock'), '--data-dir', join(dir, 'data'), '--config', join(conf, 'config.toml'), '--server', server,
    '--api-key', 'k-routes', '--machine-id', 'm-routes', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0', '--git-remote-base', remoteBase,
  ]);
  const opts = { env, home, cwd: dir, log: () => {} };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  if (start) await engine.start();
  return {
    dir, remoteBase,
    engine, services, file,
    async call(method, path, id, body) {
      const res = await engine.router.dispatch({ method, path, body: body === undefined ? null : Buffer.from(body) }, id);
      const text = Buffer.from(res.body ?? []).toString('utf8');
      return { status: res.status, headers: res.headers ?? {}, text, json: () => JSON.parse(text) };
    },
  };
}

test('watch checks remote access before reusing progress and keeps local release events', T, async t => {
  const item = { id: 'wi_remote', project: 'p', slug: 'p#2', status: 'running', updated_at: 'first' };
  const events = [1, 2].map(seq => ({ seq, kind: 'decision', body: { action: 'continue' } }));
  const snapshot = { work_item: item.id, known: true, events, last_seq: 2 };
  const hub = await recordingHub(t, ({ uri }) => {
    const json = (data: unknown, status = 200) => ({ status, body: JSON.stringify(data) });
    if (uri.endsWith('/progress-query')) {
      if (item.updated_at === 'stale') return json({ code: 'CORE-504', detail: 'stale' }, 504);
      if (item.updated_at === 'local') return json({ holder_machine: 'm-routes', local: true });
      if (item.updated_at === 'missing') return json({ code: 'CORE-404', detail: 'not open' }, 404);
      return json({ holder_machine: 'remote', snapshot });
    }
    if (uri.includes('/work-items/')) return json(item);
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const watch = (id = user(), ref = item.id) => w.call('GET', `/jobs/${ref}/watch?after=1`, id);
  const queries = () => hub.seen.filter(r => r.uri.endsWith('/progress-query')).length;
  const expected = { ...snapshot, events: events.slice(1), holder_machine: 'remote' };
  assert.deepEqual((await watch(user(), 'p%232')).json(), expected);
  assert.deepEqual((await watch()).json(), expected);
  assert.equal((await watch(agent('step', 'default'))).status, 403);
  const task = agent('task', 'default');
  assert.ok(task.kind === 'task');
  assert.equal((await watch({ ...task, claims: { ...task.claims, project: 'other' } })).status, 403);
  assert.deepEqual((await w.call('GET', '/jobs/wi_remote/watch', task)).json(), { ...expected, events });
  assert.equal(queries(), 1);
  item.updated_at = 'stale';
  assert.equal((await watch()).status, 504);
  for (const state of ['local', 'missing']) {
    item.updated_at = state;
    assert.deepEqual((await watch()).json(), { work_item: item.id, known: false, events: [], last_seq: 0 });
  }
  assert.equal(queries(), 4);
  item.status = 'paused';
  assert.equal((await watch()).json().known, false);
  assert.equal(queries(), 4);
  releaseEvents(join(w.engine.dataDir, 'cells/default')).record(item.id, 1, false);
  const count = hub.seen.length;
  assert.equal((await watch()).json().events[0].kind, 'session_released');
  assert.equal(hub.seen.length, count);
});

async function cardItems(t: Parameters<typeof serveItems>[0], w: World) {
  const home = join(w.dir, 'home'), ws = join(w.dir, 'ws');
  const pf = assembleCalls({ engine: () => w.engine.router, configPath: join(w.dir, 'conf', 'config.toml'),
    env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), PATH: process.env.PATH ?? '/usr/bin:/bin' } });
  const { scope } = stubScope([{ workspace: ws, profile: 'default', project: 'p' }]);
  const items = await serveItems(t, pf, ws, scope, { jobsShareMs: 0, localCards: profile => w.services.hubs.get(profile)?.cardFacts?.() ?? emptyLocalCardFacts() });
  return { ws, items };
}
async function dispose(w: World): Promise<void> {
  await w.engine.shutdown('test');
  // A git the engine left behind may still write its last objects.
  await rm(w.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

test('the station serves exactly STATION_ROUTES', T, async () => {
  const w = await world(false);
  try {
    const served = w.engine.router.routes().map(key);
    assert.equal(new Set(served).size, served.length, 'no row twice');
    assert.deepEqual([...served].sort(), STATION_ROUTES.map(key).sort(), 'every table row registered, nothing else');
  } finally {
    await dispose(w);
  }
});

test('GET /status: the Host aggregate without a profile (and for an agent), the named Cell\'s own snapshot with one', T, async () => {
  const w = await world();
  try {
    const agg = await w.call('GET', '/status', user());
    assert.equal(agg.status, 200, agg.text);
    assert.deepEqual(agg.json().cells.map((c: any) => c.profile), ['default', 'alpha']);
    assert.ok(agg.json().background_model_calls, 'the aggregate carries the Host counts');
    for (const id of [agent('step', 'alpha'), agent('task', 'default')]) {
      const a = await w.call('GET', '/status', id);
      assert.equal(a.status, 200, a.text);
      assert.deepEqual(a.json().cells.map((c: any) => c.profile), ['default', 'alpha'], `${id.kind}: the aggregate, whatever its Cell`);
    }
    for (const profile of ['default', 'alpha']) {
      const own = await w.call('GET', '/status', user(profile));
      assert.equal(own.status, 200, own.text);
      assert.equal(own.json().cells, undefined, `${profile}: a Cell's own snapshot names no Cells`);
      assert.equal(own.json().background_model_calls, undefined);
      assert.equal(own.json().machine_id === 'm-routes', profile === 'default', `${profile}: its own machine id`);
    }
    const ghost = await w.call('GET', '/status', user('ghost'));
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json().code, 'DAEMON-404');
    assert.match(ghost.json().detail, /ghost/);
    const head = await w.call('HEAD', '/status', user('alpha'));
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
  } finally {
    await dispose(w);
  }
});

test('cards read real status jobs for running and owner-paused workflow runs', T, async t => {
  const hub = await recordingHub(t, ({ uri }) => {
    const json = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active', settings: {}, settings_rev: 1 });
    if (uri.includes('/work-items')) return json({ items: [], total: 0, next_cursor: '' });
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  w.services.available = async () => true;
  const c = w.services.hub('default');
  const header = { lane: 'demo', steps: [{ id: 'build', run: 'session' }] };
  const opened = await c.guard.open('wi_running', { project: 'p', slug: 'p#1', header }, {});
  await c.guard.apply('wi_running', { kind: 'step.started', step: 'build', session: 'sess_running' }, opened);
  for (const [wi, slug, why] of [['wi_owner', 'p#2', 'owner 暂停'], ['wi_question', 'p#3', 'question: waiting']] as const) {
    const run = await c.guard.open(wi, { project: 'p', slug, header }, {});
    await c.guard.apply(wi, { kind: 'step.started', step: 'build', session: `sess_${wi}` }, run);
    await c.guard.apply(wi, { kind: 'step.ended', session: `sess_${wi}`, cause: 'done' }, c.guard.get(wi));
    await c.guard.apply(wi, { kind: 'decision', action: 'park', why }, c.guard.get(wi));
  }
  await mkdir(join(c.root, '.claims'), { recursive: true });
  for (const wi of ['wi_running', 'wi_owner', 'wi_question']) await writeFile(join(c.root, '.claims', wi), JSON.stringify({ session: `sess_${wi}` }));
  const status = (await w.call('GET', '/status', user())).json();
  const jobs = Object.fromEntries(status.jobs.map((job: any) => [job.work_item_id, job]));
  assert.deepEqual([jobs.wi_running.slug, jobs.wi_running.status], ['p#1', 'running']);
  assert.deepEqual([jobs.wi_owner.slug, jobs.wi_owner.status], ['p#2', 'paused']);
  assert.equal(jobs.wi_question, undefined);
  const { ws, items: served } = await cardItems(t, w);
  const cards = await served.raw('/api/polyforge/cards');
  assert.equal(cards.status, 200, JSON.stringify(cards.body));
  // No harness is installed here: the butler of a running ticket stays on its way up.
  assert.deepEqual(cards.body, { cards: [
    { key: 'wi:default:wi_running', wi: 'wi_running', profile: 'default', workspace: ws, project: 'p', slug: 'p#1',
      status: 'butler_starting', group: 'running', step: 'build' },
    { key: 'wi:default:wi_owner', wi: 'wi_owner', profile: 'default', workspace: ws, project: 'p', slug: 'p#2',
      status: 'paused', group: 'running', step: 'build' },
    { key: 'wi:default:wi_question', wi: 'wi_question', profile: 'default', workspace: ws, project: 'p', slug: 'p#3',
      status: 'awaiting_answer', group: 'waiting', step: 'build' },
  ], failures: [] });
});

test('ready through the proxy checks the project at once, without waiting or on unrelated writes', T, async t => {
  let checks = 0;
  const hub = await recordingHub(t, ({ method, uri, body }) => {
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    if (/\/ready-queue\?/.test(uri)) { checks++; return json({ view: 'items', items: [] }); }
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active', settings: {}, settings_rev: 1 });
    if (method === 'PATCH' && uri.endsWith('/work-items/wi_t')) {
      const req = body.length ? JSON.parse(body.toString()) : {};
      return json({ id: 'wi_t', project: 'p', slug: 'p#1', status: req.content !== undefined ? 'needs_owner' : 'ready' });
    }
    if (method === 'PATCH' && uri.endsWith('/work-items/wi_rejected')) return json({ code: 'CORE-409', detail: 'refused' }, 409);
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const row = w.services.hub('default').projects.rows.get('p');
  assert.ok(row);
  const original = row.driver.refresh.bind(row.driver);
  let calls = 0, last: Promise<void> | undefined;
  row.driver.refresh = () => { calls++; return (last = original()); };
  const transition = JSON.stringify({ transition: { from: 'needs_owner', to: 'ready' } });
  const before = checks;
  const ready = await w.call('PATCH', '/aihub/api/v1/work-items/wi_t', user(), transition);
  assert.equal(ready.status, 200, ready.text);
  await last;
  assert.equal(calls, 1);
  assert.equal(checks, before + 1);
  const content = await w.call('PATCH', '/aihub/api/v1/work-items/wi_t', user(), JSON.stringify({ content: 'edited' }));
  assert.equal(content.status, 200, content.text);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(checks, before + 1);
  const rejected = await w.call('PATCH', '/aihub/api/v1/work-items/wi_rejected', user(), transition);
  assert.equal(rejected.status, 409, rejected.text);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(checks, before + 1);
});

test('ready through the proxy without a project checks every mapped project of that connection', T, async t => {
  const hub = await recordingHub(t, ({ method, uri }) => {
    const json = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
    if (/\/ready-queue\?/.test(uri)) return json({ view: 'items', items: [] });
    const project = /^\/api\/v1\/projects\/([^/]+)$/.exec(uri)?.[1];
    if (project) return json({ id: project, name: project, status: 'active', settings: {}, settings_rev: 1 });
    if (method === 'PATCH' && uri.endsWith('/work-items/wi_x')) return json({ id: 'wi_x', status: 'ready' });
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const workspace = join(w.dir, 'ws');
  const ws = w.file.read({ workspace });
  await w.file.update({ workspace }, { project: { p: { hub: 'default' }, q: { hub: 'default' } } }, ws);
  assert.equal((await w.call('POST', '/config/reload', user())).status, 200);
  const rows = w.services.hub('default').projects.rows;
  const refreshed = new Map<string, number>();
  for (const name of ['p', 'q']) {
    const row = rows.get(name);
    assert.ok(row);
    const original = row.driver.refresh.bind(row.driver);
    refreshed.set(name, 0);
    row.driver.refresh = () => { refreshed.set(name, (refreshed.get(name) ?? 0) + 1); return original(); };
  }
  const res = await w.call('PATCH', '/aihub/api/v1/work-items/wi_x', user(), '{}');
  assert.equal(res.status, 200, res.text);
  await setImmediate();
  assert.deepEqual([...refreshed.values()], [1, 1]);
});

/** An AIHub with ready tickets that this host may claim; `claim` answers the claim door. */
async function ticketHub(t: Parameters<typeof recordingHub>[0], ids: string[]) {
  const tickets: Record<string, any> = Object.fromEntries(ids.map((id, index) => [id, { id, slug: `p#${index + 1}`, seq: index + 1, project: 'p', project_id: 'p',
    goal: 'g', content: '', status: 'ready', priority: 'normal', milestone: null, labels: null, attrs: null, reporter: '', assignee: null, waiting_on: null,
    bundle_name: 'integrate', source: 'ai', created_at: '2026-12-23T00:00:00Z', updated_at: '2026-12-23T00:00:00Z', closed_at: null }]));
  const state = { tickets, claims: [] as string[], blocked: new Set<string>(), held: {} as Record<string, string>, blocker: 'running', repos: [] as { name: string; url: string }[],
    claim: undefined as undefined | (() => { status: number; code: string; reason?: string }), queue: undefined as undefined | (() => Promise<void>) };
  const hub = await recordingHub(t, async ({ uri, body }) => {
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    if (uri.includes('/ready-queue')) {
      await state.queue?.();
      return json({ view: 'items', items: Object.values(tickets).filter(row => row.status === 'ready' && !state.blocked.has(row.id))
        .map(row => ({ ...row, held_by: state.held[row.id] ?? '' })) });
    }
    if (uri.includes('/work-items/summary')) {
      const status = new URLSearchParams(uri.split('?')[1] ?? '').get('status') ?? '';
      const items = Object.values(tickets).filter(row => row.status === status).map(({ content: _c, attrs: _a, ...row }) =>
        ({ ...row, ...(state.blocked.has(row.id) && { waiting_for: [{ slug: 'p#9', status: state.blocker }] }) }));
      return json({ items, total: items.length, next_cursor: '' });
    }
    if (uri.endsWith('/session-claim') || uri.endsWith('/claim')) {
      const refusal = state.claim?.();
      if (refusal) return json({ code: refusal.code, detail: refusal.reason ?? 'refused', extra: { reason: refusal.reason } }, refusal.status);
      const id = Object.keys(tickets).find(wi => uri.includes(wi))!;
      const req = JSON.parse(body.toString());
      state.claims.push(req.session_id);
      tickets[id].status = 'running';
      return json({ claim: { repos: state.repos }, work_item: { ...tickets[id], lane_pin: req.lane_pin } });
    }
    if (/\/work-items\/wi_/.test(uri)) {
      const row = tickets[Object.keys(tickets).find(wi => uri.includes(wi)) ?? ''];
      return row ? json({ ...row, ...(state.blocked.has(row.id) && { waiting_for: [{ slug: 'p#9', status: state.blocker }] }) }) : json({ code: 'CORE-404', detail: 'missing' }, 404);
    }
    if (uri.includes('/work-items')) {
      const status = new URLSearchParams(uri.split('?')[1] ?? '').get('status') ?? '';
      const items = Object.values(tickets).filter(row => !status || row.status === status);
      return json({ items, total: items.length, next_cursor: '' });
    }
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active' });
    return json({ items: [], total: 0, next_cursor: '', machines: [] });
  });
  return { ...state, state, url: hub.url };
}
/** The capsules' own remote repositories, which AIHub serves. */
function remotes(dir: string, tickets: Record<string, unknown>) {
  for (const wi of Object.keys(tickets)) execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'remote', `${wi}.git`)]);
}
async function ticketWorld(t: Parameters<typeof recordingHub>[0], { url, tickets }: Awaited<ReturnType<typeof ticketHub>>, { kept, settings }: { kept?: string; settings?: object | string } = {}) {
  const w = await world(true, url, undefined, kept, settings);
  if (!kept) remotes(w.dir, tickets);
  t.after(() => dispose(w));
  w.services.available = async () => true;
  const c = w.services.hub('default') as Connection;
  const { ws, items } = await cardItems(t, w);
  const card = async (wi: string) => {
    const res = await items.raw('/api/polyforge/cards');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const rows = res.body.cards.filter((entry: any) => entry.wi === wi);
    assert.ok(rows.length <= 1, 'one row a ticket');
    return rows[0];
  };
  const refresh = () => c.projects.rowFor('p')!.driver.refresh();
  const opened = (wi: string) => t.waitFor(() => assert.ok(c.guard.list().some(run => run.wi === wi && run.status === 'active'), c.starts.failure(wi) ?? c.starts.reason(wi) ?? 'still starting'), { timeout: 10_000 });
  return { w, c, ws, items, card, refresh, opened };
}

test('a submitted ticket is claimed and opened by the host: one card through the wait for a slot, the claim and the run', T, async t => {
  const hub = await ticketHub(t, ['wi_ticket', 'wi_cancel']);
  const { w, c, ws, card, refresh, opened } = await ticketWorld(t, hub);
  const { slots } = w.services, max = slots.max('job');
  const base = { key: 'wi:default:wi_ticket', wi: 'wi_ticket', profile: 'default', workspace: ws, project: 'p', slug: 'p#1', goal: 'g' };
  const queued = { priority: 'normal', createdAt: '2026-12-23T00:00:00Z' };
  slots.setMax('job', 0);
  assert.equal((await c.submit('wi_ticket')).queued_reason, 'waiting for a free execution slot');
  assert.deepEqual(await card('wi_ticket'), { ...base, ...queued, status: 'queued', group: 'queue', waiting: 'waiting' });
  await c.submit('wi_cancel');
  hub.tickets.wi_cancel.status = 'canceled';
  await refresh();
  assert.equal(await card('wi_cancel'), undefined);
  slots.setMax('job', max);
  await opened('wi_ticket');
  assert.deepEqual(await card('wi_ticket'), { ...base, status: 'butler_starting', group: 'running' });
  assert.deepEqual([new Set(hub.claims).size, c.starts.list(), c.claims.pending()], [1, [], []]);
});

test('a ticket held or blocked when it is submitted is taken in with what it waits for, and starts by itself once free', T, async t => {
  const hub = await ticketHub(t, ['wi_held', 'wi_blocked']);
  const { c, card, refresh, opened } = await ticketWorld(t, hub);
  hub.held.wi_held = 'component p:core is taken by p#7 (running)';
  hub.blocked.add('wi_blocked');
  for (const [wi, holder] of [['wi_held', /p#7/], ['wi_blocked', /p#9/]] as const) {
    const answer = await c.submit(wi);
    assert.deepEqual([answer.accepted, answer.state], [true, 'queued']);
    assert.match(answer.queued_reason, holder);
    const { status, reason } = await card(wi);
    assert.equal(status, 'queued');
    assert.match(reason, holder);
  }
  assert.deepEqual(hub.claims, []);
  delete hub.held.wi_held;
  await refresh();
  await opened('wi_held');
  hub.blocked.delete('wi_blocked');
  await refresh();
  await opened('wi_blocked');
  assert.deepEqual([new Set(hub.claims).size, c.starts.list()], [2, []]);
});

test('a ticket submitted behind a child that ended without being done says so instead of waiting for it', T, async t => {
  const hub = await ticketHub(t, ['wi_parent']);
  const { c, card, refresh } = await ticketWorld(t, hub);
  hub.blocked.add('wi_parent');
  assert.equal((await c.submit('wi_parent')).queued_reason, '等 p#9 完成');
  for (const [status, words] of [['failed', '已失败'], ['canceled', '已取消']] as const) {
    hub.state.blocker = status;
    await refresh();
    assert.deepEqual([(await card('wi_parent')).status, (await card('wi_parent')).reason], ['queued', `前置票 p#9 ${words}`]);
  }
});

test('a predecessor that fails takes the submission back: the ticket waits for its owner again', T, async t => {
  const hub = await ticketHub(t, ['wi_blocked']);
  const { c, card, refresh } = await ticketWorld(t, hub);
  hub.blocked.add('wi_blocked');
  await c.submit('wi_blocked');
  hub.tickets.wi_blocked.status = 'needs_owner';
  await refresh();
  assert.deepEqual([c.starts.submission('wi_blocked'), c.starts.list(), (await card('wi_blocked')).status], [undefined, [], 'awaiting_analysis']);
});

test("a ticket for its executor's primary host only is refused elsewhere and leaves nothing in line", T, async t => {
  const hub = await ticketHub(t, ['wi_away']);
  const { c, card, refresh } = await ticketWorld(t, hub);
  hub.held.wi_away = 'waits for the primary host mac of its executor Ann (usr_a)';
  await assert.rejects(c.submit('wi_away'), (error: any) => error.code === 'CORE-409' && error.detail === hub.held.wi_away && refusalReason(error) === 'CLAIM_HELD');
  await refresh();
  assert.deepEqual([c.starts.submission('wi_away'), c.starts.list(), (await card('wi_away')).status, (await card('wi_away')).reason],
    [undefined, [], 'ready', '这张票只能在执行人的主力主机上跑，到那台主机上开跑（waits for the primary host mac of its executor Ann (usr_a)）']);
});

test('a ticket submitted while held still waits after a restart and starts once free, without another submit', T, async t => {
  const hub = await ticketHub(t, ['wi_ticket']);
  hub.held.wi_ticket = 'component p:core is taken by p#7 (running)';
  const first = await world(true, hub.url);
  t.after(() => first.engine.shutdown('test'));
  remotes(first.dir, hub.tickets);
  await (first.services.hub('default') as Connection).submit('wi_ticket');
  await first.engine.shutdown('test');
  const { c, card, refresh, opened } = await ticketWorld(t, hub, { kept: first.dir });
  await eventually(async () => assert.match((await card('wi_ticket')).reason ?? '', /p#7/));
  assert.deepEqual([hub.claims, c.starts.submission('wi_ticket')?.slug], [[], 'p#1']);
  delete hub.held.wi_ticket;
  await refresh();
  await opened('wi_ticket');
  assert.equal(new Set(hub.claims).size, 1);
});

test('a submission survives a host that stops before its claim and starts once, without another submit', T, async t => {
  const hub = await ticketHub(t, ['wi_ticket']);
  const first = await world(true, hub.url);
  remotes(first.dir, hub.tickets);
  first.services.slots.setMax('job', 0);
  await (first.services.hub('default') as Connection).submit('wi_ticket');
  await first.engine.shutdown('test');
  assert.deepEqual(hub.claims, []);
  const { opened } = await ticketWorld(t, hub, { kept: first.dir });
  await opened('wi_ticket');
  assert.equal(new Set(hub.claims).size, 1);
});

test('a held claim or an unreachable AIHub keeps the place with its reason; a refusal ends it, and one retry starts it', T, async t => {
  const hub = await ticketHub(t, ['wi_race']);
  const { w, c, card, refresh, opened } = await ticketWorld(t, hub);
  let release = () => {};
  t.after(() => release());
  const read = new Promise<void>(resolve => { hub.state.queue = async () => {
    if (!c.starts.submission('wi_race')) return;
    hub.state.queue = undefined;
    resolve();
    await new Promise<void>(go => { release = go; });
  }; });
  hub.state.claim = () => ({ status: 409, code: 'CORE-409', reason: 'CLAIM_HELD' });
  const submitting = c.submit('wi_race');
  await read;
  assert.equal((await card('wi_race')).status, 'queued', 'the card is there before the queue answers');
  release();
  await submitting;
  await eventually(async () => assert.equal((await card('wi_race')).reason, 'CLAIM_HELD'));
  hub.state.claim = () => ({ status: 503, code: 'CORE-503', reason: 'down' });
  await refresh();
  await eventually(async () => assert.match((await card('wi_race')).reason ?? '', /CORE-503/));
  assert.deepEqual([(await card('wi_race')).status, c.starts.submission('wi_race')?.slug], ['queued', 'p#1']);
  const events = join(c.root, '..', 'events', 'wi_race.jsonl');
  await assert.rejects(readFile(events), /ENOENT/, 'neither is a rejected submit');
  hub.state.claim = () => ({ status: 409, code: 'CORE-409', reason: 'DEPENDENCY_BLOCKED' });
  await refresh();
  await eventually(async () => assert.equal((await card('wi_race')).status, 'start_failed'));
  const failed = await card('wi_race');
  assert.deepEqual([failed.group, failed.retry], ['queue', 'submit']);
  assert.equal(failed.reason, '前置票还没完成，等它做完再开跑');
  assert.match(await readFile(events, 'utf8'), /"kind":"submit_rejected"/);
  hub.state.claim = undefined;
  await refresh();
  assert.deepEqual(hub.claims, [], 'it waits for the retry');
  assert.equal(w.services.hub('default').retryClaimed!('wi_race'), undefined, 'nothing is claimed here');
  await c.submit('wi_race');
  await opened('wi_race');
  assert.equal(new Set(hub.claims).size, 1);
});

test('a clone that fails after the claim shows why and opens on a retry without a restart or a second claim; a paused host opens nothing', T, async t => {
  const hub = await ticketHub(t, ['wi_clone']);
  const { w, c, ws, card, refresh, opened } = await ticketWorld(t, hub);
  const remote = join(w.dir, 'app');
  hub.repos.push({ name: 'app', url: remote });
  await c.submit('wi_clone');
  await eventually(async () => assert.equal((await card('wi_clone')).status, 'start_failed'));
  const failed = await card('wi_clone');
  assert.ok(failed.reason);
  assert.deepEqual([failed.slug, failed.retry, hub.tickets.wi_clone.status], ['p#1', 'submit', 'running']);
  await refresh();
  assert.equal((await card('wi_clone')).status, 'start_failed');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=f@example.invalid', ...args], { cwd: remote, stdio: 'pipe' });
  await mkdir(remote);
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  w.services.slots.pause();
  assert.throws(() => c.retryClaimed('wi_clone'), /Host is paused/);
  assert.equal((await card('wi_clone')).status, 'start_failed');
  w.services.slots.resume();
  assert.deepEqual(c.retryClaimed('wi_clone'), { accepted: true, work_item_id: 'wi_clone', state: 'queued', queued_reason: 'starting on this host',
    machine_id: 'm-routes', capsule_path: join(ws, 'capsules/p-1') });
  await opened('wi_clone');
  assert.equal(new Set(hub.claims).size, 1);
  assert.equal((await card('wi_clone')).status, 'butler_starting');
  assert.equal(c.retryClaimed('wi_clone'), undefined);
});

test('a clone cut off by a host stop is made again after the restart, on the same claim', T, async t => {
  const hub = await ticketHub(t, ['wi_clone']);
  const first = await world(true, hub.url);
  remotes(first.dir, hub.tickets);
  const source = join(first.dir, 'app'), bare = join(first.dir, 'app.git');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=f@example.invalid', ...args], { cwd: first.dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main', source);
  git('-C', source, 'commit', '-q', '--allow-empty', '-m', 'init');
  git('clone', '-q', '--bare', source, bare);
  git('-C', bare, 'update-server-info');
  let silent = true;
  const asked = Promise.withResolvers<void>();
  const server = http.createServer((req, res) => {
    if (silent) { asked.resolve(); return; }
    readFile(join(first.dir, req.url!.split('?')[0]!)).then(bytes => res.end(bytes), () => { res.statusCode = 404; res.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  hub.repos.push({ name: 'app', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/app.git` });
  await (first.services.hub('default') as Connection).submit('wi_clone');
  await asked.promise;
  await first.engine.shutdown('test');
  silent = false;
  const { opened } = await ticketWorld(t, hub, { kept: first.dir });
  await opened('wi_clone');
  assert.equal(new Set(hub.claims).size, 1);
});

test('unreadable project settings leave a submitted and a claimed ticket queued with the reason; both open once they read', T, async t => {
  const hub = await ticketHub(t, ['wi_claimed', 'wi_sent']);
  const first = await world(true, hub.url);
  t.after(() => first.engine.shutdown('test'));
  remotes(first.dir, hub.tickets);
  const c1 = first.services.hub('default') as Connection;
  hub.repos.push({ name: 'app', url: join(first.dir, 'app') });
  await c1.submit('wi_claimed');
  await t.waitFor(() => assert.ok(c1.starts.failure('wi_claimed')), { timeout: 20_000 });
  first.services.slots.setMax('job', 0);
  await c1.submit('wi_sent');
  await first.engine.shutdown('test');
  hub.repos.length = 0;
  settle(first.dir, { butler: { project: { models: ['pi:local/small'] } } });
  const { c, card, opened } = await ticketWorld(t, hub, { kept: first.dir });
  const reasons = async (reason: RegExp) => {
    await c.reconcile();
    for (const wi of ['wi_claimed', 'wi_sent']) {
      const { status, reason: shown } = await card(wi);
      assert.equal(status, 'queued', wi);
      assert.match(shown, reason, wi);
    }
  };
  await reasons(/settings\.butler\.project/);
  settle(first.dir, '{');
  await reasons(/项目设置读不出来：.*projects\/default\/p\.json/);
  assert.deepEqual(c.guard.list(), []);
  settle(first.dir, {});
  await c.reconcile();
  await opened('wi_claimed');
  await opened('wi_sent');
});

test('a ticket back for a new plan whose claim reply was lost opens again by itself on the same claim', T, async t => {
  const hub = await ticketHub(t, ['wi_plan']);
  const { c, refresh, opened } = await ticketWorld(t, hub);
  await c.submit('wi_plan');
  await opened('wi_plan');
  await c.guard.apply('wi_plan', { kind: 'decision', action: 'park', why: 'replan: changed', target: 'collect' }, c.guard.get('wi_plan'));
  await t.waitFor(() => assert.equal(c.claims.sessionID('wi_plan'), undefined), { timeout: 20_000 });
  hub.tickets.wi_plan.status = 'ready';
  hub.state.claim = () => { hub.tickets.wi_plan.status = 'running'; return { status: 503, code: 'CORE-503', reason: 'lost' }; };
  await c.submit('wi_plan');
  await t.waitFor(() => assert.match(c.starts.reason('wi_plan') ?? '', /CORE-503/), { timeout: 20_000 });
  const session = c.claims.sessionID('wi_plan');
  hub.state.claim = undefined;
  await refresh();
  await opened('wi_plan');
  assert.deepEqual([hub.claims.at(-1), c.starts.list()], [session, []]);
});

/** What the ticket butlers are told, by a session that takes every turn. */
function butlerPrompts(t: Parameters<typeof recordingHub>[0], { services: { sessions } }: World) {
  const prompts: string[] = [];
  t.mock.method(sessions, 'start', async () => {
    sessions.hosts.set('sess_butler', { watchExit: () => () => {}, status: () => ({ running: false }) } as never);
    return { id: 'sess_butler', butler: { generation: 1 } } as never;
  });
  t.mock.method(sessions, 'stop', async () => { sessions.hosts.delete('sess_butler'); });
  t.mock.method(sessions, 'turn', async (_owner: unknown, { text }: { text: string }) => { prompts.push(text); });
  return prompts;
}
/** The first prompt has the words, and no later one repeats them. */
async function toldOnce(t: Parameters<typeof recordingHub>[0], prompts: string[], ...words: string[]) {
  await t.waitFor(() => assert.ok(prompts.length), { timeout: 10_000 });
  await delay(200);
  for (const said of words) assert.deepEqual(prompts.map(text => text.split(said).length - 1), prompts.map((_, i) => i ? 0 : 1), said);
}
/** A ticket that ran here, stopped with its claim released and is open to be claimed again. The butlers' wake window is cut to nothing. */
async function released(t: Parameters<typeof recordingHub>[0]) {
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((run: () => void, ms?: number, ...rest: []) => real(run, ms === 1_000 ? 0 : ms, ...rest)) as typeof setTimeout);
  const hub = await ticketHub(t, ['wi_stop']);
  const first = await ticketWorld(t, hub);
  const prompts = butlerPrompts(t, first.w), { c } = first;
  await c.submit('wi_stop');
  await first.opened('wi_stop');
  await t.waitFor(() => assert.equal(prompts.length, 1), { timeout: 20_000 });
  await c.guard.apply('wi_stop', { kind: 'decision', action: 'park', why: 'env: 磁盘满了' }, c.guard.get('wi_stop'));
  await t.waitFor(() => assert.equal(c.claims.sessionID('wi_stop'), undefined), { timeout: 20_000 });
  hub.tickets.wi_stop.status = 'ready';
  prompts.length = 0;
  return { ...first, hub, prompts };
}

test('an answer to a released ticket is kept when its claim is refused: after a retry the first prompt has it, once', T, async t => {
  const { hub, c, card, opened, prompts } = await released(t);
  hub.state.claim = () => ({ status: 409, code: 'CORE-409', reason: 'DEPENDENCY_BLOCKED' });
  assert.ok((await c.answerWaiting('wi_stop', '磁盘清好了'))?.id);
  await eventually(async () => assert.deepEqual([(await card('wi_stop')).status, (await card('wi_stop')).retry], ['start_failed', 'submit']));
  assert.deepEqual(prompts, []);
  hub.state.claim = undefined;
  await c.submit('wi_stop');
  await opened('wi_stop');
  await toldOnce(t, prompts, '磁盘清好了');
});

test('an answer to a released ticket does not wait for a slot: its ticket is in line at once', T, async t => {
  const { w, c, card, opened, prompts } = await released(t);
  const { slots } = w.services, max = slots.max('job');
  slots.setMax('job', 0);
  const sent = c.answerWaiting('wi_stop', '磁盘清好了');
  assert.ok(await Promise.race([sent, delay(5000).then(() => assert.fail('the send waits for the slot'))]));
  const { status, waiting } = await card('wi_stop');
  assert.deepEqual([status, waiting], ['queued', 'waiting']);
  slots.setMax('job', max);
  await opened('wi_stop');
  await toldOnce(t, prompts, '磁盘清好了');
});

test('a host that stops once the words are kept, before the submission: the old run does not use them up, and a submit starts the ticket with them', T, async t => {
  const first = await released(t);
  t.mock.method(first.c.starts, 'submit', () => { throw new Error('killed'); });
  await assert.rejects(async () => first.c.answerWaiting('wi_stop', '磁盘清好了'), /killed/);
  await first.w.engine.shutdown('test');
  const { w, c, opened } = await ticketWorld(t, first.hub, { kept: first.w.dir });
  const prompts = butlerPrompts(t, w);
  await t.waitFor(() => assert.ok(c.projects.rowFor('p', 'wi_stop')), { timeout: 20_000 });
  // Somebody opens the stopped ticket's conversation.
  await c.projects.rowFor('p', 'wi_stop')!.attach();
  await delay(200);
  assert.deepEqual([prompts, c.guard.get('wi_stop').status], [[], 'needs_owner']);
  await c.submit('wi_stop');
  await opened('wi_stop');
  await toldOnce(t, prompts, '磁盘清好了');
});

test('a host that stops while the old run is being moved away: the ticket starts by itself after the restart, with the words', T, async t => {
  const first = await released(t);
  // The second file of the real move fails: whatever goes first, the run is still found after the restart.
  const { renameSync } = fs;
  let moved = 0;
  const failing = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to.includes('.quarantined.') && ++moved > 1) throw new Error('killed');
    renameSync(from, to);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(async () => first.c.answerWaiting('wi_stop', '磁盘清好了'), /killed/); }
  finally { failing.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(moved, 2);
  await first.w.engine.shutdown('test');
  const { w, opened } = await ticketWorld(t, first.hub, { kept: first.w.dir });
  const prompts = butlerPrompts(t, w);
  await opened('wi_stop');
  await toldOnce(t, prompts, '磁盘清好了');
});

test('a second pf answer before the ticket runs is kept with the first; one to a ticket another host took says so', T, async t => {
  const { w, c, hub, opened, prompts } = await released(t);
  const { slots } = w.services, max = slots.max('job');
  const answer = (answer_text: string, wake?: string) => w.call('POST', '/jobs/wi_stop/answer', user(), JSON.stringify({ answer_text, answered_by: 'usr_root', wake }));
  hub.tickets.wi_stop.status = 'running';
  const taken = await answer('磁盘清好了', 'parked');
  assert.deepEqual([taken.status, taken.json().detail], [409, '这张票已不在等开跑，可能被别的主机领走了，这句没有发出']);
  hub.tickets.wi_stop.status = 'ready';
  slots.setMax('job', 0);
  for (const [text, wake] of [['磁盘清好了', 'parked'], ['顺便看下日志']] as const) {
    const reply = await answer(text, wake);
    assert.deepEqual([reply.status, reply.json().status], [200, 'recorded'], reply.text);
  }
  assert.ok(c.starts.submission('wi_stop'));
  slots.setMax('job', max);
  await opened('wi_stop');
  await toldOnce(t, prompts, '磁盘清好了', '顺便看下日志');
});

for (const how of ['while it waits for a slot', 'after its claim is refused'] as const) test(`an answer kept for a ticket another host takes ${how} is said to be undelivered, once, with its words`, T, async t => {
  const { w, c, hub, refresh, prompts } = await released(t);
  const told = () => w.services.mailbox.notices('answer-lost:').map(({ ref, slug, reason }) => [ref?.wi, slug, reason]);
  if (how === 'while it waits for a slot') w.services.slots.setMax('job', 0);
  else hub.state.claim = () => ({ status: 409, code: 'CORE-409', reason: 'NOT_CLAIMABLE' });
  await c.answerWaiting('wi_stop', '磁盘清好了');
  if (hub.state.claim) await t.waitFor(() => assert.ok(c.starts.failure('wi_stop')), { timeout: 20_000 });
  await refresh();
  assert.deepEqual([told(), c.starts.list().length], [[], 1]);
  hub.tickets.wi_stop.status = 'running';
  await refresh();
  const notice = ['wi_stop', 'p#1', '这张票已不在等开跑，可能被别的主机领走了。你的答复没有送到：「磁盘清好了」'];
  await t.waitFor(() => assert.deepEqual(told(), [notice]), { timeout: 20_000 });
  await refresh();
  assert.deepEqual([told(), c.starts.list(), prompts], [[notice], [], []]);
});

test('a host that stops once the old run is gone, before the start: the ticket starts by itself after the restart, with the words', T, async t => {
  const first = await released(t);
  t.mock.method(first.c.starts, 'launch', () => {});
  assert.ok(await first.c.answerWaiting('wi_stop', '磁盘清好了'));
  assert.deepEqual(first.c.guard.list(), []);
  await first.w.engine.shutdown('test');
  const { w, opened } = await ticketWorld(t, first.hub, { kept: first.w.dir });
  const prompts = butlerPrompts(t, w);
  await opened('wi_stop');
  await toldOnce(t, prompts, '磁盘清好了');
});

test('auto_run leaves a ticket alone while its session claim is unanswered, and starts it once the claim turns out not to exist', T, async t => {
  const hub = await ticketHub(t, ['wi_hand']);
  hub.state.blocked.add('wi_hand');
  const { c, refresh, opened } = await ticketWorld(t, hub, { settings: { butler: { auto_run: true } } });
  hub.state.claim = () => ({ status: 503, code: 'CORE-503', reason: 'lost' });
  await assert.rejects(c.manual.claim('wi_hand'), /answer was lost/);
  hub.state.claim = undefined;
  hub.state.blocked.clear();
  await refresh();
  await setImmediate();
  assert.deepEqual([hub.claims, c.starts.list()], [[], []]);
  await c.verify();
  await refresh();
  await opened('wi_hand');
});

test('with auto_run a held ticket nobody submitted and one behind a predecessor are in line on their cards alone; off, both are ready with the same reason', T, async t => {
  const hub = await ticketHub(t, ['wi_held', 'wi_behind']);
  hub.held.wi_held = 'component p:core is taken by p#7 (running)';
  hub.blocked.add('wi_behind');
  const { w, c, card, refresh, opened } = await ticketWorld(t, hub, { settings: { butler: { auto_run: true } } });
  await refresh();
  const cards = async () => Promise.all(['wi_held', 'wi_behind'].map(async wi => { const { status, reason } = await card(wi); return [status, reason]; }));
  const said = ['等 p#7 做完：都改 core', '等 p#9 完成'];
  assert.deepEqual(await cards(), said.map(reason => ['queued', reason]));
  const { submitted, queue } = (await w.call('GET', '/status', user())).json();
  assert.deepEqual([submitted ?? [], queue.pending, c.starts.list()], [[], 0, []]);
  settle(w.dir, {});
  await c.projects.reconcile();
  assert.deepEqual(await cards(), said.map(reason => ['ready', reason]));
  settle(w.dir, { butler: { auto_run: true } });
  await c.projects.reconcile();
  assert.equal((await card('wi_held')).status, 'queued');
  // A ticket AIHub took back or gave to another host since the last read of the queue is not in this host's line.
  for (const status of ['draft', 'canceled', 'running']) {
    hub.tickets.wi_held.status = status;
    assert.notEqual((await card('wi_held'))?.status, 'queued', status);
  }
  hub.tickets.wi_held.status = 'ready';
  delete hub.held.wi_held;
  await refresh();
  await opened('wi_held');
  const { submitted: left, queues } = await c.cardFacts();
  assert.deepEqual([left, queues], [[], [{ project: 'p', auto: true, tickets: [] }]]);
});

test('a project this host takes no ticket of says why on its ready ones instead of offering 「开跑」, and the page hears of each change', T, async t => {
  const hub = await ticketHub(t, ['wi_ready']);
  hub.held.wi_ready = 'component p:core is taken by p#7 (running)';
  const { w, c, ws, card } = await ticketWorld(t, hub, { settings: { butler: { auto_run: true }, colour: 'red' } });
  const told: string[] = [];
  t.after(w.services.bus.subscribe(['wi/default/p'], null, event => { if ('kind' in event) told.push(event.kind); }));
  const said = async () => { const { status, reason } = await card('wi_ready'); return [status, reason]; };
  const changed = async (act: () => unknown) => { told.length = 0; await act(); return told.includes('queue.changed'); };
  const broken = (await said())[1];
  assert.match(broken, /^项目设置不合法：.*colour/);
  assert.equal((await said())[0], 'ready');
  settle(w.dir, {});
  let release = () => {};
  const asked = new Promise<void>(resolve => { hub.state.queue = async () => { hub.state.queue = undefined; resolve(); await new Promise<void>(go => { release = go; }); }; });
  assert.ok(await changed(async () => {
    const done = c.reconcile();
    await asked;
    assert.deepEqual(await said(), ['ready', '正在读就绪队列']);
    told.length = 0;
    release();
    await done;
  }));
  assert.deepEqual(await said(), ['ready', '等 p#7 做完：都改 core']);
  settle(w.dir, { butler: { auto_run: true }, colour: 'red' });
  assert.ok(await changed(() => c.reconcile()));
  assert.deepEqual(await said(), ['ready', broken]);
  assert.equal(await changed(() => c.reconcile()), false);
  settle(w.dir, {});
  assert.ok(await changed(() => c.reconcile()));
  assert.deepEqual(await said(), ['ready', '等 p#7 做完：都改 core']);
  await w.file.update({ workspace: ws }, { disabled: true }, w.file.read({ workspace: ws }));
  w.services.disabled = () => true;
  assert.ok(await changed(() => c.reconcile()));
  assert.deepEqual(await said(), ['ready', unmappedWords]);
});

const laneWords = '这台主机没有这张票的工作流，先装上它，或在会话里给票换一个工作流';
const unmappedWords = '这台主机上没有这个项目的工作空间，或它已停用；到「设置 › 工作空间」处理后才能开跑';

test('what refuses a submit on the host has its words for the page: each one met for real, pf\'s text unchanged', T, async t => {
  const hub = await ticketHub(t, ['wi_say']);
  const { w, c, ws } = await ticketWorld(t, hub);
  const refused = async (want: RegExp, words: string, act: () => unknown = () => c.submit('wi_say')) => {
    const error = await (async () => act())().then(() => assert.fail('not refused'), caught => caught);
    assert.match(error.message, want);
    assert.equal(refusalWords(error), words);
  };
  w.services.slots.pause();
  await refused(/^DAEMON-409: Host is paused$/, '主机已暂停，到「管理主机」恢复后才能开跑');
  w.services.slots.resume();
  await refused(/^DAEMON-409: this Cell is draining/, '主机正在换 AIHub 地址，换好后才能开跑',
    () => { throw drainRefusal({ pendingServer: 'http://127.0.0.1:7' } as HubCore); });
  w.services.disabled = () => true;
  await refused(/^DAEMON-409: Workspace is disabled$/, unmappedWords);
  w.services.disabled = () => false;
  Object.assign(hub.tickets.wi_say, { bundle_name: 'gone' });
  await refused(/^DAEMON-414: WFC-123 .*re-bind/, laneWords);
  Object.assign(hub.tickets.wi_say, { lane_pin: { source: 'factory', name: 'gone', version: 1, hash: 'a'.repeat(64) } });
  await refused(/^DAEMON-414: /, laneWords);
  hub.tickets.wi_say.lane_pin = undefined;
  hub.tickets.wi_say.status = 'parked';
  await refused(/^DAEMON-409: wi_say is parked, not ready$/, '这张票停着等人，先答复它');
  hub.tickets.wi_say.status = 'running';
  await refused(/^DAEMON-409: wi_say is running, not ready$/, '这张票已经在跑，不用再开');
  Object.assign(hub.tickets.wi_say, { project: 'q', status: 'ready' });
  await refused(/^DAEMON-412: /, unmappedWords);
  await w.file.update({ workspace: ws }, null, w.file.read({ workspace: ws }));
  assert.equal((await w.call('POST', '/config/reload', user())).status, 200);
  await refused(/^DAEMON-409: execution is disabled on this Cell/, '这台主机现在不接新票，先到「设置 › 工作空间」给它添加工作空间', () => c.admission());
  assert.deepEqual(hub.claims, []);
});

test('a workspace disabled while a ticket is in line keeps its place, and it starts once enabled again', T, async t => {
  const hub = await ticketHub(t, ['wi_line']);
  const { w, c, ws, opened } = await ticketWorld(t, hub);
  const { slots } = w.services, max = slots.max('job');
  const disable = async (disabled: boolean) => {
    await w.file.update({ workspace: ws }, { disabled }, w.file.read({ workspace: ws }));
    w.services.disabled = () => disabled;
    await c.reconcile();
  };
  slots.setMax('job', 0);
  await c.submit('wi_line');
  await disable(true);
  slots.setMax('job', max);
  await t.waitFor(() => assert.equal(c.starts.reason('wi_line'), unmappedWords), { timeout: 20_000 });
  assert.deepEqual([c.starts.failure('wi_line'), c.starts.submission('wi_line')?.slug, hub.claims], [undefined, 'p#1', []]);
  await disable(false);
  await opened('wi_line');
});

test('a submission behind a predecessor names it and starts once unblocked; a host paused meanwhile starts nothing', T, async t => {
  const hub = await ticketHub(t, ['wi_next']);
  const first = await world(true, hub.url);
  remotes(first.dir, hub.tickets);
  first.services.slots.setMax('job', 0);
  await (first.services.hub('default') as Connection).submit('wi_next');
  hub.blocked.add('wi_next');
  await first.engine.shutdown('test');
  const { w, card, refresh, opened } = await ticketWorld(t, hub, { kept: first.dir });
  assert.equal((await card('wi_next')).reason, '等 p#9 完成');
  hub.blocked.clear();
  w.services.slots.pause();
  await refresh();
  assert.equal((await card('wi_next')).reason, '主机已暂停，到「管理主机」恢复后才能开跑');
  assert.deepEqual(hub.claims, []);
  w.services.slots.resume();
  await refresh();
  await opened('wi_next');
});

test('stored settings that still hold butler.project refuse the project by that key; nothing starts until it is gone', T, async t => {
  const hub = await ticketHub(t, ['wi_old']);
  const { w, c, opened } = await ticketWorld(t, hub, { settings: { butler: { auto_run: true, project: { models: ['pi:local/small'] } } } });
  await assert.rejects(c.submit('wi_old'), /项目设置不合法：Invalid project settings: settings\.butler\.project \(allowed: auto_run, file, ticket\)/);
  await c.reconcile();
  assert.deepEqual([c.projects.rows.size, hub.claims], [0, []]);
  settle(w.dir, { butler: { auto_run: true } });
  await c.reconcile();
  await opened('wi_old');
});

test('a project whose settings cannot be used is listed with the reason, and a page write that repairs them starts its ticket at once', T, async t => {
  const hub = await ticketHub(t, ['wi_old']);
  const { w, c, opened } = await ticketWorld(t, hub, { settings: '{' });
  const file = settle(w.dir, '{');
  const served = await serveRoute(t, signedIn({ ...butlerPages(w.services, w.dir, workflow({ factory: WORKFLOWS, custom: join(w.dir, 'custom') }).handbook), ...projectSettingsPages(w.services, join(w.dir, 'conf', 'config.toml')) }));
  const row = async () => (await served.raw('/api/butler')).body.rows;
  const base = { cell: 'default', project: 'p', cwd: join(w.dir, 'ws'), ended: [], pending: [] };
  const [{ unread, ...rest }] = await row();
  assert.deepEqual([rest, Object.keys(unread)], [base, ['reason']]);
  assert.ok(unread.reason.startsWith('项目设置读不出来：') && unread.reason.includes(file), unread.reason);
  settle(w.dir, { butler: { auto_run: true, project: { models: ['pi:local/small'] } }, memory_policy: { record: ['bug'] } });
  await c.reconcile();
  assert.deepEqual(await row(), [{ ...base, unread: { file, unknown: ['butler.project'],
    reason: `项目设置不合法：Invalid project settings: settings.butler.project (allowed: auto_run, file, ticket)（${file}）` } }]);
  assert.deepEqual([c.projects.rows.size, hub.claims], [0, []]);
  const repaired = { butler: { auto_run: true }, memory_policy: { record: ['bug'] } };
  const { settings_rev: expected_rev } = (await served.raw('/api/projects/default/p/settings')).body;
  const saved = await served.raw('/api/projects/default/p/settings', { method: 'PUT', headers: { origin: 'https://station.test' }, body: { settings: repaired, expected_rev } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  await opened('wi_old');
  assert.deepEqual(await row(), [base]);
  settle(w.dir, { butler: { auto_run: 'yes' } });
  await c.reconcile();
  assert.ok(c.projects.rows.get('p'), 'its running ticket keeps the driver');
  assert.equal((await row())[0].unread.invalid, 'butler.auto_run');
  settle(w.dir, repaired);
  await c.reconcile();
  assert.deepEqual((await row()).map((item: { unread?: unknown }) => item.unread), [undefined]);
});

test('returned-to-draft ticket shows one taking card again after resubmission', T, async t => {
  const item: Record<string, any> = { id: 'wi_ticket', slug: 'p#1', seq: 1, project: 'p', project_id: 'p', goal: 'g', content: '', status: 'ready',
    priority: 'normal', milestone: null, labels: null, attrs: null, reporter: '', assignee: null, waiting_on: null,
    bundle_name: 'integrate', source: 'ai', created_at: '2026-12-23T00:00:00Z', updated_at: '2026-12-23T00:00:00Z', closed_at: null };
  const hub = await recordingHub(t, ({ uri, body }) => {
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    if (uri.includes('/ready-queue')) return json({ view: 'items', items: item.status === 'ready' ? [item] : [] });
    if (uri.endsWith('/session-claim') || uri.endsWith('/claim')) {
      const req = body.length ? JSON.parse(body.toString()) : {};
      item.status = 'running';
      return json({ claim: { repos: [] }, work_item: { ...item, lane_pin: req.lane_pin } });
    }
    if (/\/work-items\/wi_/.test(uri)) return json(item);
    if (uri.includes('/work-items')) return json({ items: [], total: 0, next_cursor: '' });
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active', settings: {}, settings_rev: 1 });
    return json({ items: [], total: 0, next_cursor: '', machines: [] });
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const c = w.services.hub('default') as Connection;
  const { ws, items } = await cardItems(t, w);
  const cards = async () => (await items.raw('/api/polyforge/cards')).body.cards;
  await c.guard.open('wi_ticket', { project: 'p', slug: 'p#1',
    header: { lane: 'integrate', steps: [{ id: 'work', run: 'session' }] } }, {});
  await c.guard.apply('wi_ticket', { kind: 'decision', action: 'park', why: 'replan: changed', target: 'work' }, c.guard.get('wi_ticket'));
  assert.equal((await c.submit('wi_ticket')).accepted, true);
  assert.deepEqual(await cards(), [{ key: 'wi:default:wi_ticket', wi: 'wi_ticket', profile: 'default', workspace: ws, project: 'p', slug: 'p#1',
    status: 'queued', group: 'queue', waiting: 'taking' }]);
  await mkdir(join(c.root, '.claims'), { recursive: true });
  await writeFile(join(c.root, '.claims', 'wi_ticket'), JSON.stringify({ session: 'sess_ticket' }));
  await c.guard.reclaim('wi_ticket', async () => ({}));
  assert.deepEqual(await cards(), [{ key: 'wi:default:wi_ticket', wi: 'wi_ticket', profile: 'default', workspace: ws, project: 'p', slug: 'p#1',
    status: 'butler_starting', group: 'running', step: 'work' }]);
});

test('cards carry the question, answer and engine park states from real guard and mailbox state', T, async t => {
  const hub = await recordingHub(t, ({ uri }) => {
    const json = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active', settings: {}, settings_rev: 1 });
    if (uri.includes('/work-items')) return json({ items: [], total: 0, next_cursor: '' });
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  w.services.available = async () => true;
  const c = w.services.hub('default') as Connection;
  const header = { lane: 'demo', steps: [{ id: 'build', run: 'session' }] };
  for (const [wi, slug] of [['wi_ask', 'p#10'], ['wi_err', 'p#11']] as const) {
    const run = await c.guard.open(wi, { project: 'p', slug, header }, {});
    await c.guard.apply(wi, { kind: 'step.started', step: 'build', session: `sess_${wi}` }, run);
    await c.guard.apply(wi, { kind: 'step.ended', session: `sess_${wi}`, cause: wi === 'wi_err' ? 'exit_other' : 'done' }, c.guard.get(wi));
    await c.guard.apply(wi, { kind: 'decision', action: 'park', why: wi === 'wi_err' ? '步骤异常退出' : 'question: 需要确认' }, c.guard.get(wi));
  }
  await mkdir(join(c.root, '.claims'), { recursive: true });
  for (const wi of ['wi_ask', 'wi_err']) await writeFile(join(c.root, '.claims', wi), JSON.stringify({ session: `sess_${wi}` }));
  const scope = { hub: 'default', project: 'p' };
  const box = w.services.mailbox.for({ kind: 'butler' }, scope);
  await box.send('butler:default/p', 'owner', { text: '要问什么', ref: { wi: 'wi_ask', step: 'build' } });
  const { items } = await cardItems(t, w);
  const card = async (wi: string) => (await items.raw('/api/polyforge/cards')).body.cards.find((entry: any) => entry.wi === wi);
  const ask = await card('wi_ask'), err = await card('wi_err');
  assert.deepEqual([ask.status, ask.group, err.status, err.reason], ['awaiting_answer', 'waiting', 'parked', 'engine: 步骤异常退出']);
  const owner = w.services.mailbox.for({ kind: 'user' }, scope);
  const [question] = await owner.inbox('owner', { unread: true });
  await owner.ack('owner', question.id, '确认');
  await c.tools.resume('wi_ask');
  const resumed = await card('wi_ask');
  assert.deepEqual([resumed.status, resumed.group], ['butler_starting', 'running']);
});

test('cards keep 收尾中 with push and close failure reasons until the ticket closes', T, async t => {
  const hub = await recordingHub(t, ({ uri, method }) => {
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active', settings: {}, settings_rev: 1 });
    if (uri.includes('/run-summary')) return json({ schema: 'run-summary.v1', written_at: '2026-12-23T00:00:00Z' });
    if (uri.includes('/notes')) return json({ notes: [], tickets: [] });
    if (/\/work-items\/wi_/.test(uri) && method === 'GET') return json({ id: uri.split('/').pop(), slug: 'p#12', project: 'p' });
    if (uri.includes('/work-items')) return json({ items: [], total: 0, next_cursor: '' });
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const c = w.services.hub('default') as Connection;
  const header = { lane: 'demo', steps: [{ id: 'build', run: 'session' }] };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=f@example.invalid', ...args], { cwd, stdio: 'pipe' });
  await mkdir(join(c.root, '.claims'), { recursive: true });
  await mkdir(join(c.root, '..', 'git'), { recursive: true });
  for (const wi of ['wi_push', 'wi_close']) {
    const capsule = join(c.root, wi), gitDir = join(c.root, '..', 'git', `${wi}.git`);
    await mkdir(capsule, { recursive: true });
    git(c.root, 'init', '-q', '-b', 'main', `--separate-git-dir=${gitDir}`, capsule);
    await writeFile(join(capsule, 'note.txt'), wi);
    git(capsule, 'add', 'note.txt'); git(capsule, 'commit', '-qm', 'init');
    await writeFile(join(c.root, '.claims', wi), JSON.stringify({ session: `sess_${wi}` }));
  }
  git(w.remoteBase, 'init', '-q', '--bare', '-b', 'main', join(w.remoteBase, 'wi_close.git'));
  for (const wi of ['wi_push', 'wi_close']) {
    const run = await c.guard.open(wi, { project: 'p', slug: 'p#12', header }, {});
    await c.guard.apply(wi, { kind: 'step.started', step: 'build', session: `sess_${wi}` }, run);
    await c.guard.apply(wi, { kind: 'step.ended', session: `sess_${wi}`, cause: 'done' }, c.guard.get(wi));
    await c.guard.apply(wi, { kind: 'decision', action: 'done', why: '完成' }, c.guard.get(wi)).catch(() => undefined);
  }
  const { ws, items } = await cardItems(t, w);
  const cards = (await items.raw('/api/polyforge/cards')).body.cards;
  const push = cards.find((entry: any) => entry.wi === 'wi_push');
  const close = cards.find((entry: any) => entry.wi === 'wi_close');
  assert.deepEqual([push.status, push.group, close.status, close.group], ['wrapping', 'running', 'wrapping', 'running']);
  assert.match(push.reason, /^推送失败：/);
  assert.match(close.reason, /^关票失败：/);
});

test('a successful push clears an earlier push failure reason on a completed run', T, async t => {
  const hub = await recordingHub(t, ({ uri, method }) => {
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active', settings: {}, settings_rev: 1 });
    if (uri.includes('/notes')) return json({ notes: [], tickets: [] });
    if (uri.includes('/run-summary')) return json({ id: 's1', work_item_id: 'wi_clear', capsule_id: 'c1', outcome: 'done', written_at: '2026-12-23T00:00:00Z', created: true });
    if (/\/work-items\/wi_/.test(uri) && method === 'GET') return json({ id: 'wi_clear', slug: 'p#20', project: 'p' });
    if (uri.includes('/work-items')) return json({ items: [], total: 0, next_cursor: '' });
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const c = w.services.hub('default') as Connection;
  const header = { lane: 'demo', steps: [{ id: 'build', run: 'session' }] };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=f@example.invalid', ...args], { cwd, stdio: 'pipe' });
  await mkdir(join(c.root, '.claims'), { recursive: true });
  await mkdir(join(c.root, '..', 'git'), { recursive: true });
  const capsule = join(c.root, 'wi_clear'), gitDir = join(c.root, '..', 'git', 'wi_clear.git');
  await mkdir(capsule, { recursive: true });
  await writeFile(join(capsule, 'capsule.json'), JSON.stringify({ capsule_id: 'c1', created_at: '2026-12-23T00:00:00Z' }));
  await writeFile(join(capsule, 'note.txt'), 'x');
  git(c.root, 'init', '-q', '-b', 'main', `--separate-git-dir=${gitDir}`, capsule);
  git(capsule, 'add', '.'); git(capsule, 'commit', '-qm', 'init');
  await writeFile(join(c.root, '.claims', 'wi_clear'), JSON.stringify({ session: 'sess_clear' }));
  const run = await c.guard.open('wi_clear', { project: 'p', slug: 'p#20', header,
    lane_pin: { source: 'workspace', name: 'demo', version: 0, hash: 'a'.repeat(64) } } as never, {});
  await c.guard.apply('wi_clear', { kind: 'step.started', step: 'build', session: 'sess_clear' }, run);
  const failedPush = (await c.cardFacts()).runs.find(entry => entry.wi === 'wi_clear');
  assert.match(failedPush?.finishReason ?? '', /^推送失败：/);
  git(w.remoteBase, 'init', '-q', '--bare', '-b', 'main', join(w.remoteBase, 'wi_clear.git'));
  await c.guard.apply('wi_clear', { kind: 'step.ended', session: 'sess_clear', cause: 'done' }, c.guard.get('wi_clear'));
  assert.equal((await c.cardFacts()).runs.find(entry => entry.wi === 'wi_clear')?.finishReason, undefined);
  await c.guard.apply('wi_clear', { kind: 'decision', action: 'done', why: '完成' }, c.guard.get('wi_clear'));
  await writeFile(join(c.root, '.claims', 'wi_clear'), JSON.stringify({ session: 'sess_clear' }));
  const home = join(w.dir, 'home'), ws = join(w.dir, 'ws');
  const pf = assembleCalls({ engine: () => w.engine.router, configPath: join(w.dir, 'conf', 'config.toml'),
    env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), PATH: process.env.PATH ?? '/usr/bin:/bin' } });
  const { scope } = stubScope([{ workspace: ws, profile: 'default', project: 'p' }]);
  const items = await serveItems(t, pf, ws, scope, { jobsShareMs: 0, localCards: profile => w.services.hubs.get(profile)?.cardFacts?.() ?? emptyLocalCardFacts() });
  const card = (await items.raw('/api/polyforge/cards')).body.cards.find((entry: any) => entry.wi === 'wi_clear');
  assert.equal(card.status, 'wrapping');
  assert.equal(card.reason, undefined);
});

test('a run closes only complete: refused with the fixed lines, let through by an owner reply, or closed unchecked by the owner wrap', T, async t => {
  const attrs: Record<string, unknown> = {};
  const hub = await recordingHub(t, ({ uri, method }) => {
    const json = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
    if (/^\/api\/v1\/projects\/p$/.test(uri)) return json({ id: 'p', name: 'p', status: 'active', settings: {}, settings_rev: 1 });
    if (/\/work-items\/wi_/.test(uri) && method === 'GET') return json({ id: uri.split('/').pop(), slug: 'p#1', project: 'p', attrs });
    if (uri.includes('/work-items')) return json({ items: [], total: 0, next_cursor: '' });
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const c = w.services.hub('default') as Connection;
  const header = { lane: 'demo', done: [{ file: 'artifacts/report.md' }], steps: [{ id: 'build', run: 'session', owes: [{ file: 'artifacts/report.md' }] }] };
  for (const wi of ['wi_check', 'wi_owner']) await c.guard.open(wi, { project: 'p', repos: [], header }, {});
  const done = (more = {}) => w.call('POST', '/run/decide', user(), JSON.stringify({ wi: 'wi_check', action: 'done', why: '完成', expect: { step: '', round: 0 }, ...more }));
  const refused = await done();
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json(), { code: 'DAEMON-409',
    detail: '完成检查没过，缺 2 项\n- 缺 file:artifacts/report.md：没有这个文件\n- 缺 wrap_report：还没登记收尾，先执行 pf run wrap' });
  attrs.wrap_report = { summary: 'ok' };
  const scope = { hub: 'default', project: 'p' };
  const ask = await w.services.mailbox.for({ kind: 'butler' }, scope).send(butlerAddress(scope), 'owner', { text: '缺报告，放行吗？', ref: { wi: 'wi_check' } });
  assert.equal((await done({ perOwner: ask.id })).status, 400);
  assert.equal((await w.call('POST', '/msg/ack', user(), JSON.stringify({ project: 'p', id: ask.id, reply: '放行' }))).status, 200);
  assert.equal((await done({ perOwner: `reply:${ask.id}` })).status, 200);
  const last = (wi: string) => c.guard.ledger(wi).at(-1)!.change;
  assert.deepEqual(last('wi_check'), { kind: 'decision', action: 'done', why: '完成（所有者放行：file:artifacts/report.md）', perOwner: `reply:${ask.id}` });
  delete attrs.wrap_report;
  const human = w.services.mailbox.local({ kind: 'user' }), box = butlerAddress(scope);
  const waiting = await human.send({ to: box, text: '还在吗？', ref: { wi: 'wi_owner' } });
  assert.deepEqual([waiting.to, waiting.state], [box, 'pending'], 'its butler is not up');
  const open = () => w.services.mailbox.questions(scope, 'wi_owner');
  await w.services.mailbox.for({ kind: 'butler' }, scope).send(box, 'owner', { text: '接着做吗？', ref: { wi: 'wi_owner' } });
  assert.equal((await open()).length, 1);
  await mkdir(join(c.root, 'wi_owner', 'artifacts'), { recursive: true });
  await writeFile(join(c.root, 'wi_owner', 'artifacts', 'wrap.md'), 'closed by hand');
  const wrapped = await w.call('POST', '/jobs/wi_owner/wrap', user(), '{}');
  assert.deepEqual([wrapped.status, wrapped.json()], [200, { work_item_id: 'wi_owner', outcome: 'sealed', status: 'done' }]);
  assert.deepEqual(last('wi_owner'), { kind: 'decision', action: 'done', why: 'owner wrap，未检查' });
  await eventually(async () => assert.deepEqual([(await human.status(waiting.id)).reason, await open()], ['ticket-ended', []]));
  assert.ok((await human.inbox()).some(message => message.id === `failure:${waiting.id}`));
});

test('status aggregates auto_run across hubs without leaking it to another profile', T, async t => {
  const [defaultHub, alphaHub] = [await recordingHub(t, () => ({ status: 200, body: '{}' })), await recordingHub(t, () => ({ status: 200, body: '{}' }))];
  const w = await world(true, defaultHub.url, alphaHub.url);
  t.after(() => dispose(w));
  settle(w.dir, { butler: { auto_run: true } }, 'alpha', 'q');
  const auto = async (profile = '') => (await w.call('GET', '/status', user(profile))).json().auto;
  assert.equal(await auto(), false);
  const workspace = join(w.dir, 'ws');
  const ws = w.file.read({ workspace });
  await w.file.update({ workspace }, { project: { ...ws.value!.project, q: { hub: 'alpha' } } }, ws);
  assert.equal((await w.call('POST', '/config/reload', user('alpha'))).status, 200);
  assert.equal(await auto('default'), false);
  assert.equal(await auto('alpha'), true);
  assert.equal(await auto(), true);
});

test('host pause and resume are user-only, host-wide, and leave the work-item pause route unchanged', T, async () => {
  const w = await world();
  try {
    for (const action of ['pause', 'resume']) {
      const path = `/ops/${action}`;
      for (const id of [agent('step', 'default'), agent('task', 'alpha')]) {
        assert.equal((await w.call('POST', path, id)).status, 403);
      }
      assert.equal((await w.call('POST', path, user('alpha'))).status, 400);
      assert.equal((await w.call('POST', path, user(), '{}')).status, 400);
    }
    assert.deepEqual((await w.call('POST', '/ops/pause', user())).json(), { paused: true, running: 0, idle: true, busyCells: [] });
    for (const profile of ['default', 'alpha']) {
      const barred = await w.call('POST', '/jobs/wi_1/claim', user(profile));
      assert.equal(barred.status, 409, barred.text);
      assert.match(barred.json().detail, /Host is paused/);
    }
    assert.equal((await w.call('POST', '/jobs/wi_1/pause', user())).status, 404);
    assert.deepEqual((await w.call('POST', '/ops/resume', user())).json(), { paused: false });
  } finally {
    await dispose(w);
  }
});

test('host and per-hub ceilings reload from their own sections without an ops write route', T, async t => {
  const w = await world();
  t.after(() => dispose(w));
  const max = async (profile = '') => (await w.call('GET', '/status', user(profile))).json().queue.max_concurrent;
  await w.file.update('host', { max_jobs: 3 }, w.file.read('host'));
  assert.equal((await w.call('POST', '/config/reload', user())).status, 200);
  assert.equal(await max(), 3);
  const alpha = { hub: 'alpha' };
  await w.file.update(alpha, { max_jobs: 2 }, w.file.read(alpha));
  assert.equal((await w.call('POST', '/config/reload', user('alpha'))).status, 200);
  assert.equal(await max('alpha'), 2);
  assert.equal(await max('default'), 3);
  for (const id of [user(), user('alpha'), user('default'), user('ghost'), agent('step', 'default'), agent('task', 'alpha')]) {
    for (const body of ['{}', '{"auto":true}', '{"auto":false,"max":2}', '{"max":1}', 'not json']) {
      const r = await w.call('POST', '/ops/config', id, body);
      assert.equal(r.status, id.kind === 'user' ? 404 : 403, r.text);
      if (id.kind !== 'user') assert.match(r.json().detail, /only a human session may/);
      if (id.kind === 'user' && id.profile === 'ghost') assert.equal(r.json().code, 'DAEMON-404');
    }
  }
  assert.equal(await max(), 3);
  assert.equal(await max('alpha'), 2);
  assert.equal((await w.call('GET', '/status', user())).json().auto, false);
});

test('mapping reload lists the new project before any submission and keeps existing drivers', T, async t => {
  const hub = await recordingHub(t, () => ({ status: 200, body: '{}' }));
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const { projects } = w.services.hub('default');
  const original = projects.rows.get('p');
  assert.ok(original);
  const reload = async (names: string[]) => {
    const workspace = join(w.dir, 'ws');
    const project = Object.fromEntries(names.map(name => [name, { hub: 'default' }]));
    await w.file.update({ workspace }, { project }, w.file.read({ workspace }));
    const r = await w.call('POST', '/config/reload', user());
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([...projects.rows.values()].map(row => row.pair.project).sort(), names);
    assert.equal(projects.rows.get('p'), original);
  };
  await reload(['p', 'q']);
  const added = projects.rows.get('q');
  await reload(['p', 'q']);
  assert.equal(projects.rows.get('q'), added);
  await reload(['p']);
});

test('a project taken out of its workspace and put back keeps its settings', T, async t => {
  const hub = await recordingHub(t, () => ({ status: 200, body: '{}' }));
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const c = w.services.hub('default') as Connection;
  const settings = { butler: { auto_run: true }, default_workflow: 'mine' };
  settle(w.dir, settings);
  const bind = async (path: string, project: Record<string, { hub: string }>) => {
    await w.file.update({ workspace: path }, { name: 'ws', project }, w.file.read({ workspace: path }));
    assert.equal((await w.call('POST', '/config/reload', user())).status, 200);
  };
  const [ws, other] = [join(w.dir, 'ws'), join(w.dir, 'other')];
  await mkdir(other);
  await bind(ws, {});
  await assert.rejects(c.settings('p'), { code: 'DAEMON-412' });
  for (const path of [ws, other]) {
    await bind(path, { p: { hub: 'default' } });
    assert.deepEqual([await c.settings('p'), c.projects.rows.get('p')?.autoStart], [settings, true]);
    await bind(path, {});
  }
});

test('POST /config/reload: no profile or "default" reloads the default Cell, another profile is the Host\'s to apply', T, async () => {
  const w = await world();
  try {
    const none = await w.call('POST', '/config/reload', user());
    assert.equal(none.status, 200, none.text);
    const def = await w.call('POST', '/config/reload', user('default'));
    assert.equal(def.status, 200, def.text);
    assert.deepEqual(def.json(), none.json(), 'no profile is the default Cell');
    assert.ok(Array.isArray(none.json().outcomes));
    const alpha = await w.call('POST', '/config/reload', user('alpha'));
    assert.equal(alpha.status, 200, alpha.text);
    assert.ok(Array.isArray(alpha.json().outcomes));
    const ghost = await w.call('POST', '/config/reload', user('ghost'));
    assert.equal(ghost.status, 404, ghost.text);
    assert.equal(ghost.json().code, 'DAEMON-404');
    for (const id of [agent('step', 'default'), agent('task', 'default')]) {
      const r = await w.call('POST', '/config/reload', id);
      assert.equal(r.status, 403, r.text);
      assert.match(r.json().detail, /this route serves a human session only/);
    }
  } finally {
    await dispose(w);
  }
});

test('another method on status or reload is ServeMux\'s 405 with Allow; an unknown profile is still DAEMON-404 first', T, async () => {
  const w = await world();
  try {
    for (const [method, path, allow] of [['POST', '/status', 'GET, HEAD'], ['GET', '/config/reload', 'POST'], ['PUT', '/config/reload', 'POST']]) {
      for (const profile of ['', 'alpha']) {
        const r = await w.call(method!, path!, user(profile));
        assert.equal(r.status, 405, `${method} ${path} @${profile}: ${r.text}`);
        assert.equal(r.text, 'Method Not Allowed\n');
        assert.equal(r.headers['allow'], allow);
      }
    }
    const ghost = await w.call('POST', '/status', user('ghost'));
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json().code, 'DAEMON-404');
    for (const [method, path] of CUT_ROWS) {
      const r = await w.call(method, path, user());
      assert.equal(r.status, 404, `${method} ${path}: ${r.text}`);
      assert.equal(r.text, '404 page not found\n');
    }
  } finally {
    await dispose(w);
  }
});

test('manual pull and schedules are absent for users and agents; project automation stays off', T, async () => {
  const w = await world();
  try {
    assert.equal((await w.call('GET', '/status', user())).json().auto, false, 'no pull yet');
    for (const id of [user(), agent('step', 'default'), agent('task', 'default')]) {
      for (const body of ['', '{"project":"no-such"}']) {
        const a = await w.call('POST', '/ops/pull', id, body);
        assert.equal(a.status, id.kind === 'user' ? 404 : 403, a.text);
      }
    }
    const status = (await w.call('GET', '/status', user())).json();
    assert.equal(status.auto, false);
    assert.equal(status.queue.pending, 0);
    assert.deepEqual(status.jobs, []);
    for (const path of ['/ops/schedules', '/ops/schedules/run']) {
      const gone = await w.call(path === '/ops/schedules' ? 'GET' : 'POST', path, user());
      assert.equal(gone.status, 404, `${path}: ${gone.text}`);
    }
  } finally {
    await dispose(w);
  }
});

test('a step token cannot call /agent/start, and it starts steps only', T, async t => {
  const w = await world();
  t.after(() => dispose(w));
  const denied = await w.call('POST', '/agent/start', agent('step', 'default'), '{}');
  assert.equal(denied.status, 403);
  assert.match(denied.json().detail, /step agent must never drive the daemon/);
  const c = w.services.hub('default');
  await c.guard.open('wi_a', { project: 'p', repos: [], header: { lane: 'demo', steps: [{ id: 'work', run: 'session' }] } } as never, {});
  for (const id of [user(), butler('p', 'wi_a')]) {
    const other = await w.call('POST', '/agent/start', id, JSON.stringify({ role: 'butler', wi: 'wi_a' }));
    assert.equal(other.status, 400);
    assert.match(other.json().detail, /Expected --role step/);
  }
});

test('a ticket butler files only its project’s draft with the butler source', T, async t => {
  const hub = await recordingHub(t, ({ method, uri }) => {
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    if (/\/ready-queue\?/.test(uri)) return json({ view: 'items', items: [] });
    const project = /^\/api\/v1\/projects\/([^/]+)$/.exec(uri)?.[1];
    if (project) return json({ id: project, name: project, status: 'active', settings: {}, settings_rev: 1 });
    if (method === 'POST' && uri === '/api/v1/work-items') return json({ id: 'wi_new', project: 'p', status: 'draft' }, 201);
    return json({});
  });
  const w = await world(true, hub.url);
  t.after(() => dispose(w));
  const ticketButler = butler('p', 'wi_ticket');
  const create = (id: Identity, body: Record<string, unknown>) => w.call('POST', '/aihub/api/v1/work-items', id, JSON.stringify(body));
  const draft = { project: 'p', goal: '清理台账', source: 'butler', attrs: { followup_cleanup: 'yes' }, claims_followups: ['fu_1'] };
  const made = await create(ticketButler, draft);
  assert.equal(made.status, 201, made.text);
  assert.equal((await create(ticketButler, { ...draft, status: 'ready', bundle_name: 'integrate' })).status, 403);
  assert.equal((await create(ticketButler, { ...draft, project: 'q' })).status, 403);
  assert.equal((await create(ticketButler, { ...draft, source: 'ai' })).status, 403);
  for (const body of [{ ...draft, source: 'butler' }, { ...draft, status: 'ready' }]) {
    assert.equal((await create(user(), body)).status, 403);
  }
  const posted = hub.seen.filter(r => r.method === 'POST' && r.uri === '/api/v1/work-items').map(r => JSON.parse(r.body.toString()));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].source, 'butler');
  assert.equal(posted[0].status, undefined);
  assert.deepEqual(posted[0].attrs, draft.attrs);
  assert.deepEqual(posted[0].claims_followups, draft.claims_followups);
});
