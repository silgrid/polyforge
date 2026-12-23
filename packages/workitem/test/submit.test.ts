// One whole submit: what refuses it before the ticket moves, the move to ready, the claim. The page and `pf submit`
// run this same function; a refusal before the move has written nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_CODES } from '@polyforge/contract/host';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import type { WorkContext } from '../src/verbs/context.ts';
import { deadPredecessors } from '../src/verbs/file/ops.ts';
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
  return { wi: row, calls, submit };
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

const refusals: [name: string, over: Record<string, unknown>, want: RegExp][] = [
  ['a draft whose lane requires acceptance', { status: 'draft' }, /alpha#1 is a draft whose plan is not reviewed yet[^]*pf file review alpha#1 --content/],
  ['a draft with no workflow', { status: 'draft', bundle_name: null }, /names no workflow[^]*pf file review alpha#1 --content/],
  ['a waiting ticket with no workflow', { bundle_name: null }, /names no workflow[^]*pf file review alpha#1 --content/],
  ['a version ticket not confirmed yet', { bundle_name: null, attrs: { release: { milestone: 'v2' } } }, /version ticket[^]*pf file release confirm alpha#1/],
  ['no acceptance', { content: analysis }, /has no acceptance section/],
  ['no analysis', { content: acceptance }, /has no analysis section[^]*pf file review alpha#1/],
  ['an AI-started ticket without the approval', { source: 'ai' }, /started by an AI \(source ai\)[^]*--approve/],
  ['a finished ticket', { status: 'done' }, /is terminal \(done\)/],
];
for (const [name, over, want] of refusals) {
  test(`refused before anything is written: ${name}`, async () => {
    const w = world(over);
    await assert.rejects(w.submit(), want);
    assert.deepEqual(w.calls, []);
  });
}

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
