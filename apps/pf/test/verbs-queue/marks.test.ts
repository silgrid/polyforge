import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inSession, noIndex, runPf, scratch, fakeStation } from '../helpers.ts';
import { markNeedsInteraction, renderWITable, summaryRow, type WIView } from '../../src/verbs/queue/render.ts';

const row = (slug: string, waiting: { slug: string; status: string; via?: string }[]): WIView => ({
  id: 'wi_' + slug, slug, project: 'p', goal: 'g', status: 'ready', priority: 'normal', bundle_name: 'develop',
  content: '## 验收\n\n- AC1 x\n\n## 分析\n\nx\n', waiting_for: waiting as WIView['waiting_for'],
});

test('a parked dependency blocker marks 前置被搁置; a parked child, or a blocker still running, does not', async () => {
  const items = [row('p#1', [{ slug: 'p#9', status: 'parked' }]), row('p#2', [{ slug: 'p#8', status: 'parked', via: 'child' }]),
    row('p#3', [{ slug: 'p#7', status: 'running' }])];
  await markNeedsInteraction(items, () => null);
  assert.deepEqual(items.map((it) => it.blocker_parked), [true, false, false]);
  let out = '';
  renderWITable({ write: (c) => { out += String(c); } }, items);
  const lines = out.split('\n');
  assert.ok(lines.find((l) => l.startsWith('p#1'))!.includes('ready (前置被搁置)'), out);
  assert.ok(!lines.find((l) => l.startsWith('p#2'))!.includes('前置被搁置'), out);
  assert.equal(summaryRow(items[0]!).blocker_parked, true);
});

test("a main session's ticket needs its acceptance, never an analysis", async () => {
  const items = ['session', 'develop'].map((bundle_name): WIView => ({ ...row('p#1', []), status: 'draft', bundle_name, content: '' }));
  await markNeedsInteraction(items, () => null);
  assert.deepEqual(items.map((it) => [it.acceptance_missing, it.analysis_missing]), [[true, false], [true, true]]);
});

test('the merged summary document keeps a row\'s waiting_on, and sends none for a row without one', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const items = [{ id: 'wi_1', slug: 'polyforge#1', project: 'polyforge', status: 'ready', waiting_on: 'owner' },
    { id: 'wi_2', slug: 'polyforge#2', project: 'polyforge', status: 'ready' }];
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/summary?project=polyforge': { status: 200, body: JSON.stringify({ items, total: 2, next_cursor: '' }) },
  });
  try {
    const r = await runPf(['--json', 'queue', '--summary'], { ...sc.env, PF_DAEMON_SOCKET: st.socket }, { cwd: sc.ws });
    assert.equal(r.code, 0, r.stderr);
    const rows = JSON.parse(r.stdout).items as Record<string, unknown>[];
    assert.deepEqual(rows.map((it) => [it.slug, it.waiting_on, 'waiting_on' in it]), [['polyforge#1', 'owner', true], ['polyforge#2', undefined, false]]);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

function writeLane(root: string, name: string, acceptance?: string): void {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  const acc = acceptance ? `acceptance: ${acceptance}\n` : '';
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: ${name}\nsummary: test ${name}\n${acc}steps:\n  - { id: work, run: session, brief: steps/work.md }\n---\n`);
  writeFileSync(join(dir, 'steps', 'work.md'), '---\nname: work\ndescription: work\n---\n\nRun.\n');
}

test('queue marks missing acceptance and missing analysis only on preparation tickets whose lane requires acceptance', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const lanes = join(sc.dir, 'lanes');
  writeLane(lanes, 'plain');
  writeLane(lanes, 'nolist', 'none');
  const items = [
    { id: 'wi_none', slug: 'alpha-none', project: 'polyforge', status: 'draft', priority: 'normal', goal: 'neither', bundle_name: 'plain', content: null, created_at: 't' },
    { id: 'wi_acc', slug: 'alpha-acc', project: 'polyforge', status: 'draft', priority: 'normal', goal: 'acceptance only', bundle_name: 'plain', content: '## 验收\n\n- AC1 x', created_at: 't' },
    { id: 'wi_both', slug: 'alpha-both', project: 'polyforge', status: 'draft', priority: 'normal', goal: 'both sections', bundle_name: 'plain', content: '## Acceptance\n\n- AC1 x\n\n## 分析\n\n- report', created_at: 't' },
    { id: 'wi_exempt', slug: 'alpha-exempt', project: 'polyforge', status: 'draft', priority: 'normal', goal: 'lane none', bundle_name: 'nolist', content: null, created_at: 't' },
    { id: 'wi_run', slug: 'alpha-run', project: 'polyforge', status: 'running', priority: 'normal', goal: 'running', bundle_name: 'plain', content: 'prose', created_at: 't' },
    { id: 'wi_reg', slug: 'alpha-reg', project: 'polyforge', status: 'draft', priority: 'normal', goal: 'registration', bundle_name: null, content: null, created_at: 't' },
  ];
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm-1', workflows_dir: lanes, custom_workflows_dir: join(sc.dir, 'custom'), jobs: [], queue: {} }) },
    'GET /aihub/api/v1/projects/polyforge': { status: 200, body: '{"name":"polyforge","status":"active"}' },
    'GET /aihub/api/v1/work-items?project=polyforge': { status: 200, body: JSON.stringify({ items, total: items.length }) },
    'GET /aihub/api/v1/projects/polyforge/ready-queue': { status: 200, body: JSON.stringify({ items: [items[0], items[1]] }) },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const human = await runPf(['queue'], env);
  assert.equal(human.code, 0, human.stderr);
  const bySlug = (out: string, slug: string) => out.split('\n').find((l) => l.startsWith(slug + ' '))!;
  assert.ok(bySlug(human.stdout, 'alpha-none').includes('draft (需要交互：缺验收) (需要交互：未分析)'), human.stdout);
  assert.ok(bySlug(human.stdout, 'alpha-acc').includes('draft (需要交互：未分析)'), human.stdout);
  assert.ok(!bySlug(human.stdout, 'alpha-acc').includes('缺验收'), human.stdout);
  for (const slug of ['alpha-both', 'alpha-exempt', 'alpha-run', 'alpha-reg']) {
    assert.ok(!bySlug(human.stdout, slug).includes('需要交互'), `${slug}: ${human.stdout}`);
  }
  const ready = await runPf(['queue', '--project', 'polyforge', '--ready'], env);
  assert.equal(ready.code, 0, ready.stderr);
  assert.ok(bySlug(ready.stdout, 'alpha-none').includes('draft (需要交互：缺验收) (需要交互：未分析)'), ready.stdout);
  const json = await runPf(['--json', 'queue'], env);
  assert.equal(json.code, 0, json.stderr);
  const rows = JSON.parse(json.stdout).items as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((r) => [r.slug, Boolean(r.acceptance_missing), Boolean(r.analysis_missing)]), [
    ['alpha-none', true, true],
    ['alpha-acc', false, true],
    ['alpha-both', false, false],
    ['alpha-exempt', false, false],
    ['alpha-run', false, false],
    ['alpha-reg', false, false],
  ]);
});

test('queue renders WAITING-FOR column and child_failed mark; submit names edge or child removal guidance by via', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const readyContent = '## Acceptance\n\n- AC1 x\n\n## 分析\n\n- report';
  const items = [
    { id: 'wi_pf', slug: 'alpha-pf', project: 'polyforge', status: 'queued', priority: 'normal', goal: 'failed child', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#2', status: 'failed', via: 'child' }, { slug: 'alpha#9', status: 'running', via: 'child' }] },
    { id: 'wi_pc', slug: 'alpha-pc', project: 'polyforge', status: 'queued', priority: 'normal', goal: 'canceled child', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#3', status: 'canceled', via: 'child' }] },
    { id: 'wi_pr', slug: 'alpha-pr', project: 'polyforge', status: 'queued', priority: 'normal', goal: 'running child', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#4', status: 'running', via: 'child' }] },
    { id: 'wi_pe', slug: 'alpha-pe', project: 'polyforge', status: 'queued', priority: 'normal', goal: 'failed edge', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#5', status: 'failed' }] },
    { id: 'wi_none', slug: 'alpha-none', project: 'polyforge', status: 'queued', priority: 'normal', goal: 'unblocked', bundle_name: 'develop', content: readyContent, created_at: 't' },
  ];
  let submitWaiting: Array<{ slug: string; status: string; via?: string }> = [];
  const wiForSubmit = () => JSON.stringify({ id: 'wi_abc', slug: 'pf-42', seq: 42, project: 'polyforge', goal: 'g', status: 'ready', priority: 'normal', bundle_name: 'develop', content: readyContent, created_at: 't', updated_at: 't', waiting_for: submitWaiting });
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/projects/polyforge': { status: 200, body: '{"name":"polyforge","status":"active"}' },
    'GET /aihub/api/v1/work-items?project=polyforge': { status: 200, body: JSON.stringify({ items, total: items.length }) },
    'GET /aihub/api/v1/work-items/wi_abc': () => ({ status: 200, body: wiForSubmit() }),
    'GET /aihub/api/v1/work-items/pf-42': () => ({ status: 200, body: wiForSubmit() }),
    'POST /jobs/wi_abc/claim': { status: 409, body: '{"code":"CORE-409","detail":"work item has an unfinished blocking dependency or child","extra":{"reason":"DEPENDENCY_BLOCKED"}}' },
    'GET /workflow/status': { status: 200, body: '{"runs":[]}' },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const human = await runPf(['queue'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.ok(human.stdout.includes('WAITING-FOR'), human.stdout);
  const bySlug = (slug: string) => human.stdout.split('\n').find((l) => l.startsWith(slug + ' '))!;
  assert.ok(bySlug('alpha-pf').includes('queued (需要交互：子工单失败)') && bySlug('alpha-pf').includes('alpha#2 (child, failed), alpha#9 (child, running)'), human.stdout);
  assert.ok(bySlug('alpha-pc').includes('queued (需要交互：子工单失败)'), human.stdout);
  assert.ok(!bySlug('alpha-pr').includes('子工单失败') && !bySlug('alpha-pe').includes('子工单失败'), human.stdout);
  const json = await runPf(['--json', 'queue'], env);
  const rows = JSON.parse(json.stdout).items as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((r) => [r.slug, Boolean(r.child_failed)]), [['alpha-pf', true], ['alpha-pc', true], ['alpha-pr', false], ['alpha-pe', false], ['alpha-none', false]]);
  for (const [waiting, expectSuffix] of [
    [[{ slug: 'pf-3', status: 'failed' }], 'or remove the edge: pf file dep rm pf-3 pf-42\n'],
    [[{ slug: 'pf-7', status: 'running', via: 'child' }], 'or detach the child: pf file edit pf-7 --parent ""\n'],
    [[{ slug: 'pf-3', status: 'queued' }, { slug: 'pf-7', status: 'failed', via: 'child' }], 'or remove the edge: pf file dep rm pf-3 pf-42, or detach the child: pf file edit pf-7 --parent ""\n'],
  ] as Array<[Array<{ slug: string; status: string; via?: string }>, string]>) {
    submitWaiting = waiting;
    const r = await runPf(['submit', 'wi_abc'], { ...env, ...inSession });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.endsWith(expectSuffix), r.stderr);
  }
});

test('queue still lists tickets on missing host lanes and reports WFC-123 only for preparation tickets when workflows_dir is set', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const lanes = join(sc.dir, 'lanes');
  writeLane(lanes, 'good');
  const items = [
    { id: 'wi_gone', slug: 'polyforge#7', status: 'draft', project: 'polyforge', goal: 'g', bundle_name: 'feature-full', created_at: 't' },
    { id: 'wi_ok', slug: 'polyforge#8', status: 'draft', project: 'polyforge', goal: 'g', bundle_name: 'good', created_at: 't' },
    { id: 'wi_run', slug: 'polyforge#9', status: 'running', project: 'polyforge', goal: 'g', bundle_name: 'feature-full', created_at: 't' },
  ];
  let workflowsDir = lanes;
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /status': () => ({ status: 200, body: JSON.stringify({ machine_id: 'm-q', workflows_dir: workflowsDir, custom_workflows_dir: join(sc.dir, 'custom'), jobs: [], queue: {} }) }),
    'GET /aihub/api/v1/projects/polyforge': { status: 200, body: '{"name":"polyforge","status":"active"}' },
    'GET /aihub/api/v1/work-items?project=polyforge': { status: 200, body: JSON.stringify({ items, total: 3 }) },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const human = await runPf(['queue'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.ok(human.stdout.startsWith('3 work item(s)\n'), human.stdout);
  assert.ok(human.stdout.includes('WFC-123: 1 queued work item(s) bound to a lane this host does not have'), human.stdout);
  assert.ok(human.stdout.includes('polyforge#7 (lane feature-full)') && !human.stdout.includes('polyforge#9 (lane'), human.stdout);
  const json = await runPf(['--json', 'queue'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).lanes_missing, [{ id: 'wi_gone', slug: 'polyforge#7', bundle: 'feature-full', code: 'WFC-123' }]);
  workflowsDir = '';
  const noRoot = await runPf(['--json', 'queue'], env);
  assert.equal(noRoot.code, 0, noRoot.stderr);
  assert.equal(JSON.parse(noRoot.stdout).total, 3);
  assert.equal('lanes_missing' in JSON.parse(noRoot.stdout), false);
});
