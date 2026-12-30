import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { Session } from '@polyforge/contract';
import { ShowThinking } from './SessionMessage.tsx';
import '../kit/pull-refresh.css';
import './session-view.css';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { EmptyState } from '../kit/ui/index.ts';
import { SessionList } from './SessionList.tsx';
import { Composer } from './Composer.tsx';
import { RelatedSession } from './StartedSessions.tsx';
import { LiaisonContext } from './LiaisonRows.tsx';
import { heirOf } from './model/session-groups.ts';
import { emptyComposer, type ComposerState } from './composer-state.ts';
import type { PanelProps, SessionPanelProps } from './session-panel-props.ts';
import { useSessionPane } from './useSessionPane.tsx';
type WithEnd<T> = T & { transcriptEnd?: ReactNode };

export function SessionView(props: Omit<SessionPanelProps, 'sessionId' | 'landmark' | 'composer' | 'updateComposer'> & {
  session: Session; composer: ComposerState; updateComposer: PanelProps['updateComposer']; onSettled: () => void;
}) {
  return <SessionPanel {...props} sessionId={props.session.id} landmark="main" />;
}

export function SessionPanel({ sessionId, session: given, composer, updateComposer, ...props }: WithEnd<SessionPanelProps>) {
  const session = given ?? props.connection.list.sessions.find(row => row.id === sessionId) ??
    (props.record ? { id: sessionId, title: props.label ?? '步骤记录', cwd: '', harness: 'unknown' as const, archived: true, workspace: null, general: false } : undefined);
  if (!session) {
    const Root = props.landmark === 'main' ? 'main' : 'section';
    return <Root className="session-view" aria-label={props.label ?? '当前会话'}>
      <EmptyState className="session-empty-note" icon={<SessionIcon name="prompt" />}>会话不在主机会话列表中。</EmptyState>
    </Root>;
  }
  const key = `${props.connection.key}:${session.id}`;
  return composer && updateComposer
    ? <SessionBody key={key} {...props} session={session} composer={composer} updateComposer={updateComposer} />
    : <OwnComposer key={key} {...props} session={session} />;
}

function OwnComposer(props: WithEnd<Omit<PanelProps, 'composer' | 'updateComposer'>>) {
  const [composer, setComposer] = useState(emptyComposer);
  return <SessionBody {...props} composer={composer} updateComposer={setComposer} />;
}

function SessionBody(props: WithEnd<PanelProps>) {
  const state = useSessionPane(props);
  const { session, showThinking, label, turns, landmark } = state;
  const { list: { sessions } } = props.connection, { onOpenSession } = props;
  const liaison = useMemo(() => {
    const rowOf = (id: string) => { const heir = heirOf(sessions, id); return sessions.find(row => row.id === heir); };
    return session.agent?.id === 'liaison' ? { titleOf: (id: string) => rowOf(id)?.title, open: onOpenSession && ((id: string) => onOpenSession(rowOf(id)!)) } : undefined;
  }, [session.agent?.id, sessions, onOpenSession]);
  const Root = landmark === 'main' ? 'main' : 'section';
  const Title = landmark === 'main' ? 'h1' : 'h2';
  return <ShowThinking.Provider value={showThinking}><Root className="session-view" aria-label={label} data-rail={turns.length > 0 || undefined}
    data-keyboard-slide={landmark === 'main' ? '' : undefined}>
    <Title className="session-sr-only">{session.title}</Title>
    <RelatedSession session={session} connection={props.connection} onOpen={props.onOpenSession} onRestore={props.onRestoreSession} />
    <LiaisonContext.Provider value={liaison}><SessionList state={state} end={props.transcriptEnd} /></LiaisonContext.Provider>
    {props.beforeComposer}
    <Composer state={state} panel={props} />
  </Root></ShowThinking.Provider>;
}
