// routes (polyforge#286 dev.30 ROUTES): the assembled station's route set — the modules' tables (STATION_ROUTES) are
// what its Router serves, and they are dev.29's rows but the three Cell copies merged into their Host rows — and those
// three Host routes that also answer for one Cell — GET /status, POST /ops/config, POST /config/reload — pinned on a
// real in-process engine (createEngine + start, a hermetic environment, an AIHub address nothing listens on): the Host
// face without a profile, the named Cell's own answer with one, DAEMON-404 for an unknown profile, an agent's view,
// ServeMux's 405 for another method, and 404 for every row dev.29 cut. Run it in a network namespace
// (tools/netns-run.sh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, type EngineHost } from '../../src/engine/host.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { headless } from '../../src/headless.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { releaseEvents } from '../../src/engine/watch.ts';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import type { Identity } from '@polyforge/contract/host';

const T = { timeout: 60_000 };
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));

const user = (profile = ''): Identity => ({ kind: 'user', profile });
const agent = (kind: 'step' | 'task', cell: string): Identity => ({ kind, claims: { cell, wi: 'wi_1', step: kind === 'task' ? 'tsk_1' : 'build', round: 1, spawnN: 1, kind } });

/**
 * dev.29's table (the dev.28 Go mux as conformance/tables/uds-routes.json froze it — deleted in dev.30 — less its 17
 * cut rows and the Host's "/" forward): 8 Host rows, 25 Cell rows, in that table's order.
 */
const DEV29_ROWS = [
  'host GET /profiles',
  'host GET /status',
  'host POST /ops/config',
  'host POST /ops/drain',
  'host  /aihub/{path...}',
  'host POST /profiles',
  'host POST /profiles/{profile}/verify-key',
  'host POST /profiles/{profile}/prepare-server',
  'host POST /config/reload',
  'cell POST /jobs/{wi}/answer',
  'cell POST /jobs/{wi}/claim',
  'cell POST /jobs/{wi}/adopt',
  'cell POST /jobs/{wi}/resume-paused',
  'cell POST /jobs/{wi}/pause',
  'cell POST /jobs/{wi}/wrap',
  'cell GET /status',
  'cell POST /ops/config',
  'cell POST /config/reload',
  'cell POST /config/check',
  'cell GET /jobs/{wi}/watch',
  'cell GET /jobs/{wi}/overrides',
  'cell POST /jobs/{wi}/overrides',
  'cell GET /jobs/{wi}/params',
  'cell GET /jobs/{wi}/artifact',
  'cell GET /jobs/{wi}/transcript',
  'cell POST /step/call',
  'cell GET /task/list',
  'cell GET /task/show/{id}',
  'cell POST /task/cancel/{id}',
  'cell GET /task/memories/search',
  'cell GET /task/memories/{id}',
  'cell POST /analysis/enqueue',
  'cell POST /analysis/redo',
  'cell POST /task/analysis-write',
];

/** The rows added since that table: one auto-pull wave now (POST /ops/pull), this host's environments (`pf ops envs`), the lane analysis, the session claims (`pf submit --session`) and an analysis task's work item list (`pf task queue`). */
const ADDED_ROWS = [
  'host GET /events', 'cell POST /msg/send', 'cell GET /msg/inbox', 'cell POST /msg/ack', 'cell POST /jobs/{wi}/cancel',
  ...['start', 'step', 'show', 'evidence', 'check', 'decide', 'sync', 'publish', 'merge', 'stop', 'wrap', 'landings', 'known-red', 'release-object'].map(name => `cell POST /run/${name}`),
  ...['plan', 'run', 'handoff'].map(name => `cell POST /step/${name}`),
  'host POST /ops/pause',
  'host POST /ops/resume',
  'cell POST /ops/pull',
  'cell GET /ops/envs',
  'cell GET /ops/envs/show',
  'cell POST /ops/envs/set',
  'cell POST /ops/envs/credential',
  'cell POST /ops/envs/deploy',
  'cell POST /lane-analysis',
  'cell GET /lane-analysis',
  'cell GET /lane-analysis/{id}',
  'cell POST /jobs/{wi}/session-claim',
  'cell POST /jobs/{wi}/session-note',
  'cell GET /jobs/{wi}/session-notes',
  'cell GET /task/work-items',
];

/** The Cell copies dev.30 merged into their Host rows: only the Host's forward reached them. */
const MERGED_ROWS = ['cell GET /status', 'cell POST /ops/config', 'cell POST /config/reload'];

/** The rows deleted since that table: each meets the router's 404, as any unknown route. */
const REMOVED_ROWS = ['host POST /ops/drain'];

/** The rows dev.29 cut (its CUT_ROUTES): each one meets the router's 404, as any unknown route. */
const CUT_ROWS: [string, string][] = [
  ['GET', '/ops/unclassified'], ['POST', '/ops/restart'], ['POST', '/shutdown'], ['GET', '/decisions'], ['POST', '/decisions/dismiss'],
  ['PATCH', '/profiles/alpha'], ['DELETE', '/profiles/alpha'], ['POST', '/profiles/alpha/cleanup'], ['GET', '/models'], ['POST', '/machine/role'],
  ['POST', '/messages/msg_1/analyze'], ['POST', '/messages/msg_1/prompt'], ['POST', '/task/spawn'],
];

const key = (r: { scope: string; method: string; path: string }) => `${r.scope} ${r.method} ${r.path}`;
const methodPath = (k: string) => k.slice(k.indexOf(' ') + 1);

interface World {
  dir: string;
  engine: EngineHost;
  services: ReturnType<typeof headless>;
  call(method: string, path: string, id: Identity, body?: string): Promise<{ status: number; headers: Record<string, string>; text: string; json(): any }>;
}

async function world(start = true, server = 'http://127.0.0.1:9'): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-routes-'));
  const home = join(dir, 'home');
  const conf = join(dir, 'conf');
  const workspace = join(dir, 'ws');
  await mkdir(home, { recursive: true });
  await mkdir(conf, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(conf, 'cli.toml'), `[workspace."${workspace}"]\nprojects = ["p"]\n`, { mode: 0o600 });
  await writeFile(join(conf, 'cli-alpha.toml'), `server = "http://127.0.0.1:9"\napi_key = "k-alpha"\n`, { mode: 0o600 });
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const launch = parseEngineArgs([
    '--socket', join(dir, 'd.sock'), '--data-dir', join(dir, 'data'), '--config', join(conf, 'cli.toml'), '--server', server,
    '--api-key', 'k-routes', '--machine-id', 'm-routes', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0',
  ]);
  const opts = { env, home, cwd: dir, log: () => {} };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  if (start) await engine.start();
  return {
    dir,
    engine, services,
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

async function dispose(w: World): Promise<void> {
  await w.engine.shutdown('test');
  await rm(w.dir, { recursive: true, force: true });
}

test('the station serves exactly STATION_ROUTES: dev.29\'s rows less the three merged Cell copies, every method+path still served', T, async () => {
  const w = await world(false);
  try {
    const served = w.engine.router.routes().map(key);
    assert.equal(new Set(served).size, served.length, 'no row twice');
    assert.deepEqual([...served].sort(), STATION_ROUTES.map(key).sort(), 'every table row registered, nothing else');
    assert.deepEqual([...served].sort(), [...DEV29_ROWS.filter((k) => !MERGED_ROWS.includes(k) && !REMOVED_ROWS.includes(k)), ...ADDED_ROWS].sort(), 'dev.29\'s rows but the merged and removed ones, and the added ones');
    assert.deepEqual([...new Set(served.map(methodPath))].sort(), [...new Set([...DEV29_ROWS.filter((k) => !REMOVED_ROWS.includes(k)), ...ADDED_ROWS].map(methodPath))].sort(), 'every method+path dev.29 served, and the added ones');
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

test('status aggregates auto_start across hubs without leaking it to another profile', T, async t => {
  const w = await world();
  t.after(() => dispose(w));
  const auto = async (profile = '') => (await w.call('GET', '/status', user(profile))).json().auto;
  assert.equal(await auto(), false);
  t.mock.method(w.services.hub('alpha').projects, 'autoStart', () => true);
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

test('POST /ops/config: the Host ceiling without a profile, the named Cell\'s own with one; no auto switch; agents refused', T, async () => {
  const w = await world();
  try {
    const host = await w.call('POST', '/ops/config', user(), '{"max":3}');
    assert.equal(host.status, 200, host.text);
    assert.deepEqual(host.json(), { auto: false, max: 3 });
    assert.equal((await w.call('GET', '/status', user())).json().queue.max_concurrent, 3, 'the Host ceiling');
    const empty = await w.call('POST', '/ops/config', user(), '{}');
    assert.equal(empty.status, 400);
    assert.deepEqual(empty.json(), { code: 'DAEMON-400', detail: 'ops config requires max' });
    for (const body of ['{"auto":true}', '{"auto":false,"max":2}']) {
      const gone = await w.call('POST', '/ops/config', user(), body);
      assert.equal(gone.status, 400, gone.text);
      assert.match(gone.json().detail, /there is no auto switch/);
    }
    const bad = await w.call('POST', '/ops/config', user(), 'not json');
    assert.equal(bad.status, 400);
    assert.equal(bad.json().code, 'DAEMON-400');
    assert.doesNotMatch(bad.json().detail, /^decode: /, 'the Host decodes with decodeBody');

    const own = await w.call('POST', '/ops/config', user('alpha'), '{"max":2}');
    assert.equal(own.status, 200, own.text);
    assert.deepEqual(own.json(), { auto: false, max: 2 });
    assert.equal((await w.call('GET', '/status', user('alpha'))).json().queue.max_concurrent, 2, 'alpha\'s own ceiling');
    assert.equal((await w.call('GET', '/status', user('default'))).json().queue.max_concurrent, 3, 'the default Cell untouched');
    const ownEmpty = await w.call('POST', '/ops/config', user('default'), '{}');
    assert.equal(ownEmpty.status, 400);
    assert.deepEqual(ownEmpty.json(), { code: 'DAEMON-400', detail: 'ops config requires max' });
    const ownAuto = await w.call('POST', '/ops/config', user('default'), '{"auto":true}');
    assert.equal(ownAuto.status, 400);
    assert.match(ownAuto.json().detail, /there is no auto switch/);
    const ownBad = await w.call('POST', '/ops/config', user('default'), 'not json');
    assert.equal(ownBad.status, 400);
    assert.match(ownBad.json().detail, /^body: /, 'a Cell decodes as the Host does (decodeBody: dev.30 M6)');
    const ghost = await w.call('POST', '/ops/config', user('ghost'), '{"max":2}');
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json().code, 'DAEMON-404');
    for (const id of [agent('step', 'default'), agent('task', 'alpha')]) {
      const r = await w.call('POST', '/ops/config', id, '{"max":2}');
      assert.equal(r.status, 403, r.text);
      assert.match(r.json().detail, /this route serves a human session only/);
    }
  } finally {
    await dispose(w);
  }
});

test('mapping reload lists the new project butler before any submission and keeps existing drivers', T, async t => {
  const w = await world();
  t.after(() => dispose(w));
  const { projects } = w.services.hub('default');
  const original = projects.rows.get('p');
  assert.ok(original);
  const reload = async (names: string[]) => {
    await writeFile(join(w.dir, 'conf', 'cli.toml'), `[workspace."${join(w.dir, 'ws')}"]\nprojects = ${JSON.stringify(names)}\n`);
    const r = await w.call('POST', '/config/reload', user());
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([...projects.rows.values()].map(row => row.view().project).sort(), names);
    assert.equal(projects.rows.get('p'), original);
  };
  await reload(['p', 'q']);
  const added = projects.rows.get('q');
  await reload(['p', 'q']);
  assert.equal(projects.rows.get('q'), added);
  await reload(['p']);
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

test('another method on the three paths is ServeMux\'s 405 with Allow; an unknown profile is still DAEMON-404 first', T, async () => {
  const w = await world();
  try {
    for (const [method, path, allow] of [['POST', '/status', 'GET, HEAD'], ['GET', '/ops/config', 'POST'], ['GET', '/config/reload', 'POST'], ['PUT', '/config/reload', 'POST']]) {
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
    for (const [method, path] of [...CUT_ROWS, ...REMOVED_ROWS.map((k) => methodPath(k).split(' ') as [string, string])]) {
      const r = await w.call(method, path, user());
      assert.equal(r.status, 404, `${method} ${path}: ${r.text}`);
      assert.equal(r.text, '404 page not found\n');
    }
  } finally {
    await dispose(w);
  }
});

test('POST /ops/pull: one pull for a human session, answering what it enqueued and held; refused to an agent', T, async () => {
  const w = await world();
  try {
    assert.equal((await w.call('GET', '/status', user())).json().auto, false, 'no pull yet');
    const r = await w.call('POST', '/ops/pull', user());
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json(), { enqueued: [], held: [] });
    assert.equal((await w.call('GET', '/status', user())).json().auto, false, 'a manual refresh does not turn on auto_start');
    const ghost = await w.call('POST', '/ops/pull', user(), '{"project":"no-such"}');
    assert.equal(ghost.status, 400, ghost.text);
    assert.match(ghost.json().detail, /this Cell maps no project "no-such"/);
    for (const id of [agent('step', 'default'), agent('task', 'default')]) {
      const a = await w.call('POST', '/ops/pull', id);
      assert.equal(a.status, 403, a.text);
    }
    for (const path of ['/ops/schedules', '/ops/schedules/run']) {
      const gone = await w.call(path === '/ops/schedules' ? 'GET' : 'POST', path, user());
      assert.equal(gone.status, 404, `${path}: ${gone.text}`);
    }
  } finally {
    await dispose(w);
  }
});
