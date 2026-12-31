import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { createWorkItemsService, workRow, type WorkSource } from '../src/work-items.ts';
import { createDashboardService, type DashboardSource } from '../src/dashboard.ts';

const pair = { workspace: '/fixture', profile: 'home', project: 'one' };
const scope = { pairs: async () => [pair, { ...pair, project: 'two' }] };
const user = { kind: 'user' } as const;
const signal = new AbortController().signal;
const row = { id: 'wi_abc', slug: 'one#1', status: 'done', project: 'one', goal: 'example' };
const verify = () => {};
const query = (q: string) => new URLSearchParams(q);

test('AI and unassigned butler tickets need maintainer approval', () => {
  const approval = (source: string, attrs?: Record<string, unknown>) => workRow({ ...row, source, ...(attrs ? { attrs } : {}) }, pair)?.approval;
  assert.equal(approval('ai'), true);
  assert.equal(approval('butler', {}), true);
  assert.equal(approval('butler', { claim_for: 'usr_ops' }), undefined);
  assert.equal(approval('human'), undefined);
});

function work(source: Partial<WorkSource>) {
  return createWorkItemsService(source as WorkSource, scope);
}

test('terminal views request just the selected pair, reject duplicate filters and skip job reads', async () => {
  const calls: unknown[] = [];
  const read = work({ queue: async (at, input) => {
    calls.push([at.profile, at.cwd, at.signal, input]);
    return { items: [{ ...row, created_at: '2026-01-01T00:00:00Z' }], next_cursor: '' };
  } });
  await assert.rejects(async () => read(user, { kind: 'work-items', query: query('status=done,done'), verify }, signal), { code: 'HTTP-400' });
  const page = await read(user, { kind: 'work-items', query: query('status=done&project=one'), verify }, signal);
  assert.deepEqual(page.items, [{ ...row, profile: 'home', createdAt: '2026-01-01T00:00:00Z', displayStatus: 'done' }]);
  assert.deepEqual(calls, [['home', '/fixture', signal, { project: 'one', status: 'done', summary: true, after: '', limit: 50 }]]);
});

test('needs_owner lists read the full list and carry the brief without content; other statuses stay on the summary list', async () => {
  const calls: unknown[] = [];
  const body = '**做什么：** 做一件事\n**为什么：** 因为需要\n**做完后：** 事情可用\n\n## 背景\n正文';
  const waiting = { ...row, status: 'needs_owner', content: body, created_at: '2026-01-01T00:00:00Z' };
  const ready = { ...row, id: 'wi_ready', slug: 'one#2', status: 'ready', content: body, created_at: '2026-01-01T00:00:00Z' };
  const read = work({
    queue: async (at, input) => {
      calls.push(input);
      return { items: input.status === 'needs_owner' ? [waiting] : input.status === 'ready' ? [ready] : [waiting], next_cursor: '' };
    },
    status: async () => ({ queue: {}, jobs: [] }),
  });
  const waitingPage = await read(user, { kind: 'work-items', query: query('status=awaiting_analysis&project=one'), verify }, signal);
  assert.deepEqual(waitingPage.items, [{ ...row, status: 'needs_owner', profile: 'home', createdAt: '2026-01-01T00:00:00Z',
    brief: { what: '做一件事', why: '因为需要', after: '事情可用' }, displayStatus: 'awaiting_analysis' }]);
  assert.equal(Object.hasOwn(waitingPage.items[0]!, 'content'), false);
  assert.deepEqual(calls, [{ project: 'one', summary: false, status: 'needs_owner', limit: 50, after: '' }]);
  await read(user, { kind: 'work-items', query: query('status=ready&project=one'), verify }, signal);
  await read(user, { kind: 'work-items', query: query('status=all&project=one'), verify }, signal);
  assert.deepEqual(calls.slice(1), [
    { project: 'one', summary: true, status: 'ready', limit: 50, after: '' },
    { project: 'one', summary: true, status: '', limit: 50, after: '' },
  ]);
});

test('workRow reads the brief only on a needs_owner row and only when all three lines are present', () => {
  const body = '**做什么：** 做一件事\n**为什么：** 因为需要\n**做完后：** 事情可用\n';
  assert.equal(workRow({ ...row, status: 'needs_owner', content: body }, pair)?.brief?.what, '做一件事');
  assert.equal(Object.hasOwn(workRow({ ...row, status: 'needs_owner', content: body }, pair)!, 'content'), false);
  assert.equal(workRow({ ...row, status: 'ready', content: body }, pair)?.brief, undefined);
  assert.equal(workRow({ ...row, status: 'needs_owner', content: '**做什么：** 只有一句\n' }, pair)?.brief, undefined);
});

test('a decoded slug is resolved once; no notes or write reach an out-of-scope project', async () => {
  const refs: string[] = [];
  const read = work({ show: async (_, ref) => { refs.push(ref); return { ...row, project: 'other' }; } });
  await assert.rejects(async () => read(user, { kind: 'work-items', id: 'one#1', query: query('profile=home'), verify }, signal), { code: 'HTTP-403' });
  await assert.rejects(async () => read(user, { kind: 'prep', body: { profile: 'home', wi: row.id, action: 'confirm' }, verify }, signal),
    e => e instanceof PfError && e.httpStatus === 403 && JSON.parse(e.extra!.text).outcome === 'refused');
  assert.deepEqual(refs, ['one#1', row.id]);
});

test('writes do not follow read cancellation and a lost login after dispatch leaves the outcome unknown', async () => {
  let written = false;
  const create = work({ create: async (at, input) => {
    assert.equal(at.signal, undefined);
    assert.equal(input.goal, 'example');
    written = true;
    return row;
  } });
  const body = { ...pair, goal: ' example ', content: 'test' };
  await assert.rejects(async () => create(user, { kind: 'work-items', body, verify: () => {
    if (written) throw new PfError('HTTP-401', 'ended');
  } }, AbortSignal.abort()), e => e instanceof PfError && e.httpStatus === 401 && JSON.parse(e.extra!.text).outcome === 'unknown');
  assert.equal(written, true);
});

test('the dashboard asks the hub for live jobs with mine=any when lens=mine', async () => {
  const seen: unknown[] = [];
  const source: Partial<DashboardSource> = {
    registry: async () => ({ profiles: [{ profile: 'home', state: 'serving' }] }),
    live: async (at, input) => {
      seen.push([at.profile, input]);
      return { as_of: '2026-12-31T00:00:00Z', stale_after_seconds: 120, drop_after_seconds: 300, admin_view: false, machines: [] };
    },
  };
  const dashboard = createDashboardService({ source: source as DashboardSource, cwd: '/fixture' });
  const page = await dashboard(user, { part: 'live', query: query('profile=home&lens=mine&project=one'), verify }, signal);
  assert.deepEqual(page.jobs, []);
  assert.deepEqual(seen, [['home', { project: 'one', mine: 'any', machine: '' }]]);
});

test('dashboard validates its lens, machine and identifiers before any registry read', async () => {
  const dashboard = createDashboardService({ source: {} as DashboardSource, cwd: '/fixture' });
  for (const q of ['lens=no', 'machine=-bad', 'profile=other', 'project=../bad']) {
    await assert.rejects(async () => dashboard(user, { part: 'live', query: query(`profile=home&${q}`), verify }, signal), { code: 'HTTP-400' });
  }
  await assert.rejects(async () => dashboard(user, { part: 'item', query: query('profile=home&wi=bad!'), verify }, signal), { code: 'HTTP-400' });
});
