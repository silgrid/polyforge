import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TICKET_LANE_FIELDS } from '@polyforge/contract';
import { parseHeader } from '@polyforge/workflow/host';
import { inSession, noIndex, repoRoot, runPf, scratch, fakeStation, takeRequests, writeSimpleLane } from '../helpers.ts';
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

test('queue marks missing acceptance and missing analysis only on preparation tickets whose lane requires acceptance', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const lanes = join(sc.dir, 'lanes');
  writeSimpleLane(lanes, 'plain');
  writeSimpleLane(lanes, 'nolist', 'none');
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

test('shipped workflows/develop/LANE.md requires acceptance on tickets', { timeout: 20_000 }, async (t) => {
  const header = parseHeader(readFileSync(join(repoRoot, 'workflows', 'develop', 'LANE.md'), 'utf8'), 'develop', TICKET_LANE_FIELDS);
  assert.equal(header.lane, 'develop');
  assert.ok(header.acceptance === undefined || header.acceptance === 'required', String(header.acceptance));
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const item = { id: 'wi_dev', slug: 'polyforge#1', project: 'polyforge', status: 'draft', priority: 'normal', goal: 'shipped develop', bundle_name: 'develop', content: '## 背景\n\nan idea\n', created_at: 't' };
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm-1', workflows_dir: join(repoRoot, 'workflows'), custom_workflows_dir: join(sc.dir, 'custom'), jobs: [], queue: {} }) },
    'GET /aihub/api/v1/projects/polyforge': { status: 200, body: '{"name":"polyforge","status":"active"}' },
    'GET /aihub/api/v1/work-items?project=polyforge': { status: 200, body: JSON.stringify({ items: [item], total: 1 }) },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const expectReqs = [
    { method: 'GET', path: '/profiles' },
    { method: 'GET', path: '/aihub/api/v1/projects/polyforge' },
    { method: 'GET', path: '/aihub/api/v1/work-items?project=polyforge' },
    { method: 'GET', path: '/status' },
    { method: 'GET', path: '/status' },
  ];
  const human = await runPf(['queue'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.ok(human.stdout.includes('draft (需要交互：缺验收) (需要交互：未分析)'), human.stdout);
  assert.deepEqual(takeRequests(st), expectReqs);
  const json = await runPf(['--json', 'queue'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).items[0].acceptance_missing, true);
  assert.deepEqual(takeRequests(st), expectReqs);
});

test('queue renders WAITING-FOR column and child_failed mark; submit names waiting blockers and edge or child guidance by via', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const readyContent = '## Acceptance\n\n- AC1 x\n\n## 分析\n\n- report';
  const items = [
    { id: 'wi_pf', slug: 'alpha-pf', project: 'polyforge', status: 'ready', priority: 'normal', goal: 'failed child', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#2', status: 'failed', via: 'child' }, { slug: 'alpha#9', status: 'running', via: 'child' }] },
    { id: 'wi_pc', slug: 'alpha-pc', project: 'polyforge', status: 'ready', priority: 'normal', goal: 'canceled child', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#3', status: 'canceled', via: 'child' }] },
    { id: 'wi_pr', slug: 'alpha-pr', project: 'polyforge', status: 'ready', priority: 'normal', goal: 'running child', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#4', status: 'running', via: 'child' }] },
    { id: 'wi_pe', slug: 'alpha-pe', project: 'polyforge', status: 'ready', priority: 'normal', goal: 'failed edge', bundle_name: 'develop', content: readyContent, created_at: 't', waiting_for: [{ slug: 'alpha#5', status: 'failed' }] },
    { id: 'wi_none', slug: 'alpha-none', project: 'polyforge', status: 'ready', priority: 'normal', goal: 'unblocked', bundle_name: 'develop', content: readyContent, created_at: 't' },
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
  assert.ok(bySlug('alpha-pf').includes('ready (需要交互：子工单失败)') && bySlug('alpha-pf').includes('alpha#2 (child, failed), alpha#9 (child, running)'), human.stdout);
  assert.ok(bySlug('alpha-pc').includes('ready (需要交互：子工单失败)'), human.stdout);
  assert.ok(!bySlug('alpha-pr').includes('子工单失败') && !bySlug('alpha-pe').includes('子工单失败'), human.stdout);
  const json = await runPf(['--json', 'queue'], env);
  const rows = JSON.parse(json.stdout).items as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((r) => [r.slug, Boolean(r.child_failed)]), [['alpha-pf', true], ['alpha-pc', true], ['alpha-pr', false], ['alpha-pe', false], ['alpha-none', false]]);
  const lead = 'pf: CORE-409: pf-42 was not submitted — aihub refused the claim; nothing stays queued: work item has an unfinished blocking dependency or child; waiting for ';
  const tail = ' — wait until the blocker is merged (wrapped), then pf submit pf-42 again, ';
  for (const [waiting, expectStderr] of [
    [[{ slug: 'pf-3', status: 'failed' }], `${lead}pf-3 (failed)${tail}or remove the edge: pf file dep rm pf-3 pf-42\n`],
    [[{ slug: 'pf-7', status: 'running', via: 'child' }], `${lead}pf-7 (child, running)${tail}or detach the child: pf file edit pf-7 --parent ""\n`],
    [[{ slug: 'pf-3', status: 'ready' }, { slug: 'pf-7', status: 'failed', via: 'child' }], `${lead}pf-3 (ready), pf-7 (child, failed)${tail}or remove the edge: pf file dep rm pf-3 pf-42, or detach the child: pf file edit pf-7 --parent ""\n`],
  ] as Array<[Array<{ slug: string; status: string; via?: string }>, string]>) {
    submitWaiting = waiting;
    assert.deepEqual(await runPf(['submit', 'wi_abc'], { ...env, ...inSession }), { code: 1, stdout: '', stderr: expectStderr });
  }
});

test('queue still lists tickets on missing host lanes and reports WFC-123 only for preparation tickets when workflows_dir is set', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const lanes = join(sc.dir, 'lanes');
  writeSimpleLane(lanes, 'good');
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
  const expectRows = [['polyforge#7', 'feature-full'], ['polyforge#8', 'good'], ['polyforge#9', 'feature-full']];
  const human = await runPf(['queue'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.ok(human.stdout.startsWith('3 work item(s)\n'), human.stdout);
  for (const [slug, bundle] of expectRows) {
    const line = human.stdout.split('\n').find((l) => l.startsWith(slug + ' ')) ?? '';
    assert.ok(line.includes(bundle), `${slug} (${bundle}) missing in:\n${human.stdout}`);
  }
  assert.ok(human.stdout.includes('WFC-123: 1 queued work item(s) bound to a lane this host does not have'), human.stdout);
  assert.ok(human.stdout.includes('polyforge#7 (lane feature-full)') && !human.stdout.includes('polyforge#9 (lane'), human.stdout);
  const json = await runPf(['--json', 'queue'], env);
  assert.equal(json.code, 0, json.stderr);
  const doc = JSON.parse(json.stdout) as { items: Array<{ slug: string; bundle_name: string }>; lanes_missing: unknown };
  assert.deepEqual(doc.items.map((i) => [i.slug, i.bundle_name]), expectRows);
  assert.deepEqual(doc.lanes_missing, [{ id: 'wi_gone', slug: 'polyforge#7', bundle: 'feature-full', code: 'WFC-123' }]);
  workflowsDir = '';
  const noRoot = await runPf(['--json', 'queue'], env);
  assert.equal(noRoot.code, 0, noRoot.stderr);
  const noRootDoc = JSON.parse(noRoot.stdout) as { items: Array<{ slug: string; bundle_name: string }>; total: number };
  assert.equal(noRootDoc.total, 3);
  assert.deepEqual(noRootDoc.items.map((i) => [i.slug, i.bundle_name]), expectRows);
  assert.equal('lanes_missing' in noRootDoc, false);
});
