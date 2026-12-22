// prep.test.ts — the station's decision once an analysis round's task completed: needs_owner waiting for a person
// with the question list, or an independent plan review first; the hand-written analysis and the update round.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunOutcome, RunSpec } from '@polyforge/session/service';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { T, World, waitFor, writeLane } from './fixtures.ts';

const body = '## 背景\n\nthe ticket body\n\n## 验收\n\n- AC1 it works\n';

interface ReportParts {
  paths?: string;
  lane?: string;
  est?: string;
  comp?: string;
  found?: string;
  ac?: string;
  asks?: string;
  plan?: string;
  drop8?: boolean;
  item4?: string;
  brief?: string;
}

function report(p: ReportParts = {}): string {
  return [
    ...(p.brief === undefined ? [] : [p.brief]),
    '### 1. 改动范围', '', '- src/a.ts', '', p.est ?? '估算：app 新增 1 个文件、修改 2 个文件、单元 2 个', p.comp ?? '组件：1 个（core）',
    ...(p.found === undefined ? [] : [p.found]), p.paths ?? '涉及路径：app:src/a.ts', '',
    '### 2. 验收', '', p.ac ?? '- AC1 运行 (proof: `go test ./x`, run in app; expect: PASS) [能失败]', '',
    '### 3. 断言旧行为的已有测试与文档', '', '无', '', '### 4. 与其他未完成票的依赖或冲突', '', p.item4 ?? '无', '', '### 5. 相关记忆', '', '无', '',
    '### 6. 风险', '', '无', '', '### 7. 已定（原型验证）', '', '无', '',
    ...(p.drop8 ? [] : ['### 8. 问人清单', '', p.asks ?? '无', '']),
    '### 9. 建议车道', '', p.lane ?? '建议车道：develop', '', '改的是代码', '',
    '### 何时必须交回', '', '无',
    ...(p.plan === undefined ? [] : ['', '### 方案', '', p.plan]),
  ].join('\n');
}

const big = { est: '估算：app 新增 15 个文件、修改 10 个文件、单元 6 个', plan: '先做 A，再做 B。' };

/** A runner whose analysis tasks write `draft(mode, round)` through the narrow path and complete. */
function writingRunner(w: World, draft: (mode: string, round: number, n: number) => string): (s: AbortSignal, spec: RunSpec, n: number) => Promise<RunOutcome> {
  return async (_signal, spec, n) => {
    const tk = await w.tasks.show(spec.taskID);
    const res = await w.probeWrite(spec.taskID, draft(tk.spec.analysis_mode ?? '', tk.spec.analysis_round ?? 0, n));
    assert.equal(res.code, 200, res.body);
    return { result: { report: 'done', tokens: 5, tokenCapped: false }, err: null };
  };
}

async function world(content = body, over: Parameters<World['hub']['ticket']>[2] = {}): Promise<World> {
  const w = await new World().start();
  w.hub.ticket('wi_p', content, { status: 'draft', ...over });
  return w;
}

const settled = (w: World, wi = 'wi_p') => waitFor('the decision', () => w.hub.tickets.get(wi)!.status !== 'draft' && !w.face.rounds.has(wi), 20_000);

function patches(w: World): { transition?: { from: string; to: string }; lease_fence?: unknown; expected_updated_at?: string; content?: string }[] {
  return w.hub.calls.filter((c) => c.method === 'PATCH').map((c) => JSON.parse(c.body));
}

test('a clean report: one PATCH moves draft→needs_owner under the round, keeps the marker and posts the confirmation comment', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, () => report());
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.ok(t.content!.includes('pf:auto-analysis'), 'the marker stays until a person confirms');
    assert.ok(t.content!.includes('### 8. 问人清单'));
    const decision = patches(w).filter((p) => p.transition !== undefined);
    assert.equal(decision.length, 1);
    assert.deepEqual(decision[0]!.transition, { from: 'draft', to: 'needs_owner' });
    assert.ok(decision[0]!.lease_fence, 'the decision carries the round fence');
    assert.ok(decision[0]!.expected_updated_at, 'an edit after the read is refused, not decided over');
    assert.equal(w.hub.roundOf('wi_p'), undefined, 'the round is released');
    assert.deepEqual(w.hub.commentsOf('wi_p'), [
      'the goal\n\n等你确认。\n\n按建议放行：pf file analysis confirm wi_p；回答后重新分析：pf file analysis answer wi_p --content <回答>。',
    ]);
  } finally {
    await w.dispose();
  }
});

test('the confirmation comment opens with the analysis brief, or the ticket top brief; a missing line falls back to the title', T, async () => {
  const brief = (a: string) => `**做什么：** ${a}做\n**为什么：** ${a}因为\n**做完后：** ${a}完成`;
  const cases: [string, ReportParts, { content?: string; goal?: string }, string, boolean][] = [
    ['analysis brief', { brief: brief('新') }, {}, '**做什么：** 新做\n**为什么：** 新因为\n**做完后：** 新完成', false],
    ['ticket top brief', {}, { content: brief('旧') + '\n\n' + body }, '**做什么：** 旧做\n**为什么：** 旧因为\n**做完后：** 旧完成', false],
    ['missing a line', { brief: '**做什么：** 半\n**为什么：** 半' }, { goal: '标题一' }, '标题一', false],
  ];
  for (const [name, parts, over, head, hasAsks] of cases) {
    const w = await world(over.content ?? body, over.goal === undefined ? {} : { goal: over.goal });
    try {
      w.runner.custom = writingRunner(w, () => report(parts));
      await w.enqueue('wi_p');
      await settled(w);
      const c = w.hub.commentsOf('wi_p')[0]!;
      assert.ok(c.startsWith(head + '\n\n等你确认。'), name + ': ' + c);
      assert.equal(c.includes('\n\n- '), hasAsks, name + ': no question is invented for a missing brief');
    } finally {
      await w.dispose();
    }
  }
});

test('the report states its components and 底层: the facts are written under the round before the decision', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, () => report({ comp: '组件：2 个（app:web、core）', found: '底层：是（改了存储 schema）' }));
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.deepEqual(t.attrs, { components: ['app:core', 'app:web'], foundational: true });
    const order = w.hub.calls.map((c) => c.method + ' ' + c.path).filter((c) => c.endsWith('/analysis-facts') || c.startsWith('PATCH'));
    assert.deepEqual(order.slice(-2), ['PUT /api/v1/work-items/wi_p/analysis-facts', 'PATCH /api/v1/work-items/wi_p'], 'the facts land before the decision write');
  } finally {
    await w.dispose();
  }
});

test('item 4 names after #N: the decision writes no edge; the edges wait for confirmation', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, () => report({ item4: '- proj#3 改同一组件\n\n依赖：after #3, after #9' }));
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.deepEqual(w.hub.deps, []);
  } finally {
    await w.dispose();
  }
});

test('依赖：无, or a ticket sent to a person: no edge is written', T, async () => {
  const w = await world();
  try {
    w.hub.ticket('wi_q', body, { status: 'draft' });
    w.runner.custom = async (_s, spec) => {
      const tk = await w.tasks.show(spec.taskID);
      const asks = tk.spec.analysis_of === 'wi_q' ? '- [改变产品行为] 要不要改？；选项：A 改／B 不改；推荐：A' : '无';
      const res = await w.probeWrite(spec.taskID, report({ item4: tk.spec.analysis_of === 'wi_q' ? '依赖：after #3' : '依赖：无', asks }));
      assert.equal(res.code, 200, res.body);
      return { result: { report: 'done', tokens: 5, tokenCapped: false }, err: null };
    };
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    assert.equal((await w.enqueue('wi_q')).state, 'scheduled');
    await settled(w, 'wi_q');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.equal(w.hub.tickets.get('wi_q')!.status, 'needs_owner');
    assert.deepEqual(w.hub.deps, []);
  } finally {
    await w.dispose();
  }
});

test('a report without the 底层 line: no facts write, one log line saying why, the decision unchanged', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, () => report());
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.equal(w.hub.tickets.get('wi_p')!.attrs, undefined);
    assert.equal(w.hub.calls.filter((c) => c.path.endsWith('/analysis-facts')).length, 0);
    assert.ok(w.logs.some((l) => l.includes('analysis facts of wi_p: not written') && l.includes('底层')), w.logs.join('\n'));
  } finally {
    await w.dispose();
  }
});

/** A runner whose first `silent` analysis tasks end with a narration and write nothing; later ones write the report. */
function silentRunner(w: World, silent: number): (s: AbortSignal, spec: RunSpec, n: number) => Promise<RunOutcome> {
  let runs = 0;
  return async (_signal, spec) => {
    runs++;
    if (runs > silent) {
      const res = await w.probeWrite(spec.taskID, report());
      assert.equal(res.code, 200, res.body);
    }
    return { result: { report: runs > silent ? 'done' : '分析已经完成，结论见上。', tokens: 5, tokenCapped: false }, err: null };
  };
}

test('an analysis task that completes without writing the report is retried once under the same round', T, async () => {
  const w = await world();
  try {
    w.runner.custom = silentRunner(w, 1);
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.equal((await w.tasks.list()).length, 2, 'one retry, no more');
    assert.ok(w.hub.commentsOf('wi_p')[0]!.includes('等你确认。'));
    assert.ok(!w.hub.commentsOf('wi_p')[0]!.includes('[分析报告不完整]'), 'the retry wrote the report, so no empty-report question');
  } finally {
    await w.dispose();
  }
});

test('a redo of a ticket without an analysis: a task that leaves only the pending marker is retried once', T, async () => {
  const w = await world();
  try {
    w.runner.custom = silentRunner(w, 1);
    // the silent task may end before the route answers, so only the outcome is read
    await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: 'wi_p', project: 'proj' }));
    await settled(w);
    assert.equal((await w.tasks.list()).length, 2, 'one retry, no more');
    assert.ok(!w.hub.commentsOf('wi_p')[0]!.includes('[分析报告不完整]'), w.hub.commentsOf('wi_p')[0]);
  } finally {
    await w.dispose();
  }
});

test('a task that wrote any draft, even one with no numbered item, is not retried: its draft is decided as it stands', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, () => '1. 范围：只写了一行');
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    assert.equal((await w.tasks.list()).length, 1, 'no retry');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.ok(w.hub.content('wi_p').includes('1. 范围：只写了一行'), 'the draft stays');
    assert.ok(!w.logs.some((l) => l.includes('retried once')), w.logs.join('\n'));
  } finally {
    await w.dispose();
  }
});

test('a retry that again writes no report: the ticket waits on a person, the comment naming the two empty runs and the last words', T, async () => {
  const w = await world();
  try {
    w.runner.custom = silentRunner(w, 2);
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.equal((await w.tasks.list()).length, 2, 'the second empty run is not retried');
    const comments = w.hub.commentsOf('wi_p');
    assert.equal(comments.length, 1);
    assert.match(comments[0]!, /\[分析报告不完整\] 分析任务连续两次结束都没写出报告/);
    assert.match(comments[0]!, /分析已经完成，结论见上。/);
  } finally {
    await w.dispose();
  }
});

test('a question that names a trigger: needs_owner, the marker kept, one comment with the question and the two ways on', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, () => report({ asks: '- [改变产品行为] 默认开还是关？选项：A 开／B 关；推荐：B' }));
    await w.enqueue('wi_p');
    await settled(w);
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.ok(t.content!.includes('pf:auto-analysis'), 'the marker stays until a person decides');
    const c = w.hub.commentsOf('wi_p');
    assert.equal(c.length, 1);
    for (const s of ['等你确认。', '[改变产品行为] 默认开还是关', 'pf file analysis confirm wi_p', 'pf file analysis answer wi_p']) assert.ok(c[0]!.includes(s), s);
  } finally {
    await w.dispose();
  }
});

test('a draft written while the analysis task still runs keeps the ticket in draft; only the finished task moves it on', T, async () => {
  const w = await world();
  let written!: () => void;
  const wrote = new Promise<void>((r) => { written = r; });
  let finish!: () => void;
  const finished = new Promise<void>((r) => { finish = r; });
  try {
    w.runner.custom = async (_signal, spec) => {
      const res = await w.probeWrite(spec.taskID, report({ asks: '- [改变产品行为] 默认开还是关？选项：A 开／B 关；推荐：B' }));
      assert.equal(res.code, 200, res.body);
      written();
      await finished;
      return { result: { report: 'done', tokens: 5, tokenCapped: false }, err: null };
    };
    await w.enqueue('wi_p');
    await wrote;
    await new Promise((r) => setTimeout(r, 200));
    const mid = w.hub.tickets.get('wi_p')!;
    assert.equal(mid.status, 'draft', 'a half-written analysis is not yet anyone\'s to confirm');
    assert.ok(mid.content!.includes('pf:auto-analysis'), 'the draft is on the ticket');
    assert.ok(!patches(w).some((p) => p.transition), 'no write moved it while the task ran');
    finish();
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
  } finally {
    finish();
    await w.dispose();
  }
});

const stationAsks: [string, ReportParts, { waitingFor?: { slug: string; status: string }[]; source?: string; content?: string; attrs?: Record<string, unknown> }, string][] = [
  ['an acceptance line without a command and a result', { ac: '- AC1 只说了动作' }, {}, '[验收写不清] AC1'],
  ['a report missing its question list', { drop8: true }, {}, '[分析报告不完整] 缺第 8 项'],
  ['a blocker that failed', {}, { waitingFor: [{ slug: 'proj#9', status: 'failed' }] }, '[前置票取消或失败] 前置票 proj#9 是 failed'],
  ['an AI-started ticket nobody approved', {}, { source: 'ai' }, '[立项同意]'],
  ["the butler's ticket nobody approved", {}, { source: 'butler' }, '[立项同意]'],
  ['a ticket asking to see the plan', {}, { content: body + '\nconfirm_plan: true\n' }, '[要求过目方案]'],
];
for (const [name, parts, over, want] of stationAsks) {
  test(`${name}: the station adds it to the questions → needs_owner`, T, async () => {
    const { content, ...rest } = over;
    const w = await world(content ?? body, rest);
    try {
      w.runner.custom = writingRunner(w, () => report(parts));
      await w.enqueue('wi_p');
      await settled(w);
      assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
      assert.ok(w.hub.commentsOf('wi_p')[0]!.includes(want), w.hub.commentsOf('wi_p')[0]);
    } finally {
      await w.dispose();
    }
  });
}

test('an AI-started ticket a maintainer approved (the event says approved, not a note) still waits for confirmation', T, async () => {
  const w = await world(body, { source: 'ai', events: [{ type: 'status_changed', payload: { from: 'needs_owner', to: 'draft', note: '一条无关的备注' } }, { type: 'status_changed', payload: { from: 'needs_owner', to: 'draft', approved: true } }] });
  try {
    w.runner.custom = writingRunner(w, () => report());
    await w.enqueue('wi_p');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.ok(!w.hub.commentsOf('wi_p')[0]!.includes('[立项同意]'));
  } finally {
    await w.dispose();
  }
});

test("the butler's fix of what a step found (it names whose host claims it) needs no approval → waits for confirmation", T, async () => {
  const w = await world(body, { source: 'butler', attrs: { claim_for: { user: 'usr_1', reason: 'fixes:proj#3' } } });
  try {
    w.runner.custom = writingRunner(w, () => report());
    await w.enqueue('wi_p');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner', w.hub.commentsOf('wi_p').join('\n'));
  } finally {
    await w.dispose();
  }
});

test('a large change: an independent plan review task (round 1) under the same round; 通过 → waits for confirmation', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, (mode) => (mode === 'plan_review' ? '结论：通过\n\n- 没有必须改的点' : report(big)));
    await w.enqueue('wi_p');
    await settled(w);
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.ok(w.hub.commentsOf('wi_p')[0]!.includes('等你确认。'));
    assert.ok(/## 方案审查\n\n<!-- pf:plan-review task_[0-9a-f]+ round 1 -->\n\n结论：通过/.test(t.content!), t.content!);
    const specs = await w.tasks.list();
    assert.deepEqual(specs.map((s) => s.spec.analysis_mode ?? '').sort(), ['', 'plan_review']);
    const review = w.runner.specs.find((s) => s.prompt.includes('# 方案审查任务'));
    assert.ok(review !== undefined && review.prompt.includes('先做 A，再做 B。'), 'the reviewer reads the ticket with its plan');
  } finally {
    await w.dispose();
  }
});

test('a blocker that fails while the plan review runs: the passed review is decided afresh and asks about it', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, (mode) => {
      if (mode !== 'plan_review') return report(big);
      w.hub.tickets.get('wi_p')!.waitingFor = [{ slug: 'proj#9', status: 'failed' }];
      return '结论：通过\n\n- 没有必须改的点';
    });
    await w.enqueue('wi_p');
    await settled(w);
    assert.ok(w.hub.commentsOf('wi_p')[0]!.includes('[前置票取消或失败] 前置票 proj#9 是 failed'), w.hub.commentsOf('wi_p')[0]);
  } finally {
    await w.dispose();
  }
});

test('a plan review that does not pass: an update round, a second review, then needs_owner', T, async () => {
  const w = await world();
  try {
    w.runner.custom = writingRunner(w, (mode, round) => (mode === 'plan_review' ? `结论：改后通过\n\n- 第 ${round} 轮：补测试` : report(big)));
    await w.enqueue('wi_p');
    await settled(w);
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.ok(w.hub.commentsOf('wi_p')[0]!.includes('[方案审查未通过] 第 2 轮'), w.hub.commentsOf('wi_p')[0]);
    const modes = (await w.tasks.list()).map((s) => `${s.spec.analysis_mode ?? ''}:${s.spec.analysis_round ?? 0}`).sort();
    assert.deepEqual(modes, [':0', 'plan_review:1', 'plan_review:2', 'update:0']);
    assert.ok(w.runner.specs.some((s) => s.prompt.includes('# 本轮：更新分析')), 'the update round is told so');
  } finally {
    await w.dispose();
  }
});

test('a ticket that left draft while its analysis ran is left alone', T, async () => {
  const w = await world();
  try {
    w.runner.custom = async (_s, spec) => {
      await w.probeWrite(spec.taskID, report());
      w.hub.tickets.get('wi_p')!.status = 'canceled';
      return { result: { report: 'done', tokens: 5, tokenCapped: false }, err: null };
    };
    await w.enqueue('wi_p');
    await waitFor('the round ends', () => !w.face.rounds.has('wi_p') && w.hub.roundOf('wi_p') === undefined, 20_000);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'canceled');
    assert.equal(patches(w).filter((p) => p.transition !== undefined).length, 0);
  } finally {
    await w.dispose();
  }
});

test('an analysis a session wrote itself is decided at enqueue, no task', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n');
  try {
    const r = await w.req('POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_p', project: 'proj' }));
    assert.deepEqual(r.json, { outcome: 'needs_owner', state: 'decided' });
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.equal((await w.tasks.list()).length, 0);
    assert.equal(w.hub.roundOf('wi_p'), undefined);
  } finally {
    await w.dispose();
  }
});

test('a dated waiver (免分析) stands for the report: decided needs_owner at enqueue', T, async () => {
  const w = await world(body + '\n## 分析\n\n免分析（2026-12-07，owner）\n');
  try {
    const r = await w.req('POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_p', project: 'proj' }));
    assert.deepEqual(r.json, { outcome: 'needs_owner', state: 'decided' });
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
  } finally {
    await w.dispose();
  }
});

test('the update round after an answer: no archive, the draft updated in place, decided again', T, async () => {
  const marked = body + '\n## 已定\n\n- 用 B（2026-12-07，owner）\n\n## 分析\n\n<!-- pf:auto-analysis task_00000000000000aa unconfirmed -->\n\n' + report({ asks: '- [改变产品行为] 开还是关？推荐：B' }) + '\n';
  const w = await world(marked);
  try {
    w.runner.custom = writingRunner(w, () => report());
    const r = await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: 'wi_p', project: 'proj', mode: 'update' }));
    assert.equal(r.code, 200, r.body);
    assert.equal(r.json.state, 'scheduled');
    await settled(w);
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.ok(!t.content!.includes('## 历次分析'), 'nothing archived');
    assert.ok(t.content!.includes('- 用 B（2026-12-07，owner）'));
    assert.ok(w.runner.specs[0]!.prompt.includes('# 本轮：更新分析'));
    w.hub.tickets.get('wi_p')!.status = 'ready';
    const again = await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: 'wi_p', project: 'proj', mode: 'update' }));
    assert.equal(again.code, 409, 'only a ticket back in draft is updated');
  } finally {
    await w.dispose();
  }
});

test('a redo of a ready ticket takes it back to draft in the marker write, and the new analysis is decided afresh', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n', { status: 'ready' });
  try {
    w.runner.custom = writingRunner(w, () => report({ asks: '- [改变产品行为] 改成默认关？推荐：是' }));
    const r = await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: 'wi_p', project: 'proj' }));
    assert.equal(r.code, 200, r.body);
    const first = patches(w).find((p) => p.transition !== undefined)!;
    assert.deepEqual(first.transition, { from: 'ready', to: 'draft', note: 'analysis redo' });
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.ok(w.hub.content('wi_p').includes('## 历次分析'), 'the old analysis is archived');
  } finally {
    await w.dispose();
  }
});

test('a run sent back to draft: the station replans — the old analysis archived, the task told the branch is input, decided afresh', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n');
  try {
    w.runner.custom = writingRunner(w, () => report());
    await w.face.replan('wi_p');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.ok(w.hub.content('wi_p').includes('## 历次分析'), 'the old analysis is archived');
    assert.ok(w.runner.specs[0]!.prompt.includes('# 本轮：重新规划'), 'the task is told this is a replan');
    const t = (await w.tasks.list())[0]!;
    assert.equal(t.spec.analysis_mode, 'replan');
  } finally {
    await w.dispose();
  }
});

test('a replan of a work item on no lane that needs one is logged, nothing scheduled', T, async () => {
  const w = await world(body, { bundle: null });
  try {
    await w.face.replan('wi_p');
    assert.equal((await w.tasks.list()).length, 0);
    assert.ok(w.logs.some((l) => l.includes('replan analysis of wi_p')), w.logs.join('\n'));
  } finally {
    await w.dispose();
  }
});

/** A clone of repository app in the world's workspace whose conf declares docs_path=docs/. */
function appClone(w: World): void {
  mkdirSync(join(w.ws, '.repo', 'app', '.polyforge'), { recursive: true });
  writeFileSync(join(w.ws, '.repo', 'app', '.polyforge', 'verify-scope.conf'), 'docs_path=docs/\n');
}

test('a ticket filed for the analysis to suggest its lane: analyzed without a lane, then waits on a person to confirm the suggestion', T, async () => {
  const w = await world(body, { bundle: null, attrs: { prep_lane: 'suggest' } });
  try {
    w.runner.custom = writingRunner(w, () => report());
    assert.equal((await w.enqueue('wi_p')).state, 'scheduled');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner', 'a suggested lane is always a person\'s to confirm');
    assert.ok(w.hub.commentsOf('wi_p')[0]!.includes('[确认车道] 建议车道 develop：改的是代码'), w.hub.commentsOf('wi_p')[0]);
    assert.ok(w.runner.specs[0]!.prompt.includes('# 可用车道') && w.runner.specs[0]!.prompt.includes('`develop`'), 'the prompt lists the lanes');
  } finally {
    await w.dispose();
  }
});

test('a registration ticket (no lane, nothing left to the analysis) is not analyzed', T, async () => {
  const w = await world(body, { bundle: null });
  try {
    assert.equal((await w.enqueue('wi_p')).state, 'not_needed');
    assert.equal((await w.tasks.list()).length, 0);
  } finally {
    await w.dispose();
  }
});

test('a docs-only ticket whose change touches code: the bound lane breaks its own fits, a question for a person', T, async () => {
  const w = await world(body, { bundle: 'docs-only' });
  try {
    writeLane(w.wf, 'docs-only', 'fits:\n  conf_paths: docs_path\nsteps:\n  - { id: fix, run: session, brief: work.md }\n');
    appClone(w);
    w.runner.custom = writingRunner(w, () => report({ paths: '涉及路径：app:docs/guide.md, app:src/a.ts' }));
    await w.enqueue('wi_p');
    await settled(w);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    const c = w.hub.commentsOf('wi_p')[0]!;
    assert.ok(c.includes('[车道条件冲突] 绑定的车道 docs-only 不适用：app:src/a.ts 不在仓库 app 用 docs_path 声明的路径里；建议改绑 develop'), c);
  } finally {
    await w.dispose();
  }
});

test('a workspace lane whose fits the change meets can be suggested: only the confirmation is asked', T, async () => {
  const w = await world(body, { bundle: null, attrs: { prep_lane: 'suggest' } });
  try {
    mkdirSync(join(w.ws, '.polyforge', 'workflows'), { recursive: true });
    appClone(w);
    writeLane(join(w.ws, '.polyforge', 'workflows'), 'docs-only', 'fits:\n  conf_paths: docs_path\nsteps:\n  - { id: build, run: session, brief: work.md }\n');
    w.runner.custom = writingRunner(w, () => report({ paths: '涉及路径：app:docs/guide.md', lane: '建议车道：docs-only' }));
    await w.enqueue('wi_p');
    await settled(w);
    const c = w.hub.commentsOf('wi_p')[0]!;
    assert.ok(w.runner.specs[0]!.prompt.includes('`docs-only`：') && w.runner.specs[0]!.prompt.includes('改动只落在各仓库用 docs_path 声明的路径里'), 'the workspace lane and its fits are listed');
    assert.ok(c.includes('[确认车道] 建议车道 docs-only') && !c.includes('车道条件冲突'), c);
  } finally {
    await w.dispose();
  }
});
