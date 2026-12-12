// steps-installed: a step key is judged over the host's installed lanes and the workspace's user lanes only — a step
// no such lane declares is a stale key in the doctor's workspace yaml row and `pf config set` refuses it, and neither
// asks AIHub for a lane.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { doctorJSON, fakeStation, find, machine, runPf, Temps, writeLane } from './helpers.ts';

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
  return { m: machine(t, st.socket, ['polyforge']), seen };
}

test('the doctor\'s workspace yaml row: a step no installed or user lane declares is a stale key', T, async () => {
  const { m, seen } = await setup();
  writeFileSync(join(m.ws.polyforge!, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n    triage: { models: [pi:t] }\n');
  const row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.ok(row.detail.includes('stale key(s)') && row.detail.includes('steps.polyforge.triage'), row.detail);
  assert.ok(!row.detail.includes('steps.polyforge.fix'), row.detail);
  assert.deepEqual(seen.filter((p) => /workflow|lane-install/.test(p)), []);
});

test('pf config set steps.<p>.<a step no lane declares>.models is refused; a declared step is written', T, async () => {
  const { m, seen } = await setup();
  const yaml = join(m.ws.polyforge!, '.polyforge.yaml');
  writeFileSync(yaml, 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n');
  const sum = () => createHash('sha256').update(readFileSync(yaml)).digest('hex');
  let r = await runPf(['config', 'set', 'steps.polyforge.triage.models', '["pi:t"]', '--cwd', m.ws.polyforge!, '--expect-hash', sum()], m.env);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /"triage" is no step of an installed lane/);
  r = await runPf(['config', 'set', 'steps.polyforge.fix.models', '["pi:c"]', '--cwd', m.ws.polyforge!, '--expect-hash', sum()], m.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(readFileSync(yaml, 'utf8'), /pi:c/);
  assert.deepEqual(seen.filter((p) => /workflow|lane-install/.test(p)), []);
});
