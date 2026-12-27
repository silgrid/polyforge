// Picking a session of this host for something, or a new one: a window for 「开聊」 of a ticket's card, a popover at the
// button for 「选会话处理」 of a round nobody took and 「@AI」 of the team chat. The words wait in the session's message box;
// 「@AI」 alone hands its messages over at once.
import { useRef, useState, type ReactNode } from 'react';
import { errorText, harnessLabel, type Session, type Workspace } from '@polyforge/contract';
import { askForDraft, takingWords, type ChatAsk, type TakenRound } from '@polyforge/ui/messaging';
import { relativeTime, useNow } from '@polyforge/ui/kit/browser';
import { Dialog, toast, useClosed } from '@polyforge/ui/kit/components';
import { firstUsable } from '@polyforge/ui/kit/state';
import { SessionPicker, SessionPickPopover } from '@polyforge/ui/session/pane';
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
    create(path: string, words: string, opened?: (row: Session) => void) {
      leave();
      void state.newSession(layout.selected, path, words, defaultModel(state), opened);
    },
    canCreate: canStart(state),
  };
}

/** `rows`: the sessions to pick from, listed latest first; `create`: how a new one starts; `before` and `after` the list. */
export function SessionChooser({ state, title, rows, empty, create, before, after, onOpen, onClose }: {
  state: Desktop; title: string; rows: Session[]; empty: string; create: ReactNode;
  before?: ReactNode; after?: ReactNode; onOpen: (row: Session) => void; onClose: () => void;
}) {
  return <Dialog title={title} size="large" className="ticket-chat" onClose={onClose} footer={create}>
    {before}
    <SessionPicker rows={rows} empty={empty} removedWorkspaceTitle={state.removedWorkspaceTitle} icon={Icon}
      describe={row => `${state.groupLabel(state.placed(row))} · ${harnessLabel(row.harness)}`}
      status={row => {
        const at = state.panes.findIndex(pane => pane.tabs.some(tab => tab.id === row.id));
        return at >= 0 ? `已在窗格 ${at + 1} 打开` : undefined;
      }}
      onOpen={onOpen} />
    {after}
  </Dialog>;
}

/** What a panel of the shell's connection asked for at a button; another connection's is over. The button pressed again closes it. */
function useAsked<T>(state: Desktop) {
  const [asked, setAsked] = useState<{ key?: string; anchor: HTMLElement; value: T }>();
  const key = state.connection?.key;
  return {
    asked: asked && asked.key === key ? asked : undefined,
    open: (value: T, anchor: HTMLElement) => setAsked(current => current?.anchor === anchor ? undefined : { key, anchor, value }),
    // The press that closes one may already have opened another.
    close: (anchor: HTMLElement) => setAsked(current => current?.anchor === anchor ? undefined : current),
  };
}

/** The shell's side of 「选会话处理」; `popover` is what it shows meanwhile. */
export function useRoundTaking(state: Desktop): { take: (taken: TakenRound, anchor: HTMLElement) => void; popover: ReactNode } {
  const { asked, open, close } = useAsked<TakenRound>(state);
  return { take: open, popover: asked && <RoundTaking key={asked.value.round.lastId} state={state} anchor={asked.anchor} taken={asked.value} onClose={() => close(asked.anchor)} /> };
}

/** The shell's side of 「@AI」 in the team chat. */
export function useChatAsking(state: Desktop): { ask: (ask: ChatAsk) => void; popover: ReactNode } {
  const { asked, open, close } = useAsked<ChatAsk>(state);
  return { ask: ask => open(ask, ask.anchor),
    popover: asked && <ChatAsking key={asked.value.asked.messages.map(row => row.id).join(' ')} state={state} ask={asked.value} onClose={() => close(asked.anchor)} /> };
}

/** What both popovers list alike: the sessions one may write into, and the workspaces a new one may start in. */
function useChoices(state: Desktop, onClose: () => void, usable: (workspace: Workspace) => boolean = () => true) {
  const now = useNow();
  const workspaces = state.registered.filter(row => !row.disabled && usable(row));
  return { workspaces, props: {
    describe: (row: Session) => [state.groupLabel(state.placed(row)), row.lastMessageAt !== undefined && relativeTime(row.lastMessageAt, now)].filter(Boolean).join(' · '),
    workspaces: state.workspaceIndex && workspaces.map(item => ({ path: item.path, name: item.name, projects: workspaceTags(item, state.workspaceIndex) })),
    onAddWorkspace: () => { onClose(); state.openSettings('workspaces'); }, onClose,
  } };
}

/** The session chosen gets the messages at once, as if its owner had typed them there; the owner stays in the chat. */
function ChatAsking({ state, ask: { anchor, asked, onMore, onStarted }, onClose }: { state: Desktop; ask: ChatAsk; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const closed = useClosed();
  // One made for messages that then were refused takes them with the next try.
  const made = useRef(new Map<string, Session>());
  async function create(path: string) {
    const row = made.current.get(path) ?? await state.sessionFor(path, `回复${asked.name}`, defaultModel(state));
    if (row) made.current.set(path, row);
    return row;
  }
  async function give(wish: string, choose: () => Promise<Session | undefined> | Session) {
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
  const { props } = useChoices(state, onClose);
  return <SessionPickPopover {...props} anchor={anchor} title="@ 哪个会话？" count={asked.messages.length} rows={state.pickable.filter(row => !state.placed(row).deletedWorkspace)}
    {...(onMore && { more: () => { onClose(); onMore(); } })} empty={unreadWorkspaces(state) ?? '还没有会话，可以新建一个。'} disabled={busy || !canStart(state)}
    onOpen={(row, wish) => void give(wish, () => row)} onCreate={(path, wish) => void give(wish, () => create(path))}
    notes={busy ? <p role="status">正在交给会话…</p> : error && <p role="alert">{error}</p>} />;
}

function RoundTaking({ state, anchor, taken, onClose }: { state: Desktop; anchor: HTMLElement; taken: TakenRound; onClose: () => void }) {
  const { profile } = taken.round;
  const chosen = useChosenSession(state, onClose);
  // Only a session of a workspace bound to that AIHub can answer over it; one of this host answers a letter from here.
  const { workspaces, props } = useChoices(state, onClose, row => profile === undefined || row.bindings.some(binding => binding.profile === profile));
  const paths = new Set(workspaces.map(row => row.path));
  const rows = state.pickable.map(state.placed).filter(row => !row.deletedWorkspace && (profile === undefined || paths.has(row.workspace ?? '')));
  return <SessionPickPopover {...props} anchor={anchor} title="用哪个会话处理？" count={taken.letters.length} rows={rows} disabled={!chosen.canCreate}
    empty={unreadWorkspaces(state) ?? (workspaces.length || profile === undefined ? '还没有会话，可以新建一个。' : `没有工作空间绑定 AIHub「${profile}」的项目，回不了这封信。`)}
    onOpen={(row, wish) => { taken.onTaken(row.id); chosen.open(row, takingWords(taken, wish)); }}
    onCreate={(path, wish) => chosen.create(path, takingWords(taken, wish), row => taken.onTaken(row.id))} />;
}
