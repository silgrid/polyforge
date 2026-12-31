import type { ReactNode } from 'react';
import type { Connection, Session, Transport } from '@polyforge/contract';
import type { HarnessChoice } from '../models/model-controls.tsx';
import type { ComposerState } from './composer-state.ts';
import type { HandoverChange } from './Handover.tsx';

export const forkUnknownText = '新会话结果未知，请刷新会话列表核对。';
export type ForkAttempt = { phase: 'submitting' | 'unknown'; entryId: string };

export type SessionLocation = { project?: string; workstation: string };

export type ToolEnd = { toolCallId: string; toolName: string; isError: boolean; output?: string };

export type SessionPanelProps = {
  transport: Transport;
  connection: Connection;
  sessionId: string;
  session?: Session;
  composer?: ComposerState;
  updateComposer?: (update: (current: ComposerState) => ComposerState) => void;
  landmark?: 'main' | 'region';
  label?: string;
  showLocation?: boolean;
  onSettled?: () => void;
  onActivity?: () => void;
  onToolEnd?: (tool: ToolEnd) => void;
  onSwitched?: (to: string) => void;
  onBeforeSend?: () => Promise<string | undefined>;
  onAnswer?: (text: string) => Promise<void>;
  onFork?: (entryId: string) => Promise<void>;
  fork?: ForkAttempt;
  onHandover?: (change: HandoverChange) => Promise<void>;
  onForgetFork?: () => void;
  sendKey?: 'enter' | 'modifier';
  showThinking?: boolean;
  location?: SessionLocation;
  harnessChoice?: HarnessChoice;
  onManageConnections?: () => void;
  onNewSession?: () => void;
  onOpenSession?: (row: Session) => void;
  onRestoreSession?: (row: Session) => void;
  readOnly?: { workspace: string; removedWorkspaceLabel: string; onContinue?: (draft: string) => void };
  record?: boolean;
  beforeComposer?: ReactNode;
  asked?: number;
  placeholder?: string;
  ticketInputs?: boolean;
  runs?: OpenedRun[];
  goTo?: GoTo;
};
export type OpenedRun = { key: string; title: string; state: ReactNode; open: () => void };
export type GoTo = { turn?: number; letter?: string };

export type PanelProps = Omit<SessionPanelProps, 'sessionId' | 'session' | 'composer' | 'updateComposer'> & {
  session: Session; composer: ComposerState; updateComposer: (update: (current: ComposerState) => ComposerState) => void;
};
