import type { ReactNode } from 'react';
import type { Connection, Session, Transport } from '@polyforge/contract';
import type { HarnessChoice } from '../models/model-controls.tsx';
import type { ComposerState } from './composer-state.ts';

export const forkUnknownText = '新会话结果未知，请刷新会话列表核对。';
/** `entryId`: the history row it starts before. */
export type ForkAttempt = { phase: 'submitting' | 'unknown'; entryId: string };

export type SessionLocation = { project?: string; workstation: string };

/** A tool call that ended in this page's stream (SessionPanel's `onToolEnd`). */
export type ToolEnd = { toolCallId: string; toolName: string; isError: boolean; output?: string };

/** The conversation page shows it as SessionView; another page embeds it by session id. */
export type SessionPanelProps = {
  transport: Transport;
  connection: Connection;
  /** Looked up in `connection.list` unless `session` is given. */
  sessionId: string;
  /** For a session the host's list does not carry (yet). */
  session?: Session;
  /** Without it the panel keeps its own. */
  composer?: ComposerState;
  updateComposer?: (update: (current: ComposerState) => ComposerState) => void;
  /** 'main' on the conversation page; else a named region inside the host's page (default). */
  landmark?: 'main' | 'region';
  label?: string;
  /** The state and 总结 stay without it. */
  showLocation?: boolean;
  /** A turn ended (finished, stopped or failed). */
  onSettled?: () => void;
  /** The session started or stopped running, or waiting for an answer: App reads the list at once. */
  onActivity?: () => void;
  /** Live calls only, not the history's. */
  onToolEnd?: (tool: ToolEnd) => void;
  /** `entryId`: the user message's history row. */
  onFork?: (entryId: string) => Promise<void>;
  fork?: ForkAttempt;
  onForgetFork?: () => void;
  /** 'modifier' sends with Ctrl/⌘+Enter and leaves Enter for new lines. */
  sendKey?: 'enter' | 'modifier';
  showThinking?: boolean;
  location?: SessionLocation;
  /** Offered in the composer until the session has its first message. */
  harnessChoice?: HarnessChoice;
  onManageConnections?: () => void;
  /** An unsent letter left the composer; `signal`: its last letter's id. */
  onLetterLeft?: (signal: string) => void;
  /** Without it the palette offers no /new. */
  onNewSession?: () => void;
  /**
   * A deleted workspace's session (pass it archived). `onContinue` starts a new session with a draft that carries this
   * one's gist.
   */
  readOnly?: { workspace: string; removedWorkspaceLabel: string; onContinue?: (draft: string) => void };
  /**
   * A Step session is opened by id even when the session list leaves it out; only the read-only transport actions
   * (history, status, watch) address it.
   */
  record?: boolean;
  /** In record mode too; absent leaves no DOM. */
  beforeComposer?: ReactNode;
  /**
   * What the composer sends is a formal answer, not a message to the session: words only. A failure keeps the words in
   * the composer with its reason, which goes once the failure's `until` settles, if it has one.
   */
  onAnswer?: (text: string) => Promise<void>;
  placeholder?: string;
  /** The system, other AIs and the owner write to this session, and each input says who. */
  ticketInputs?: boolean;
  /** `turn`: the run's, that gave the step its round; without one, the latest. Another object goes again. */
  goTo?: GoTo;
};
export type GoTo = { turn?: number };

export type PanelProps = Omit<SessionPanelProps, 'sessionId' | 'session' | 'composer' | 'updateComposer'> & {
  session: Session; composer: ComposerState; updateComposer: (update: (current: ComposerState) => ComposerState) => void;
};
