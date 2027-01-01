import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { customLanes, deadSocket, doctorJSON, fakeStation, find, laneDirs, machine, Temps, twoHubs, writeLane } from './helpers.ts';

const t = new Temps();
afterEach(() => t.cleanup());
const T = { timeout: 60_000 };
const FIX = 'steps:\n  - { id: fix }\n';

const queued = JSON.stringify({
  items: [
    { id: 'wi_pub', slug: 'polyforge#7', status: 'ready', project: 'polyforge', goal: 'g', bundle_name: 'pub-lane', created_at: 't' },
    { id: 'wi_mine', slug: 'polyforge#8', status: 'ready', project: 'polyforge', goal: 'g', bundle_name: 'mine', created_at: 't' },
  ],
  total: 2,
});

async function station(root: string, seen: string[] = [], queuedBody = queued) {
  return fakeStation(t, {
    status: () => JSON.stringify({ machine_id: 'm-l', ...laneDirs(root), step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
    hub: ({ path, query }) => {
      seen.push(path);
      if (path.endsWith('/ready-queue')) return { body: '{"items":[],"running":[],"paused":[]}' };
      return query.get('status') === 'ready' ? { body: queuedBody } : { body: '{"items":[]}' };
    },
  });
}
const quiet = (root: string) => station(root, [], '{"items":[],"total":0}');

test('the workflow lanes row: a lane this host does not have is a WFC-123 row; no lane is read from AIHub', T, async () => {
  const root = t.dir('lanes-');
  writeLane(root, 'good', FIX);
  writeLane(customLanes(root), 'mine', FIX);
  const seen: string[] = [];
  const m = machine(t, (await station(root, seen)).socket, ['polyforge']);
  const row = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('WFC-123') && row.detail.includes('polyforge#7 (lane pub-lane)'), row.detail);
  assert.ok(!row.detail.includes('lane mine)'), `a custom lane is in the set: ${row.detail}`);
  assert.deepEqual(seen.filter((p) => /workflow|lane-install|market/.test(p)), []);
  writeLane(root, 'pub-lane', FIX);
  assert.equal(find((await doctorJSON(m.env)).doc, 'workflow lanes').status, 'pass');
  writeLane(root, 'broken', 'steps:\n  - { id: fix, run: invalid }\n');
  const broken = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(broken.status, 'fail', 'a broken built-in lane');
  assert.ok(broken.detail.includes(join(root, 'broken', 'LANE.md')) && broken.detail.includes('fix.run'), broken.detail);
  assert.equal(find((await doctorJSON(machine(t, deadSocket(t), ['polyforge']).env)).doc, 'workflow lanes').status, 'skip');
});

test('a workspace\'s old lane directory is neither read nor reported', T, async () => {
  const root = t.dir('lanes-');
  writeLane(root, 'good', FIX);
  const m = machine(t, (await station(root)).socket, ['polyforge']);
  const old = join(m.ws.polyforge!, '.polyforge', 'workflows');
  writeLane(old, 'mine', FIX);
  writeLane(old, 'broken', 'steps: []\n');
  const { doc } = await doctorJSON(m.env);
  const row = find(doc, 'workflow lanes');
  assert.ok(row.detail.includes('polyforge#8 (lane mine)'), row.detail);
  assert.ok(!row.detail.includes('contract error(s)'), row.detail);
  assert.equal(find(doc, 'lanes available').detail, 'this host has 1 lane(s) to run work items on');
  assert.deepEqual(doc.checks.filter((c) => c.detail.includes('.polyforge/workflows')), []);
});

test('two Cells with a workspace each report the same lanes', T, async () => {
  const root = t.dir('lanes-');
  writeLane(root, 'good', FIX);
  writeLane(customLanes(root), 'mine', FIX);
  const [wsD, wsA] = [t.dir('wsd-'), t.dir('wsa-')];
  const m = machine(t, (await quiet(root)).socket, []);
  writeFileSync(m.cfgPath, twoHubs((await quiet(root)).socket, wsD, wsA), { mode: 0o600 });
  const { doc } = await doctorJSON(m.env);
  const want = { status: 'pass', detail: `1 built-in lane(s) in ${root} and 1 custom lane(s) in ${customLanes(root)} load under workflow contract 1; no work item in preparation is bound to a missing lane` };
  for (const cell of ['default', 'alpha']) assert.deepEqual(find(doc, 'workflow lanes', cell), want);
});

test('a custom lane with the name of a built-in one passes without warning; a broken custom lane is no lane to run', T, async () => {
  const root = t.dir('lanes-');
  writeLane(root, 'shared', 'steps:\n  - { id: build }\n');
  writeLane(customLanes(root), 'shared', FIX);
  const m = machine(t, (await quiet(root)).socket, ['polyforge']);
  let { doc } = await doctorJSON(m.env);
  let row = find(doc, 'workflow lanes');
  assert.equal(row.status, 'pass', row.detail);
  assert.ok(!row.detail.includes('same name') && !row.detail.includes('name of a built-in'), row.detail);
  assert.equal(find(doc, 'lanes available').status, 'pass');
  writeLane(customLanes(root), 'shared', 'steps: []\n');
  ({ doc } = await doctorJSON(m.env));
  row = find(doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('1 contract error(s) in the custom lanes: ' + join(customLanes(root), 'shared', 'LANE.md')), row.detail);
  assert.equal(find(doc, 'lanes available').status, 'warn');
});

test('an unreadable built-in or custom lane directory fails every row that reads the lanes', T, async () => {
  const file = join(t.dir(), 'file');
  writeFileSync(file, 'not a directory');
  const root = t.dir('lanes-');
  writeLane(root, 'good', FIX);
  writeFileSync(customLanes(root), 'not a directory');
  for (const bad of [file, root]) {
    const { doc } = await doctorJSON(machine(t, (await station(bad)).socket, ['polyforge']).env);
    for (const name of ['workflow lanes', 'lanes available', 'workspace yaml']) assert.equal(find(doc, name).status, 'fail', `${bad}: ${name}`);
  }
});

test('the lanes available row: a host with no lane warns naming where one is added; a built-in or a custom lane passes', T, async () => {
  const root = t.dir('laneless-');
  mkdirSync(join(root, '_shared'));
  const m = machine(t, (await station(root)).socket, ['polyforge']);
  const row = async () => find((await doctorJSON(m.env)).doc, 'lanes available');
  assert.deepEqual(await row(), { status: 'warn', detail: `no lane to run work items on — ${root} has no built-in lane that loads; add a custom one on the host page (工作流)` });
  writeLane(customLanes(root), 'mine', FIX);
  assert.deepEqual(await row(), { status: 'pass', detail: 'this host has 1 lane(s) to run work items on' });
  writeLane(root, 'good', FIX);
  assert.deepEqual(await row(), { status: 'pass', detail: 'this host has 2 lane(s) to run work items on' });
});

test('pf doctor checks ticket header and step fields against TICKET_LANE_FIELDS', T, async () => {
  const root = t.dir('lanes-ticket-fields-');
  writeLane(root, 'good', FIX);
  writeLane(customLanes(root), 'bad-accept', `acceptance: maybe\n${FIX}`);
  writeLane(customLanes(root), 'bad-metric', 'steps:\n  - { id: fix, run: session, brief: brief.md, metric: unknown }\n');
  const m = machine(t, (await quiet(root)).socket, ['polyforge']);
  const { doc } = await doctorJSON(m.env);
  const row = find(doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.match(row.detail, /bad-accept.*acceptance/);
  assert.match(row.detail, /bad-metric.*fix\.metric/);
});
