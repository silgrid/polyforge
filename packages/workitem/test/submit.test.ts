// One whole submit: what refuses it before the ticket moves, the move to ready, the claim. The page and `pf submit`
// run this same function; a refusal before the move has written nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_CODES } from '@polyforge/contract/host';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import type { WorkContext } from '../src/verbs/context.ts';
import { deadPredecessors, fileAnalysisConfirm, pageWords } from '../src/verbs/file/ops.ts';
import { submitTicket, type SubmitInput } from '../src/verbs/submit/ops.ts';

const acceptance = '## 验收\n\n- AC1 x\n\n';
const analysis = '## 分析\n\n### 4. 与其他未完成票的依赖或冲突\n\n依赖：after #7\n';

function world(over: Record<string, unknown> = {}, refuse: { edge?: Error; move?: Error; claim?: Error; read?: Error } = {}) {
  const wi: Record<string, any> = { id: 'wi_1', slug: 'alpha#1', project: 'alpha', status: 'needs_owner', bundle_name: 'develop', source: 'human',
    content: acceptance + analysis, updated_at: 't1', ...over };
  const calls: unknown[][] = [];
  const { blockers = [], ...row } = wi;
  const hub = {
    async getWorkItem() {
      if (refuse.read) throw refuse.read;
      return structuredClone(row);
    },
    async getWorkItemEvents() { return []; },
    async dependenciesRaw() { return Buffer.from(JSON.stringify({ blocking: [], blocked_by: blockers })); },
    async getWorkItemRaw() { return Buffer.from('{}'); },
    async addDependency(...edge: string[]) {
      if (refuse.edge) throw refuse.edge;
      calls.push(['edge', ...edge]);
    },
    async patchWorkItem(id: string, body: any) {
      if (refuse.move) throw refuse.move;
      calls.push(['patch', id, body]);
      row.status = blockers.length > 0 ? 'needs_owner' : body.transition.to;
    },
  };
  const ctx = { hub, identity: { user: 'usr_o', task: '' },
    async station(operation: { path: string }, { params, body }: any) {
      calls.push(['claim', operation.path, params.wi, body]);
      if (refuse.claim) throw refuse.claim;
      return Buffer.from('{"accepted":true,"state":"queued"}');
    } } as unknown as WorkContext;
  const submit = (input: Partial<SubmitInput> = {}) => submitTicket(ctx, { wi: 'alpha#1', laneRequires: async (_, bundle) => bundle !== 'integrate',
    onReady: () => { calls.push(['ready']); }, ...input });
  return { wi: row, calls, submit, ctx };
}
/** What the page says for a refusal: whole Chinese sentences with no command in them. */
async function onPage(run: Promise<unknown>): Promise<string | undefined> {
  const said = pageWords(await run.then(() => assert.fail('not refused'), error => error));
  assert.doesNotMatch(said ?? '', /pf |--/);
  return said;
}
const move = (from: string, extra = {}) => ['patch', 'wi_1', { expected_updated_at: 't1', transition: { from, to: 'ready', note: 'pf submit', ...extra } }];
const claim = (body: object) => ['claim', '/jobs/{wi}/claim', 'alpha#1', body];
const plain = claim({ priority: 'normal', origin: { owner: 'usr_o' } });

test('a waiting ticket: its edges, one fenced move to ready, then the claim', async () => {
  const w = world();
  const { name, raw } = await w.submit();
  assert.deepEqual([name, JSON.parse(raw.toString()).state], ['alpha#1', 'queued']);
  assert.deepEqual(w.calls, [['edge', 'alpha#7', 'wi_1', 'blocks'], move('needs_owner'), ['ready'], plain]);
});

test('a ready ticket is only claimed; so is a draft whose lane requires no acceptance, once moved', async () => {
  const ready = world({ status: 'ready' });
  await ready.submit({ priority: 'high', models: ['pi:a'] });
  assert.deepEqual(ready.calls, [['ready'], claim({ priority: 'high', models: ['pi:a'], origin: { owner: 'usr_o' } })]);
  const free = world({ status: 'draft', bundle_name: 'integrate', content: '', source: 'ai' });
  await free.submit();
  assert.deepEqual(free.calls, [move('draft'), ['ready'], plain]);
});

const refusals: [name: string, over: Record<string, unknown>, want: RegExp, page: string][] = [
  ['a draft whose lane requires acceptance', { status: 'draft' }, /alpha#1 is a draft whose plan is not reviewed yet[^]*pf file review alpha#1 --content/,
    '这张票的方案还没审过，先在会话里审查一次再开跑'],
  ['a draft with no workflow', { status: 'draft', bundle_name: null }, /names no workflow[^]*pf file review alpha#1 --content/,
    '这张票还没有工作流，先在会话里审查一次，审查通过时会绑上'],
  ['a waiting ticket with no workflow', { bundle_name: null }, /names no workflow[^]*pf file review alpha#1 --content/,
    '这张票还没有工作流，先在会话里审查一次，审查通过时会绑上'],
  ['a version ticket not confirmed yet', { bundle_name: null, attrs: { release: { milestone: 'v2' } } }, /version ticket[^]*pf file release confirm alpha#1/,
    '这是版本票，要维护者先在工单页点「确认发版」'],
  ['no acceptance', { content: analysis }, /has no acceptance section/, '票里没有验收，先在会话里补上'],
  ['no analysis', { content: acceptance }, /has no analysis section[^]*pf file review alpha#1/, '票里没有「分析」，先在会话里补上，再审查一次方案'],
  ['an AI-started ticket without the approval', { source: 'ai' }, /started by an AI \(source ai\)[^]*--approve/,
    '这张票是 AI 建的，要维护者同意；刷新后点「确认并开跑」'],
  ['a finished ticket', { status: 'done' }, /is terminal \(done\)/, '这张票已经结束，不能再开跑；要接着做就新建一张票'],
];
for (const [name, over, want, page] of refusals) {
  test(`refused before anything is written: ${name}`, async () => {
    const w = world(over);
    await assert.rejects(w.submit(), want);
    assert.equal(await onPage(w.submit()), page);
    assert.deepEqual(w.calls, []);
  });
}

test("a main session's ticket is refused without --session", async () => {
  for (const status of ['draft', 'needs_owner', 'ready', 'running']) {
    const w = world({ status, bundle_name: 'session', content: acceptance });
    await assert.rejects(w.submit({ allowNoAcceptance: true, approve: true }), /^Error: submit: alpha#1 .*这张票由主会话做，请用 --session.*pf submit alpha#1 --session/);
    assert.equal(await onPage(w.submit()), '这张票由主会话做，在会话里说一声就开始');
    assert.deepEqual(w.calls, []);
  }
});

test('--allow-no-acceptance lets a waiting ticket through, never a draft that was not reviewed', async () => {
  const waiting = world({ content: analysis });
  await waiting.submit({ allowNoAcceptance: true });
  assert.deepEqual(waiting.calls.at(-1), plain);
  await assert.rejects(world({ status: 'draft', content: analysis }).submit({ allowNoAcceptance: true }), /not reviewed yet/);
});

test("a maintainer's approval rides the move", async () => {
  const w = world({ source: 'ai' });
  await w.submit({ approve: true });
  assert.deepEqual(w.calls[1], move('needs_owner', { approve: true }));
});

test('a refused edge or move stops before the claim, the ticket not ready; a refused claim comes after', async () => {
  const edge = world({}, { edge: new Error('no such ticket') });
  await assert.rejects(edge.submit(), /依赖 line names alpha#7.*was not confirmed.*no such ticket/);
  assert.deepEqual(edge.calls, []);
  const moved = world({}, { move: new PfError(ERROR_CODES.ErrCoreConflict, 'changed since it was read', new GoRawJSON('{"reason":"CONTENT_STALE"}')) });
  await assert.rejects(moved.submit(), /is needs_owner and moving it to ready failed, so it was not submitted: CORE-409: changed/);
  assert.deepEqual(moved.calls.map(c => c[0]), ['edge']);
  const blocked = world({}, { claim: new PfError(ERROR_CODES.ErrCoreConflict, 'work item has unfinished blockers', new GoRawJSON('{"reason":"DEPENDENCY_BLOCKED"}')) });
  await assert.rejects(blocked.submit(), /alpha#1 was not submitted — aihub refused the claim[^]*pf submit alpha#1 again/);
  assert.deepEqual(blocked.calls.map(c => c[0]), ['edge', 'patch', 'ready', 'claim']);
  assert.equal(blocked.wi.status, 'ready');
});

test('a predecessor that failed or was canceled refuses the move, named with the way out; one still running does not', async () => {
  for (const status of ['failed', 'canceled']) {
    const w = world({ content: acceptance + '## 分析\n\nx\n', blockers: [{ slug: 'alpha#7', status, kind: 'blocks' }] });
    await assert.rejects(w.submit(), new RegExp(`waits on alpha#7 \\(${status}\\).*not moved to ready.*pf file dep rm alpha#7 alpha#1`));
    assert.deepEqual([w.calls, w.wi.status], [[], 'needs_owner']);
  }
  assert.deepEqual(await deadPredecessors({ dependenciesRaw: async () => Buffer.from(JSON.stringify({ blocking: [{ slug: 'p#1', status: 'failed', kind: 'blocks' }],
    blocked_by: [{ slug: 'p#2', status: 'running', kind: 'blocks' }, { slug: 'p#3', status: 'failed', kind: 'fixes' }, { slug: 'p#4', status: 'failed', kind: 'blocks' }] })) }, 'wi_1'),
  [{ slug: 'p#4', status: 'failed' }]);
});

test('a ticket past the preparation is refused by the claim, never called ready', async () => {
  for (const status of ['parked', 'running']) {
    const w = world({ status }, { claim: new PfError(ERROR_CODES.ErrDaemonConflict, `wi_1 is ${status}, not ready`) });
    await assert.rejects(w.submit(), /not ready/);
    assert.deepEqual(w.calls, [plain]);
  }
});

test('a ticket that cannot be read is left to the claim, not called ready', async () => {
  const w = world({}, { read: new PfError(ERROR_CODES.ErrDaemonHubUnavailable, 'down') });
  await w.submit();
  assert.deepEqual(w.calls, [plain]);
});

const conflict = (reason: string) => new PfError(ERROR_CODES.ErrCoreConflict, 'refused', new GoRawJSON(JSON.stringify({ reason })));
test("a refused move reads the same on the page whether it was submitted or confirmed; pf's own text stays", async () => {
  const cases: [Parameters<typeof world>[1], RegExp, string][] = [
    [{ edge: new PfError(ERROR_CODES.ErrCoreNotFound, 'no such ticket') }, /依赖 line names alpha#7/, '正文「依赖」一行写的前置票 alpha#7 加不上，先在会话里改正这一行'],
    [{ move: new PfError(ERROR_CODES.ErrAuthForbidden, 'not yours') }, /not yours/, '只有工单的报告人、项目维护者或管理员能确认这张票，请他们来点'],
    [{ move: conflict('CONTENT_STALE') }, /refused/, '这张票刚被别人改过，刷新后看一眼再试'],
    [{ move: conflict('STATUS_CHANGED') }, /refused/, '这张票刚被别人改过，刷新后看一眼再试'],
  ];
  for (const [refuse, want, page] of cases) {
    const { submit, ctx } = world({}, refuse);
    const confirm = () => fileAnalysisConfirm(ctx, { ref: 'alpha#1' });
    await assert.rejects(submit(), want);
    await assert.rejects(confirm(), want);
    assert.deepEqual([await onPage(submit()), await onPage(confirm())], [page, page]);
  }
});

test('an edge that fails for another reason than the line itself is not blamed on it', async () => {
  for (const edge of [new Error('connect ECONNREFUSED'), new PfError('CORE-503', 'unavailable'), new PfError(ERROR_CODES.ErrAuthForbidden, 'not yours')]) {
    assert.equal(await onPage(world({}, { edge }).submit()), undefined, edge.message);
  }
});

test('an approval AIHub refuses names who may give it: the reporter may not', async () => {
  const { submit } = world({ source: 'ai' }, { move: new PfError(ERROR_CODES.ErrAuthForbidden, 'an approval requires admin or project maintainer') });
  assert.equal(await onPage(submit({ approve: true })), '这张票是 AI 建的，只有项目维护者或管理员能同意开跑，请他们来点');
});

test("a claim's refusal keeps the page's words through the restated error; an unknown one has none", async () => {
  const held = world({}, { claim: new PfError(ERROR_CODES.ErrCoreConflict, 'component a is taken by alpha#3 (running)', new GoRawJSON('{"reason":"CLAIM_HELD"}')) });
  await assert.rejects(held.submit(), /^PfError: CORE-409: alpha#1 was not submitted — aihub refused the claim; nothing stays queued: component a is taken by alpha#3 \(running\)$/);
  assert.equal(await onPage(held.submit()), '等 alpha#3 做完：都改 a');
  const claimed = async (reason: string, detail: string) =>
    onPage(world({}, { claim: new PfError(ERROR_CODES.ErrCoreConflict, detail, new GoRawJSON(JSON.stringify({ reason }))) }).submit());
  assert.equal(await claimed('CLAIM_HELD', 'waits for the primary host mac of its executor Ann (usr_a)'),
    '这张票只能在执行人的主力主机上跑，到那台主机上开跑（waits for the primary host mac of its executor Ann (usr_a)）');
  for (const [detail, words] of [
    ['component polyforge:client-renderer is taken by polyforge#653 (running)', '等 polyforge#653 做完：都改 client-renderer'],
    ['foundational polyforge#643 goes first on component polyforge:execution', '等 polyforge#643 做完：它是底层改动，先跑'],
    ['project polyforge runs 3 work items, its max_running', '项目同时最多跑 3 张，等空位'],
    ['a hold no host knows yet', 'a hold no host knows yet'],
  ]) assert.equal(await claimed('CLAIM_HELD', detail), words);
  assert.equal(await claimed('ALREADY_HELD', 'the work item is already held by session s'), '这张票已经在跑，不用再开');
  const unknown = world({}, { claim: new PfError(ERROR_CODES.ErrCoreConflict, 'not claimable') });
  assert.equal(await onPage(unknown.submit()), undefined);
});
