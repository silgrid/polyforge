// lanes-installed: the `workflow lanes` and `lanes available` doctor rows judge the host's installed lanes and the
// workspaces' user lanes only — pf reads no lane from AIHub, so a queued work item on a lane in neither is a WFC-123
// row whatever AIHub answers, and a host with no lane warns naming where one is added.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { doctorJSON, fakeStation, find, machine, Temps, writeLane } from './helpers.ts';

const t = new Temps();
afterEach(() => t.cleanup());
const T = { timeout: 60_000 };

const queued = JSON.stringify({
  items: [
    { id: 'wi_pub', slug: 'polyforge#7', status: 'ready', project: 'polyforge', goal: 'g', bundle_name: 'pub-lane', created_at: 't' },
    { id: 'wi_mine', slug: 'polyforge#8', status: 'ready', project: 'polyforge', goal: 'g', bundle_name: 'mine', created_at: 't' },
  ],
  total: 2,
});

async function station(root: string, seen: string[] = []) {
  return fakeStation(t, {
    status: () => JSON.stringify({ machine_id: 'm-l', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
    hub: ({ path, query }) => {
      seen.push(path);
      if (path.endsWith('/ready-queue')) return { body: '{"items":[],"running":[],"paused":[]}' };
      return query.get('status') === 'ready' ? { body: queued } : { body: '{"items":[]}' };
    },
  });
}

test('the workflow lanes row: a lane neither installed nor the workspace\'s is a WFC-123 row; no lane is read from AIHub', T, async () => {
  const root = t.dir('installed-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  const seen: string[] = [];
  const m = machine(t, (await station(root, seen)).socket, ['polyforge']);
  writeLane(join(m.ws.polyforge!, '.polyforge', 'workflows'), 'mine', 'steps:\n  - { id: fix }\n');
  const row = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('polyforge#7 (lane pub-lane)'), row.detail);
  assert.ok(!row.detail.includes('lane mine)'), `a user lane is in the set: ${row.detail}`);
  assert.ok(!row.detail.includes('shadowed'), row.detail);
  assert.deepEqual(seen.filter((p) => /workflow|lane-install|market/.test(p)), []);
});

test('doctor rejects a bad factory root and counts only effective, valid lanes', T, async () => {
  const root = t.dir('factory-');
  const m = machine(t, (await station(root)).socket, ['polyforge']);
  writeLane(root, 'shared', 'steps:\n  - { id: build }\n');
  const user = join(m.ws.polyforge!, '.polyforge', 'workflows');
  writeLane(user, 'shared', 'steps: []\n');
  let doc = (await doctorJSON(m.env)).doc;
  assert.equal(find(doc, 'workflow lanes').status, 'warn');
  assert.equal(find(doc, 'lanes available').status, 'warn');
  writeLane(user, 'other', 'steps:\n  - { id: test }\n');
  doc = (await doctorJSON(m.env)).doc;
  assert.equal(find(doc, 'lanes available').status, 'pass');
  assert.match(find(doc, 'lanes available').detail, /1–1 lane/);
  const bad = join(t.dir(), 'file');
  writeFileSync(bad, 'not a directory');
  const other = machine(t, (await station(bad)).socket, ['polyforge']);
  doc = (await doctorJSON(other.env)).doc;
  assert.equal(find(doc, 'workflow lanes').status, 'fail');
  assert.equal(find(doc, 'lanes available').status, 'fail');
  assert.equal(find(doc, 'workspace yaml').status, 'fail');
});

test('the lanes available row: a host with no lane warns naming where one is added; an installed or a user lane passes', T, async () => {
  const root = t.dir('laneless-');
  mkdirSync(join(root, '_shared'));
  let m = machine(t, (await station(root)).socket, ['polyforge']);
  let row = find((await doctorJSON(m.env)).doc, 'lanes available');
  assert.equal(row.status, 'warn', row.detail);
  assert.match(row.detail, /no lane to run work items on in 1 mapped project\(s\): polyforge — add one in the workspace \(\.polyforge\/workflows\/\) or on the host page/);
  writeLane(join(m.ws.polyforge!, '.polyforge', 'workflows'), 'mine', 'steps:\n  - { id: fix }\n');
  row = find((await doctorJSON(m.env)).doc, 'lanes available');
  assert.equal(row.status, 'pass', `a user lane counts: ${row.detail}`);
  const shipped = t.dir('shipped-');
  writeLane(shipped, 'good', 'steps:\n  - { id: fix }\n');
  m = machine(t, (await station(shipped)).socket, ['polyforge']);
  row = find((await doctorJSON(m.env)).doc, 'lanes available');
  assert.equal(row.status, 'pass', `an installed lane counts: ${row.detail}`);
  assert.match(row.detail, /every mapped project has a lane to run work items on \(1–1 lane\(s\) each\)/);
});
