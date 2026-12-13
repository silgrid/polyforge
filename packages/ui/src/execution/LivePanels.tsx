import { useState, type ComponentProps, type ReactNode } from 'react';
import { client, errorText, type CallRequest, type LaneHeader, type Operation, type Session } from '@polyforge/contract';
import { LaneGraph } from '../workflow/index.ts';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { ButlerPanel, RunPane, type Question } from './RunPane.tsx';

type RunProps = ComponentProps<typeof RunPane>;
type Snapshot = Pick<RunProps, 'run' | 'ledger'> & { header: LaneHeader };

export function ProjectFeed({ hub, project, read }: {
  hub: string; project: string; read: (signal: AbortSignal) => Promise<void>;
}) {
  useTopic(topics.wi(hub, project), read);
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

export function useRunningJobs(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, revision: number) {
  useTopic(enabled ? topics.host : undefined, read, [revision]);
}
export function ProjectButlers({ inbox, send, ack, onCount, ...panel }: Omit<ButlerProps, 'messages'> & {
  inbox: Operation; send: (request: CallRequest) => Promise<Question[]>; onCount?: (count: number) => void;
}) {
  const [messages, set] = useState<Question[]>([]);
  const [error, report] = useState('');
  const [revision, refresh] = useState(0);
  useTopic(topics.mailbox('owner'), async signal => {
    try {
      if (inbox.face !== 'http') throw new Error('页面需要 HTTP 信箱操作。');
      const unread = await client(send)(inbox, { query: 'for=owner&unread=true', signal });
      if (!signal.aborted) { set(unread); onCount?.(unread.filter(item => !item.read).length); report(''); }
    } catch (reason) { if (!signal.aborted) report(errorText(reason)); }
  }, [revision]);
  return <>{error && <p role="alert">{error}</p>}
    <ButlerPanel {...panel} messages={messages} ack={async (id, reply) => {
      await ack(id, reply);
      refresh(n => n + 1);
    }} />
  </>;
}
