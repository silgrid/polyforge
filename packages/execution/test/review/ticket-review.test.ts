// The plan-review route: every machine check with its own missing piece, where each verdict lands, and what a refusal
// leaves behind (nothing: the body and the status stay).

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Identity } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { T, World, writeLane, type Ticket } from '../analysis/fixtures.ts';

const brief = '**做什么：** 做一件事\n**为什么：** 因为需要\n**做完后：** 事情可用';
const criterion = '- AC1 能跑 (proof: `npm test`; expect: 退出码 0)';
const scope = ['组件：2 个（app:web、core）', '底层：是（改了线协议）', '涉及路径：app:src/a.ts'];
const body = (over: { brief?: string; acceptance?: string; scope?: string[] } = {}) => [
  over.brief ?? brief, '## 背景\n\nx', `## 验收\n\n${over.acceptance ?? criterion}`,
  `## 分析\n\n### 1. 改动范围\n\n${(over.scope ?? scope).join('\n')}\n`].join('\n\n');
const without = (label: string) => scope.filter(line => !line.startsWith(label));
const conclusion = (verdict: string) => `审查方式：子代理\n结论：${verdict}\n\n- 漏了一个测试`;

async function world(t: TestContext) {
  const w = await new World().start();
  t.after(() => w.dispose());
  const ticket = (over: Partial<Ticket> = {}) => w.hub.ticket('proj#42', body(), { status: 'draft', source: 'human', ...over });
  const review = (request: { content?: string; skip?: string; by?: string }, identity?: Identity) =>
    w.req('POST', '/ticket/review', JSON.stringify({ work_item_id: 'proj#42', ...request }), identity);
  const writes = () => w.hub.calls.filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path.replace('/api/v1/', '')}`);
  return { w, ticket, review, writes };
}

const missing: [name: string, problem: RegExp, over: Partial<Ticket>][] = [
  ['三句说明', /缺三句说明/, { content: body({ brief: brief.split('\n').slice(0, 2).join('\n') }) }],
  ['验收', /没有验收条件/, { content: body({ acceptance: '待补' }) }],
  ['验收的命令', /AC1 没有写命令和预期/, { content: body({ acceptance: '- AC1 能跑 (expect: 退出码 0)' }) }],
  ['验收的预期', /AC1 没有写命令和预期/, { content: body({ acceptance: '- AC1 能跑 (proof: `npm test`)' }) }],
  ['改动范围', /没有「### 1. 改动范围」/, { content: body().replace('### 1. 改动范围', '### 改动') }],
  ['涉及路径', /缺「涉及路径：/, { content: body({ scope: without('涉及路径') }) }],
  ['组件', /缺「组件：/, { content: body({ scope: without('组件') }) }],
  ['底层', /缺「底层：/, { content: body({ scope: without('底层') }) }],
  ['本机可用的绑定工作流', /绑定的工作流 gone 在本机不可用/, { bundle: 'gone' }],
  ['没有失败的前置票', /前置票 proj#7 是 failed/, { blockers: [{ slug: 'proj#7', status: 'failed' }, { slug: 'proj#8', status: 'running' },
    { slug: 'proj#9', status: 'canceled', kind: 'follows_up' }] }],
];
for (const [name, problem, over] of missing) {
  test(`缺${name}：只报这一项，正文和状态不变`, T, async t => {
    const { w, ticket, review, writes } = await world(t);
    const before = structuredClone(ticket(over));
    for (const request of [{ content: conclusion('通过') }, { content: conclusion('退回') }, { skip: '小改，不用审' }]) {
      const r = await review(request);
      assert.equal(r.code, 409, r.body);
      assert.equal(r.json.code, 'DAEMON-409');
      assert.equal(r.json.extra.reason, 'REVIEW_CHECKS');
      assert.equal(r.json.extra.problems.length, 1, r.body);
      assert.match(r.json.extra.problems[0], problem);
      assert.match(r.json.detail, problem);
    }
    assert.deepEqual(writes(), []);
    assert.deepEqual(w.hub.tickets.get('proj#42'), before);
  });
}

test('工作流不适用这次改动的路径：报出路径；路径对了就过', T, async t => {
  const { w, ticket, review } = await world(t);
  writeLane(w.wf, 'docs', 'fits: { conf_paths: docs_path }\nsteps:\n  - { id: build, run: session, brief: work.md }\n');
  const clone = join(w.ws, '.repo', 'app');
  mkdirSync(join(clone, '.git'), { recursive: true });
  mkdirSync(join(clone, '.polyforge'));
  writeFileSync(join(clone, '.polyforge', 'verify-scope.conf'), 'docs_path=docs/\n');
  ticket({ bundle: 'docs' });
  const refused = await review({ content: conclusion('通过') });
  assert.match(refused.json.extra.problems.join('\n'), /^工作流 docs 不适用：app:src\/a\.ts/);
  ticket({ bundle: 'docs', content: body().replace('app:src/a.ts', 'app:docs/a.md') });
  assert.equal((await review({ content: conclusion('通过') })).code, 200);
});

test('前置票取消了：草稿、等你确认和就绪的票都报出来', T, async t => {
  const { ticket, review, writes } = await world(t);
  for (const status of ['draft', 'needs_owner', 'ready']) {
    ticket({ status, blockers: [{ slug: 'proj#7', status: 'canceled' }] });
    assert.match((await review({ skip: '不用审' })).json.detail, /前置票 proj#7 是 canceled/, status);
  }
  assert.deepEqual(writes(), []);
});

test('一次报出所有没过的检查', T, async t => {
  const { ticket, review } = await world(t);
  ticket({ content: '## 背景\n\nx\n', bundle: 'gone' });
  const { problems } = (await review({ content: conclusion('通过') })).json.extra;
  assert.equal(problems.length, 4, problems.join('\n'));
});

for (const from of ['draft', 'needs_owner', 'ready']) {
  for (const [word, verdict, to] of [['通过', 'pass', 'needs_owner'], ['改后通过', 'revise', 'draft'], ['退回', 'reject', 'draft']] as const) {
    test(`${from} 的票审查「${word}」落在 ${to}，事实写在票上`, T, async t => {
      const { w, ticket, review, writes } = await world(t);
      ticket({ status: from });
      const r = await review({ content: conclusion(word) });
      assert.equal(r.code, 200, r.body);
      assert.deepEqual(r.json, { work_item_id: 'proj#42', slug: 'proj#42', status: to, verdict });
      const now = w.hub.tickets.get('proj#42')!;
      assert.equal(now.status, to);
      assert.deepEqual(now.attrs, { components: ['app:core', 'app:web'], foundational: true });
      assert.equal(now.content, `${body()}\n## 方案审查\n\n${conclusion(word)}\n`);
      assert.deepEqual(writes(), ['POST leases/analysis/acquire', 'PUT work-items/proj%2342/analysis-facts', 'POST leases/analysis/release',
        'PATCH work-items/proj%2342', ...(to === 'needs_owner' ? ['POST work-items/proj%2342/comments'] : [])]);
      assert.deepEqual(w.hub.commentsOf('proj#42'), to === 'needs_owner' ? [`${brief}\n\n等你确认。`] : []);
      assert.equal(w.hub.roundOf('proj#42'), undefined, 'the lease is released');
    });
  }
}

test('再审一次替换原来那一节，其他正文不动', T, async t => {
  const { w, ticket, review } = await world(t);
  ticket({ content: body() + '\n## 方案审查\n\n结论：退回\n\n- 旧的\n\n## 备注\n\n留着\n' });
  const r = await review({ content: '## 方案审查\n\n**结论：通过**' });
  assert.equal(r.json.verdict, 'pass', r.body);
  assert.equal(w.hub.content('proj#42'), body() + '\n## 方案审查\n\n**结论：通过**\n\n## 备注\n\n留着\n');
});

test('免审查记下日期、人和原话，转等你确认', T, async t => {
  const { w, ticket, review } = await world(t);
  ticket();
  w.face.ports.now = () => new Date('2026-12-23T18:00:00Z');
  const r = await review({ skip: '就改一行，\n不用审', by: 'usr_o' });
  assert.deepEqual([r.json.verdict, r.json.status], ['waived', 'needs_owner'], r.body);
  assert.ok(w.hub.content('proj#42').endsWith('\n## 方案审查\n\n免审查（2026-12-23，usr_o）：就改一行， 不用审\n'), w.hub.content('proj#42'));
});

test('没绑工作流的票按项目的默认工作流检查，只在通过和免审查时绑上', T, async t => {
  const { w, ticket, review } = await world(t);
  writeLane(w.wf, 'mine', 'steps:\n  - { id: build, run: session, brief: work.md }\n');
  writeProjectSettings(w.configPath, 'default', 'proj', { default_workflow: 'mine' });
  ticket({ bundle: null });
  const sent = await review({ content: conclusion('退回') });
  assert.deepEqual([sent.code, sent.json.bound_bundle, w.hub.tickets.get('proj#42')!.bundle], [200, undefined, null]);
  for (const request of [{ content: conclusion('通过') }, { skip: '不用审' }]) {
    ticket({ bundle: null });
    const r = await review(request);
    assert.deepEqual([r.code, r.json.bound_bundle, w.hub.tickets.get('proj#42')!.bundle], [200, 'mine', 'mine'], r.body);
  }
  writeProjectSettings(w.configPath, 'default', 'proj', { default_workflow: 'gone' });
  ticket({ bundle: null });
  assert.match((await review({ skip: '不用审' })).json.detail, /默认工作流 gone 在本机不可用/);
  const file = writeProjectSettings(w.configPath, 'default', 'proj', { default_workflow: 7 });
  const unusable = await review({ skip: '不用审' });
  assert.equal(unusable.json.code, 'DAEMON-414');
  assert.ok(unusable.json.detail.includes('无法确定默认工作流') && unusable.json.detail.includes(file), unusable.body);
  assert.deepEqual([w.hub.tickets.get('proj#42')!.status, w.hub.tickets.get('proj#42')!.bundle], ['draft', null]);
});

test('项目没设默认工作流：绑 develop', T, async t => {
  const { w, ticket, review } = await world(t);
  ticket({ bundle: null });
  const r = await review({ content: conclusion('通过') });
  assert.deepEqual([r.code, r.json.bound_bundle, w.hub.tickets.get('proj#42')!.bundle], [200, 'develop', 'develop'], r.body);
});

test('票自己指定的工作流优先于项目默认', T, async t => {
  const { w, ticket, review } = await world(t);
  writeLane(w.wf, 'mine', 'steps:\n  - { id: build, run: session, brief: work.md }\n');
  writeProjectSettings(w.configPath, 'default', 'proj', { default_workflow: 'gone' });
  ticket({ bundle: 'mine' });
  const r = await review({ content: conclusion('通过') });
  assert.deepEqual([r.code, r.json.bound_bundle, w.hub.tickets.get('proj#42')!.bundle], [200, undefined, 'mine'], r.body);
});

test('另一台机器正占着分析租约：什么都不写；租约到期后重跑就过', T, async t => {
  const { w, ticket, review } = await world(t);
  const before = structuredClone(ticket());
  await w.hub.clientFor('m_other').acquireLease('analysis', { request_id: 'rev_other', work_item: 'proj#42' });
  const r = await review({ content: conclusion('通过') });
  assert.equal(r.code, 409, r.body);
  assert.match(r.json.detail, /另一次审查占着.*m_other/);
  assert.deepEqual(w.hub.tickets.get('proj#42'), before);
  w.hub.clockMs = Date.now() + 301_000;
  assert.equal((await review({ content: conclusion('通过') })).code, 200);
});

test('写事实失败：正文和状态不变，租约放掉；重跑就过', T, async t => {
  const { w, ticket, review, writes } = await world(t);
  const before = structuredClone(ticket());
  const failing = t.mock.method(w.hub.client, 'writeAnalysisFacts', async () => { throw new PfError('CORE-500', 'store is down'); });
  const r = await review({ content: conclusion('通过') });
  assert.equal(r.json.code, 'CORE-500', r.body);
  assert.deepEqual(writes(), ['POST leases/analysis/acquire', 'POST leases/analysis/release']);
  assert.deepEqual([w.hub.tickets.get('proj#42'), w.hub.roundOf('proj#42')], [before, undefined]);
  failing.mock.restore();
  assert.equal((await review({ content: conclusion('通过') })).code, 200);
});

test('审查期间票被改过：不覆盖，状态不变；重跑就过', T, async t => {
  const { w, ticket, review } = await world(t);
  ticket({ content: body().replace('x', 'the body before the write') });
  w.hub.staleOnce = 'proj#42';
  const r = await review({ content: conclusion('通过') });
  assert.equal(r.code, 409, r.body);
  assert.match(r.json.detail, /审查期间被改过/);
  assert.match(w.hub.content('proj#42'), /owner edited/);
  assert.doesNotMatch(w.hub.content('proj#42'), /方案审查/);
  assert.equal(w.hub.tickets.get('proj#42')!.status, 'draft');
  assert.deepEqual(w.hub.commentsOf('proj#42'), []);
  assert.equal((await review({ content: conclusion('通过') })).code, 200);
});

test('主机正在关闭：报错，正文和状态不变', T, async t => {
  const { w, ticket, review, writes } = await world(t);
  const before = structuredClone(ticket());
  await w.close();
  const r = await review({ content: conclusion('通过') });
  assert.deepEqual([r.code, r.json.code], [410, 'DAEMON-410'], r.body);
  assert.deepEqual(writes(), []);
  assert.deepEqual(w.hub.tickets.get('proj#42'), before);
});

test('步骤、任务和管家的令牌被拒', T, async t => {
  const { w, ticket, review, writes } = await world(t);
  ticket();
  const step = w.stepIdentity('proj#42');
  assert.ok(step.kind === 'step');
  for (const identity of [step, w.taskIdentity('task_0123456789abcdef'), { kind: 'butler', claims: { ...step.claims, kind: 'butler' } } as Identity]) {
    const r = await review({ content: conclusion('通过') }, identity);
    assert.deepEqual([r.code, r.json.code], [403, 'DAEMON-403'], identity.kind);
  }
  assert.deepEqual(writes(), []);
});

test('已经在跑、已结束的票和版本票不能审', T, async t => {
  const { ticket, review, writes } = await world(t);
  for (const status of ['running', 'paused', 'parked', 'wrapping', 'done', 'canceled', 'failed']) {
    ticket({ status });
    assert.match((await review({ skip: '不用审' })).json.detail, new RegExp(`是 ${status}`));
  }
  ticket({ attrs: { release: { milestone: 'v1' } } });
  assert.match((await review({ skip: '不用审' })).json.detail, /版本票/);
  assert.deepEqual(writes(), []);
});

test('请求写不清就拒绝：没有结论、两样都给、标题会截断这一节', T, async t => {
  const { ticket, review, writes } = await world(t);
  ticket();
  for (const request of [{}, { content: conclusion('通过'), skip: '不用审' }, { content: '看起来可以' }, { content: '免审查（今天，我）：x' },
    { content: '结论：通过\n\n## 细节\n\nx' }]) {
    const r = await review(request);
    assert.equal(r.code, 400, JSON.stringify(request) + r.body);
  }
  assert.deepEqual(writes(), []);
});
