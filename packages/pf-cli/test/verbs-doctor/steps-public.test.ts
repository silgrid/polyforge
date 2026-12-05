// steps-public (polyforge#286 dev.31 REG-HOST, review R4): a step only a public workflow the project installs
// declares is a step of the project's lane set — `pf config set steps.<p>.<step>.models` writes it and the doctor's
// workspace yaml row does not call it stale; the installs are read only for a key the other two sources leave stale.
// An AIHub without the registry leaves both as before (refused, stale).

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeWorkflowArchive, workflowArchiveHash } from '@polyforge/pf-core/aihub';
import { doctorJSON, fakeStation, find, machine, runPf, Temps, writeLane } from './helpers.ts';

const t = new Temps();
afterEach(() => t.cleanup());
const T = { timeout: 60_000 };

const pubFiles = [
  { path: 'workflow.yaml', bytes: Buffer.from('contract: 1\nname: pub\ndescription: a public lane\nsteps:\n  - id: triage\n') },
  { path: 'steps/triage.md', bytes: Buffer.from('---\nname: triage\ndescription: triage the ticket\n---\n\nTriage it.\n') },
];
const archive = encodeWorkflowArchive(pubFiles);
const hash = workflowArchiveHash(archive);

async function setup(registry: boolean) {
  const root = t.dir('reghost-r4-wf-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  const seen: string[] = [];
  const st = await fakeStation(t, {
    status: () => JSON.stringify({ machine_id: 'm-r4', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
    hub: ({ path }) => {
      seen.push(path);
      if (path.endsWith('/ready-queue')) return { body: '{"items":[],"running":[],"paused":[]}' };
      if (path === '/api/v1/projects/polyforge/workflows') {
        return registry
          ? { body: JSON.stringify({ installs: [{ project_id: 'polyforge', name: 'pub', version: 1, content_hash: hash, installed_by: 'u', installed_at: 't', status: 'active', latest_version: 1 }] }) }
          : { status: 404, body: '404 page not found\n' };
      }
      return { body: '{"items":[]}' };
    },
  });
  const m = machine(t, st.socket, ['polyforge']);
  // this host's lane cache already holds the version (the station's claim fetched it)
  const cached = join(m.env.POLYFORGE_DATA_DIR!, 'lanes', hash.slice(7), 'pub');
  for (const f of pubFiles) {
    mkdirSync(join(cached, f.path, '..'), { recursive: true });
    writeFileSync(join(cached, f.path), f.bytes);
  }
  return { m, seen };
}

test('the doctor\'s workspace yaml row: a public workflow\'s own step is no stale key; without the registry it is', T, async () => {
  for (const registry of [true, false]) {
    const { m } = await setup(registry);
    writeFileSync(join(m.ws.polyforge!, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n    triage: { models: [pi:t] }\n');
    const row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
    if (registry) assert.ok(!row.detail.includes('steps.polyforge.triage'), `installed: ${row.status} ${row.detail}`);
    else assert.ok(row.detail.includes('stale key(s)') && row.detail.includes('steps.polyforge.triage'), `no registry: ${row.detail}`);
  }
});

test('pf config set steps.<p>.<a public workflow\'s step>.models writes it; without the registry it is refused', T, async () => {
  for (const registry of [true, false]) {
    const { m } = await setup(registry);
    const yaml = join(m.ws.polyforge!, '.polyforge.yaml');
    writeFileSync(yaml, 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n');
    const sum = createHash('sha256').update(readFileSync(yaml)).digest('hex');
    const r = await runPf(['config', 'set', 'steps.polyforge.triage.models', '["pi:t"]', '--cwd', m.ws.polyforge!, '--expect-hash', sum], m.env);
    if (registry) {
      assert.equal(r.code, 0, r.stderr);
      assert.match(readFileSync(yaml, 'utf8'), /triage/);
    } else {
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /"triage" is no step of an installed lane/);
    }
  }
});
