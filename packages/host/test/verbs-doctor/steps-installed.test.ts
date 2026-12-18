// Only installed and user lanes participate; a doctor probe must never fetch lanes from AIHub.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { doctorJSON, fakeStation, find, initializeLanes, machine, setProject, Temps, writeLane } from './helpers.ts';

const t = new Temps();
afterEach(() => t.cleanup());
const T = { timeout: 60_000 };

async function setup() {
  const root = t.dir('installed-steps-wf-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  const seen: string[] = [];
  const st = await fakeStation(t, {
    status: () => JSON.stringify({ machine_id: 'm-r4', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
    hub: ({ path }) => {
      seen.push(path);
      if (path.endsWith('/ready-queue')) return { body: '{"items":[],"running":[],"paused":[]}' };
      return { body: '{"items":[]}' };
    },
  });
  const m = machine(t, st.socket, ['polyforge']);
  initializeLanes(m.ws.polyforge!, root);
  return { m, seen };
}

test('the doctor\'s workspace yaml row: a step no installed or user lane declares is a stale key', T, async () => {
  const { m, seen } = await setup();
  await setProject(m, { step: { fix: { models: ['pi:b'] }, triage: { models: ['pi:t'] } } });
  const before = readFileSync(m.cfgPath);
  const row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('stale key(s)') && row.detail.includes('project.polyforge.step.triage'), row.detail);
  assert.ok(!row.detail.includes('project.polyforge.step.fix'), row.detail);
  assert.deepEqual(readFileSync(m.cfgPath), before);
  await setProject(m, { step: { fix: { models: ['pi:c'] } } });
  assert.equal(find((await doctorJSON(m.env)).doc, 'workspace yaml').status, 'pass');
  assert.match(readFileSync(m.cfgPath, 'utf8'), /pi:c/);
  assert.deepEqual(seen.filter((p) => /workflow|lane-install/.test(p)), []);
});
