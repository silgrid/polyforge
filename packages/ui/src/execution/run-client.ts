import { errorText, type LaneHeader, type ScriptProgress, type ScriptRecordLog } from '@polyforge/contract';
import { HostError, hostJson } from '@polyforge/ui/kit/browser';
import type { RunSnapshot } from './RunView.tsx';

export type RunTarget = { hub: string; project: string; wi: string };

export async function readRun(project: string, hub: string, wi: string, signal?: AbortSignal): Promise<RunSnapshot | undefined> {
  try {
    const { run, ledger, members, about, pipelines } = await hostJson(
      `/api/polyforge/runs/${encodeURIComponent(wi)}?${new URLSearchParams({ hub, project })}`,
      { signal },
    ) as Pick<RunSnapshot, 'run' | 'ledger' | 'members' | 'about' | 'pipelines'>;
    return { run, ledger, members, about, ...(pipelines ? { pipelines } : {}), header: run.lane.header as LaneHeader };
  } catch (error) {
    if (error instanceof HostError && errorText(error).startsWith('Run not open')) return undefined;
    throw error;
  }
}

export function readScriptProgress(
  { hub, project, wi }: RunTarget,
  step: string,
  round: number,
  signal?: AbortSignal,
): Promise<ScriptProgress> {
  const query = new URLSearchParams({ hub, project, step, round: String(round) });
  return hostJson(`/api/polyforge/runs/${encodeURIComponent(wi)}/script?${query}`, { signal }) as Promise<ScriptProgress>;
}

export function readScriptRecordLog(
  { hub, project, wi }: RunTarget,
  step: string,
  round: number,
  record: string,
  signal?: AbortSignal,
): Promise<ScriptRecordLog> {
  const query = new URLSearchParams({ hub, project, step, round: String(round), record });
  return hostJson(`/api/polyforge/runs/${encodeURIComponent(wi)}/script?${query}`, { signal }) as Promise<ScriptRecordLog>;
}
