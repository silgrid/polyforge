// The default workflow an ordinary `pf submit` binds to an unbound ticket in preparation.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializeWorkspace } from '@polyforge/workflow';
import { noIndex, runPf, scratch, startStation, type Answer, type Seen } from '../verbs-file/helpers.ts';
const T = { timeout: 20_000 };
const analysis = '## Acceptance\n\n- AC1 it works\n\n## 分析\n\n- fixture\n';
const bodyOnlyAcceptance = '## Acceptance\n\n- AC1 it works\n';
function ticket(status: string, extra: Record<string, unknown> = {}, content = analysis): string {
  return JSON.stringify({
    id: 'wi_abc', slug: 'pf-42', seq: 42, project: 'polyforge', goal: 'the goal', status, priority: 'normal',
    content, updated_at: 't1', ...extra,
  });
}
function writeLane(root: string, name: string, acceptance = 'required') {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: ${name}\nsummary: test lane\nacceptance: ${acceptance}\nsteps:\n  - { id: build, run: session, brief: steps/build.md }\n---\n`);
  writeFileSync(join(dir, 'steps', 'build.md'), `---\nname: build\ndescription: test\n---\n\nRun build.\n`);
}
function project(settings: unknown): Answer {
  return { status: 200, body: JSON.stringify({ id: 'prj_1', name: 'polyforge', settings, settings_rev: 1 }) };
}

async function fixture(t: { after(fn: () => Promise<void>): void }, wi: string, settings: Answer | undefined, extra: Record<string, Answer | ((s: Seen) => Answer)> = {}) {
  const sc = await scratch();
  const lanes = join(sc.dir, 'lanes');
  writeLane(lanes, 'develop');
  writeLane(lanes, 'micro');
  await initializeWorkspace(lanes, sc.ws);
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm1', workflows_dir: lanes, jobs: [], queue: {} }) },
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: wi },
    ...(settings ? { 'GET /aihub/api/v1/projects/polyforge': settings } : {}),
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: wi },
    'POST /aihub/api/v1/work-items/pf-42/transition': { status: 200, body: wi },
    'POST /analysis/enqueue': { status: 200, body: '{"state":"scheduled","task_id":"task_7"}' },
    'POST /jobs/pf-42/claim': { status: 200, body: JSON.stringify({ accepted: true, work_item_id: 'wi_abc', state: 'claimed', machine_id: 'm1', capsule_path: '/capsules/wi_abc' }) },
    ...extra,
  });
  t.after(async () => { await st.close(); sc.cleanup(); });
  return { sc, st, env: { ...sc.env, PF_DAEMON_SOCKET: st.socket } };
}

const routes = (seen: Seen[]) => seen.map((s) => `${s.method} ${s.path}`);
const patchBodies = (seen: Seen[]) => seen.filter((s) => s.method === 'PATCH').map((s) => JSON.parse(s.body));

test('submit keeps a ticket-named workflow over the project setting without reading settings', T, async (t) => {
  const { st, env } = await fixture(t, ticket('ready', { bundle_name: 'micro' }), { status: 500, body: 'must not be read' });
  const r = await runPf(['submit', 'pf-42'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.startsWith('submitted pf-42 (accepted by the local daemon)\n'), r.stdout);
  assert.equal(st.seen.filter((s) => s.path.startsWith('/aihub/api/v1/projects/')).length, 0);
  assert.equal(patchBodies(st.seen).length, 0);
  assert.ok(routes(st.seen).includes('POST /jobs/pf-42/claim'));
});

test('submit binds the project workflow, writes it with CAS, then readies and claims', T, async (t) => {
  const { st, env } = await fixture(t, ticket('draft'), project({ default_workflow: 'micro' }));
  const r = await runPf(['submit', 'pf-42'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.startsWith('submitted pf-42 (accepted by the local daemon)\n'), r.stdout);
  assert.deepEqual(patchBodies(st.seen), [{ bundle_name: 'micro', expected_updated_at: 't1' }]);
  const order = routes(st.seen);
  const settingsAt = order.indexOf('GET /aihub/api/v1/projects/polyforge');
  const patchAt = order.indexOf('PATCH /aihub/api/v1/work-items/wi_abc');
  const readyAt = order.indexOf('POST /aihub/api/v1/work-items/pf-42/transition');
  const claimAt = order.indexOf('POST /jobs/pf-42/claim');
  assert.ok(settingsAt >= 0 && settingsAt < patchAt && patchAt < readyAt && readyAt < claimAt, order.join('\n'));
});

test('submit falls back to develop when the project sets no default workflow', T, async (t) => {
  const { st, env } = await fixture(t, ticket('ready'), project({}));
  const r = await runPf(['submit', 'pf-42'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(patchBodies(st.seen), [{ bundle_name: 'develop', expected_updated_at: 't1' }]);
  assert.ok(routes(st.seen).includes('POST /jobs/pf-42/claim'));
});

test('submit refuses an unavailable project workflow, naming it and leaving the ticket untouched', T, async (t) => {
  const { st, env } = await fixture(t, ticket('draft'), project({ default_workflow: 'ghost' }));
  const r = await runPf(['submit', 'pf-42'], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ghost/);
  assert.equal(patchBodies(st.seen).length, 0);
  assert.equal(st.seen.filter((s) => s.path.includes('/transition')).length, 0);
  assert.equal(st.seen.filter((s) => s.path === '/jobs/pf-42/claim').length, 0);
});

test('submit refuses unreadable or invalid project settings without touching the ticket', T, async (t) => {
  for (const [label, settings, wantCode, want] of [
    ['unreadable', { status: 500, body: '{"code":"CORE-500","detail":"aihub down"}' }, 2, /CORE-500.*项目设置.*aihub down/],
    ['invalid', project({ default_workflow: '' }), 1, /项目设置.*Invalid project settings: settings\.default_workflow/],
  ] as const) {
    await t.test(label, async (st) => {
      const { st: station, env } = await fixture(st, ticket('draft'), settings as Answer);
      const r = await runPf(['submit', 'pf-42'], env);
      assert.equal(r.code, wantCode);
      assert.match(r.stderr, want);
      assert.match(r.stderr, /项目设置/);
      assert.equal(patchBodies(station.seen).length, 0);
      assert.equal(station.seen.filter((s) => s.path === '/jobs/pf-42/claim').length, 0);
    });
  }
});

test('submit missing analysis: draft and ready both bind, schedule analysis and stop before claiming', T, async (t) => {
  for (const status of ['draft', 'ready'] as const) {
    await t.test(status, async (st) => {
      const { st: station, env } = await fixture(st, ticket(status, {}, bodyOnlyAcceptance), project({ default_workflow: 'develop' }));
      const r = await runPf(['submit', 'pf-42'], env);
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /分析已安排：task_7/);
      assert.match(r.stderr, /已绑定 develop 并安排分析，本次没有提交/);
      const body = status === 'draft'
        ? { bundle_name: 'develop', expected_updated_at: 't1' }
        : { bundle_name: 'develop', expected_updated_at: 't1', transition: { from: 'ready', to: 'draft', note: 'pf submit' } };
      assert.deepEqual(patchBodies(station.seen), [body]);
      const enqueue = station.seen.find((s) => s.path === '/analysis/enqueue');
      assert.ok(enqueue);
      assert.deepEqual(JSON.parse(enqueue.body), { work_item_id: 'wi_abc', project: 'polyforge' });
      assert.equal(station.seen.filter((s) => s.path.includes('/transition')).length, 0);
      assert.equal(station.seen.filter((s) => s.path === '/jobs/pf-42/claim').length, 0);
    });
  }
});

test('submit stops without claiming when the bound workflow could not schedule analysis', T, async (t) => {
  const { st, env } = await fixture(t, ticket('draft', {}, bodyOnlyAcceptance), project({ default_workflow: 'develop' }), {
    'POST /analysis/enqueue': { status: 200, body: '{"state":"failed","detail":"held elsewhere"}' },
  });
  const r = await runPf(['submit', 'pf-42'], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /未安排分析：held elsewhere/);
  assert.match(r.stderr, /已绑定 develop，但分析没有安排成功，本次没有提交/);
  assert.match(r.stderr, /pf file analysis redo/);
  assert.deepEqual(patchBodies(st.seen), [{ bundle_name: 'develop', expected_updated_at: 't1' }]);
  assert.equal(st.seen.filter((s) => s.path === '/jobs/pf-42/claim').length, 0);
});

test('submit with --allow-no-analysis binds and claims without scheduling analysis', T, async (t) => {
  const { st, env } = await fixture(t, ticket('ready', {}, bodyOnlyAcceptance), project({ default_workflow: 'develop' }));
  const r = await runPf(['submit', 'pf-42', '--allow-no-analysis'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(patchBodies(st.seen), [{ bundle_name: 'develop', expected_updated_at: 't1' }]);
  assert.equal(st.seen.filter((s) => s.path === '/analysis/enqueue').length, 0);
  assert.ok(routes(st.seen).includes('POST /jobs/pf-42/claim'));
});

test('submit reports a PATCH refusal as AIHub gave it and hints retry only on CONTENT_STALE', T, async (t) => {
  for (const [reason, detail, retry] of [
    ['CONTENT_STALE', 'work item wi_abc changed since it was read', true],
    ['BUNDLE_FROZEN', 'the work item session holds its bundle', false],
  ] as const) {
    await t.test(reason, async (st) => {
      const refusal = { status: 409, body: JSON.stringify({ code: 'CORE-409', detail, extra: { reason } }) };
      const { st: station, env } = await fixture(st, ticket('draft'), project({ default_workflow: 'develop' }), { 'PATCH /aihub/api/v1/work-items/wi_abc': refusal });
      const r = await runPf(['submit', 'pf-42'], env);
      assert.equal(r.code, 1);
      assert.match(r.stderr, new RegExp(reason));
      assert.ok(r.stderr.includes(detail));
      assert.equal(r.stderr.includes('重新运行 pf submit'), retry);
      assert.equal(station.seen.filter((s) => s.path === '/jobs/pf-42/claim').length, 0);
      assert.equal(station.seen.filter((s) => s.path.includes('/transition')).length, 0);
    });
  }
});

test('submit does not bind excluded tickets: non-preparation, version, suggestion, --session, --adopt-capsule', T, async (t) => {
  for (const [label, wi, argv, expected] of [
    ['non-preparation', ticket('running'), ['submit', 'pf-42'], 'POST /jobs/pf-42/claim'],
    ['version ticket', ticket('draft', { attrs: { release: { milestone: 'v1' } } }), ['submit', 'pf-42'], 'POST /jobs/pf-42/claim'],
    ['suggestion ticket', ticket('draft', { attrs: { prep_lane: 'suggest' } }), ['submit', 'pf-42'], 'POST /jobs/pf-42/claim'],
    ['session claim', ticket('draft'), ['submit', 'pf-42', '--session'], 'POST /jobs/pf-42/session-claim'],
  ] as const) {
    await t.test(label, async (st) => {
      const extra: Record<string, Answer> = label === 'session claim'
        ? { 'POST /jobs/pf-42/session-claim': { status: 200, body: JSON.stringify({ slug: 'pf-42', machine_id: 'm1', work_item_id: 'wi_abc', state: 'claimed' }) } }
        : {};
      const { st: station, env } = await fixture(st, wi, { status: 500, body: 'must not be read' }, extra);
      const r = await runPf([...argv], env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(station.seen.filter((s) => s.path.startsWith('/aihub/api/v1/projects/')).length, 0);
      assert.equal(patchBodies(station.seen).length, 0);
      assert.ok(routes(station.seen).includes(expected), routes(station.seen).join('\n'));
    });
  }
  await t.test('adopt-capsule keeps its own binding without CAS or settings read', async (st) => {
    const adopt = { status: 200, body: JSON.stringify({ lane: 'micro', head: 'abcdef012345', source_work_item: 'old#1', current_step: 'build', workflow_status: 'running', steps_done: [], task_refs: [], wip_refs: [] }) };
    const { st: station, env } = await fixture(st, ticket('draft'), { status: 500, body: 'must not be read' }, {
      'POST /jobs/pf-42/adopt': adopt,
      'PATCH /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('draft', { bundle_name: 'micro' }) },
    });
    const r = await runPf(['submit', 'pf-42', '--adopt-capsule', 'chain.bundle'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(station.seen.filter((s) => s.path.startsWith('/aihub/api/v1/projects/')).length, 0);
    assert.deepEqual(patchBodies(station.seen), [{ bundle_name: 'micro' }]);
    assert.ok(routes(station.seen).includes('POST /jobs/pf-42/claim'));
  });
});
