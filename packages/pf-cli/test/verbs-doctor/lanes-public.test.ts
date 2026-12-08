// lanes-public (polyforge#286 dev.31 REG-HOST): the `workflow lanes` doctor row over the AIHub workflow registry — a
// queued work item on a public workflow its project installs is no WFC-123 row (its lane is in the set), one on a
// lane in no source still is; a user lane named like a public workflow a project of its workspace installs is
// warned shadowed (the install runs); an AIHub without the registry (its plain-text 404) leaves the row as before.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { doctorJSON, fakeStation, find, machine, Temps, writeLane } from './helpers.ts';

const t = new Temps();
afterEach(() => t.cleanup());
const T = { timeout: 60_000 };

const queued = JSON.stringify({
  items: [
    { id: 'wi_pub', slug: 'polyforge#7', status: 'ready', project: 'polyforge', goal: 'g', bundle_name: 'pub-lane', created_at: 't' },
    { id: 'wi_gone', slug: 'polyforge#8', status: 'ready', project: 'polyforge', goal: 'g', bundle_name: 'ghost', created_at: 't' },
  ],
  total: 2,
});

function install(name: string, version: number) {
  return { project_id: 'polyforge', name, version, content_hash: 'sha256:' + String(version).repeat(64), installed_by: 'u', installed_at: 't', status: 'active', latest_version: version };
}

async function station(root: string, registry: boolean) {
  return fakeStation(t, {
    status: () => JSON.stringify({ machine_id: 'm-l', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
    hub: ({ path, query }) => {
      if (path.endsWith('/ready-queue')) return { body: '{"items":[],"running":[],"paused":[]}' };
      if (path === '/api/v1/lane-installs') {
        return registry ? { body: JSON.stringify({ installs: [install('pub-lane', 3), install('mine', 2)] }) } : { status: 404, body: '404 page not found\n' };
      }
      return query.get('status') === 'ready' ? { body: queued } : { body: '{"items":[]}' };
    },
  });
}

test('the workflow lanes row: installed public lanes are in the set, a shadowed user lane is warned', T, async () => {
  const root = t.dir('reghost-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  const m = machine(t, (await station(root, true)).socket, ['polyforge']);
  writeLane(join(m.ws.polyforge!, '.polyforge', 'workflows'), 'mine', 'steps:\n  - { id: fix }\n');
  writeLane(join(m.ws.polyforge!, '.polyforge', 'workflows'), 'solo', 'steps:\n  - { id: fix }\n');
  const row = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('polyforge#8 (lane ghost)'), row.detail);
  assert.ok(!row.detail.includes('lane pub-lane'), `an installed public lane is no WFC-123 row: ${row.detail}`);
  assert.ok(row.detail.includes('1 user lane(s) shadowed by a public workflow their AIHub installs: ' + join(m.ws.polyforge!, '.polyforge', 'workflows', 'mine') + ' (its AIHub installs mine@v2)'), row.detail);
  assert.ok(!row.detail.includes('workflows/solo ('), row.detail);
});

test('an AIHub without the registry: no installs, no shadowed lane, the WFC-123 rows as before', T, async () => {
  const root = t.dir('reghost-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  const m = machine(t, (await station(root, false)).socket, ['polyforge']);
  writeLane(join(m.ws.polyforge!, '.polyforge', 'workflows'), 'mine', 'steps:\n  - { id: fix }\n');
  const row = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('polyforge#7 (lane pub-lane)') && row.detail.includes('polyforge#8 (lane ghost)'), row.detail);
  assert.ok(!row.detail.includes('shadowed'), row.detail);
});

test('the lanes available row: a host whose release ships no lanes warns until its AIHub installs one, naming the step', T, async () => {
  const root = t.dir('laneless-');
  mkdirSync(join(root, '_shared')); // a Bundle's workflows dir: the shared tree, no lane
  const bare = await fakeStation(t, {
    status: () => JSON.stringify({ machine_id: 'm-l', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
    hub: ({ path }) => (path === '/api/v1/lane-installs' ? { body: '{"installs":[]}' } : path.endsWith('/ready-queue') ? { body: '{"items":[],"running":[],"paused":[]}' } : { body: '{"items":[]}' }),
  });
  let row = find((await doctorJSON(machine(t, bare.socket, ['polyforge']).env)).doc, 'lanes available');
  assert.equal(row.status, 'warn', row.detail);
  assert.match(row.detail, /no lane to run work items on in 1 mapped project\(s\): polyforge — .*pf workflows market --init/);
  row = find((await doctorJSON(machine(t, (await station(root, true)).socket, ['polyforge']).env)).doc, 'lanes available');
  assert.equal(row.status, 'pass', row.detail);
  assert.match(row.detail, /every mapped project has a lane to run work items on \(2–2 lane\(s\) each\)/);
  const shipped = t.dir('shipped-');
  writeLane(shipped, 'good', 'steps:\n  - { id: fix }\n');
  row = find((await doctorJSON(machine(t, (await station(shipped, false)).socket, ['polyforge']).env)).doc, 'lanes available');
  assert.equal(row.status, 'pass', `a shipped lane needs no install: ${row.detail}`);
});
