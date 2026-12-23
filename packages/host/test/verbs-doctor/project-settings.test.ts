import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LANE_FORMAT } from '@polyforge/contract';
import { seams } from '../../src/verbs/doctor/seams.ts';
import { doctorJSON, fakeStation, find, initializeLanes, installLane, machine, settingsHub, Temps, writeLane } from './helpers.ts';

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
  const map: Record<string, Record<string, unknown>> = { polyforge: settings };
  const st = await fakeStation(t, { status: () => JSON.stringify({ machine_id: 'm-y', workflows_dir: wf, jobs: [], queue: {} }), hub: settingsHub(map, new Set(['polyforge'])) });
  const m = machine(t, st.socket, ['polyforge'], host);
  initializeLanes(m.ws.polyforge!, wf);
  return { ...m, wf, settings: map };
}

test('a valid step model and host default pass', T, async () => {
  const m = await settingsEnv('default_models = ["pi:covered"]', { workflows: { autopilot: { step: { fix: { models: ['pi:covered'] } } } } }, 'steps:\n  - { id: fix }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(status, 'pass', detail);
  assert.ok(!detail.includes('retired'), detail);
});

test('TestW78DoctorNamesAnUndeclaredParam', T, async () => {
  const m = await settingsEnv('', { workflows: { autopilot: { step: { fix: { params: { nope: 'x' } }, gate: { models: ['pi:c'] } } } } }, 'steps:\n  - { id: fix }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(status, 'warn');
  assert.ok(detail.includes('1 param value(s) set a param no lane of the set declares for its step') && detail.includes('project.polyforge.workflows.autopilot.step.fix.params.nope'), detail);
  assert.ok(detail.includes('1 stale key(s) name no step of an installed lane') && detail.includes('project.polyforge.workflows.autopilot.step.gate'), detail);
});

test('doctor warns on placeholder first candidates unless step models override them', T, async () => {
  const m = await settingsEnv('default_models = ["pi:example-gateway/model-a"]', {}, 'steps:\n  - { id: sync }\n  - { id: work }\n');
  let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('placeholder model') && row.detail.includes('polyforge/autopilot/sync') && row.detail.includes('polyforge/autopilot/work'), row.detail);
  m.settings.polyforge = { workflows: { autopilot: { step: {
    sync: { models: ['pi:prov/model-a'] }, work: { models: ['pi:prov/model-a'] },
  } } } };
  row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'pass', row.detail);
  assert.ok(!row.detail.includes('placeholder'));
});

test('doctor rejects a stored old project model key and names the key', T, async () => {
  for (const [key, settings] of [['settings.models', { models: ['pi:covered'] }], ['settings.task', { task: { models: ['pi:covered'] } }]] as const) {
    const m = await settingsEnv('', settings, 'steps:\n  - { id: fix }\n');
    const row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
    assert.equal(row.status, 'fail');
    assert.match(row.detail, /invalid project settings/);
    assert.ok(row.detail.includes(key), row.detail);
  }
});

test('TestDoctorCandidatePrefixAndClaudeTrigger', T, async () => {
  const lanes = 'steps:\n  - { id: fix }\n';
  const bad = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['claude-opus-5-5'] } } } } }, lanes);
  let row = find((await doctorJSON(bad.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /invalid project settings/);
  const bad2 = await settingsEnv('', { workflows: { autopilot: { step: { fix: { harness: 'claude', models: ['claude:claude-opus-5-5'] } } } } }, lanes);
  row = find((await doctorJSON(bad2.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /invalid project settings/);
  const good = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['claude:claude-opus-5-5', 'pi:prov/m'] } } } } }, lanes);
  row = find((await doctorJSON(good.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'pass', row.detail);
  const invalid = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['claude-opus-5-5'] } } } } }, lanes);
  row = find((await doctorJSON(invalid.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /invalid project settings/);
  const unreachable = await fakeStation(t, { status: () => JSON.stringify({ machine_id: 'm-y', workflows_dir: 'wf', jobs: [], queue: {} }), hub: () => ({ status: 503, body: '{"code":"DAEMON-503","detail":"unreachable"}' }) });
  row = find((await doctorJSON(machine(t, unreachable.socket, ['polyforge']).env)).doc, 'workspace yaml');
  assert.equal(row.status, 'skip');
  assert.match(row.detail, /^not run: project settings of polyforge could not be read: /);
});

test('doctor warns when an imported project settings file still waits for the maintainer', T, async () => {
  const m = await settingsEnv('', {}, 'steps:\n  - { id: fix }\n');
  const imports = join(m.env.POLYFORGE_DATA_DIR!, 'imports');
  mkdirSync(imports, { recursive: true });
  writeFileSync(join(imports, 'project-settings-test.json'), JSON.stringify({ pending: [
    { hub: 'default', project: 'polyforge', workspace: m.ws.polyforge!, settings: {} },
  ] }));
  const row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('请 maintainer 打开项目设置确认导入'), row.detail);
});

test('TestW433DoctorWorkspaceYamlJudgesTheWorkspaceLaneSet', T, async () => {
  const m = await settingsEnv('', { workflows: { autopilot: { step: { fix: { models: ['pi:b'] }, gate: { models: ['pi:c'] } } }, notes: { step: { draft: { models: ['pi:d'] } } } } }, 'steps:\n  - { id: fix }\n');
  const ws = m.ws.polyforge!;
  const notes = join(ws, '.polyforge', 'workflows', 'notes');
  mkdirSync(join(notes, 'steps'), { recursive: true });
  writeFileSync(join(notes, 'LANE.md'), '---\nformat: 1\nlane: notes\nsummary: test lane notes\nsteps:\n  - {id: draft, run: session, brief: steps/draft.md}\n---\n');
  writeFileSync(join(notes, 'steps', 'draft.md'), '---\nname: draft\ndescription: test definition draft\n---\n\nRun draft.\n');
  let row = find((await doctorJSON(m.env)).doc, 'workspace yaml');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('1 stale key(s)') && row.detail.includes('project.polyforge.workflows.autopilot.step.gate') && !row.detail.includes('project.polyforge.workflows.notes.step.draft'), row.detail);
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
  initializeLanes(ws, root);
  const user = join(ws, '.polyforge', 'workflows');
  const ff = join(user, 'feature-full');
  mkdirSync(join(ff, 'steps'), { recursive: true });
  writeFileSync(join(ff, 'LANE.md'), '---\nformat: 1\nlane: feature-full\nsummary: test lane feature-full\nsteps:\n  - {id: draft, run: session, brief: steps/draft.md}\n---\n');
  writeFileSync(join(ff, 'steps', 'draft.md'), '---\nname: draft\ndescription: test definition draft\n---\n\nRun draft.\n{{principles}}\n');
  writeLane(user, 'broken', 'steps:\n  - { id: fix, run: invalid }\n');
  const { status, detail } = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(status, 'warn');
  assert.ok(detail.includes('and 2 installed lane(s) across the mapped workspaces'), detail);
  assert.ok(!detail.includes('not initialized'), detail);
  assert.ok(detail.includes(join(user, 'broken', 'LANE.md')) && detail.includes('fix.run'), detail);
  assert.ok(!detail.includes('WFC-123'), detail);
});

test('TestW286DoctorEveryCellUnbound', T, async () => {
  seams.lookPath = () => (name) => '/usr/bin/' + name;
  const st = await fakeStation(t, { status: (p) => (p === '' || p === 'alpha' ? JSON.stringify({ machine_id: 'm', jobs: [], queue: {}, reload: {} }) : undefined), hub: () => ({ body: '{"items":[]}' }) });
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
    const st = await fakeStation(t, { status: () => '{"machine_id":"m","jobs":[],"queue":{}}', hub: settingsHub({}, new Set()) });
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

test('TestDoctorWorkflowLanesRow', T, async () => {
  const queued = '{"items":[{"id":"wi_gone","slug":"polyforge#7","status":"ready","project":"polyforge","goal":"g","bundle_name":"feature-full","created_at":"t"},{"id":"wi_ok","slug":"polyforge#8","status":"ready","project":"polyforge","goal":"g","bundle_name":"good","created_at":"t"}],"total":2}';
  const lanesStation = async (root: string) =>
    fakeStation(t, {
      status: () => JSON.stringify({ machine_id: 'm-l', workflows_dir: root, step_path: process.env.PATH, jobs: [], queue: {}, reload: {} }),
      hub: ({ path, query }) => (path.endsWith('/ready-queue') ? { body: '{"items":[],"running":[],"paused":[]}' } : query.get('status') === 'ready' ? { body: queued } : { body: '{"items":[]}' }),
    });
  let root = t.dir('c8-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  writeLane(root, 'broken', 'steps:\n  - { id: fix, run: invalid }\n');
  let row = find((await doctorJSON(machine(t, (await lanesStation(root)).socket, ['polyforge']).env)).doc, 'workflow lanes');
  assert.equal(row.status, 'fail');
  assert.ok(row.detail.includes(join(root, 'broken', 'LANE.md')) && row.detail.includes('fix.run'), row.detail);
  root = t.dir('c8-lanes-');
  writeLane(root, 'good', 'steps:\n  - { id: fix }\n');
  const m = machine(t, (await lanesStation(root)).socket, ['polyforge']);
  initializeLanes(m.ws.polyforge!, root);
  row = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes(`1 lane(s) in ${root} load under workflow contract ${LANE_FORMAT}`) && row.detail.includes('WFC-123') && row.detail.includes('polyforge#7 (lane feature-full)'), row.detail);
  writeLane(root, 'feature-full', 'steps:\n  - { id: fix }\n');
  installLane(m.ws.polyforge!, root, 'feature-full');
  row = find((await doctorJSON(m.env)).doc, 'workflow lanes');
  assert.equal(row.status, 'pass', row.detail);
  assert.ok(row.detail.includes('no work item in preparation is bound to a missing lane'));
  const { deadSocket } = await import('./helpers.ts');
  row = find((await doctorJSON(machine(t, deadSocket(t), ['polyforge']).env)).doc, 'workflow lanes');
  assert.equal(row.status, 'skip');
});
