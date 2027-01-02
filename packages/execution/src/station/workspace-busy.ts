import { matchWorkspace, RunsScope, type RunMembers } from '@polyforge/contract';
import type { Sessions } from '@polyforge/session/host';
import type { Run } from '../index.ts';
import { quotaWaitOf } from './members.ts';

export type WorkspaceBusyPorts = {
  cells(): ReadonlyMap<string, unknown>;
  runs(): {
    open(): readonly { id: string; workflow: string; workspace: string }[];
    guard: { get(id: string): Run };
    quotaOf?(run: Run): RunMembers['quota'];
  };
  sessions: Pick<Sessions, 'busyHolds'>;
};

export function workspaceBusy(services: WorkspaceBusyPorts, path: string): string[] {
  const cell = services.cells().has(RunsScope.hub) ? services.runs() : undefined;
  const waiting = !cell ? [] : cell.open().flatMap(run => {
    if (matchWorkspace([{ path }], run.workspace) === undefined) return [];
    const quota = cell.quotaOf?.(cell.guard.get(run.id));
    return quota && quotaWaitOf(quota) ? [`工作流 ${run.workflow}（${run.id}）正在等额度，请先停止。`] : [];
  });
  return [...services.sessions.busyHolds(path), ...waiting];
}
