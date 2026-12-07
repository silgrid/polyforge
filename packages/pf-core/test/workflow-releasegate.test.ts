// The release gate's rules: the shared vectors (conformance/tables/release-gate.json,
// replayed by the release lane's resolver too) and the gate's items over hub records.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../scripts/gen-contract.ts';
import {
  cutoffDecision, evaluateReleaseGate, frozenSince, knownRedVerdict, latestBatch, manualChecksOf, releasePlanOf,
  releaseTicketDraft, renderGateSection, replaceGateSection, rulingsProblems, stampOf,
  type GateInputs, type GateNote, type GateWorkItem,
} from '../src/workflow/releasegate.ts';

interface Vectors {
  batch_selection: { name: string; branch: string; items: GateWorkItem[]; want: { ok: boolean; code?: string; batch?: string; result?: string; main?: Record<string, string> } }[];
  known_red: { name: string; branch: string; now: string; items: GateWorkItem[]; want: { ok: boolean; blocking: string[]; waived: string[] } }[];
}

const vectors = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'release-gate.json'), 'utf8')) as Vectors;

test('release gate: the batch selection vectors', { timeout: 10_000 }, () => {
  assert.ok(vectors.batch_selection.length >= 10);
  for (const v of vectors.batch_selection) {
    const got = latestBatch(v.items, v.branch);
    assert.equal(got.ok, v.want.ok, v.name);
    if (v.want.ok) {
      assert.equal(got.batch, v.want.batch, v.name);
      assert.equal(got.result, v.want.result, v.name);
      assert.deepEqual(got.main, v.want.main, v.name);
    } else {
      assert.equal(got.code, v.want.code, v.name);
      assert.notEqual(got.reason, '', v.name);
    }
  }
});

test('release gate: the known-red vectors', { timeout: 10_000 }, () => {
  assert.ok(vectors.known_red.length >= 10);
  for (const v of vectors.known_red) {
    const got = knownRedVerdict(v.items, v.branch, stampOf(v.now)!);
    assert.equal(got.ok, v.want.ok, v.name);
    assert.deepEqual(got.blocking.map((e) => e.wi), v.want.blocking, v.name);
    assert.deepEqual(got.waived.map((e) => e.wi), v.want.waived, v.name);
  }
});

test('release gate: stamps need a zone', { timeout: 10_000 }, () => {
  assert.equal(stampOf('2026-12-07T10:00:00Z'), Date.UTC(2026, 11, 7, 10));
  assert.equal(stampOf('2026-12-07T12:00:00+02:00'), Date.UTC(2026, 11, 7, 10));
  for (const bad of ['2026-12-07T10:00:00', '2026-12-07', 'tomorrow', 12, null]) assert.equal(stampOf(bad), null, String(bad));
});

test('release gate: the version ticket plan is checked field by field', { timeout: 10_000 }, () => {
  assert.deepEqual(releasePlanOf({}), { plan: null, problems: [] });
  assert.deepEqual(releasePlanOf({ release: 'x' }).problems, ['release is not an object']);
  const ok = releasePlanOf({ release: { milestone: 'v2', cutoff_at: '2026-12-10T00:00:00Z', next: 'v3' } });
  assert.deepEqual(ok, { plan: { milestone: 'v2', cutoff_at: '2026-12-10T00:00:00Z', next: 'v3' }, problems: [] });
  const bad = releasePlanOf({ release: { cutoff_at: '12-10', next: '', frozen_at: 'no' } });
  assert.deepEqual(bad.problems, [
    'release.milestone is missing',
    'release.cutoff_at is not an RFC 3339 time with a zone',
    'release.frozen_at is not an RFC 3339 time with a zone',
    'release.next is empty',
  ]);
  assert.deepEqual(releasePlanOf({ release: { milestone: 'v2', next: 'v2' } }).problems, ['release.next names the version\'s own milestone']);
});

test('release gate: a draft version ticket is unbound and carries its milestone', { timeout: 10_000 }, () => {
  const d = releaseTicketDraft('v2');
  assert.equal(d.goal, '发版 v2');
  assert.deepEqual(d.attrs, { release: { milestone: 'v2' } });
  assert.match(d.content, /^## 范围\n/);
  assert.match(d.content, /\n## 已定\n/);
  assert.equal(rulingsProblems(d.content, 'v2', () => null).length, 0, 'the template holds no ruling');
});

test('release gate: the cutoff sends late tickets to the next version', { timeout: 10_000 }, () => {
  const now = Date.UTC(2026, 11, 7, 12);
  const plans = [{ milestone: 'v2', cutoff_at: '2026-12-07T11:00:00Z', next: 'v3' }, { milestone: 'v4', cutoff_at: '2026-12-07T11:00:00Z' }, { milestone: 'v5', cutoff_at: '2026-12-08T00:00:00Z', next: 'v6' }];
  assert.deepEqual(cutoffDecision('v2', plans, now, false), { milestone: 'v3', redirected: true, cutoff_at: '2026-12-07T11:00:00Z' });
  assert.deepEqual(cutoffDecision('v2', plans, now, true), { milestone: 'v2', redirected: false, cutoff_at: '' });
  assert.deepEqual(cutoffDecision('v4', plans, now, false), { milestone: null, redirected: true, cutoff_at: '2026-12-07T11:00:00Z' });
  assert.deepEqual(cutoffDecision('v5', plans, now, false), { milestone: 'v5', redirected: false, cutoff_at: '' });
  assert.deepEqual(cutoffDecision('v9', plans, now, false), { milestone: 'v9', redirected: false, cutoff_at: '' });
});

test('release gate: frozen from the earliest open version ticket that found its milestone finished', { timeout: 10_000 }, () => {
  const v = (id: string, status: string, frozen?: string): GateWorkItem => ({ id, status, attrs: { release: { milestone: id, ...(frozen ? { frozen_at: frozen } : {}) } } });
  assert.equal(frozenSince([v('a', 'draft')]), '');
  assert.equal(frozenSince([v('a', 'done', '2026-12-01T00:00:00Z'), v('b', 'needs_owner', '2026-12-07T00:00:00Z'), v('c', 'draft', '2026-12-06T00:00:00Z')]), '2026-12-06T00:00:00Z');
});

test('release gate: rulings are landed, deferred or released as is', { timeout: 10_000 }, () => {
  const content = [
    '## 范围', '', 'x', '', '## 已定', '',
    '- 换存储格式【已落地 #12】',
    '- 加日志【已落地 p#13】',
    '- 去掉旧命令【推迟 → v3】',
    '- 改默认值【推迟 -> #14】',
    '- 文档第 3 行与改动不符【照发】',
    '- 没标的一条',
    '- 推回自己【推迟 → v2】',
    '- 指向不存在的票【推迟 → #99】',
    '', '## 发版门禁', '', '- 不是已定',
  ].join('\n');
  const status: Record<string, string> = { '#12': 'done', 'p#13': 'running', '#14': 'draft' };
  const got = rulingsProblems(content, 'v2', (r) => status[r] ?? null);
  assert.equal(got.length, 4, got.join('\n'));
  assert.match(got[0]!, /p#13 还是 running/);
  assert.match(got[1]!, /没有标/);
  assert.match(got[2]!, /本版本自己的里程碑/);
  assert.match(got[3]!, /#99 不存在/);
});

test('release gate: manual checks are the acceptance items marked for one', { timeout: 10_000 }, () => {
  const c = '## 验收\n- AC1 runs (proof: x; expect: y)\n- AC2 the phone looks right [人工核对: review]\n- AC5 [人工核对] the sound plays\n';
  assert.deepEqual(manualChecksOf(c), ['AC2', 'AC5']);
});

function world(over: Partial<GateInputs> = {}): GateInputs {
  const release: GateWorkItem = { id: 'wi_r', slug: 'p#1', status: 'draft', milestone: 'v2', attrs: { release: { milestone: 'v2' } }, content: '## 已定\n\n- 一条【已落地 #2】\n' };
  return {
    release,
    milestoneItems: [release, { id: 'wi_2', slug: 'p#2', status: 'done', milestone: 'v2', content: '## 验收\n- AC1 x\n' }],
    batches: [{ id: 'wi_b', status: 'done', attrs: { integration_batch: { branch: 'main', result: 'green', closed_at: '2026-12-07T10:00:00Z', main: { app: 'a'.repeat(40) } } } }],
    knownReds: [],
    unresolvedNotes: [],
    notesOf: () => [],
    statusOf: (r) => (r === '#2' ? 'done' : null),
    branch: 'main',
    now: Date.UTC(2026, 11, 7, 12),
    ...over,
  };
}

test('release gate: a finished, green, settled milestone passes items 1–5', { timeout: 10_000 }, () => {
  const r = evaluateReleaseGate(world());
  assert.equal(r.pass, true, JSON.stringify(r.items));
  assert.deepEqual(r.items.map((i) => i.id), ['1', '2', '3', '4', '5']);
  assert.equal(r.milestoneFinished, true);
  assert.deepEqual(r.blockers, []);
  assert.equal(r.batch.batch, 'wi_b');
});

test('release gate: each item fails on its own and the report names it', { timeout: 10_000 }, () => {
  const fails = (inp: GateInputs) => evaluateReleaseGate(inp).items.filter((i) => !i.ok).map((i) => i.id);
  const base = world();
  // 1: a parked ticket of the milestone
  const parked = world({ milestoneItems: [...base.milestoneItems, { id: 'wi_3', slug: 'p#3', status: 'parked', milestone: 'v2' }] });
  assert.deepEqual(fails(parked), ['1']);
  assert.deepEqual(evaluateReleaseGate(parked).blockers, ['p#3']);
  assert.equal(evaluateReleaseGate(parked).milestoneFinished, false);
  // 1: a second open version ticket of the milestone
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, { id: 'wi_r2', status: 'draft', milestone: 'v2', attrs: { release: { milestone: 'v2' } } }] })), ['1']);
  // 1: not a version ticket at all
  assert.deepEqual(fails(world({ release: { ...base.release, attrs: {} } })), ['1']);
  // 2: the latest batch is red
  assert.deepEqual(fails(world({ batches: [...base.batches, { id: 'wi_b2', status: 'done', attrs: { integration_batch: { branch: 'main', result: 'red', closed_at: '2026-12-07T11:00:00Z', main: { app: 'b'.repeat(40) } } } }] })), ['2']);
  // 2: an open known red; then the same red under an expired waiver
  const red = (waived?: object): GateWorkItem => ({ id: 'wi_f', status: 'done', attrs: { known_red: { branch: 'main', state: 'open', ...(waived ? { waived } : {}) } } });
  assert.deepEqual(fails(world({ knownReds: [red()] })), ['2']);
  assert.deepEqual(fails(world({ knownReds: [red({ reason: 'r', by: 'u', until: '2026-12-07T11:00:00Z' })] })), ['2']);
  assert.deepEqual(fails(world({ knownReds: [red({ reason: 'r', by: 'u', until: '2026-12-08T00:00:00Z' })] })), []);
  // 3: an unresolved note; unreadable notes fail 3 and 5
  const note: GateNote = { id: 'n1', work_item_id: 'wi_2', title: '选了旧格式', state: 'pending' };
  assert.deepEqual(fails(world({ unresolvedNotes: [note] })), ['3']);
  assert.deepEqual(fails(world({ unresolvedNotes: null })), ['3', '5']);
  // 4: an untagged ruling
  assert.deepEqual(fails(world({ release: { ...base.release, content: '## 已定\n- 一条\n' } })), ['4']);
  // 5: a manual check without a record, then with an open one, then concluded
  const manual: GateWorkItem = { id: 'wi_4', slug: 'p#4', status: 'done', milestone: 'v2', content: '## 验收\n- AC1 x\n- AC2 y [人工核对: review]\n' };
  const rec: GateNote = { id: 'n2', work_item_id: 'wi_4', title: '人工核对 AC2: y', state: 'pending' };
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, manual] })), ['5']);
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, manual], unresolvedNotes: [rec], notesOf: () => [rec] })), ['5']);
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, manual], notesOf: () => [{ ...rec, state: 'agreed' }] })), []);
});

test('release gate: the section reads as a report and replaces itself in place', { timeout: 10_000 }, () => {
  const r = evaluateReleaseGate(world({ knownReds: [{ id: 'wi_f', slug: 'p#9', status: 'done', attrs: { known_red: { branch: 'main', state: 'open' } } }] }));
  const body = renderGateSection(r, '2026-12-07T12:00:00Z');
  assert.match(body, /^检查于 2026-12-07T12:00:00Z。/);
  assert.match(body, /\n- 不通过 2\. main 最新一批是绿的/);
  assert.match(body, /\n  - PF-RELEASE-KNOWN_RED：p#9（not fixed and not waived）/);
  const once = replaceGateSection('## 范围\n\nx\n\n## 已定\n\n- a【照发】\n', body);
  assert.match(once, /\n## 已定\n\n- a【照发】\n\n## 发版门禁\n\n检查于/);
  const twice = replaceGateSection(once, 'new');
  assert.equal(twice, '## 范围\n\nx\n\n## 已定\n\n- a【照发】\n\n## 发版门禁\n\nnew\n');
  assert.equal(replaceGateSection('## 发版门禁\n\nold\n\n## 后记\n\ny\n', 'new'), '## 发版门禁\n\nnew\n\n## 后记\n\ny\n');
});
