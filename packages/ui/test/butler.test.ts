// carries: packages/ui/src/execution/butler-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { butlerAttention, runAsks, type ButlerRow, type ButlerPending } from '../src/execution/butler-client.ts';

const question = (id: string, slug?: string): ButlerPending => ({ id, at: '2026-12-08T09:52:00Z', title: '选哪个？',
  cell: 'default', project: 'alpha', ...(slug ? { slug } : {}), options: [{ id: 'a', label: '按建议', recommended: true }] });
const row = (pending: ButlerPending[], state: ButlerRow['state'] = 'running'): ButlerRow =>
  ({ cell: 'default', project: 'alpha', cwd: '/fixture/work', state, generation: 1, pending });

test('the button counts each pending question and each butler that is not running', { timeout: 5000 }, () => {
  assert.equal(butlerAttention([row([question('q1'), question('q2')]), row([], 'no-model'), row([])]), 3);
  assert.equal(butlerAttention([row([question('q1')]), row([], 'stopped')]), 2);
});

test('runAsks finds a project butler\'s questions by work item id or slug', { timeout: 5000 }, () => {
  const rows = [row([question('q1', 'wi_1'), question('q2', 'polyforge#2'), question('q3', 'other#3')])];
  assert.deepEqual(runAsks(rows, 'default', 'alpha', ['wi_1', 'polyforge#2']).map(item => item.id), ['q1', 'q2']);
  assert.deepEqual(runAsks(rows, 'default', 'beta', ['wi_1']), []);
  assert.deepEqual(runAsks(undefined, 'default', 'alpha', ['wi_1']), []);
});
