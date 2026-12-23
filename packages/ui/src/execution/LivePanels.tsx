import { useState, type DependencyList } from 'react';
import { errorText } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { RunView, type RunSnapshot, type RunViewProps } from './RunView.tsx';

export type RunProps = RunViewProps;
type Snapshot = RunSnapshot;

export function ProjectFeed({ hub, project, read, refreshButler }: {
  refreshButler?: () => void;
  hub: string; project: string; read: (signal: AbortSignal) => Promise<void>;
}) {
  useTopic(topics.wi(hub, project), read);
  useTopic(refreshButler ? topics.butler(hub, project) : undefined, () => refreshButler?.());
  return null;
}

export function LiveRun({ hub, wi, read, ...view }: Omit<RunViewProps, 'snapshot' | 'hub' | 'wi'> & {
  hub: string; wi: string;
  read: (hub: string, wi: string, signal: AbortSignal) => Promise<Snapshot | undefined>;
}) {
  const [state, setState] = useState<{ snapshot?: Snapshot }>();
  const [error, report] = useState('');
  const [known, setKnown] = useState(false);
  useTopic(topics.run(hub, wi), async signal => {
    try {
      const snapshot = await read(hub, wi, signal);
      if (!signal.aborted) { setState(snapshot ? { snapshot } : undefined); setKnown(true); report(''); }
    } catch (reason) { if (!signal.aborted) report(errorText(reason)); }
  });
  if (error) return <p role="alert">{error}</p>;
  if (!known) return <p role="status">正在读取运行详情…</p>;
  const snapshot = state?.snapshot;
  return snapshot === undefined
    ? <RunView {...view} hub={hub} wi={wi} />
    : snapshot.run.wi === wi ? <RunView {...view} hub={hub} wi={wi} snapshot={snapshot} />
    : <p role="status">正在读取运行详情…</p>;
}

export function useInboxRefresh(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useTopic(enabled ? topics.mailbox('owner') : undefined, read, deps);
}

export function useRunningJobs(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, revision: number) {
  useTopic(enabled ? topics.host : undefined, read, [revision]);
}
