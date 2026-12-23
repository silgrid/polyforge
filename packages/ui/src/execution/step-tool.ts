import type { LedgerEntry, ToolDone } from '@polyforge/execution/model';

/** How often the program ran a step, and how its last run ended; `done` is absent while that one still runs. */
export function stepTool(ledger: readonly LedgerEntry[], step: string): { rounds: number; done?: ToolDone } {
  let rounds = 0, open = false, done: ToolDone | undefined;
  for (const { change } of ledger) {
    if (change.kind === 'tool.started') {
      open = change.step === step;
      if (open) { rounds++; done = undefined; }
    } else if (change.kind === 'tool.done' && open) { done = change; open = false; }
  }
  return { rounds, ...(done ? { done } : {}) };
}

type RepoResult = { name: string; head?: string; status: string; files?: string[]; pr?: string; commit?: string };
export type ToolLine = { repo?: string; text: string; commit?: string; link?: string };

const words: Record<string, string> = {
  ff: '已是最新，没有冲突。', conflict: '有冲突，要先解决。', published: 'PR 已建好。', waiting: '等人合并。',
  'base-moved': '目标分支又有新提交，要重新同步。', unchanged: '没有改动。',
};

/** The result the ledger holds of a program step, a line for each repository. */
export function toolLines(done: ToolDone | undefined): ToolLine[] {
  if (!done) return [{ text: '正在执行，还没有结果。' }];
  if (done.cause) return [{ text: done.cause === 'station_restart' ? '主机重启，这次没跑完。' : `没有成功：${done.cause}` }];
  const repos = (done.result as { repos?: RepoResult[] } | undefined)?.repos ?? [];
  if (!repos.length) return [{ text: '已执行，没有写下结果。' }];
  return repos.map(({ name, head, status, files, pr, commit }) => ({
    repo: name,
    text: status === 'merged' ? done.tool === 'sync' ? '已合入目标分支的新提交，没有未解决的冲突。' : '已合入。' : `${words[status] ?? status}${files?.length ? ` ${files.join('、')}` : ''}`,
    ...(commit ?? head ? { commit: commit ?? head } : {}), ...(pr ? { link: pr } : {}),
  }));
}
