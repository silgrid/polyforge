// prep.test.ts — the decision over a hand-written analysis: needs_owner with its question list, the facts write and
// the lane fits; no preparation task is spawned.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyDecision } from '../../src/analysis/prep.ts';
import { T, World, writeLane } from './fixtures.ts';

const body = '## 背景\n\nthe ticket body\n\n## 验收\n\n- AC1 it works\n';

interface ReportParts {
  paths?: string;
  lane?: string;
  est?: string;
  comp?: string;
  found?: string;
  ac?: string;
  asks?: string;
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
  ].join('\n');
}

async function world(content = body, over: Parameters<World['hub']['ticket']>[2] = {}): Promise<World> {
  const w = await new World().start();
  w.hub.ticket('wi_p', content, { status: 'draft', ...over });
  return w;
}

function patches(w: World): { transition?: { from: string; to: string }; lease_fence?: unknown; expected_updated_at?: string; content?: string }[] {
  return w.hub.calls.filter((c) => c.method === 'PATCH').map((c) => JSON.parse(c.body));
}

test('a clean hand-written report: one PATCH moves draft→needs_owner under the round and posts the confirmation comment', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n');
  try {
    const r = await w.enqueue('wi_p');
    assert.deepEqual(r, { state: 'decided', outcome: 'needs_owner' });
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.ok(t.content!.includes('### 8. 问人清单'));
    const decision = patches(w).filter((p) => p.transition !== undefined);
    assert.equal(decision.length, 1);
    assert.deepEqual(decision[0]!.transition, { from: 'draft', to: 'needs_owner' });
    assert.ok(decision[0]!.lease_fence, 'the decision carries the round fence');
    assert.ok(decision[0]!.expected_updated_at, 'an edit after the read is refused, not decided over');
    assert.equal(w.hub.roundOf('wi_p'), undefined, 'the round is released');
    assert.deepEqual(w.hub.commentsOf('wi_p'), [
      'the goal\n\n等你确认。\n\n要改就改正文：pf file edit wi_p --content @<文件> --bundle <当前车道>（写入后会转「等你确认」）；按建议放行：pf file analysis confirm wi_p。',
    ]);
    assert.equal((await w.tasks.list()).length, 0);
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
    const w = await world((over.content ?? body) + '\n## 分析\n\n' + report(parts) + '\n', over.goal === undefined ? {} : { goal: over.goal });
    try {
      await w.enqueue('wi_p');
      const c = w.hub.commentsOf('wi_p')[0]!;
      assert.ok(c.startsWith(head + '\n\n等你确认。'), name + ': ' + c);
      assert.equal(c.includes('\n\n- '), hasAsks, name + ': no question is invented for a missing brief');
    } finally {
      await w.dispose();
    }
  }
});

test('the report states its components and 底层: the facts are written under the round before the decision', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report({ comp: '组件：2 个（app:web、core）', found: '底层：是（改了存储 schema）' }) + '\n');
  try {
    await w.enqueue('wi_p');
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
  const w = await world(body + '\n## 分析\n\n' + report({ item4: '- proj#3 改同一组件\n\n依赖：after #3, after #9' }) + '\n');
  try {
    await w.enqueue('wi_p');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.deepEqual(w.hub.deps, []);
  } finally {
    await w.dispose();
  }
});

test('a lost analysis round leaves the ticket in draft and logs why', T, async () => {
  const w = await world(body);
  try {
    await w.face.rounds.register('wi_p', 'ana_0000000000000001');
    w.hub.rounds.delete('wi_p');
    const out = await applyDecision(w.face, 'wi_p', async () => ({ kind: 'needs_owner', asks: [] }));
    assert.deepEqual(out, { kind: 'skipped', why: 'round lost' });
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'draft');
    assert.ok(w.logs.some((l) => l.includes('the analysis round was lost')), w.logs.join('\n'));
  } finally {
    await w.dispose();
  }
});

test('a report without the 底层 line: no facts write, one log line saying why, the decision unchanged', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n');
  try {
    await w.enqueue('wi_p');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.equal(w.hub.tickets.get('wi_p')!.attrs, undefined);
    assert.equal(w.hub.calls.filter((c) => c.path.endsWith('/analysis-facts')).length, 0);
    assert.ok(w.logs.some((l) => l.includes('analysis facts of wi_p: not written') && l.includes('底层')), w.logs.join('\n'));
  } finally {
    await w.dispose();
  }
});

const stationAsks: [string, ReportParts, { waitingFor?: { slug: string; status: string }[]; source?: string; content?: string; attrs?: Record<string, unknown> }, string][] = [
  ['an acceptance line without a command and a result', { ac: '- AC1 只说了动作' }, {}, '[验收写不清] AC1'],
  ['a report missing its question list', { drop8: true }, {}, '[分析报告不完整] 缺第 8 项'],
  ['a question from item 8', { asks: '- [改变产品行为] 默认开还是关？选项：A 开／B 关；推荐：B' }, {}, '[改变产品行为] 默认开还是关'],
  ['a blocker that failed', {}, { waitingFor: [{ slug: 'proj#9', status: 'failed' }] }, '[前置票取消或失败] 前置票 proj#9 是 failed'],
  ['an AI-started ticket nobody approved', {}, { source: 'ai' }, '[立项同意]'],
  ["the butler's ticket nobody approved", {}, { source: 'butler' }, '[立项同意]'],
];
for (const [name, parts, over, want] of stationAsks) {
  test(`${name}: the station adds it to the questions → needs_owner`, T, async () => {
    const { content, ...rest } = over;
    const w = await world((content ?? body) + '\n## 分析\n\n' + report(parts) + '\n', rest);
    try {
      await w.enqueue('wi_p');
      assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
      assert.ok(w.hub.commentsOf('wi_p')[0]!.includes(want), w.hub.commentsOf('wi_p')[0]);
    } finally {
      await w.dispose();
    }
  });
}

test('an AI-started ticket a maintainer approved (the event says approved, not a note) still waits for confirmation', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n', { source: 'ai', events: [{ type: 'status_changed', payload: { from: 'needs_owner', to: 'draft', note: '一条无关的备注' } }, { type: 'status_changed', payload: { from: 'needs_owner', to: 'draft', approved: true } }] });
  try {
    await w.enqueue('wi_p');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    assert.ok(!w.hub.commentsOf('wi_p')[0]!.includes('[立项同意]'));
  } finally {
    await w.dispose();
  }
});

test("the butler's fix of what a step found (it names whose host claims it) needs no approval → waits for confirmation", T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n', { source: 'butler', attrs: { claim_for: { user: 'usr_1', reason: 'fixes:proj#3' } } });
  try {
    await w.enqueue('wi_p');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner', w.hub.commentsOf('wi_p').join('\n'));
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

test('a registration ticket (no lane, nothing left to the analysis) is not analyzed', T, async () => {
  const w = await world(body, { bundle: null });
  try {
    assert.equal((await w.enqueue('wi_p')).state, 'not_needed');
    assert.equal((await w.tasks.list()).length, 0);
  } finally {
    await w.dispose();
  }
});

/** A clone of repository app in the world's workspace whose conf declares docs_path=docs/. */
function appClone(w: World): void {
  mkdirSync(join(w.ws, '.repo', 'app', '.polyforge'), { recursive: true });
  writeFileSync(join(w.ws, '.repo', 'app', '.polyforge', 'verify-scope.conf'), 'docs_path=docs/\n');
}

test('a docs-only ticket whose change touches code: the bound lane breaks its own fits, a question for a person', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_p', body + '\n## 分析\n\n' + report({ paths: '涉及路径：app:docs/guide.md, app:src/a.ts' }) + '\n', { status: 'draft', bundle: 'docs-only' });
    writeLane(w.wf, 'docs-only', 'fits:\n  conf_paths: docs_path\nsteps:\n  - { id: fix, run: session, brief: work.md }\n');
    appClone(w);
    await w.enqueue('wi_p');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner');
    const c = w.hub.commentsOf('wi_p')[0]!;
    assert.ok(c.includes('[车道条件冲突] 绑定的车道 docs-only 不适用：app:src/a.ts 不在仓库 app 用 docs_path 声明的路径里；建议改绑 develop'), c);
  } finally {
    await w.dispose();
  }
});

test('a ticket filed for the analysis to suggest its lane waits on a person to confirm a hand-written suggestion', T, async () => {
  const w = await world(body + '\n## 分析\n\n' + report() + '\n', { bundle: null, attrs: { prep_lane: 'suggest' } });
  try {
    await w.enqueue('wi_p');
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'needs_owner', 'a suggested lane is always a person\'s to confirm');
    assert.ok(w.hub.commentsOf('wi_p')[0]!.includes('[确认车道] 建议车道 develop：改的是代码'), w.hub.commentsOf('wi_p')[0]);
  } finally {
    await w.dispose();
  }
});

test('a workspace lane whose fits the change meets can be suggested: only the confirmation is asked', T, async () => {
  const w = await new World().start();
  try {
    mkdirSync(join(w.ws, '.polyforge', 'workflows'), { recursive: true });
    appClone(w);
    writeLane(join(w.ws, '.polyforge', 'workflows'), 'docs-only', 'fits:\n  conf_paths: docs_path\nsteps:\n  - { id: build, run: session, brief: work.md }\n');
    w.hub.ticket('wi_p', body + '\n## 分析\n\n' + report({ paths: '涉及路径：app:docs/guide.md', lane: '建议车道：docs-only' }) + '\n', { status: 'draft', bundle: null, attrs: { prep_lane: 'suggest' } });
    await w.enqueue('wi_p');
    const c = w.hub.commentsOf('wi_p')[0]!;
    assert.ok(c.includes('[确认车道] 建议车道 docs-only') && !c.includes('车道条件冲突'), c);
  } finally {
    await w.dispose();
  }
});
