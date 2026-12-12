import type { SubagentWorktreeState, WorktreeChanges } from '../../../../packages/contract/src/index.ts';

// The words of SubagentWorktree.tsx (kept apart so unit tests can read them without JSX).

/** One line: what an isolated sub-agent's worktree holds against the commit it started from. */
export function changesText(changes: WorktreeChanges): string {
  const parts: string[] = [];
  if (changes.files) parts.push(`${changes.files} 个文件 +${changes.insertions} −${changes.deletions}`);
  if (changes.untracked) parts.push(`未跟踪文件 ${changes.untracked} 个`);
  if (changes.commits) parts.push(`分支上 ${changes.commits} 个提交`);
  return parts.join('，') || '无改动';
}

/** What a removal did with the worktree and its branch. */
export function removedText(state: SubagentWorktreeState): string {
  if (state.branchDeleted) return `已移除 worktree，分支 ${state.branch} 已删除。`;
  if (state.branchCommits) return `已移除 worktree；分支 ${state.branch} 上有 ${state.branchCommits} 个提交，已保留。`;
  return '已移除 worktree。';
}

