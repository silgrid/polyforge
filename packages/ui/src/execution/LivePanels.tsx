import { useState, type DependencyList } from 'react';
import { errorText } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { RunView, type RunSnapshot, type RunViewProps } from './RunView.tsx';

export type RunProps = RunViewProps;
type Snapshot = RunSnapshot;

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
  const snapshot = state?.snapshot;
  if (!known || (snapshot && snapshot.run.wi !== wi)) return error ? <p role="alert">{error}</p> : <p role="status">正在读取运行详情…</p>;
  // A failed re-read keeps the view, with what is typed in it, under the reason.
  return <>
    {error && <p role="alert">{error}</p>}
    <RunView key={wi} {...view} hub={hub} wi={wi} snapshot={snapshot} />
  </>;
}

export function useInboxRefresh(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useTopic(enabled ? topics.mailbox('owner') : undefined, read, deps);
}
