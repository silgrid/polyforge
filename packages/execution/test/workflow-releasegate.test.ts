// The release gate's rules: the shared vectors (conformance/tables/release-gate.json,
// replayed by the release lane's resolver too) and the gate's items over hub records.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';
import { cutoffDecision, evaluateReleaseGate, frozenLandings, frozenSince, knownRedVerdict, latestBatch, manualChecksOf, rehearsalCoverage, replaceGateSection, rulingsProblems, unbatchedLandings, type GateInputs, type GateNote, type GateWorkItem } from '../src/workflow/releasegate.ts';
import { releasePlanOf, releaseTicketDraft, renderGateSection, setPlanEntries, stampOf } from '../../contract/index.ts';

interface Vectors {
  batch_selection: { name: string; branch: string; items: GateWorkItem[]; want: { ok: boolean; code?: string; batch?: string; result?: string; main?: Record<string, string> } }[];
  known_red: { name: string; branch: string; now: string; items: GateWorkItem[]; want: { ok: boolean; blocking: string[]; waived: string[] } }[];
  rehearsal: { name: string; branch: string; main: Record<string, string>; items: GateWorkItem[]; want: { ok: boolean; required?: boolean; code?: string; rehearsal?: string } }[];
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

test('release gate: the rehearsal vectors', { timeout: 10_000 }, () => {
  assert.ok(vectors.rehearsal.length >= 10);
  for (const v of vectors.rehearsal) {
    const got = rehearsalCoverage(v.items, v.branch, v.main);
    assert.equal(got.ok, v.want.ok, v.name);
    if (v.want.required !== undefined) assert.equal(got.required, v.want.required, v.name);
    if (v.want.code !== undefined) assert.equal(got.code, v.want.code, v.name);
    if (v.want.rehearsal !== undefined) assert.equal(got.rehearsal, v.want.rehearsal, v.name);
    if (!v.want.ok) assert.notEqual(got.reason, '', v.name);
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
  assert.deepEqual(releasePlanOf({ release: { milestone: 'v2' } }), { plan: { milestone: 'v2', branch: 'main' }, problems: [] });
  const content = '## 范围\n\nx\n\n## 版本计划\n\n- 主线分支：trunk\n- 加票截止: 2026-12-10T00:00:00Z\n- 下一版：v3\n\n## 已定\n\n- 下一版：不是计划\n';
  const ok = releasePlanOf({ release: { milestone: 'v2', frozen_at: '2026-12-09T00:00:00+08:00' } }, content);
  assert.deepEqual(ok, { plan: { milestone: 'v2', branch: 'trunk', cutoff_at: '2026-12-10T00:00:00Z', next: 'v3', frozen_at: '2026-12-09T00:00:00+08:00' }, problems: [] });
  // empty values leave the defaults
  assert.deepEqual(releasePlanOf({ release: { milestone: 'v2' } }, '## 版本计划\n- 主线分支：\n- 加票截止：\n- 下一版：\n').plan, { milestone: 'v2', branch: 'main' });
  const bad = releasePlanOf({ release: { frozen_at: 'no' } }, '## 版本计划\n- 加票截止：12-10\n- 下一班：v3\n- 主线分支：a\n- 主线分支：b\n');
  assert.deepEqual(bad.problems, [
    'release.milestone is missing',
    'release.frozen_at is not an RFC 3339 time with a zone',
    '## 版本计划：加票截止「12-10」不是带时区的 RFC 3339 时间',
    '## 版本计划：不认识「下一班」（只有 主线分支、加票截止、下一版）',
    '## 版本计划：「主线分支」写了两次',
  ]);
  assert.deepEqual(releasePlanOf({ release: { milestone: 'v2' } }, '## 版本计划\n- 下一版：v2\n').problems, ['## 版本计划：下一版写的是本版本自己的里程碑']);
});

test('release gate: a draft version ticket is unbound and carries its milestone', { timeout: 10_000 }, () => {
  const d = releaseTicketDraft('v2');
  assert.equal(d.goal, '发版 v2');
  assert.deepEqual(d.attrs, { release: { milestone: 'v2' } });
  assert.match(d.content, /^## 范围\n/);
  assert.deepEqual(releasePlanOf(d.attrs, d.content), { plan: { milestone: 'v2', branch: 'main' }, problems: [] });
  assert.match(d.content, /\n## 已定\n/);
  assert.equal(rulingsProblems(d.content, 'v2', () => null).length, 0, 'the template holds no ruling');
});

test('release gate: the cutoff sends late tickets to the next version', { timeout: 10_000 }, () => {
  const now = Date.UTC(2026, 11, 7, 12);
  const plans = [{ milestone: 'v2', branch: 'main', cutoff_at: '2026-12-07T11:00:00Z', next: 'v3' }, { milestone: 'v4', branch: 'main', cutoff_at: '2026-12-07T11:00:00Z' }, { milestone: 'v5', branch: 'main', cutoff_at: '2026-12-08T00:00:00Z', next: 'v6' }];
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
    rehearsals: [],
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
  // 1 and 3: a parked ticket of the milestone waits for a person
  const parked = world({ milestoneItems: [...base.milestoneItems, { id: 'wi_3', slug: 'p#3', status: 'parked', milestone: 'v2' }] });
  assert.deepEqual(fails(parked), ['1', '3']);
  assert.match(evaluateReleaseGate(parked).items[2]!.details.join('\n'), /p#3：parked/);
  // 1 only: a running ticket waits for nobody
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, { id: 'wi_3', slug: 'p#3', status: 'running', milestone: 'v2' }] })), ['1']);
  assert.deepEqual(evaluateReleaseGate(parked).blockers, ['p#3']);
  assert.equal(evaluateReleaseGate(parked).milestoneFinished, false);
  // 1: a second open version ticket of the milestone
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, { id: 'wi_r2', status: 'draft', milestone: 'v2', attrs: { release: { milestone: 'v2' } } }] })), ['1']);
  // 1: not a version ticket at all
  assert.deepEqual(fails(world({ release: { ...base.release, attrs: {} } })), ['1']);
  // 2: the latest batch is red
  assert.deepEqual(fails(world({ batches: [...base.batches, { id: 'wi_b2', status: 'done', attrs: { integration_batch: { branch: 'main', result: 'red', closed_at: '2026-12-07T11:00:00Z', main: { app: 'b'.repeat(40) } } } }] })), ['2']);
  // 2: an open known red; then the same red under an expired waiver
  const red = (waived?: object): GateWorkItem => ({ id: 'wi_f', status: 'done', attrs: { known_red: { branch: 'main', state: waived ? 'waived' : 'open', ...(waived ? { waived } : {}) } } });
  assert.deepEqual(fails(world({ knownReds: [red()] })), ['2']);
  assert.deepEqual(fails(world({ knownReds: [red({ reason: 'r', by: 'u', until: '2026-12-07T11:00:00Z' })] })), ['2']);
  assert.deepEqual(fails(world({ knownReds: [red({ reason: 'r', by: 'u', until: '2026-12-08T00:00:00Z' })] })), []);
  // 3: a ticket waiting for a person's answer; the version ticket itself is not counted
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, { id: 'wi_3', slug: 'p#3', status: 'needs_owner', milestone: 'v2' }] })), ['1', '3']);
  assert.deepEqual(fails(world({ release: { ...base.release, status: 'needs_owner' }, milestoneItems: [{ ...base.release, status: 'needs_owner' }, base.milestoneItems[1]!] })), []);
  // 4: an untagged ruling
  assert.deepEqual(fails(world({ release: { ...base.release, content: '## 已定\n- 一条\n' } })), ['4']);
  // 5: a manual check without a record fails; any record of it passes, whatever its mark; unreadable notes fail
  const manual: GateWorkItem = { id: 'wi_4', slug: 'p#4', status: 'done', milestone: 'v2', content: '## 验收\n- AC1 x\n- AC2 y [人工核对: review]\n' };
  const rec: GateNote = { id: 'n2', work_item_id: 'wi_4', title: '人工核对 AC2: y', state: 'open' };
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, manual] })), ['5']);
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, manual], notesOf: () => [rec] })), []);
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, manual], notesOf: () => [{ ...rec, state: 'handled' }] })), []);
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, manual], notesOf: () => null })), ['5']);
});

test('release gate 2e: a branch that rehearses releases only a commit its latest green rehearsal covers', { timeout: 10_000 }, () => {
  const pin = 'a'.repeat(40);
  const later = 'b'.repeat(40);
  const reh = (id: string, seq: number, result: string, closed: string, covers: string[]): GateWorkItem =>
    ({ id, seq, status: 'done', attrs: { rehearsal: { result, branch: 'main', closed_at: closed, repos: { app: { commit: covers[0], result, covers } } } } });
  const fails = (inp: GateInputs) => evaluateReleaseGate(inp).items.filter((i) => !i.ok).map((i) => i.id);
  // the branch rehearses, but its only rehearsal is red: refused
  const red = evaluateReleaseGate(world({ rehearsals: [reh('wi_h1', 1, 'red', '2026-12-07T11:00:00Z', [pin])] }));
  assert.deepEqual(red.items.filter((i) => !i.ok).map((i) => i.id), ['2']);
  assert.match(red.items[1]!.details.join('\n'), /^PF-RELEASE-REHEARSAL_NOT_GREEN：main 最近一次演练 wi_h1/);
  // green, but on a later head whose history back to its last release-path change does not reach the pin: refused
  assert.deepEqual(fails(world({ rehearsals: [reh('wi_h2', 2, 'green', '2026-12-07T11:00:00Z', [later])] })), ['2']);
  // green and covering the pin: passes, and the report names the rehearsal
  const ok = evaluateReleaseGate(world({ rehearsals: [reh('wi_h1', 1, 'red', '2026-12-07T09:00:00Z', [pin]), reh('wi_h2', 2, 'green', '2026-12-07T11:00:00Z', [later, pin])] }));
  assert.equal(ok.pass, true, JSON.stringify(ok.items));
  assert.match(renderGateSection(ok, '2026-12-07T12:00:00Z'), /\n演练：wi_h2（green，2026-12-07T11:00:00Z）覆盖发版提交。/);
  // a branch with no rehearsal record requires none, and says so
  const none = evaluateReleaseGate(world());
  assert.equal(none.pass, true);
  assert.equal(none.rehearsal?.required, false);
  assert.match(renderGateSection(none, '2026-12-07T12:00:00Z'), /\n演练：main 上没有演练记录，不要求演练。/);
  // no green batch: the rehearsal is not judged against anything
  assert.equal(evaluateReleaseGate(world({ batches: [] })).rehearsal, null);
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

test('release gate 2c: a landed ticket of the milestone must be in a finished batch of the branch', { timeout: 10_000 }, () => {
  const landed = (slug: string): GateWorkItem => ({ id: 'wi_' + slug, slug, status: 'done', milestone: 'v2', attrs: { integration: { state: 'landed' } } });
  const batch = (id: string, branch: string, status: string, landings: unknown): GateWorkItem =>
    ({ id, status, attrs: { integration_batch: { branch, result: 'green', closed_at: '2026-12-07T10:00:00Z', main: { app: 'a'.repeat(40) }, ...(landings === undefined ? {} : { landings }) } } });
  const items = [landed('p#2'), landed('p#3'), { id: 'wi_4', slug: 'p#4', status: 'done', milestone: 'v2' }, { ...landed('p#5'), status: 'canceled' }];
  const batches = [
    batch('wi_b1', 'main', 'done', [{ sha: 'a1', ticket: 'p#2', tickets: ['p#2'], how: 'record', at: '' }]),
    batch('wi_e1', 'epic/7', 'done', [{ sha: 'e1', ticket: 'p#3', tickets: ['p#3'], how: 'record', at: '' }]),
    batch('wi_b2', 'main', 'running', [{ sha: 'a2', ticket: 'p#3', tickets: ['p#3'], how: 'record', at: '' }]),
  ];
  assert.deepEqual(unbatchedLandings(items, batches, 'main'), ['p#3：落地了，但 main 上还没有一批包含它']);
  // a landing of several tickets counts for each of them
  assert.deepEqual(unbatchedLandings(items, [...batches, batch('wi_b3', 'main', 'done', [{ sha: 'a3', ticket: 'p#9', tickets: ['p#9', 'p#3'], how: 'message', at: '' }])], 'main'), []);
  // a batch whose record keeps no landings: not judged
  const old = unbatchedLandings(items, [batch('wi_b0', 'main', 'done', undefined), ...batches], 'main');
  assert.equal(old.length, 1);
  assert.match(old[0]!, /^p#3：落地是否进了批次判不了（1 个批次/);
});

test('release gate 2d: after the freeze every landing came through a lane', { timeout: 10_000 }, () => {
  const frozen = Date.UTC(2026, 11, 7, 10);
  const batch = (id: string, closed: string, landings: unknown): GateWorkItem =>
    ({ id, status: 'done', attrs: { integration_batch: { branch: 'main', result: 'green', closed_at: closed, main: { app: 'a'.repeat(40) }, ...(landings === undefined ? {} : { landings }) } } });
  const l = (sha: string, how: string, at: string, tickets: string[] = ['p#2']) => ({ sha, ticket: tickets[0] ?? '', tickets, how, at });
  // the landing's own time decides
  assert.deepEqual(frozenLandings([batch('wi_b', '2026-12-07T12:00:00Z', [
    l('aaaaaaaa1', 'message', '2026-12-07T09:00:00Z'),
    l('bbbbbbbb1', 'record', '2026-12-07T11:00:00Z'),
    l('cccccccc1', 'message', '2026-12-07T11:00:00Z'),
    l('dddddddd1', 'none', '2026-12-07T11:30:00Z', []),
  ])], 'main', frozen), [
    'wi_b cccccccc：封版后的落地没有经车道（message，p#2）',
    'wi_b dddddddd：封版后的落地没有经车道（none，无票）',
  ]);
  // no time: the batch's close decides (conservative), before the freeze it is not judged
  assert.deepEqual(frozenLandings([batch('wi_b', '2026-12-07T12:00:00Z', [l('aaaaaaaa1', 'message', '')]), batch('wi_a', '2026-12-07T09:00:00Z', [l('eeeeeeee1', 'message', '')])], 'main', frozen),
    ['wi_b aaaaaaaa：封版后的落地没有经车道（message，p#2）']);
  // an unreadable time, and a batch after the freeze without landings: not judged
  assert.deepEqual(frozenLandings([batch('wi_b', '2026-12-07T12:00:00Z', [l('ffffffff1', 'record', 'noon')]), batch('wi_c', '2026-12-07T12:00:00Z', undefined)], 'main', frozen), [
    'wi_b ffffffff：落地时间 noon 读不出来',
    'wi_c：封版后的批次没有落地清单，判不了',
  ]);
});

test('release gate: items 2c and 2d fail item 2', { timeout: 10_000 }, () => {
  const base = world();
  const late: GateWorkItem = { id: 'wi_5', slug: 'p#5', status: 'done', milestone: 'v2', attrs: { integration: { state: 'landed' } } };
  const fails = (inp: GateInputs) => evaluateReleaseGate(inp).items.filter((i) => !i.ok).map((i) => i.id);
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, late] })), ['2']);
  const withLanding = [{ ...base.batches[0]!, attrs: { integration_batch: { ...(base.batches[0]!.attrs!.integration_batch as object), landings: [{ sha: 'a', ticket: 'p#5', tickets: ['p#5'], how: 'message', at: '2026-12-07T09:30:00Z' }] } } }];
  assert.deepEqual(fails(world({ milestoneItems: [...base.milestoneItems, late], batches: withLanding })), []);
  const frozenRelease = { ...base.release, attrs: { release: { milestone: 'v2', frozen_at: '2026-12-07T09:00:00Z' } } };
  assert.deepEqual(fails(world({ release: frozenRelease, milestoneItems: [frozenRelease, ...base.milestoneItems.slice(1), late], batches: withLanding })), ['2']);
});

test('release gate: plan entries are set in place, the section added before the rulings when absent', { timeout: 10_000 }, () => {
  const d = releaseTicketDraft('v2');
  const set = setPlanEntries(d.content, { cutoff_at: '2026-12-10T00:00:00Z', next: 'v3' });
  assert.deepEqual(releasePlanOf(d.attrs, set).plan, { milestone: 'v2', branch: 'main', cutoff_at: '2026-12-10T00:00:00Z', next: 'v3' });
  assert.equal(set.split('\n').filter((l) => l.startsWith('- 加票截止')).length, 1);
  assert.deepEqual(releasePlanOf(d.attrs, setPlanEntries(set, { cutoff_at: '' })).plan, { milestone: 'v2', branch: 'main', next: 'v3' });
  const bare = setPlanEntries('## 范围\n\nx\n\n## 已定\n\n- a【照发】\n', { branch: 'trunk' });
  assert.equal(bare, '## 范围\n\nx\n\n## 版本计划\n\n- 主线分支：trunk\n- 加票截止：\n- 下一版：\n\n## 已定\n\n- a【照发】\n');
  assert.match(setPlanEntries('just text', { next: 'v9' }), /^just text\n\n## 版本计划\n\n- 主线分支：\n- 加票截止：\n- 下一版：v9\n$/);
  // a line the section lacks is added after its last entry
  assert.equal(setPlanEntries('## 版本计划\n\n- 主线分支：main\n\n## 已定\n', { next: 'v3' }), '## 版本计划\n\n- 主线分支：main\n- 下一版：v3\n\n## 已定\n');
});
