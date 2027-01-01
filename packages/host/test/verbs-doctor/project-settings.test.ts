import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seams } from '../../src/verbs/doctor/seams.ts';
import { customLanes, doctorJSON, fakeStation, find, laneDirs, machine, readyQueueHub, settle, Temps, writeLane } from './helpers.ts';

const t = new Temps();
const saved = { ...seams };
afterEach(async () => {
  Object.assign(seams, saved);
  await t.cleanup();
});
const T = { timeout: 60_000 };

async function settingsEnv(host: string, settings: Record<string, unknown>, lanes: string) {
  const wf = t.dir('c8-wf-');
  if (lanes !== '') writeLane(wf, 'autopilot', lanes);
  const st = await fakeStation(t, { status: () => JSON.stringify({ machine_id: 'm-y', ...laneDirs(wf), jobs: [], queue: {} }), hub: readyQueueHub(new Set(['polyforge'])) });
  const m = machine(t, st.socket, ['polyforge'], host);
  return { ...m, wf, file: settle(m, settings) };
}

test('a valid step model and host default pass', T, async () => {
  const m = await settingsEnv('default_models = ["pi:covered"]', { workflows: { autopilot: { step: { fix: { models: ['pi:covered'] } } } } }, 'steps:\n  - { id: fix }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(status, 'pass', detail);
  assert.ok(!detail.includes('retired'), detail);
});

test('doctor warns when a project default workflow is not on this host', T, async () => {
  const m = await settingsEnv('default_models = ["pi:covered"]', { default_workflow: 'epic' }, 'steps:\n  - { id: fix }\n');
  let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('default workflow') && row.detail.includes('polyforge (epic)'), row.detail);
  settle(m, { default_workflow: 'autopilot' });
  row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'pass', row.detail);
});

test('TestW78DoctorNamesAnUndeclaredParam', T, async () => {
  const m = await settingsEnv('', { workflows: { autopilot: { step: { fix: { params: { nope: 'x' } }, gate: { models: ['pi:c'] } } } } }, 'steps:\n  - { id: fix }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(status, 'warn');
  assert.ok(detail.includes('1 param value(s) set a param no lane of this host declares for its step') && detail.includes('project.polyforge.workflows.autopilot.step.fix.params.nope'), detail);
  assert.ok(detail.includes('1 stale key(s) name no step of a lane of this host') && detail.includes('project.polyforge.workflows.autopilot.step.gate'), detail);
});

test('doctor warns on placeholder first candidates unless step models override them', T, async () => {
  const m = await settingsEnv('default_models = ["pi:example-gateway/model-a"]', {}, 'steps:\n  - { id: sync }\n  - { id: work }\n');
  let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('placeholder model') && row.detail.includes('polyforge/autopilot/sync') && row.detail.includes('polyforge/autopilot/work'), row.detail);
  settle(m, { workflows: { autopilot: { step: {
    sync: { models: ['pi:prov/model-a'] }, work: { models: ['pi:prov/model-a'] },
  } } } });
  row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'pass', row.detail);
  assert.ok(!row.detail.includes('placeholder'));
});

test('doctor rejects an old project model key and names the key and the file', T, async () => {
  for (const [key, settings] of [['settings.models', { models: ['pi:covered'] }], ['settings.task', { task: { models: ['pi:covered'] } }]] as const) {
    const m = await settingsEnv('', settings, 'steps:\n  - { id: fix }\n');
    const row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
    assert.equal(row.status, 'fail');
    assert.match(row.detail, /Invalid project settings/);
    assert.ok(row.detail.includes(key) && row.detail.includes(m.file), row.detail);
  }
});

test('TestDoctorCandidatePrefixAndClaudeTrigger', T, async () => {
  const lanes = 'steps:\n  - { id: fix }\n';
  const bad = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['claude-opus-5-5'] } } } } }, lanes);
  let row = find((await doctorJSON(bad.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /Invalid project settings/);
  const bad2 = await settingsEnv('', { workflows: { autopilot: { step: { fix: { harness: 'claude', models: ['claude:claude-opus-5-5'] } } } } }, lanes);
  row = find((await doctorJSON(bad2.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /Invalid project settings/);
  const good = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['claude:claude-opus-5-5', 'pi:prov/m'] } } } } }, lanes);
  row = find((await doctorJSON(good.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'pass', row.detail);
});

test('the workspace yaml row asks AIHub nothing', T, async () => {
  const wf = t.dir('c8-wf-');
  writeLane(wf, 'autopilot', 'steps:\n  - { id: fix }\n');
  const st = await fakeStation(t, { status: () => JSON.stringify({ machine_id: 'm-y', ...laneDirs(wf), jobs: [], queue: {} }),
    hub: () => ({ status: 503, body: '{"code":"DAEMON-503","detail":"unreachable"}' }) });
  const m = machine(t, st.socket, ['polyforge']);
  settle(m, { workflows: { autopilot: { step: { fix: { models: ['pi:prov/m'] } } } } });
  const row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'pass', row.detail);
});

test('the workspace yaml row judges step keys against the custom lanes too, and fails when the lanes are unreadable', T, async () => {
  const m = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['pi:b'] }, gate: { models: ['pi:c'] } } }, notes: { step: { draft: { models: ['pi:d'] } } } } }, 'steps:\n  - { id: fix }\n');
  const root = customLanes(m.wf);
  const notes = join(root, 'notes');
  mkdirSync(join(notes, 'steps'), { recursive: true });
  writeFileSync(join(notes, 'LANE.md'), '---\nformat: 1\nlane: notes\nsummary: test lane notes\nsteps:\n  - {id: draft, run: session, brief: steps/draft.md}\n---\n');
  writeFileSync(join(notes, 'steps', 'draft.md'), '---\nname: draft\ndescription: test definition draft\n---\n\nRun draft.\n');
  let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('1 stale key(s)') && row.detail.includes('project.polyforge.workflows.autopilot.step.gate') && !row.detail.includes('project.polyforge.workflows.notes.step.draft'), row.detail);
  rmSync(root, { recursive: true, force: true });
  writeFileSync(root, 'not a directory\n');
  row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.ok(row.detail.includes('are unreadable') && row.detail.includes(root) && !row.detail.includes('stale key(s)'), row.detail);
});

test('TestW286DoctorEveryCellUnbound', T, async () => {
  seams.lookPath = () => (name) => '/usr/bin/' + name;
  const st = await fakeStation(t, { status: (p) => (p === '' || p === 'alpha' ? JSON.stringify({ machine_id: 'm', jobs: [], queue: {}, reload: {} }) : undefined), hub: () => ({ body: '{"items":[{"name":"web"}]}' }) });
  const m = machine(t, st.socket, []);
  writeFileSync(m.cfgPath, '[hub.alpha]\nserver = "http://a.invalid"\napi_key = "ka"\n', { flag: 'a' });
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
    const m = await settingsEnv('', {}, 'steps:\n  - { id: fix }\n');
    writeFileSync(m.cfgPath, 'step.fix = { models = ["c"] }\n', { flag: 'a' });
    let row = find((await doctorJSON(m.env)).doc, 'config');
    assert.equal(row.status, 'fail');
    assert.ok(row.detail.includes(hint), row.detail);
    const valid = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['pi:b'] } } } } }, 'steps:\n  - { id: fix }\n');
    row = find((await doctorJSON(valid.env)).doc, 'workspace yaml');
    assert.equal(row.status, 'pass');
    assert.ok(!row.detail.includes(hint));
  });
});
