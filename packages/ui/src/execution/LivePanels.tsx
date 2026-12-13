import { useState, type ComponentProps, type DependencyList, type ReactNode } from 'react';
import { client, errorText, ownerInbox, type CallRequest, type LaneHeader, type Session } from '@polyforge/contract';
import { sceneRequest } from '../kit/host-login.ts';
import { LaneGraph } from '../workflow/index.ts';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { ButlerPanel, RunPane, type Question } from './RunPane.tsx';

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

type ButlerProps = ComponentProps<typeof ButlerPanel>;
type Project = ButlerProps['projects'][number];

export function ButlerConversation({ scope, read, render }: {
  scope: Project;
  read: (scope: Project, signal: AbortSignal) => Promise<Session | undefined>;
  render: (session: Session) => ReactNode;
}) {
  const [session, show] = useState<Session>();
  const [failure, report] = useState('');
  useTopic(topics.butler(scope.hub, scope.project), async signal => {
    try {
      const row = await read(scope, signal);
      if (!signal.aborted) { show(row); report(''); }
    } catch (reason) { if (!signal.aborted) report(errorText(reason)); }
  });
  if (failure) return <p role="alert">{failure}</p>;
  return session ? render(session) : <p>管家会话尚未启动。</p>;
}

export function useInboxRefresh(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, deps: DependencyList) {
  useTopic(enabled ? topics.mailbox('owner') : undefined, read, deps);
}

export function useRunningJobs(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, revision: number) {
  useTopic(enabled ? topics.host : undefined, read, [revision]);
}
export function ProjectButlers({ send = sceneRequest, onCount, ...panel }: Omit<ButlerProps, 'messages' | 'ack'> & {
  send?: (request: CallRequest) => Promise<unknown>; onCount?: (count: number) => void;
}) {
  const call = client(send);
  const [messages, set] = useState<Question[]>([]);
  const [error, report] = useState('');
  const [revision, refresh] = useState(0);
  useTopic(topics.mailbox('owner'), async signal => {
    try {
      const unread = await call(ownerInbox.list, { query: 'for=owner&unread=true', signal }) as Question[];
      if (!signal.aborted) { set(unread); onCount?.(unread.filter(item => !item.read).length); report(''); }
    } catch (reason) { if (!signal.aborted) report(errorText(reason)); }
  }, [revision]);
  return <>{error && <p role="alert">{error}</p>}
    <ButlerPanel {...panel} messages={messages} ack={async (id, reply) => {
      await call(ownerInbox.ack, { body: { id, reply } });
      refresh(n => n + 1);
    }} />
  </>;
}
