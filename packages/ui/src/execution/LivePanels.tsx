import { useState, useSyncExternalStore, type DependencyList } from 'react';
import { errorText } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { sendQueue } from '@polyforge/ui/session/model';
import { RunView, type RunSnapshot, type RunViewProps } from './RunView.tsx';

export type RunProps = RunViewProps;
type ReadRun = (hub: string, wi: string, signal: AbortSignal) => Promise<RunSnapshot | undefined>;

export function useRun(hub: string, wi: string, read: ReadRun, session = ''): { known: boolean; snapshot?: RunSnapshot; error: string } {
  const [state, setState] = useState<{ wi: string; snapshot?: RunSnapshot }>();
  const [error, report] = useState('');
  const outbox = sendQueue(), unsent = useSyncExternalStore(outbox.subscribe, () => outbox.list(session).length);
  useTopic(topics.run(hub, wi), async signal => {
    try {
      const snapshot = await read(hub, wi, signal);
      if (!signal.aborted) { setState({ wi, snapshot }); report(''); }
    } catch (reason) { if (!signal.aborted) report(errorText(reason)); }
  }, [unsent]);
  const known = state?.wi === wi;
  return { known, snapshot: known ? state.snapshot : undefined, error };
}

export function LiveRun({ hub, wi, read, ...view }: Omit<RunViewProps, 'snapshot' | 'hub' | 'wi'> & { hub: string; wi: string; read: ReadRun }) {
  const { known, snapshot, error } = useRun(hub, wi, read);
  if (!known) return error ? <p role="alert">{error}</p> : <p role="status">正在读取运行详情…</p>;
  return <>
    {error && <p role="alert">{error}</p>}
    <RunView key={wi} {...view} hub={hub} wi={wi} snapshot={snapshot} />
  </>;
}

export function useInboxRefresh(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useTopic(enabled ? topics.mailbox('owner') : undefined, read, deps);
}
