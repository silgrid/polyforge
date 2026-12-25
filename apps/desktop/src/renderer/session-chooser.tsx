// The window that picks a session of this host for something, or opens a new one, its words waiting in the message box:
// 「开聊」 of a ticket's card, and 「选会话处理」 of a round nobody took. 「@AI」 of the team chat hands its messages over at once.
import { useState, type ReactNode } from 'react';
import { errorText, harnessLabel, type Session } from '@polyforge/contract';
import { askForDraft, takingWords, type ChatAsk, type TakenRound } from '@polyforge/ui/messaging';
import { relativeTime, useNow } from '@polyforge/ui/kit/browser';
import { Dialog, toast, useClosed } from '@polyforge/ui/kit/components';
import { firstUsable } from '@polyforge/ui/kit/state';
import { NewSessionMenu, SessionPicker } from '@polyforge/ui/session/pane';
import { workspaceTags, type useDesktop } from './useDesktop.tsx';
import { Icon } from './pages/ShellIcon.tsx';

export type Desktop = ReturnType<typeof useDesktop>;

/** Why no workspace is listed yet; undefined once they are read. */
export function unreadWorkspaces({ workspaceIndex, workspaceState }: Desktop): string | undefined {
  const unread = workspaceIndex?.unavailable ?? (workspaceIndex ? undefined : workspaceState?.error);
  return unread ? `读不到这台主机的工作空间，列不出会话：${unread}` : workspaceIndex ? undefined : '正在读取工作空间…';
}

/** The Harness and model a new session starts with: the host's default. */
function defaultModel({ workstationSettings: settings, harnessOptions }: Desktop) {
  const chain = settings.tiers?.find(tier => tier.id === 'default')?.candidates ?? [];
  return firstUsable(chain, id => Boolean(harnessOptions.find(option => option.id === id)?.blocked), settings.harnessCatalogs);
}
const canStart = ({ canCreate, workstationSettings: settings }: Desktop) => canCreate && !(settings.settingsLoading && !settings.tiers);

/** Opens the session chosen, or a new one with the host's default model; `words` wait in its message box for the owner to send. */
export function useChosenSession(state: Desktop, onClose: () => void) {
  const { layout } = state;
  /** A phone's panel covers the conversation. */
  const leave = () => {
    onClose();
    if (state.viewport <= 1000) state.setPanel('closed', 'conversation');
  };
  return {
    open(row: Session, words: string) { leave(); void state.openSession(row, layout.selected, words); },
    create(path: string, words: string) {
      leave();
      void state.newSession(layout.selected, path, words, defaultModel(state));
    },
    canCreate: canStart(state),
  };
}

/** `rows`: the sessions to pick from, listed latest first; `create`: how a new one starts; `children`: above and below the list. */
export function SessionChooser({ state, title, rows, empty, describe, create, before, after, onOpen, onClose }: {
  state: Desktop; title: string; rows: Session[]; empty: string; describe?: (row: Session) => string; create: ReactNode;
  before?: ReactNode; after?: ReactNode; onOpen: (row: Session) => void; onClose: () => void;
}) {
  return <Dialog title={title} className="ticket-chat" onClose={onClose} footer={create}>
    {before}
    <SessionPicker rows={rows} empty={empty} removedWorkspaceTitle={state.removedWorkspaceTitle} icon={Icon}
      describe={describe ?? (row => `${state.groupLabel(state.placed(row))} · ${harnessLabel(row.harness)}`)}
      status={row => {
        const at = state.panes.findIndex(pane => pane.tabs.some(tab => tab.id === row.id));
        return at >= 0 ? `已在窗格 ${at + 1} 打开` : undefined;
      }}
      onOpen={onOpen} />
    {after}
  </Dialog>;
}

/** How many messages go along, and what the owner wants done with them; `children`: beside the count. */
export function CarriedMessages({ count, wish, onWish, children }: { count: number; wish: string; onWish: (wish: string) => void; children?: ReactNode }) {
  return <div className="carried-messages">
    <p><span>带上 {count} 条消息</span>{children}</p>
    <input aria-label="想怎么处理" placeholder="想怎么处理（可以不填）" value={wish} onChange={event => onWish(event.target.value)} />
  </div>;
}

/** What the shell was asked for by a panel of its connection; another one's is over. */
function useAsked<T>(state: Desktop) {
  const [asked, setAsked] = useState<{ key?: string; value: T }>();
  const key = state.connection?.key;
  return { asked: asked && asked.key === key ? asked.value : undefined, open: (value: T) => setAsked({ key, value }), close: () => setAsked(undefined) };
}

/** The shell's side of 「选会话处理」; `dialog` is what it shows meanwhile. */
export function useRoundTaking(state: Desktop): { take: (taken: TakenRound) => void; dialog: ReactNode } {
  const { asked, open, close } = useAsked<TakenRound>(state);
  return { take: open, dialog: asked && <RoundTaking state={state} taken={asked} onClose={close} /> };
}

/** The shell's side of 「@AI」 in the team chat. */
export function useChatAsking(state: Desktop): { ask: (ask: ChatAsk) => void; dialog: ReactNode } {
  const { asked, open, close } = useAsked<ChatAsk>(state);
  return { ask: open, dialog: asked && <ChatAsking state={state} ask={asked} onClose={close} /> };
}

const when = (state: Desktop, now: number) => (row: Session) =>
  [state.groupLabel(state.placed(row)), harnessLabel(row.harness), row.lastMessageAt !== undefined && relativeTime(row.lastMessageAt, now)].filter(Boolean).join(' · ');

/** The session chosen gets the messages at once, as if its owner had typed them there; the owner stays in the chat. */
function ChatAsking({ state, ask: { asked, onMore, onStarted }, onClose }: { state: Desktop; ask: ChatAsk; onClose: () => void }) {
  const [wish, setWish] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const closed = useClosed();
  const now = useNow();
  async function give(choose: () => Promise<Session | undefined> | Session) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const session = await choose();
      if (!session) return;
      onStarted(await askForDraft(asked, session.id, wish));
      if (!closed.current) onClose();
    } catch (caught) {
      if (closed.current) toast(`没能交给会话：${errorText(caught)}`, { tone: 'error' });
      else setError(errorText(caught));
    } finally { if (!closed.current) setBusy(false); }
  }
  const workspaces = state.registered.filter(row => !row.disabled);
  return <SessionChooser state={state} title="@ 哪个会话？" rows={state.pickable.filter(row => !state.placed(row).deletedWorkspace)} onClose={onClose}
    onOpen={row => void give(() => row)} describe={when(state, now)} empty={unreadWorkspaces(state) ?? '还没有会话，可以新建一个。'}
    before={<CarriedMessages count={asked.messages.length} wish={wish} onWish={setWish}>
      {onMore && <button type="button" className="shell-button" onClick={() => { onClose(); onMore(); }}>再选几条</button>}</CarriedMessages>}
    after={<>{busy && <p role="status">正在交给会话…</p>}{error && <p className="desktop-form-error" role="alert">{error}</p>}</>}
    create={<NewSessionMenu icon={Icon} disabled={busy || !canStart(state)} onAddWorkspace={() => { onClose(); state.openSettings('workspaces'); }}
      workspaces={state.workspaceIndex && workspaces.map(item => ({ path: item.path, name: item.name, projects: workspaceTags(item, state.workspaceIndex) }))}
      onCreate={path => void give(() => state.sessionFor(path, `回复${asked.name}`, defaultModel(state)))} />} />;
}

function RoundTaking({ state, taken, onClose }: { state: Desktop; taken: TakenRound; onClose: () => void }) {
  const { profile } = taken.round;
  const [wish, setWish] = useState('');
  const chosen = useChosenSession(state, onClose);
  const now = useNow();
  // Only a session of a workspace bound to that AIHub can answer over it; one of this host answers a letter from here.
  const workspaces = state.registered.filter(row => !row.disabled && (profile === undefined || row.bindings.some(binding => binding.profile === profile)));
  const paths = new Set(workspaces.map(row => row.path));
  const rows = state.pickable.filter(row => profile === undefined || paths.has(state.placed(row).workspace ?? ''));
  const words = takingWords(taken, wish);
  return <SessionChooser state={state} title="用哪个会话处理？" rows={rows} onClose={onClose} onOpen={row => chosen.open(row, words)}
    empty={unreadWorkspaces(state) ?? (workspaces.length || profile === undefined ? '还没有会话，可以新建一个。' : `没有工作空间绑定 AIHub「${profile}」的项目，回不了这封信。`)}
    describe={when(state, now)}
    before={<CarriedMessages count={taken.letters.length} wish={wish} onWish={setWish} />}
    create={<NewSessionMenu icon={Icon} disabled={!chosen.canCreate} onAddWorkspace={() => { onClose(); state.openSettings('workspaces'); }}
      workspaces={state.workspaceIndex && workspaces.map(item => ({ path: item.path, name: item.name, projects: workspaceTags(item, state.workspaceIndex) }))}
      onCreate={path => chosen.create(path, words)} />} />;
}
