import { useEffect, useRef, useState, useSyncExternalStore, type DependencyList } from 'react';
import { errorText } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { sendQueue } from '@polyforge/ui/session/model';
import { RunView, type RunSnapshot, type RunViewProps } from './RunView.tsx';

export type RunProps = RunViewProps;
type ReadRun = (hub: string, wi: string, signal: AbortSignal) => Promise<RunSnapshot | undefined>;

const PIPELINE_POLL_MS = 12_000;

function pipelineStepActive(snapshot: RunSnapshot | undefined): boolean {
  if (!snapshot || snapshot.run.status !== 'active') return false;
  const pipelines = snapshot.header.pipelines;
  if (!pipelines?.length) return false;
  const stepIds = new Set(pipelines.flatMap(pipeline => pipeline.steps));
  for (const id of stepIds) {
    if (snapshot.members?.woken?.[id]?.live) return true;
    if (snapshot.run.step === id && (snapshot.run.session !== undefined || snapshot.run.awaiting === 'session')) return true;
  }
  return false;
}

export function useRun(
  hub: string,
  wi: string,
  read: ReadRun,
  session = '',
  open = false,
): { known: boolean; snapshot?: RunSnapshot; error: string } {
  const [state, setState] = useState<{ wi: string; snapshot?: RunSnapshot }>();
  const [error, report] = useState('');
  const readSeq = useRef(0);
  const appliedSeq = useRef(0);
  const activePoll = useRef<AbortController | undefined>(undefined);
  const outbox = sendQueue();
  const unsent = useSyncExternalStore(outbox.subscribe, () => outbox.list(session).length);
  useTopic(topics.run(hub, wi), async signal => {
    const seq = ++readSeq.current;
    activePoll.current?.abort();
    activePoll.current = undefined;
    try {
      const snapshot = await read(hub, wi, signal);
      if (!signal.aborted && seq > appliedSeq.current) {
        appliedSeq.current = seq;
        setState({ wi, snapshot });
        report('');
      }
    } catch (reason) {
      if (!signal.aborted && seq > appliedSeq.current) {
        appliedSeq.current = seq;
        report(errorText(reason));
      }
    }
  }, [unsent]);
  const known = state?.wi === wi;
  const snapshot = known ? state.snapshot : undefined;
  const polling = open && pipelineStepActive(snapshot);
  useEffect(() => {
    if (!polling) return;
    const poll = async () => {
      if (document.hidden || activePoll.current) return;
      const controller = new AbortController();
      const seq = ++readSeq.current;
      activePoll.current = controller;
      try {
        const next = await read(hub, wi, controller.signal);
        if (!controller.signal.aborted && seq > appliedSeq.current) {
          appliedSeq.current = seq;
          setState({ wi, snapshot: next });
          report('');
        }
      } catch (reason) {
        if (!controller.signal.aborted && seq > appliedSeq.current) {
          appliedSeq.current = seq;
          report(errorText(reason));
        }
      } finally {
        if (activePoll.current === controller) activePoll.current = undefined;
      }
    };
    const timer = window.setInterval(() => { void poll(); }, PIPELINE_POLL_MS);
    return () => {
      window.clearInterval(timer);
      activePoll.current?.abort();
      activePoll.current = undefined;
    };
  }, [polling, hub, wi, read]);
  return { known, snapshot, error };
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
