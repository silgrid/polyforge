// carries: packages/shared/src/session-tools.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextUsage, subagentWorktree, usageStats } from '../src/session-tools.ts';

test('contextUsage keeps the counts, a positive window and the bounded stats; nothing known is undefined', { timeout: 10_000 }, () => {
  assert.deepEqual(contextUsage({ usedTokens: 10, contextWindow: 200, stats: { model: 'opus', autoCompact: false } }),
    { usedTokens: 10, contextWindow: 200, stats: { model: 'opus', autoCompact: false } });
  assert.deepEqual(contextUsage({ usedTokens: 0, contextWindow: 0 }), { usedTokens: 0 });
  assert.equal(contextUsage({ usedTokens: -1, contextWindow: 1.5, stats: { model: '' } }), undefined);
  assert.equal(contextUsage('x'), undefined);
});

test('usageStats leaves out each invalid part', { timeout: 10_000 }, () => {
  assert.deepEqual(usageStats({
    model: 'm', autoCompact: 0,
    categories: [{ id: 'a', name: 'A', tokens: 1, kind: 'used' }, { id: 'b', name: 'B', tokens: 1, kind: 'other' }],
    totals: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: -1 },
  }), { model: 'm', categories: [{ id: 'a', name: 'A', tokens: 1, kind: 'used' }], totals: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
  assert.equal(usageStats({ totals: { input: 1 } }), undefined);
});

test('subagentWorktree: an absolute path, a polyforge/agent- branch and a known state', { timeout: 10_000 }, () => {
  const worktree = { agentId: 'a1', path: '/w/.worktrees/a1', branch: 'polyforge/agent-a1', state: 'kept' };
  assert.deepEqual(subagentWorktree(worktree), worktree);
  assert.deepEqual(subagentWorktree({ ...worktree, agentId: '../x' }), { path: worktree.path, branch: worktree.branch, state: 'kept' });
  for (const bad of [{ path: 'rel' }, { path: '/a\nb' }, { branch: 'main' }, { state: 'gone' }]) {
    assert.equal(subagentWorktree({ ...worktree, ...bad }), undefined, JSON.stringify(bad));
  }
});
