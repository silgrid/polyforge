import { useState } from 'react';
import type { ReactNode } from 'react';
import type { Session } from '@polyforge/contract';
import { ShowThinking } from './SessionMessage.tsx';
import '../kit/pull-refresh.css';
import './session-view.css';
import { SessionList } from './SessionList.tsx';
import { Composer } from './Composer.tsx';
import { useSessionPane, emptyComposer, type SessionPanelProps, type PanelProps, type ComposerState } from './useSessionPane.tsx';
/** `transcriptEnd` shows after the last message and scrolls with it: a ticket's question to the owner. */
type WithEnd<T> = T & { transcriptEnd?: ReactNode };

/** The conversation page's session: the panel as the page's main landmark, its composer kept by App per session. */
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
      <p className="session-empty-note" role="status">会话不在主机会话列表中。</p>
    </Root>;
  }
  // Another session (or host) is another panel: no state of the one before carries over.
  const key = `${props.connection.key}:${session.id}`;
  return composer && updateComposer
    ? <SessionBody key={key} {...props} session={session} composer={composer} updateComposer={updateComposer} />
    : <OwnComposer key={key} {...props} session={session} />;
}

/** A host that keeps no composer state: the panel keeps it, for this session only. */
function OwnComposer(props: WithEnd<Omit<PanelProps, 'composer' | 'updateComposer'>>) {
  const [composer, setComposer] = useState(emptyComposer);
  return <SessionBody {...props} composer={composer} updateComposer={setComposer} />;
}

function SessionBody(props: WithEnd<PanelProps>) {
  const state = useSessionPane(props);
  const { session, showThinking, label, turns, landmark } = state;
  const Root = landmark === 'main' ? 'main' : 'section';
  const Title = landmark === 'main' ? 'h1' : 'h2';
  return <ShowThinking.Provider value={showThinking}><Root className="session-view" aria-label={label} data-rail={turns.length > 0 || undefined}
    data-keyboard-slide={landmark === 'main' ? '' : undefined}>
    <Title className="session-sr-only">{session.title}</Title>
    <SessionList state={state} end={props.transcriptEnd} />
    {props.beforeComposer}
    <Composer state={state} />
  </Root></ShowThinking.Provider>;
}
