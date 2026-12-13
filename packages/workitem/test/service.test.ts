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
  assert.deepEqual(page.items, [{ ...row, profile: 'home', createdAt: '2026-01-01T00:00:00Z' }]);
  assert.deepEqual(calls, [['home', '/fixture', signal, { project: 'one', status: 'done', summary: true, after: '', limit: 50 }]]);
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

test('the dashboard asks the hub for my ready tickets and passes its cursor through', async () => {
  const seen: unknown[] = [];
  const source: Partial<DashboardSource> = {
    registry: async () => ({ profiles: [{ profile: 'home', state: 'serving' }] }),
    queue: async (at, input) => {
      seen.push([at.profile, input]);
      return { items: [], next_cursor: 'next' };
    },
  };
  const dashboard = createDashboardService({ source: source as DashboardSource, cwd: '/fixture', scope });
  const page = await dashboard(user, { part: 'active', query: query('profile=home&lens=mine&status=ready&cursor=prior'), verify }, signal);
  assert.equal(page.nextCursor, 'next');
  assert.deepEqual(seen, [['home', { readable: true, summary: true, status: 'ready', bundle: '', limit: 25, after: 'prior', mine: 'any' }]]);
});

test('dashboard validates its lens, cursor and identifiers before any registry read', async () => {
  const dashboard = createDashboardService({ source: {} as DashboardSource, cwd: '/fixture', scope });
  for (const q of ['lens=no', 'status=running&cursor=next', 'profile=other', 'status=gone']) {
    await assert.rejects(async () => dashboard(user, { part: 'active', query: query(`profile=home&${q}`), verify }, signal), { code: 'HTTP-400' });
  }
});
