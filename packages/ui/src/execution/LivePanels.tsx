import { useState, type ComponentProps, type DependencyList } from 'react';
import { errorText, type LaneHeader } from '@polyforge/contract';
import { LaneGraph } from '../workflow/index.ts';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { RunPane } from './RunPane.tsx';

type RunProps = ComponentProps<typeof RunPane>;
type Snapshot = Pick<RunProps, 'run' | 'ledger'> & { header: LaneHeader };

export function ProjectFeed({ hub, project, read, refreshButler }: {
  refreshButler?: () => void;
  hub: string; project: string; read: (signal: AbortSignal) => Promise<void>;
}) {
  useTopic(topics.wi(hub, project), read);
  useTopic(refreshButler ? topics.butler(hub, project) : undefined, () => refreshButler?.());
  return null;
}

export function LiveRun({ hub, wi, read, readHistory }: {
  hub: string; wi: string; readHistory: RunProps['readHistory'];
  read: (hub: string, wi: string, signal: AbortSignal) => Promise<Snapshot>;
}) {
  const [state, set] = useState<Snapshot>();
  const [error, report] = useState('');
  useTopic(topics.run(hub, wi), async signal => {
    try {
      const snapshot = await read(hub, wi, signal);
      if (!signal.aborted) { set(snapshot); report(''); }
    } catch (reason) { if (!signal.aborted) report(errorText(reason)); }
  });
  if (error) return <p role="alert">{error}</p>;
  return state?.run.wi === wi ? <>
    <LaneGraph steps={state.header.steps} />
    <RunPane run={state.run} ledger={state.ledger} readHistory={readHistory} />
  </> : <p role="status">正在读取运行详情…</p>;
}

export function useInboxRefresh(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useTopic(enabled ? topics.mailbox('owner') : undefined, read, deps);
}

export function useRunningJobs(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, revision: number) {
  useTopic(enabled ? topics.host : undefined, read, [revision]);
}
