// carries: packages/contract/src/wire/client/wire.ts, apps/desktop/src/renderer/subagent-worktree.ts
// SA4: an isolated Pi sub-agent's worktree as the page reads it — on a background task, on a tool row (event and
// history), the host's live state — and the words the panel uses.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subagentWorktree } from '../../../packages/contract/src/index.ts';
import { agentEvent, backgroundTask, historyTool, subagentWorktreeState } from '../../../packages/contract/src/index.ts';
import { changesText, removedText } from '../src/renderer/subagent-worktree.ts';

const path = '/workspace/.polyforge-worktrees/app-7a1b2c3d';
const branch = 'polyforge/agent-7a1b2c3d';
const worktree = { agentId: 'a1', path, branch, state: 'kept' };

test('a worktree is a path, a polyforge branch and a known state; anything else is dropped', () => {
  assert.deepEqual(subagentWorktree(worktree), worktree);
  assert.deepEqual(subagentWorktree({ ...worktree, agentId: '../x' }), { path, branch, state: 'kept' });
  for (const bad of [{ ...worktree, path: 'rel/x' }, { ...worktree, branch: 'main' }, { ...worktree, state: 'lost' }, null, 'x']) {
    assert.equal(subagentWorktree(bad), undefined);
  }
  // On a background task without the agent id (the task id is the agent's), only for an agent.
  assert.deepEqual(backgroundTask({ taskId: 'a1', kind: 'agent', label: 'x', status: 'completed', worktree })?.worktree, { path, branch, state: 'kept' });
  assert.equal(backgroundTask({ taskId: 'b', kind: 'bash', label: 'x', status: 'running', worktree })?.worktree, undefined);
});

test('a tool row names the worktree with its agent, in the end event and the history', () => {
  const end = agentEvent({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'Agent', toolKey: '00000000-0000-4000-8000-000000000001',
    isError: false, result: 'Started', worktree }, 's');
  assert.ok(end?.type === 'tool' && end.phase === 'end');
  assert.deepEqual(end.worktree, worktree);
  // Without the agent id the card could not ask about it: dropped.
  const anonymous = agentEvent({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'Agent', isError: false, result: 'x',
    worktree: { path, branch, state: 'kept' } }, 's');
  assert.ok(anonymous?.type === 'tool' && anonymous.phase === 'end' && anonymous.worktree === undefined);
  const row = historyTool({ type: 'tool', toolKey: '00000000-0000-4000-8000-000000000001', toolName: 'Agent', ended: true, isError: false,
    output: 'Started', worktree }, 'e1');
  assert.ok(row && 'key' in row);
  assert.deepEqual(row.worktree, worktree);
});

test('the host\'s live state: counts and stat, the removal\'s branch outcome; another agent\'s answer is refused', () => {
  const answer = { agentId: 'a1', path, branch, base: 'b'.repeat(40), state: 'kept',
    changes: { commits: 1, dirty: 2, untracked: 3, files: 4, insertions: 5, deletions: 6, stat: ' a | 1 +' } };
  assert.deepEqual(subagentWorktreeState(answer, 'a1'), answer);
  assert.equal(subagentWorktreeState(answer, 'a2'), undefined);
  assert.equal(subagentWorktreeState({ ...answer, base: 'HEAD' }, 'a1'), undefined);
  assert.equal(subagentWorktreeState({ ...answer, changes: { ...answer.changes, files: -1 } }, 'a1')?.changes, undefined);
  assert.deepEqual(subagentWorktreeState({ ok: true, ...answer, state: 'removed', changes: undefined, branchDeleted: false, branchCommits: 2 }, 'a1'),
    { agentId: 'a1', path, branch, base: 'b'.repeat(40), state: 'removed', branchDeleted: false, branchCommits: 2 });
  assert.equal(changesText(answer.changes), '4 个文件 +5 −6，未跟踪文件 3 个，分支上 1 个提交');
  assert.equal(removedText({ ...answer, state: 'removed', branchDeleted: true }), `已移除 worktree，分支 ${branch} 已删除。`);
  assert.equal(removedText({ ...answer, state: 'removed', branchDeleted: false, branchCommits: 2 }), `已移除 worktree；分支 ${branch} 上有 2 个提交，已保留。`);
  assert.equal(changesText({ commits: 0, dirty: 0, untracked: 0, files: 0, insertions: 0, deletions: 0, stat: '' }), '无改动');
});
