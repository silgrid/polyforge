// yaml.test.ts — the workspace yaml and workflow lanes rows (polyforge#286
// dev.29 C8; the step tiers catalog row went with the capability tier,
// polyforge#316; ports internal/polyforge/cli/ w78_doctor_params_test.go,
// pr8_placeholder_doctor_test.go, w433_lane_set_wiring_test.go (the doctor
// half), w286_workflows_host_catalog_test.go, w286_unbound_cell_test.go,
// verbs_workflow_test.go TestW433DoctorWorkflowLanesRowUserLanes and the
// workspace-yaml half of doctor_harness_test.go
// TestDoctorCandidatePrefixAndClaudeTrigger, same names).

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Plan } from '@polyforge/pf-core/config';
import { ContractVersion } from '@polyforge/pf-core/workflow';
import { workspaceYamlCheck } from '../../src/verbs/doctor/yaml.ts';
import { seams } from '../../src/verbs/doctor/seams.ts';
import { doctorJSON, fakeStation, find, machine, readyQueueHub, Temps, writeLane } from './helpers.ts';

const t = new Temps();
const saved = { ...seams };
afterEach(async () => {
  Object.assign(seams, saved);
  await t.cleanup();
});
const T = { timeout: 60_000 };

/** Go w85bCatalogEnv: a station whose lane set is wf (with lanes as its autopilot lane), the polyforge workspace's yaml, the catalog appended to cli.toml. */
async function catalogEnv(catalog: string, yaml: string, lanes: string) {
  const wf = t.dir('c8-wf-');
  if (lanes !== '') writeLane(wf, 'autopilot', lanes);
  const st = await fakeStation(t, { status: () => JSON.stringify({ machine_id: 'm-y', workflows_dir: wf, jobs: [], queue: {} }), hub: readyQueueHub(new Set(['polyforge'])) });
  const m = machine(t, st.socket, ['polyforge'], catalog);
  if (yaml !== '') writeFileSync(join(m.ws.polyforge!, '.polyforge.yaml'), yaml);
  return { ...m, wf };
}

test('TestW316DoctorWarnsTheRetiredTierKeys: the yaml tiers section, the lane keys and the unread catalog rows, in the workspace yaml row', T, async () => {
  const catalog = '\n[step_tiers]\ndefault = ["pi:in-catalog"]\ncheap = ["pi:effort-model:high"]\nextra = ["pi:extra-only"]\n';
  const yaml = 'steps:\n  polyforge:\n    fix: { models: [pi:in-catalog] }\ntiers:\n  polyforge:\n    cheap: { models: [pi:tier-cand] }\n';
  const lanes = 'defaults:\n  model_candidates: [pi:lane-default]\n  tiers:\n    cheap: [pi:lane-cheap]\nsteps:\n  - { id: fix }\n  - { id: probe, model_tier: cheap }\n  - { id: bare }\n';
  const m = await catalogEnv(catalog, yaml, lanes);
  const doc = (await doctorJSON(m.env)).doc;
  assert.ok(!doc.checks.some((c) => c.name === 'step tiers catalog'), 'the step tiers catalog row is gone');
  const { status, detail } = find(doc, 'workspace yaml');
  assert.equal(status, 'warn', detail);
  assert.ok(detail.includes('3 place(s) still carry the retired capability tier, accepted and never read: '), detail);
  for (const w of [`bundle autopilot (${join(m.wf, 'autopilot')}): defaults.tiers, steps[1](probe).model_tier`, 'cli.toml [step_tiers] cheap, extra', `${join(m.ws.polyforge!, '.polyforge.yaml')}: tiers`]) {
    assert.ok(detail.includes(w), w);
  }
  assert.ok(detail.endsWith("— delete each (a step runs on its own model_candidates, else the workspace yaml's lists, else the host default chain step_tiers.default)"), detail);
});

test('TestW316DoctorQuietWithoutRetiredKeys: a default-only catalog and tier-free lanes add no retired note', T, async () => {
  const m = await catalogEnv('\n[step_tiers]\ndefault = ["pi:covered"]\n', 'steps:\n  polyforge:\n    fix: { models: [pi:covered] }\n', 'defaults:\n  model_candidates: [pi:lane-default]\nsteps:\n  - { id: fix }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(status, 'pass', detail);
  assert.ok(!detail.includes('retired'), detail);
});

test('TestW78DoctorNamesAnUndeclaredParam', T, async () => {
  const m = await catalogEnv('', 'steps:\n  polyforge:\n    fix: { params: { nope: "x" } }\n    gate: { models: [pi:c] }\n', 'steps:\n  - { id: fix }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(status, 'warn');
  assert.ok(detail.includes('1 param value(s) set a param no lane of the set declares for its step') && detail.includes('steps.polyforge.fix.params.nope'), detail);
  assert.ok(detail.includes('1 stale key(s) name no step of an installed lane') && detail.includes('steps.polyforge.gate'), detail);
});

test('TestDoctorWarnsOnAPlaceholderFirstCandidate', T, () => {
  const wf = t.dir();
  writeLane(wf, 'autopilot', 'defaults:\n  model_candidates: [pi:example-claude/claude-opus-5]\nsteps:\n  - id: sync\n    model_candidates: [pi:example-gateway/model-a]\n  - id: work\n');
  const ws = t.dir();
  const plan = Plan.build([{ workspace: ws, projects: ['p'] }]);
  let [st, detail] = workspaceYamlCheck(plan, null, null, wf, true);
  assert.equal(st, 'warn');
  assert.ok(detail.includes('placeholder model') && detail.includes('p/autopilot/sync') && detail.includes('p/autopilot/work'), detail);
  writeFileSync(join(ws, '.polyforge.yaml'), 'steps:\n  p:\n    default: { models: [pi:prov/model-a] }\n');
  [st, detail] = workspaceYamlCheck(plan, null, null, wf, true);
  assert.equal(st, 'pass', detail);
  assert.ok(!detail.includes('placeholder'));
});

test('a schedules entry naming no schedule of the host, or a param its schedule does not declare, is a warn; a declared one passes', T, () => {
  const wf = t.dir();
  writeLane(wf, 'autopilot', 'defaults:\n  model_candidates: [pi:prov/model-a]\nsteps:\n  - id: work\n');
  mkdirSync(join(wf, '_schedules', 'pull-ready'), { recursive: true });
  writeFileSync(join(wf, '_schedules', 'pull-ready', 'schedule.yaml'), 'contract: 1\nname: pull-ready\ndescription: d\nscope: global\ntrigger:\n  every: 5s\nparams:\n  reporter_grace_minutes: "10"\nrun:\n  builtin: pull-ready\n');
  const ws = t.dir();
  mkdirSync(join(ws, '.polyforge', 'schedules', 'mine'), { recursive: true });
  writeFileSync(join(ws, '.polyforge', 'schedules', 'mine', 'schedule.yaml'), 'contract: 1\nname: mine\ndescription: d\ntrigger:\n  every: 60s\ncheck:\n  run: "true"\n  timeout: 5s\naction:\n  - comment:\n      wi: "p#1"\n      body: "x"\nparams:\n  depth: "1"\n');
  const plan = Plan.build([{ workspace: ws, projects: ['p'] }]);
  writeFileSync(join(ws, '.polyforge.yaml'), 'schedules:\n  p:\n    pull-ready: { params: { reporter_grace_minutes: "2" } }\n    mine: { params: { depth: "3" } }\n');
  let [st, detail] = workspaceYamlCheck(plan, null, null, wf, true);
  assert.equal(st, 'pass', detail);
  writeFileSync(join(ws, '.polyforge.yaml'), 'schedules:\n  p:\n    pull-ready: { params: { grace: "2" } }\n    nosuch: { params: { x: "1" } }\n');
  [st, detail] = workspaceYamlCheck(plan, null, null, wf, true);
  assert.equal(st, 'warn', detail);
  const yamlPath = join(ws, '.polyforge.yaml');
  assert.ok(detail.includes(`2 schedules key(s) govern nothing: ${yamlPath}: schedules.p.nosuch, ${yamlPath}: schedules.p.pull-ready.params.grace`), detail);
  assert.ok(detail.includes('a schedule a project installs from AIHub is not judged here'), detail);
});

test('TestDoctorCandidatePrefixAndClaudeTrigger', T, async () => {
  // the workspace yaml half (the harness claude half is not applicable: the row joined the workstation's harness list, owner 12-04)
  const m = await catalogEnv('', 'steps:\n  polyforge:\n    fix: { models: [claude-opus-5-5] }\n', 'steps:\n  - { id: fix }\n');
  let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.ok(row.detail.includes('steps.polyforge.fix.models[0]: "claude-opus-5-5" needs a harness prefix (pi:… or claude:…)'), row.detail);
  writeFileSync(join(m.ws.polyforge!, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [claude-opus-5-5], harness: claude }\n');
  row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.ok(row.detail.includes('the `harness` key was removed'), row.detail);
  writeFileSync(join(m.ws.polyforge!, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [claude:claude-opus-5-5, pi:prov/m] }\n');
  row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'pass', row.detail);
});

test('TestW433DoctorWorkspaceYamlJudgesTheWorkspaceLaneSet', T, async () => {
  const m = await catalogEnv('', '', 'steps:\n  - { id: fix }\n');
  const ws = m.ws.polyforge!;
  const notes = join(ws, '.polyforge', 'workflows', 'notes');
  mkdirSync(join(notes, 'steps'), { recursive: true });
  writeFileSync(join(notes, 'workflow.yaml'), 'contract: 1\nname: notes\ndescription: test lane notes\nsteps:\n  - id: draft\n');
  writeFileSync(join(notes, 'steps', 'draft.md'), '---\nname: draft\ndescription: test definition draft\n---\n\nRun draft.\n');
  writeFileSync(join(ws, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n    draft: { models: [pi:d] }\n    gate: { models: [pi:c] }\n');
  let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('1 stale key(s)') && row.detail.includes('steps.polyforge.gate') && !row.detail.includes('steps.polyforge.draft'), row.detail);
  const root = join(ws, '.polyforge', 'workflows');
  rmSync(root, { recursive: true, force: true });
  writeFileSync(root, 'not a directory\n');
  row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('its step keys are not judged') && row.detail.includes(root) && !row.detail.includes('stale key(s)'), row.detail);
});

test('TestW433DoctorWorkflowLanesRowUserLanes', T, async () => {
  const root = t.dir('c8-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  mkdirSync(join(root, '_shared'), { recursive: true });
  writeFileSync(join(root, '_shared', 'principles.md'), 'Principles.\n');
  const queued = '{"items":[{"id":"wi_gone","slug":"polyforge#7","status":"ready","project":"polyforge","goal":"g","bundle_name":"feature-full","created_at":"t"},{"id":"wi_ok","slug":"polyforge#8","status":"ready","project":"polyforge","goal":"g","bundle_name":"good","created_at":"t"}],"total":2}';
  const st = await fakeStation(t, {
    status: () => JSON.stringify({ machine_id: 'm-l', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
    hub: ({ path, query }) => {
      if (path.endsWith('/ready-queue')) return { body: '{"items":[],"running":[],"paused":[]}' };
      if (query.get('status') === 'ready') return { body: queued };
      return { body: '{"items":[]}' };
    },
  });
  const m = machine(t, st.socket, ['polyforge']);
  const ws = m.ws.polyforge!;
  const user = join(ws, '.polyforge', 'workflows');
  const ff = join(user, 'feature-full');
  mkdirSync(join(ff, 'steps'), { recursive: true });
  writeFileSync(join(ff, 'workflow.yaml'), 'contract: 1\nname: feature-full\ndescription: test lane feature-full\nsteps:\n  - { id: draft }\n');
  writeFileSync(join(ff, 'steps', 'draft.md'), '---\nname: draft\ndescription: test definition draft\n---\n\nRun draft.\n{{principles}}\n');
  writeLane(user, 'broken', 'steps:\n  - { id: fix, context_policy: fresh }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(status, 'warn');
  assert.ok(detail.includes('and 1 user lane(s) of the mapped workspaces'), detail);
  assert.ok(detail.includes('WFC-111 ' + join(user, 'broken', 'workflow.yaml')), detail);
  assert.ok(!detail.includes('WFC-123'), detail);
});

test('TestW286DoctorEveryCellUnbound', T, async () => {
  seams.lookPath = () => (name) => '/usr/bin/' + name;
  seams.probePython = () => async () => '3.12.3';
  const st = await fakeStation(t, { status: (p) => (p === '' || p === 'alpha' ? JSON.stringify({ machine_id: 'm', jobs: [], queue: {}, reload: {} }) : undefined), hub: () => ({ body: '{"items":[]}' }) });
  const m = machine(t, st.socket, []);
  writeFileSync(join(m.env.XDG_CONFIG_HOME!, 'polyforge', 'cli-alpha.toml'), 'server = "http://a.invalid"\napi_key = "ka"\n');
  const r = await doctorJSON(m.env);
  assert.equal(r.code, 0, JSON.stringify(r.doc.checks.filter((c) => c.status === 'fail')));
  assert.equal(r.doc.ok, true);
  for (const cell of ['default', 'alpha']) {
    const row = find(r.doc, 'workspace mapping', cell);
    assert.equal(row.status, 'warn');
    assert.ok(row.detail.startsWith('unbound: no [workspace] mapping in this Cell'), row.detail);
  }
});

test('TestDoctorConfigFailuresPointAtExtending', T, async (tt) => {
  const hint = 'docs/extending.md (pf help extensions)';
  await tt.test('workspace mapping', async () => {
    const st = await fakeStation(t, { status: () => '{"machine_id":"m","jobs":[],"queue":{}}', hub: readyQueueHub(new Set()) });
    const m = machine(t, st.socket, ['polyforge']);
    rmSync(m.ws.polyforge!, { recursive: true, force: true });
    const row = find((await doctorJSON(m.env)).doc, 'workspace mapping');
    assert.equal(row.status, 'fail');
    assert.ok(row.detail.includes(hint), row.detail);
  });
  await tt.test('workspace yaml', async () => {
    const m = await catalogEnv('', 'steps:\n  polyforge:\n    fix: { models: [c] }\n', 'steps:\n  - { id: fix }\n');
    let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
    assert.equal(row.status, 'fail');
    assert.ok(row.detail.includes(hint), row.detail);
    writeFileSync(join(m.ws.polyforge!, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n');
    row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
    assert.equal(row.status, 'pass');
    assert.ok(!row.detail.includes(hint));
  });
});

test('TestDoctorWorkflowLanesRow', T, async () => {
  const queued = '{"items":[{"id":"wi_gone","slug":"polyforge#7","status":"ready","project":"polyforge","goal":"g","bundle_name":"feature-full","created_at":"t"},{"id":"wi_ok","slug":"polyforge#8","status":"ready","project":"polyforge","goal":"g","bundle_name":"good","created_at":"t"}],"total":2}';
  const lanesStation = async (root: string) =>
    fakeStation(t, {
      status: () => JSON.stringify({ machine_id: 'm-l', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
      hub: ({ path, query }) => (path.endsWith('/ready-queue') ? { body: '{"items":[],"running":[],"paused":[]}' } : query.get('status') === 'ready' ? { body: queued } : { body: '{"items":[]}' }),
    });
  let root = t.dir('c8-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  writeLane(root, 'broken', 'steps:\n  - { id: fix, context_policy: fresh }\n');
  let row = find((await doctorJSON(machine(t, (await lanesStation(root)).socket, ['polyforge']).env)).doc, 'workflow lanes');
  assert.equal(row.status, 'fail');
  assert.ok(row.detail.includes('WFC-111 ' + join(root, 'broken', 'workflow.yaml') + ':5'), row.detail);
  root = t.dir('c8-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  const env = machine(t, (await lanesStation(root)).socket, ['polyforge']).env;
  row = find((await doctorJSON(env)).doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes(`1 lane(s) in ${root} load under workflow contract ${ContractVersion}`) && row.detail.includes('WFC-123') && row.detail.includes('polyforge#7 (lane feature-full)'), row.detail);
  writeLane(root, 'feature-full', 'steps:\n  - { id: fix }\n');
  row = find((await doctorJSON(env)).doc, 'workflow lanes');
  assert.equal(row.status, 'pass', row.detail);
  assert.ok(row.detail.includes('no work item in preparation is bound to a missing lane'));
  const { deadSocket } = await import('./helpers.ts');
  row = find((await doctorJSON(machine(t, deadSocket(t), ['polyforge']).env)).doc, 'workflow lanes');
  assert.equal(row.status, 'skip');
});
