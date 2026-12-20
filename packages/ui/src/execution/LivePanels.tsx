import { useState, type ComponentProps, type DependencyList } from 'react';
import { errorText, type LaneHeader } from '@polyforge/contract';
import { LaneGraph } from '../workflow/index.ts';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { RunDetail } from './RunDetail.tsx';
import type { ButlerPending } from './butler-client.ts';
import type { AskJump } from './ButlerAsk.tsx';

export type RunProps = ComponentProps<typeof RunDetail>;
type Snapshot = Pick<RunProps, 'run' | 'ledger'> & { header: LaneHeader };

export function ProjectFeed({ hub, project, read, refreshButler }: {
  refreshButler?: () => void;
  hub: string; project: string; read: (signal: AbortSignal) => Promise<void>;
}) {
  useTopic(topics.wi(hub, project), read);
  useTopic(refreshButler ? topics.butler(hub, project) : undefined, () => refreshButler?.());
  return null;
}

export function LiveRun({ hub, wi, read, readHistory, asks, onAskJump, stepLabel, absent }: {
  hub: string; wi: string; readHistory: RunProps['readHistory'];
  read: (hub: string, wi: string, signal: AbortSignal) => Promise<Snapshot | undefined>;
  /** The owner's unanswered questions of this run, and how they jump to their cards: see RunDetail. */
  asks?: readonly ButlerPending[];
  onAskJump?: (target: AskJump) => void;
  stepLabel?: (name: string) => string;
  /** What to show when this host holds no run of the work item (undefined from `read`: the 工单 page's merged view). */
  absent?: string;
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
    ? <p role="status">{absent ?? '正在读取运行详情…'}</p>
    : snapshot.run.wi === wi ? <>
      <LaneGraph steps={snapshot.header.steps} />
      <RunDetail run={snapshot.run} ledger={snapshot.ledger} readHistory={readHistory}
        asks={asks} onAskJump={onAskJump} stepLabel={stepLabel} />
    </> : <p role="status">正在读取运行详情…</p>;
}

export function useInboxRefresh(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useTopic(enabled ? topics.mailbox('owner') : undefined, read, deps);
}

export function useRunningJobs(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, revision: number) {
  useTopic(enabled ? topics.host : undefined, read, [revision]);
}
