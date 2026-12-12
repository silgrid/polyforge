// carries: packages/contract/src/session-tools.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeCommandExclusions, claudeCommands, contextUsage, sessionCommands, subagentWorktree, usageStats } from '../src/session-tools.ts';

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

test('sessionCommands keeps rows a 「/」 can name, once each, with a one-line description and no prompt template', { timeout: 10_000 }, () => {
  assert.deepEqual(sessionCommands([
    { name: 'review', description: ' Review\n the  tree ', source: 'extension', sourceInfo: { path: '/x' } },
    { name: '/skill:pf', description: '', source: 'skill' },
    { name: 'fix', source: 'prompt' }, { name: 'review', source: 'skill' }, { name: 'has space' }, { name: '' }, { name: 7 }, null,
    'context', { name: 'long', description: 'x'.repeat(400), source: 'elsewhere' },
  ], 'command'), [
    { name: 'review', description: 'Review the tree', source: 'extension' },
    { name: 'skill:pf', source: 'skill' },
    { name: 'context', source: 'command' },
    { name: 'long', description: `${'x'.repeat(300)}…`, source: 'command' },
  ]);
  assert.deepEqual(sessionCommands({ commands: [] }), []);
  assert.equal(sessionCommands(Array.from({ length: 600 }, (_, index) => `c${index}`)).length, 500);
});

// SLASHFIX B3, pi-web's claudeSlashCommands (polyforge#71 AC3): the commands a Claude session's 「/」 palette offers.
test('Claude\'s commands leave out the exclusion table, compact and the names only a terminal runs', { timeout: 10_000 }, () => {
  // pi-web's fifteen, each with its reason.
  assert.deepEqual([...claudeCommandExclusions.keys()].sort(), ['__remote-workflow', 'agents', 'autocompact', 'clear', 'config', 'context',
    'effort', 'fast', 'list-agents', 'mcp', 'model', 'output-style', 'rename', 'usage', 'workflow-launch-exec']);
  for (const [name, reason] of claudeCommandExclusions) assert.ok(reason.length > 20, name);
  const listed = sessionCommands(['compact', 'clear', 'review', 'doctor', 'model', 'deep-research', 'workflow-launch-exec']);
  assert.deepEqual(claudeCommands(listed).map(command => command.name), ['review', 'doctor', 'deep-research']);
  assert.deepEqual(claudeCommands(listed, ['doctor', 'color']).map(command => command.name), ['review', 'deep-research']);
});
