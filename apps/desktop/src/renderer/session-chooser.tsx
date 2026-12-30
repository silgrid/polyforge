import { useRef, useState, type ReactNode } from 'react';
import { errorText, harnessLabel, partyName, type Session, type Workspace } from '@polyforge/contract';
import { askForDraft, passLetter, type ChatAsk, type LetterToPass } from '@polyforge/ui/messaging';
import { relativeTime, useNow } from '@polyforge/ui/kit/browser';
import type { AgentContact } from '@polyforge/ui/workitem/dashboard';
import { Dialog, toast, useClosed } from '@polyforge/ui/kit/components';
import { firstUsable } from '@polyforge/ui/models';
import { agentsKey, agentsLabel, readableTitle } from '@polyforge/ui/session/model';
import { SessionPicker, SessionPickPopover } from '@polyforge/ui/session/pane';
import { workspaceTags, type HandedLetter, type useDesktop } from './useDesktop.tsx';
import { Icon } from './pages/ShellIcon.tsx';

export type Desktop = ReturnType<typeof useDesktop>;

export function unreadWorkspaces({ workspaceIndex, workspaceState }: Desktop): string | undefined {
  const unread = workspaceIndex?.unavailable ?? (workspaceIndex ? undefined : workspaceState?.error);
  return unread ? `读不到这台主机的工作空间，列不出会话：${unread}` : workspaceIndex ? undefined : '正在读取工作空间…';
}

function defaultModel({ workstationSettings: settings, harnessOptions }: Desktop) {
  const chain = settings.tiers?.find(tier => tier.id === 'default')?.candidates ?? [];
  return firstUsable(chain, id => Boolean(harnessOptions.find(option => option.id === id)?.blocked), settings.harnessCatalogs);
}
const canStart = ({ canCreate, workstationSettings: settings }: Desktop) => canCreate && !(settings.settingsLoading && !settings.tiers);

export function useChosenSession(state: Desktop, onClose: () => void) {
  const { layout } = state;
  const leave = () => {
    onClose();
    if (state.viewport <= 1000) state.setPanel('closed', 'conversation');
  };
  return {
    open(row: Session, words: string, letter?: HandedLetter) { leave(); void state.openSession(row, layout.selected, words, letter); },
    create(path: string, words: string, opened?: (row: Session) => void, letter?: HandedLetter) {
      leave();
      void state.newSession(layout.selected, path, words, defaultModel(state), opened, letter);
    },
    canCreate: canStart(state),
  };
}

export function SessionChooser({ state, title, rows, empty, create, before, after, onOpen, onClose }: {
  state: Desktop; title: string; rows: Session[]; empty: string; create: ReactNode;
  before?: ReactNode; after?: ReactNode; onOpen: (row: Session) => void; onClose: () => void;
}) {
  return <Dialog title={title} size="large" className="ticket-chat" onClose={onClose} footer={create}>
    {before}
    <SessionPicker rows={rows} empty={empty} removedWorkspaceTitle={state.removedWorkspaceTitle} icon={Icon}
      describe={row => `${state.placeLabel(state.placed(row))} · ${harnessLabel(row.harness)}`}
      status={row => {
        const at = state.panes.findIndex(pane => pane.tabs.some(tab => tab.id === row.id));
        return at >= 0 ? `已在窗格 ${at + 1} 打开` : undefined;
      }}
      onOpen={onOpen} />
    {after}
  </Dialog>;
}

function useAsked<T>(state: Desktop) {
  const [asked, setAsked] = useState<{ key?: string; anchor: HTMLElement; value: T }>();
  const key = state.connection?.key;
  return {
    asked: asked && asked.key === key ? asked : undefined,
    open: (value: T, anchor: HTMLElement) => setAsked(current => current?.anchor === anchor ? undefined : { key, anchor, value }),
    close: (anchor: HTMLElement) => setAsked(current => current?.anchor === anchor ? undefined : current),
  };
}

export function useLetterPassing(state: Desktop): { pass: (letter: LetterToPass, anchor: HTMLElement) => void; popover: ReactNode } {
  const { asked, open, close } = useAsked<LetterToPass>(state);
  return { pass: open, popover: asked && <LetterPassing key={asked.value.round.lastId} state={state} anchor={asked.anchor} letter={asked.value} onClose={() => close(asked.anchor)} /> };
}

export function useAgentWriting(state: Desktop): { write: (to: AgentContact, anchor: HTMLElement) => void; popover: ReactNode } {
  const { asked, open, close } = useAsked<AgentContact>(state);
  return { write: open, popover: asked && <AgentWriting key={asked.value.address} state={state} anchor={asked.anchor} to={asked.value} onClose={() => close(asked.anchor)} /> };
}

export function useChatAsking(state: Desktop): { ask: (ask: ChatAsk) => void; popover: ReactNode } {
  const { asked, open, close } = useAsked<ChatAsk>(state);
  return { ask: ask => open(ask, ask.anchor),
    popover: asked && <ChatAsking key={asked.value.asked.messages.map(row => row.id).join(' ')} state={state} ask={asked.value} onClose={() => close(asked.anchor)} /> };
}

function useChoices(state: Desktop, onClose: () => void, usable: (workspace: Workspace) => boolean = () => true) {
  const now = useNow();
  const workspaces = state.registered.filter(row => !row.disabled && usable(row));
  const when = (row: Session) => row.lastMessageAt === undefined ? '' : relativeTime(row.lastMessageAt, now);
  const words = (...parts: string[]) => parts.filter(Boolean).join(' · ');
  return { workspaces, props: {
    describe: (row: Session) => words(state.placeLabel(state.placed(row)), when(row)),
    place: (row: Session) => {
      const at = state.placed(row), label = state.placeLabel(at), name = at.agent ? agentsLabel : at.workspace ? label : '对话';
      return { key: at.agent ? agentsKey : at.workspace ?? '', name, note: words(label === name ? '' : label, when(row)) };
    },
    workspaces: state.workspaceIndex && workspaces.map(item => ({ path: item.path, name: item.name, projects: workspaceTags(item, state.workspaceIndex) })),
    onAddWorkspace: () => { onClose(); state.openSettings('workspaces'); }, onClose,
  } };
}

function useGiving(state: Desktop, name: string, onClose: () => void, give: (session: Session, wish: string) => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const closed = useClosed();
  const made = useRef(new Map<string, Session>());
  async function create(path: string) {
    const row = made.current.get(path) ?? await state.sessionFor(path, name, defaultModel(state));
    if (row) made.current.set(path, { ...row, title: name });
    return made.current.get(path);
  }
  async function run(wish: string, choose: () => Promise<Session | undefined> | Session) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const session = await choose();
      if (!session) return;
      await give(session, wish);
      if (!closed.current) onClose();
    } catch (caught) {
      if (closed.current) toast(`没能交给会话：${errorText(caught)}`, { tone: 'error' });
      else setError(errorText(caught));
    } finally { if (!closed.current) setBusy(false); }
  }
  return { disabled: busy || !canStart(state),
    onOpen: (row: Session, wish: string) => void run(wish, () => row), onCreate: (path: string, wish: string) => void run(wish, () => create(path)),
    notes: busy ? <p role="status">正在交给会话…</p> : error && <p role="alert">{error}</p> };
}

function ChatAsking({ state, ask: { anchor, asked, last, onMore, onStarted }, onClose }: { state: Desktop; ask: ChatAsk; onClose: () => void }) {
  const giving = useGiving(state, `回复${asked.name}`, onClose, async (session, wish) => onStarted(await askForDraft(asked, session.id, wish)));
  const { props } = useChoices(state, onClose);
  return <SessionPickPopover {...props} {...giving} anchor={anchor} title="@ 哪个会话？" asks="想怎么处理" count={asked.messages.length} rows={state.pickable.filter(row => !state.placed(row).deletedWorkspace)}
    {...(last && { last })} {...(onMore && { more: () => { onClose(); onMore(); } })} empty={unreadWorkspaces(state) ?? '还没有会话，可以新建一个。'} />;
}

function useBoundChoices(state: Desktop, onClose: () => void, profile: string | undefined, unbound: string) {
  const { workspaces, props } = useChoices(state, onClose, row => profile === undefined || row.bindings.some(binding => binding.profile === profile));
  const paths = new Set(workspaces.map(row => row.path));
  const rows = state.pickable.map(state.placed).filter(row => !row.deletedWorkspace && (profile === undefined || paths.has(row.workspace ?? '')));
  return { ...props, rows, empty: unreadWorkspaces(state) ??
    (workspaces.length || profile === undefined ? '还没有会话，可以新建一个。' : `没有工作空间绑定 AIHub「${profile}」的项目，${unbound}。`) };
}

function AgentWriting({ state, anchor, to, onClose }: { state: Desktop; anchor: HTMLElement; to: AgentContact; onClose: () => void }) {
  const chosen = useChosenSession(state, onClose);
  const { rows, ...props } = useBoundChoices(state, onClose, to.profile, '写不了信');
  const letter = { mentions: [to] };
  return <SessionPickPopover {...props} anchor={anchor} title="用哪个会话写信？" rows={rows.filter(row => to.address !== `agent:${row.id}@aihub`)}
    disabled={!chosen.canCreate} onOpen={(row, wish) => chosen.open(row, wish.trim(), letter)} onCreate={(path, wish) => chosen.create(path, wish.trim(), undefined, letter)} />;
}

function LetterPassing({ state, anchor, letter: { round, onPassed }, onClose }: { state: Desktop; anchor: HTMLElement; letter: LetterToPass; onClose: () => void }) {
  const writer = partyName(round.from);
  const giving = useGiving(state, `回复${writer}`, onClose, async (session, note) => {
    await passLetter(round, session.id, note.trim());
    toast(`已转给「${readableTitle(session.title)}」，它会直接回${round.from.mine ? writer : round.from.person}。`);
    onPassed();
  });
  return <SessionPickPopover {...useBoundChoices(state, onClose, round.profile, '回不了这封信')} {...giving} anchor={anchor} head={`转交${writer}`} asks="附言"
    title="转给哪个会话？选了就转过去" />;
}
