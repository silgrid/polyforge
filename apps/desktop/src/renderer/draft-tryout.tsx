import { errorText, randomUuid } from '@polyforge/contract';
import type { Connection, Harness, Session } from '@polyforge/contract';
import { call } from '@polyforge/ui/kit/browser';
import type { DraftTryoutHost } from '@polyforge/ui/kit/components';
import { sendQueue } from '@polyforge/ui/session/model';
import type { BrowserTransport } from './browser-transport.ts';
import { EditingSessionSlot, type EditingSessionBaseProps } from './pages/EditingSessionSlot.tsx';

type TryoutHostInput = {
  kind: 'agent' | 'skill';
  transport: BrowserTransport;
  connection: Connection | undefined;
  root: string;
  sessionShare: number | undefined;
  onSessionShare: (share: number) => void;
  dropComposer: (id: string) => void;
  editingProps: (
    connection: Connection,
    session: Session,
    reopen: () => Promise<void>,
  ) => EditingSessionBaseProps;
};

type EditingCallbacks = {
  onBusy: (busy: boolean) => void;
  onChanged: () => void;
  onBeforeSend: () => Promise<string | undefined>;
  reopen: () => Promise<void>;
};

export function draftEditorSessionProps({
  kind, transport, connection, root, sessionShare, onSessionShare, dropComposer, editingProps,
}: TryoutHostInput): Pick<DraftTryoutHost, 'startTryout' | 'closeTryout' | 'renderTryoutSession'> & {
  sessionShare: number | undefined;
  onSessionShare: (share: number) => void;
  ensureSession: (id: string) => Promise<Session>;
  renderSession: (session: Session, callbacks: EditingCallbacks) => ReturnType<typeof EditingSessionSlot> | null;
} {
  const title = kind === 'agent' ? '智能体编辑会话' : '技能编辑会话';
  return {
    sessionShare,
    onSessionShare,
    ensureSession: id => (kind === 'agent'
      ? call(transport, 'agentDraftSession', { key: connection!.key, draft: id })
      : call(transport, 'skillDraftSession', { key: connection!.key, skill: id })),
    renderSession: (session, { onBusy, onChanged, onBeforeSend, reopen }) => (connection
      ? <EditingSessionSlot title={title} {...editingProps(connection, session, reopen)}
          onBusy={onBusy} onToolEnd={onChanged} onRefresh={onChanged} onBeforeSend={onBeforeSend} />
      : null),
    async startTryout({ draft, cwd, project, harness }: { draft: string; cwd?: string; project?: string; harness?: Harness }) {
      const row = await call(transport, 'tryoutSession', {
        key: connection!.key,
        tryout: { kind, id: draft },
        cwd: cwd ?? root,
        project,
        harness,
      });
      if (kind === 'agent' && row.opening) {
        sendQueue().add({
          session: row.id,
          requestId: randomUuid(),
          text: row.opening,
          images: [],
          kind: 'prompt',
          state: 'held',
        });
      }
      return row;
    },
    async closeTryout(id: string) {
      try {
        await call(transport, 'deleteSessionWithHistory', { key: connection!.key, id });
      } catch (error) {
        const gone = (error as { status?: number })?.status === 404
          || /Session not found|会话不在当前主机的列表中/.test(errorText(error));
        if (!gone) throw error;
      }
      dropComposer(id);
    },
    renderTryoutSession: (session, reopen) => (connection
      ? <EditingSessionSlot title="试用会话" {...editingProps(connection, session, reopen)}
          onBusy={() => undefined} onRefresh={() => undefined} />
      : null),
  };
}
