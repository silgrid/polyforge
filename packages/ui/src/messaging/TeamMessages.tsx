import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { CommandOutcomeUnknown, errorText } from '@polyforge/contract';
import { isCount, randomUuid } from '@polyforge/contract';
import type { MessageDraft } from '@polyforge/contract/host';
import { ScopePicker, useScope } from '../kit/ScopePicker.tsx';
import type { DataScope, Scope } from '../kit/ScopePicker.tsx';
import { useClientState } from '../kit/client-state.ts';
import { AttachmentList } from '../kit/AttachmentList.tsx';
import { pastedFiles, type PreparedImage } from '../kit/image-attachments.ts';
import { SidebarResize } from '../kit/SidebarResize.tsx';
import { plainLines } from '../kit/plain-lines.ts';
import { usePoll } from '../kit/poll.ts';
import { Button, ConfirmDialog, Dialog, ErrorDetail, Field, toast, useClosed } from '../kit/ui/index.ts';
import { connectionLost, HostError, hostJson, outcomeUnknown } from '../kit/host-login.ts';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { WorkRefs } from '../kit/SafeSessionMarkdown.tsx';
import { continueMarkdownLists } from '../kit/markdown-list-continuation.ts';
import '../kit/settings/inline.css';
import './team-messages.css';
import { useReadAgain } from '../kit/after-outage.ts';
import { useUnsentDraft } from '../kit/unsent-draft.ts';
import { AgentRounds, useAgentRounds } from './AgentRounds.tsx';
import type { TakenRound } from './agent-round.ts';
import { DraftStrip } from './DraftStrip.tsx';
import { ImagePicker, MessageImages, useChatImages } from './ChatImages.tsx';
import { ContactChoice, GroupMembers } from './GroupMembers.tsx';
import { endDraft, useMessageDrafts, waits, type ChatAsk, type MessageDrafts } from './message-drafts.ts';
import { ListRow, RefreshButton, timeLabel, Unread, unreadText, WorkItemLink, type PanelIcon } from './parts.tsx';
import { useStreamEnd } from './stream-end.ts';
import { useWorkRefs } from './work-refs.ts';
import { at, groupAt, groupMemberLimit, groupsEndpoint, imagesOnlyText, request, type Contact, type Conversation, type Message, type Params, type Preview } from './team-request.ts';

const endpoint = '/api/team-messages';
const textLimitBytes = 16 * 1024; // AIHub's message limit.
const groupNameLimitBytes = 128; // AIHub's group name limit.
const utf8 = new TextEncoder();

type Project = { name: string; members: string[] };
type Listing = {
  contacts: Contact[]; conversations: Conversation[]; projects: Project[]; projectsUnavailable?: string; unavailable?: string;
  /** The signed-in user's ID: only the group's creator may delete it. */
  owner?: string;
  /** The AIHub is too old to keep the mark of a session's text and to bound what newcomers of a group see. */
  outdated?: true;
  /** Why the AIHub takes no images. */
  imagesUnavailable?: string;
};
type Thread = { messages: Message[]; unread: number; newestSeq?: number };
type Row = { key: string; id?: string; kind: 'direct' | 'group'; peer?: string; name: string; unread: number; last?: Preview; conversation?: Conversation };
type Attempt = { phase: 'sending' } | { phase: 'rejected' | 'unknown' | 'reviewed'; error: string };
/** 团队's list column's width (px) and its bounds. */
type ListWidth = { width: number; min: number; max: number };
type Props = {
  open: boolean;
  blocked?: string;
  icon: PanelIcon;
  onClose: () => void;
  onUnread: (count: number) => void;
  /** 「@AI」: a session is picked for a chat's messages; absent for a paired device, which reaches none. */
  onAsk?: (ask: ChatAsk) => void;
  /** Opens a work item by the reference a message carries: a `wi_…` ID or a `<project>#<seq>` slug. */
  onOpenWorkItem?: (id: string) => void;
  /** The contact list width the owner chose; the workstation keeps it with the page's UI state. */
  contactsWidth?: number;
  onContactsWidth: (width: number) => void;
  /** The session's workspace: its first AIHub is read until the owner picks one; see useHub. */
  scope?: DataScope;
  /** The shell's workspace signal; see useScope. */
  workspaceRevision?: number;
  /** How a session of this host is called; undefined for one archived or deleted. */
  sessionName: (id: string) => string | undefined;
  /** Opens a session of this host. */
  onOpenSession: (id: string) => void;
  /** 「选会话处理」: a session is picked for a round nobody took. */
  onTakeRound: (taken: TakenRound, anchor: HTMLElement) => void;
};

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

async function readListing(params: Params, signal: AbortSignal): Promise<Listing> {
  // The workstation omits projects when the Cell's projects cannot be read at all.
  const { contacts, conversations, projects = [], projectsUnavailable, unavailable, outdated, imagesUnavailable, owner } = await request(at(endpoint, params), signal);
  return { contacts, conversations, projects, projectsUnavailable, unavailable, outdated, imagesUnavailable, ...(nonempty(owner) ? { owner } : {}) } as Listing;
}

/** Reading a conversation has no side effects; `newestSeq` is the newest sequence it returned. */
async function readThread(params: Params, id: string, signal: AbortSignal): Promise<Thread> {
  const { messages, unread, newestSeq } = await request(at(`${endpoint}/${encodeURIComponent(id)}`, params), signal);
  return { messages, unread, newestSeq } as Thread;
}

/** Marks a conversation the owner opened as read up to the sequence it showed; returns the server's remaining unread count. */
async function markRead(params: Params, id: string, seq: number, signal: AbortSignal): Promise<number> {
  const { unread } = await hostJson(at(`${endpoint}/${encodeURIComponent(id)}/read`, params),
    { method: 'POST', body: { seq }, signal, timeoutMs: 30_000 });
  if (!isCount(unread)) throw new Error('主机未能标记会话已读。');
  return unread;
}

/** Sends to a contact (`to`) or into a group (`conversation`); images may go without a word. */
async function postMessage(params: Params, target: { to: string } | { conversation: string }, words: string, pictures: readonly PreparedImage[],
  extra: { reply_to?: string; draft?: string }, signal: AbortSignal) {
  const text = words.trim() ? words : '';
  const images = pictures.map(({ mimeType, data }) => ({ mime: mimeType, data }));
  const { message, conversationId } = await request(at(endpoint, params), signal,
    { method: 'POST', body: { ...target, text, ...(images.length > 0 && { images }), ...extra }, requestId: randomUuid(),
      ...(images.length > 0 && { timeoutMs: 90_000 }) }) as { message: Message; conversationId: string };
  if (!message.mine || message.text !== (text || imagesOnlyText) || !nonempty(conversationId)) {
    throw new CommandOutcomeUnknown('主机返回的发送回执不完整。');
  }
  return { message, conversationId };
}

const contactKey = (id: string) => `contact:${id}`;
const threadKey = (id: string) => `thread:${id}`;
const withEntry = <T,>(entries: Map<string, T>, key: string, value: T) => new Map(entries).set(key, value);
const mergeMessages = (history: Message[], sent: Message[]) => [...new Map([...history, ...sent].map(message => [message.id, message])).values()];
const newer = (a: Preview | undefined, b: Preview | undefined) => !a || (b && Date.parse(b.createdAt) > Date.parse(a.createdAt)) ? b : a;
/** What a contact's row shows of a message: its start, as the row is cut at its end. */
const summary = (text: string) => plainLines(text.slice(0, 200)).join(' ') || text;
/** The start of a message being answered, on one line. */
const excerpt = (text: string) => Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 80).join('');
const goneText = (name: string) => `群「${name}」已被删除或你已不在群内，已从列表移除。`;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Work item references in a message body: a `wi_…` ID, or a slug of a project this Cell maps (`slugs`, as a pattern). */
function workItemPattern(slugs: string) {
  return new RegExp(`(?<![\\w#/-])(?:wi_[A-Za-z0-9]{1,64}${slugs ? `|(?:${slugs})#\\d+` : ''})(?![\\w-])`, 'g');
}


/**
 * 建群: a name and at least one member picked from the contacts. ×, Esc and 取消 close it at any time; a
 * create under way goes on, and a toast says how it ended (`closed` in onCreated; onUnknown when it may have made the group).
 */
function CreateGroup({ params, contacts, onClose, onCreated, onUnknown }: {
  params: Params; contacts: Contact[]; onClose: (unknown: boolean) => void; onCreated: (conversation: Conversation, closed: boolean) => void;
  onUnknown: () => void;
}) {
  const closed = useClosed();
  const [name, setName] = useState('');
  const [members, setMembers] = useState<string[]>([]);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; unknown?: true }>({});
  const title = name.trim();
  const valid = title !== '' && utf8.encode(title).byteLength <= groupNameLimitBytes && !/[\u0000-\u001f\u007f]/.test(title) &&
    members.length > 0 && members.length <= groupMemberLimit;
  const locked = Boolean(state.sending || state.unknown);
  const close = () => onClose(Boolean(state.unknown));
  const unknown = () => {
    toast(`无法确认是否已建群「${title}」，请刷新核对，勿重复建群。`, { tone: 'error' });
    onUnknown();
  };

  async function create() {
    setState({ sending: true });
    try {
      const { conversation } = await request(at(groupsEndpoint, params), new AbortController().signal,
        { method: 'POST', body: { name: title, members } }) as { conversation: Conversation };
      if (conversation.kind !== 'group') {
        if (closed.current) unknown();
        else setState({ error: '无法确认是否已建群，请关闭后刷新核对，勿重复建群。', unknown: true });
        return;
      }
      if (closed.current) toast(`已建群「${conversation.name}」`);
      onCreated(conversation, closed.current);
    } catch (error) {
      if (!closed.current) {
        setState(outcomeUnknown(error)
          ? { error: '无法确认是否已建群，请关闭后刷新核对，勿重复建群。', detail: errorText(error), unknown: true }
          : { error: errorText(error) });
      } else if (outcomeUnknown(error)) unknown();
      else toast(`建群「${title}」出错：${errorText(error)}`, { tone: 'error' });
    }
  }

  return <Dialog title="建群" className="team-messages-dialog" onClose={close} onSubmit={() => { if (valid && !locked) void create(); }}
    footer={<>
      <Button onClick={close}>{state.unknown ? '关闭并刷新' : '取消'}</Button>
      <Button kind="primary" type="submit" disabled={!valid || locked}>{state.sending ? '正在建群…' : '建群'}</Button>
    </>}>
    <Field label="群名"><input aria-label="群名" required value={name} readOnly={locked} maxLength={groupNameLimitBytes}
      placeholder="例如 首期评审组" onChange={event => setName(event.target.value)} /></Field>
    <ContactChoice contacts={contacts} chosen={members} onChange={setMembers} disabled={locked} legend={`成员（${members.length} 人）`} empty="暂无联系人" />
    {state.error && <ErrorDetail className="desktop-form-error" detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}

/**
 * The AIHub 团队 reads: every workspace's AIHubs, each once. Until the owner picks one it is the first of the session's
 * workspace, then of the one last picked in a data view (as useScope chooses a workspace), then the first there is.
 */
function useHub(session: DataScope | undefined, enabled: boolean, revision?: number): Scope {
  const range = useScope(undefined, 'cell', enabled, revision);
  const [{ dataWorkspace }, clientStore] = useClientState();
  const [stateKnown, setStateKnown] = useState(false);
  const [picked, setPicked] = useState<string>();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void clientStore.load().finally(() => { if (current) setStateKnown(true); });
    return () => { current = false; };
  }, [enabled, clientStore]);
  const at = (path?: string) => range.workspaces.find(row => row.path === path);
  const home = (at(session?.workspace) ?? at(dataWorkspace))?.bindings.find(binding => binding.projects.length)?.profile;
  const option = range.options.find(row => row.key === picked) ?? range.options.find(row => row.profile === home) ?? range.option;
  const profile = option?.profile;
  // Renewed with every index read, as useScope's own.
  const params = useMemo(() => ({ ...profile && { profile } }), [range.params, profile]); // eslint-disable-line react-hooks/exhaustive-deps
  const waits = range.status.kind === 'ready' && !home && !stateKnown;
  return { ...range, ...waits && { status: { kind: 'loading' } }, option, params: params as Scope['params'], selectOption: setPicked };
}

/**
 * The messages panel: 团队 (one AIHub's conversations, contacts, projects and groups) and Agent (what the owner's agents
 * dealt with, on this host and at every AIHub). The head is one row: the tabs with their unread counts, 团队's AIHub, 刷新
 * and ×. Both tabs stay mounted, so each keeps its draft, what it has open and its unread count while the other shows; the
 * team inbox remounts per AIHub.
 */
export function TeamMessages({ scope, workspaceRevision, onOpenSession, onTakeRound, ...props }: Props) {
  const { open, blocked, icon: Icon, onClose, onUnread, contactsWidth } = props;
  const range = useHub(scope, !blocked, workspaceRevision);
  const { status } = range;
  const ready = !blocked && status.kind === 'ready';
  const [refreshSlot, setRefreshSlot] = useState<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<'team' | 'agent'>('team');
  const [teamUnread, setTeamUnread] = useState(0);
  const drafts = useMessageDrafts(!blocked && props.onAsk !== undefined);
  const agents = useAgentRounds(!blocked, open && tab === 'agent', props.sessionName, drafts.drafts[0]?.changedAt);
  useEffect(() => { if (!ready) setTeamUnread(0); }, [ready]);
  const unread = blocked ? 0 : teamUnread + agents.unread;
  useEffect(() => { onUnread(unread); }, [onUnread, unread]);

  const panel = useRef<HTMLElement>(null);
  const [room, setRoom] = useState(388);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setRoom(entry.contentRect.width);
    });
    observer.observe(panel.current!);
    return () => observer.disconnect();
  }, []);
  // A phone's width, as the styles have it; the panel changes its own with it, which renders this again.
  const phone = window.innerWidth <= 700;
  const min = Math.min(phone ? 88 : 106, Math.floor(room * .4));
  const max = Math.max(min, Math.min(360, Math.max(Math.floor(room * .4), room - 180)));
  const clampWidth = (width: number) => Math.max(min, Math.min(max, Math.round(width)));
  // Default share as the design (team-messages-preview.js teamMessagesContactsSizing: 36%, 106–210px); a phone's chat needs the room.
  const list = { min, max, width: clampWidth(contactsWidth ?? (phone ? 104 : Math.min(210, Math.max(106, room * .36)))) };

  // A round's row says more than a contact's: it opens wider.
  const agentWidth = Math.max(list.width, clampWidth(Math.min(250, room * .45)));

  const tabs: { key: typeof tab; label: string; count: number }[] = [{ key: 'team', label: '团队', count: blocked ? 0 : teamUnread },
    { key: 'agent', label: 'Agent', count: blocked ? 0 : agents.unread }];
  return <aside ref={panel} className="shell-sidepanel team-messages" aria-label="团队消息" hidden={!open}>
    <header>
      <div className="pf-inline-segments team-messages-tabs" data-raised role="tablist" aria-label="消息类型">
        {tabs.map(({ key, label, count }) => <button key={key} type="button" role="tab" aria-selected={tab === key}
          aria-description={unreadText(count)} onClick={() => setTab(key)}>{label}{count > 0 && <Unread count={count} />}</button>)}
      </div>
      {ready && tab === 'team' && <ScopePicker scope={range} className="team-messages-scope" />}
      <div ref={setRefreshSlot} className="team-messages-refresh">
        {blocked ? null : tab === 'agent' ? <RefreshButton icon={Icon} label="刷新 Agent" disabled={agents.loading} onRefresh={agents.reload} />
          : !ready && <RefreshButton icon={Icon} label="刷新团队消息" disabled={status.kind === 'loading'} onRefresh={range.retry} />}
      </div>
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭团队消息栏"
        title="关闭团队消息栏" onClick={onClose}><Icon name="close" /></button>
    </header>
    {blocked ? <p className="team-messages-note" role="status">{blocked}</p> : <>
      <div className="team-messages-body" hidden={tab !== 'team'}>
        {/* One inbox per AIHub: a refreshed scope keeps drafts and the open conversation. */}
        {status.kind === 'ready' ? <TeamInbox key={range.option?.profile} params={range.params} refreshSlot={refreshSlot} {...props} list={list} drafts={drafts} onOpenSession={onOpenSession}
          open={open && tab === 'team'} onUnread={setTeamUnread} onContactsWidth={width => props.onContactsWidth(clampWidth(width))} />
          : status.kind === 'loading' ? <p className="team-messages-note" role="status">正在读取工作空间…</p>
            : status.kind === 'error' ? <div className="team-messages-note"><ErrorDetail detail={status.detail}>{status.message}</ErrorDetail>
              <button type="button" className="shell-button team-messages-link" onClick={range.retry}>重试</button></div>
              : <p className="team-messages-note" role="status">{status.message}</p>}
      </div>
      <div className="team-messages-body" hidden={tab !== 'agent'}>
        <AgentRounds open={open && tab === 'agent'} rounds={agents} listWidth={agentWidth} onOpenWorkItem={props.onOpenWorkItem}
          onOpenSession={onOpenSession} onTake={onTakeRound} />
      </div>
    </>}
  </aside>;
}

function TeamInbox({ params, refreshSlot, open, icon, onUnread, onAsk, onOpenSession, onOpenWorkItem, list: { width, min, max }, onContactsWidth,
  drafts: { drafts: replies, error: repliesError, aside, put, leave } }: Omit<Props, 'scope' | 'blocked' | 'workspaceRevision' | 'contactsWidth' | 'onTakeRound'> &
  { params: Params; refreshSlot: HTMLElement | null; list: ListWidth; drafts: MessageDrafts }) {
  const [listing, setListing] = useState<Listing>();
  // A contact keeps its draft/attempt key when the workstation first assigns it a conversation ID.
  const [bindings, setBindings] = useState(() => new Map<string, string>());
  const [selected, setSelected] = useState<string>();
  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  // What a session wrote into a message box, as it was put there: its draft's ID says so when the text goes out.
  const [filled, setFilled] = useState(() => new Map<string, { id: string; text: string }>());
  const boxes = useRef(drafts);
  boxes.current = drafts;
  /** Each text a box held while it was a session's: an undo that brings one back brings its mark back. */
  const held = useRef(new Map<string, { fill: { id: string; text: string }; texts: Set<string> }>());
  const chatImages = useChatImages(listing?.imagesUnavailable);
  const picker = useRef<HTMLButtonElement>(null);
  useUnsentDraft('团队消息', [...drafts].some(([key, text]) => text.trim() && filled.get(key)?.text !== text) || [...chatImages.pending.values()].some(held => held.length));
  const [attempts, setAttempts] = useState(() => new Map<string, Attempt>());
  const [histories, setHistories] = useState(() => new Map<string, Message[]>());
  const [confirmed, setConfirmed] = useState(() => new Map<string, Message[]>());
  const [refresh, setRefresh] = useState<{ verify?: Attempt; key?: string }>({});
  const [indexResult, setIndexResult] = useState<{ token: typeof refresh; error?: string }>();
  const [detailResult, setDetailResult] = useState<{ id: string; token: typeof refresh; error?: string }>();
  const [collapsed, setCollapsed] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [removal, setRemoval] = useState<{ id: string; phase: 'confirm' | 'sending' | 'failed'; error?: string; detail?: string }>();
  const [replying, setReplying] = useState<Message>();
  /** The messages picked for 「@AI」, while the owner picks. */
  const [picked, setPicked] = useState<ReadonlySet<string>>();
  const [membersShown, setMembersShown] = useState(false);
  // Whether the removal's confirmation is still on screen: closing it never waits for the delete.
  const removalShown = useRef(removal);
  removalShown.current = removal;
  const closed = useClosed();
  const stream = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  /** Set by whoever leaves the picking for the message box. */
  const toBox = useRef(false);
  const composer = useCallback((node: HTMLTextAreaElement | null) => {
    box.current = node;
    return continueMarkdownLists(node);
  }, []);
  const backButton = useRef<HTMLButtonElement>(null);
  const focusAfterSelection = useRef<{ row?: string }>(undefined);
  const contactButtons = useRef(new Map<string, HTMLButtonElement>());
  const contactListId = useId();
  const sendRequest = useRef<AbortController>(undefined);
  const refreshing = indexResult?.token !== refresh;
  // No answer is the connection bar's to say: the reads stay under way and go again once the connection is back.
  const lost = useReadAgain(() => setRefresh(current => ({ ...current })));
  const available = listing && listing.unavailable === undefined && !indexResult?.error;
  const conversations = available ? listing.conversations : [];
  const contacts = available ? listing.contacts : [];
  const projects = available ? listing.projects : [];
  const contactNames = new Map(contacts.map(contact => [contact.id, contact.name]));
  const rows: Row[] = conversations.map(row => {
    const { id, unread, last, kind } = row;
    const peer = kind === 'direct' ? row.peer : undefined;
    const name = row.name || (peer && (contactNames.get(peer) || peer)) || id;
    return { key: bindings.get(id) ?? threadKey(id), id, kind, peer, name, unread, last, conversation: row };
  });
  const directPeers = new Set(rows.map(row => row.peer));
  for (const contact of contacts) {
    if (!directPeers.has(contact.id)) {
      rows.push({ key: contactKey(contact.id), kind: 'direct', peer: contact.id, name: contact.name || contact.id, unread: 0 });
    }
  }
  const active = rows.find(row => row.key === selected);
  const key = active?.key;
  const id = active?.id;
  const attempt = key === undefined ? undefined : attempts.get(key);
  const draft = key === undefined ? '' : drafts.get(key) ?? '';
  const images = chatImages.of(key), readingImages = chatImages.reading(key);
  const unread = rows.reduce((count, row) => count + row.unread, 0);
  const history = id === undefined ? undefined : histories.get(id);
  const sent = id === undefined ? undefined : confirmed.get(id);
  const messages = mergeMessages(history ?? [], sent ?? []);
  const detail = id !== undefined && detailResult?.id === id && detailResult.token === refresh ? detailResult : undefined;
  const sending = Array.from(attempts.values()).some(value => value.phase === 'sending');
  const oversized = utf8.encode(draft).byteLength > textLimitBytes;
  const canSend = Boolean(active && (active.kind === 'group' ? id : active.peer) && !refreshing && (!id || (detail && !detail.error))
    && !sending && attempt?.phase !== 'unknown' && !oversized && !readingImages && (draft.trim() || images.length));
  const owner = listing?.owner;
  const ask = id === undefined ? undefined : replies.find(row => waits(row) && row.conversation === id && row.profile === params.profile);
  const fill = key === undefined ? undefined : filled.get(key);
  const removable = active?.kind === 'group' && owner !== undefined && active.conversation?.createdBy === owner;

  useEffect(() => {
    const controller = new AbortController();
    void readListing(params, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setListing(next);
      setIndexResult({ token: refresh });
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) lost();
      else setIndexResult({ token: refresh, error: errorText(error) });
    });
    return () => controller.abort();
  }, [params, refresh]);

  // As the AIHub page does: every 15 s while the page is visible (and at once when it shows again) the list and the
  // open conversation are read again in place; a failed list read keeps what is shown, the next one tries again.
  const [poll, setPoll] = useState(0);
  usePoll(() => { if (!sendRequest.current) setPoll(value => value + 1); }, 15_000, [], false);
  useEffect(() => {
    if (!poll) return;
    const controller = new AbortController();
    void readListing(params, controller.signal).then(next => { if (!controller.signal.aborted) setListing(next); }, () => undefined);
    return () => controller.abort();
  }, [poll]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reconcile a newly indexed direct conversation with a draft for a contact with no conversation yet.
  useLayoutEffect(() => {
    if (!listing || listing.unavailable !== undefined) return;
    setBindings(current => {
      const next = new Map(current);
      const used = new Set(current.values());
      for (const key of new Set([...drafts.keys(), ...chatImages.pending.keys()])) {
        if (!key.startsWith('contact:') || used.has(key)) continue;
        const matches = listing.conversations.filter(row => row.peer !== undefined && contactKey(row.peer) === key);
        if (matches.length === 1 && !next.has(matches[0].id)) next.set(matches[0].id, key);
      }
      return next.size === current.size ? current : next;
    });
  }, [listing, drafts, chatImages.pending]);

  /** A group that is gone, or that the owner left, leaves the list at once; the next refresh agrees with the server. */
  function dropGroup(groupId: string, name: string, text = goneText(name)) {
    setListing(current => current && { ...current, conversations: current.conversations.filter(row => row.id !== groupId) });
    setSelected(current => current === (bindings.get(groupId) ?? threadKey(groupId)) ? undefined : current);
    setRemoval(current => current?.id === groupId ? undefined : current);
    setNotice(text);
  }

  useEffect(() => {
    if (!open || refreshing || !available || key === undefined) return;
    const controller = new AbortController();
    const rowKey = key;
    function finishVerification() {
      if (refresh.key !== rowKey) return;
      setAttempts(current => {
        const previous = current.get(rowKey);
        if (previous !== refresh.verify || previous?.phase !== 'unknown') return current;
        return withEntry(current, rowKey, { phase: 'reviewed', error: previous.error });
      });
    }
    if (id === undefined) {
      finishVerification();
      return;
    }
    const setUnread = (unread: number) => setListing(current => current && {
      ...current, conversations: current.conversations.map(row => row.id === id ? { ...row, unread } : row),
    });
    const group = active?.kind === 'group' ? active.name : undefined;
    void readThread(params, id, controller.signal).then(({ messages, unread, newestSeq }) => {
      if (controller.signal.aborted) return;
      setHistories(current => withEntry(current, id, messages));
      setUnread(unread);
      // The conversation is on screen: acknowledge what it shows. A failed acknowledgement keeps the server's count.
      if (unread > 0 && newestSeq !== undefined) {
        void markRead(params, id, newestSeq, controller.signal).then(remaining => {
          if (!controller.signal.aborted) setUnread(remaining);
        }, () => undefined);
      }
      setConfirmed(current => {
        const pending = current.get(id);
        if (!pending) return current;
        const ids = new Set(messages.map(message => message.id));
        return withEntry(current, id, pending.filter(message => !ids.has(message.id)));
      });
      setDetailResult({ id, token: refresh });
      finishVerification();
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (group !== undefined && error instanceof HostError && (error.status === 404 || error.status === 403)) dropGroup(id, group);
      else if (connectionLost(error)) lost();
      else setDetailResult({ id, token: refresh, error: errorText(error) });
    });
    return () => controller.abort();
  }, [open, refreshing, available, key, id, refresh, params, poll]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => sendRequest.current?.abort(), []);
  useEffect(() => { onUnread(unread); }, [onUnread, unread]);
  // Whoever picks messages reads up in the chat.
  useStreamEnd(stream, open && id !== undefined ? messages.at(-1)?.id : undefined, picked !== undefined);
  const slugs = projects.map(project => escapeRegExp(project.name)).join('|');
  const named = useMemo(() => workItemPattern(slugs), [slugs]);
  const refs = useWorkRefs(onOpenWorkItem, named);
  useLayoutEffect(() => {
    const target = focusAfterSelection.current;
    if (!target || !open) return;
    focusAfterSelection.current = undefined;
    if (target.row === undefined) backButton.current?.focus({ preventScroll: true });
    else contactButtons.current.get(target.row)?.focus({ preventScroll: true });
  }, [selected, open]);

  function putIn(key: string, { id, text = '' }: MessageDraft) {
    setDrafts(current => withEntry(current, key, text));
    setFilled(current => withEntry(current, key, { id, text }));
    held.current.set(key, { fill: { id, text }, texts: new Set([text]) });
  }
  function forget(key: string) {
    setFilled(current => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }
  // What a session wrote goes into an empty box, or in place of what one wrote before that nobody changed; never into a
  // message on its way. Unchanged it leaves the box once its draft was sent or put away, wherever that was; a message whose
  // receipt was lost stays to be compared.
  useLayoutEffect(() => {
    if (key === undefined || attempt?.phase === 'sending' || attempt?.phase === 'unknown') return;
    if (fill && draft === fill.text && attempt?.phase !== 'reviewed' && replies.some(row => row.id === fill.id && !waits(row))) {
      setDrafts(current => withEntry(current, key, ''));
      forget(key);
    } else if (ask?.state === 'written' && (fill && draft === fill.text ? fill.id !== ask.id || fill.text !== ask.text : !draft.trim() && !aside.has(ask.id))) putIn(key, ask);
  }, [key, ask, draft, fill, attempt?.phase, aside, replies]);

  function write(key: string, value: string, { data, inputType }: InputEvent) {
    setDrafts(current => withEntry(current, key, value));
    // Cleared, or all of it typed over: the words are the owner's own from here on.
    const before = held.current.get(key);
    if (fill && (!value.trim() || data === value)) {
      leave(fill.id);
      forget(key);
    } else if (fill) before?.texts.add(value);
    // Only an undo or a redo: words of the owner's own may be alike.
    else if (/^history(Un|Re)do$/.test(inputType) && before?.texts.has(value)) setFilled(current => withEntry(current, key, before.fill));
  }
  async function endAsk({ id }: MessageDraft) {
    const ended = await endDraft(id);
    leave(id);
    put(ended);
    box.current?.focus({ preventScroll: true });
  }

  function reload() {
    if (sendRequest.current || refreshing) return;
    setDetailResult(undefined);
    setRefresh({ key, verify: attempt?.phase === 'unknown' ? attempt : undefined });
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend || !active || sendRequest.current) return;
    const controller = new AbortController();
    sendRequest.current = controller;
    const { key, peer, name, id, kind } = active;
    setAttempts(current => withEntry(current, key, { phase: 'sending' }));
    try {
      const result = await postMessage(params, kind === 'group' && id ? { conversation: id } : { to: peer! }, draft, images,
        { ...(replying && { reply_to: replying.id }), ...(fill && { draft: fill.id }) }, controller.signal);
      if (controller.signal.aborted) return;
      const deliveredTo = listing?.conversations.find(row => row.id === result.conversationId);
      if (kind === 'group' ? result.conversationId !== id : deliveredTo && deliveredTo.peer !== peer) {
        throw new CommandOutcomeUnknown('发送回执的会话与收件人不匹配。');
      }
      setConfirmed(current => withEntry(current, result.conversationId,
        mergeMessages(current.get(result.conversationId) ?? [], [result.message])));
      if (id === undefined) setBindings(current => withEntry(current, result.conversationId, key));
      setListing(current => current && peer && !current.conversations.some(row => row.id === result.conversationId) ? {
        ...current, conversations: [...current.conversations, { id: result.conversationId, kind: 'direct', peer, name, unread: 0 }],
      } : current);
      setDrafts(current => current.get(key) === draft ? withEntry(current, key, '') : current);
      if (images.length) chatImages.drop(key, images);
      if (fill) {
        leave(fill.id);
        // What the owner typed on meanwhile began as the session's too.
        if (boxes.current.get(key) === draft) forget(key);
        if (ask?.id === fill.id) put({ ...ask, state: 'sent' });
      }
      setReplying(undefined);
      setAttempts(current => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (kind === 'group' && id && error instanceof HostError && (error.status === 404 || error.status === 403)) {
        setAttempts(current => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
        dropGroup(id, name);
        return;
      }
      setAttempts(current => withEntry(current, key, {
        phase: outcomeUnknown(error) ? 'unknown' : 'rejected', error: errorText(error),
      }));
    } finally {
      if (sendRequest.current === controller) sendRequest.current = undefined;
    }
  }

  async function removeGroup(row: Row) {
    if (!row.id) return;
    const groupId = row.id;
    setRemoval({ id: groupId, phase: 'sending' });
    try {
      const { deleted } = await request(groupAt(groupId, params), new AbortController().signal, { method: 'DELETE' });
      if (deleted !== true) throw new CommandOutcomeUnknown('主机返回的删群回执不完整。');
      if (closed.current || removalShown.current?.id !== groupId) toast(`已删除群「${row.name}」。`);
      dropGroup(groupId, row.name, `已删除群「${row.name}」。`);
    } catch (error) {
      if (error instanceof HostError && error.status === 404) {
        dropGroup(groupId, row.name, `群「${row.name}」已被删除，已从列表移除。`);
        return;
      }
      const failure = outcomeUnknown(error)
        ? { error: '无法确认是否已删群，请刷新核对。', detail: errorText(error) } : { error: errorText(error) };
      if (!closed.current && removalShown.current?.id === groupId) setRemoval({ id: groupId, phase: 'failed', ...failure });
      else toast(`删除群「${row.name}」出错：${failure.error}`, { tone: 'error' });
    }
  }

  function senderName(message: Message, row: Row) {
    if (message.mine) return '你';
    if (row.kind === 'direct') return row.name;
    // The workstation resolves the name; a member who left falls back to the contacts, then to the ID.
    const sender = message.sender;
    return message.senderName || (sender ? row.conversation?.memberNames?.[sender] || contactNames.get(sender) || sender : '对方');
  }

  /** What a message answers: who wrote it and how it starts; one that is not among the messages shown is only said to be earlier. */
  function answered({ replyTo }: Message, row: Row) {
    if (replyTo === undefined) return null;
    const source = messages.find(message => message.id === replyTo);
    return <p className="team-messages-quoted">{source ? `${senderName(source, row)}：${excerpt(source.text)}` : '引用了更早的一条消息'}</p>;
  }

  /** 「@AI」: hands messages of the open chat, in its order, to a session the shell lets the owner pick. */
  function askAI(anchor: HTMLElement, ids: ReadonlySet<string>, row: Row) {
    onAsk!({
      anchor,
      asked: { profile: params.profile!, conversation: row.id!, group: row.kind === 'group', name: row.name,
        messages: messages.filter(message => ids.has(message.id)).map(message => {
          const images = message.images?.flatMap(image => image.deleted ? [] : [image.id]);
          return { id: message.id, from: message.mine ? '我' : senderName(message, row), text: message.text, ...(images?.length && { images }) };
        }) },
      ...(!picked && { onMore: () => setPicked(ids) }),
      onStarted(draft) {
        put(draft);
        if (picked) endPicking();
      },
    });
  }
  function endPicking() {
    toBox.current = true;
    setPicked(undefined);
  }
  // Whoever goes by the keyboard goes on where the picking starts and where it ends; a finger's keyboard stays down.
  const picking = picked !== undefined;
  useLayoutEffect(() => {
    if (picking) stream.current?.querySelector<HTMLElement>('[data-picked] input')?.focus({ preventScroll: true });
    else if (toBox.current && !matchMedia('(pointer: coarse)').matches) box.current?.focus({ preventScroll: true });
    toBox.current = false;
  }, [picking]);
  function pick(id: string, on: boolean) {
    setPicked(current => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function imageDeleted(message: Message, image: string) {
    const marked = (row: Message) => row.id !== message.id ? row
      : { ...row, images: row.images?.map(kept => kept.id === image ? { ...kept, deleted: true as const } : kept) };
    const mark = (current: Map<string, Message[]>) => new Map([...current].map(([id, rows]) => [id, rows.map(marked)]));
    setHistories(mark);
    setConfirmed(mark);
    // A read that began before the delete would bring the image back.
    setPoll(value => value + 1);
  }

  /** Leaves the open chat; its unsent words stay. */
  function leaveThread() {
    setRemoval(undefined);
    setReplying(undefined);
    setPicked(undefined);
    setMembersShown(false);
  }

  function select(row: Row) {
    if (row.key === key) return;
    focusAfterSelection.current = {};
    setDetailResult(undefined);
    setNotice(undefined);
    leaveThread();
    setSelected(row.key);
  }

  function renderRows(group: Row[]) {
    return group.map(row => {
      const history = row.id === undefined ? [] : histories.get(row.id) ?? [];
      const pending = row.id === undefined ? [] : confirmed.get(row.id) ?? [];
      const last = pending.at(-1) ?? newer(history.at(-1), row.last);
      return <ListRow key={row.key} name={row.name} at={last?.createdAt} unread={row.unread} pressed={row.key === key} onSelect={() => select(row)}
        sub={last ? `${last.mine ? '你：' : ''}${summary(last.text)}`
          : row.kind === 'group' ? `${row.conversation?.members?.length ?? 0} 人` : row.id ? '查看会话' : '尚未开始会话'}
        ref={element => {
          if (element) contactButtons.current.set(row.key, element);
          else contactButtons.current.delete(row.key);
        }} />;
    });
  }

  function renderProjects() {
    if (!projects.length && !listing?.projectsUnavailable) return null;
    return <section className="team-messages-list" aria-label="项目">
      <h3>项目</h3>
      {projects.map(project => {
        const members = project.members.flatMap(member => direct.filter(row => row.peer === member));
        return <details key={project.name} className="team-messages-project">
          <summary><span className="team-messages-project-name" title={project.name}>{project.name}</span>
            <span>{members.length} 人</span></summary>
          {members.length ? members.map(row => <ListRow key={row.key} name={row.name} pressed={row.key === key} onSelect={() => select(row)} />)
            : <p className="team-messages-note">暂无联系人</p>}
        </details>;
      })}
      {listing?.projectsUnavailable && <p className="team-messages-note" role="status">{listing.projectsUnavailable}</p>}
    </section>;
  }

  const direct = rows.filter(row => row.kind === 'direct');
  const groups = rows.filter(row => row.kind === 'group');
  const removing = removal && removal.id === id ? removal : undefined;
  return <>
    {open && refreshSlot && createPortal(<RefreshButton icon={icon} label="刷新团队消息" disabled={refreshing || sending} onRefresh={reload} />, refreshSlot)}
    {creating && listing && <CreateGroup params={params} contacts={contacts} onClose={unknown => {
      setCreating(false);
      if (unknown) reload();
    }} onUnknown={reload} onCreated={(conversation, background) => {
      setListing(current => current && !current.conversations.some(row => row.id === conversation.id)
        ? { ...current, conversations: [...current.conversations, conversation] } : current);
      // Made after its dialog closed: listed, while the panel stays on what the owner opened since.
      if (background) return;
      setCreating(false);
      setNotice(undefined);
      focusAfterSelection.current = {};
      setSelected(threadKey(conversation.id));
    }} />}
    {indexResult?.error ? <p className="team-messages-note" role="alert">{indexResult.error}</p>
      : !listing ? <p className="team-messages-note" role="status">正在读取团队消息…</p>
      : listing.unavailable !== undefined ? <p className="team-messages-note" role="status">
        {listing.unavailable || '无法读取团队消息。'}</p>
      : <div className="team-messages-columns" data-collapsed={collapsed}
        style={{ '--team-contacts-width': `${width}px` } as CSSProperties}>
        <section className="team-messages-conversation" aria-label="消息对话" data-keyboard-slide={active ? '' : undefined}>
          {active ? <>
            <div className="team-messages-thread-head">
              <button ref={backButton} className="shell-button team-messages-link" type="button" onClick={() => {
                focusAfterSelection.current = { row: active.key };
                setCollapsed(false);
                setSelected(undefined);
                leaveThread();
              }}>← 消息列表</button>
              <h3 title={active.name}>{active.name}</h3>
              {active.kind === 'group' && <small>{active.conversation?.members?.length ?? 0} 人</small>}
              {active.kind === 'group' && <span className="team-messages-thread-actions">
                {removable && !removing && <button type="button" className="shell-button team-messages-link team-messages-danger"
                  onClick={() => setRemoval({ id: active.id!, phase: 'confirm' })}>删群</button>}
                <Button size="small" onClick={() => setMembersShown(true)}>成员</Button>
              </span>}
            </div>
            {membersShown && active.conversation && <GroupMembers params={params} group={active.conversation} owner={owner} contacts={contacts} bounded={!listing.outdated}
              onReload={reload} onClose={() => setMembersShown(false)} onGone={text => {
                setMembersShown(false);
                dropGroup(active.id!, active.name, text);
              }} onChanged={members => setListing(current => current && ({ ...current,
                conversations: current.conversations.map(row => row.id === active.id ? { ...row, ...members } : row) }))} />}
            {removing && <ConfirmDialog title={`删除群「${active.name}」？`} danger busy={removing.phase === 'sending'}
              message={<>
                <p>群内全部消息将一并删除，所有成员都看不到。</p>
                {removing.phase === 'failed' && <ErrorDetail className="desktop-form-error team-messages-removal-error" detail={removing.detail}>{removing.error}</ErrorDetail>}
              </>}
              confirmLabel={removing.phase === 'sending' ? '正在删群…' : removing.phase === 'failed' ? '重试删群' : '确认删群'}
              onConfirm={() => void removeGroup(active)} onCancel={() => setRemoval(undefined)} />}
            <div className="team-messages-slide" data-slide="list"><div ref={stream} className="team-messages-stream">
              {messages.length > 0 && <WorkRefs.Provider value={refs}><ol aria-label="会话消息">{messages.map(message =>
                <li key={message.id} className="team-messages-bubble" data-mine={message.mine} data-picked={picked?.has(message.id) || undefined}>
                  <div className="team-messages-meta"><strong>{senderName(message, active)}</strong>
                    {message.aiDrafted && <span className="agent-mark">AI 生成</span>}
                    <time dateTime={message.createdAt} title={message.createdAt}>{timeLabel(message.createdAt)}</time></div>
                  {answered(message, active)}
                  {!(message.images?.length && message.text === imagesOnlyText) && <FoldedMarkdown text={message.text} asWritten />}
                  {message.images && <MessageImages message={message} params={params}
                    onDeleted={message.mine && !picked ? image => imageDeleted(message, image) : undefined} />}
                  <div className="team-messages-actions">{message.aboutWi && (onOpenWorkItem
                    ? <WorkItemLink id={message.aboutWi} open={onOpenWorkItem} />
                    : <span className="team-messages-ref">{message.aboutWi}</span>)}
                    {picked ? <label className="team-messages-pick"><input type="checkbox" checked={picked.has(message.id)}
                      onChange={event => pick(message.id, event.target.checked)} />选这条</label> : <>
                      <button className="shell-button team-messages-link team-messages-action" type="button" onClick={() => {
                        setReplying(message);
                        box.current?.focus({ preventScroll: true });
                      }}>引用</button>
                      {onAsk && <button className="shell-button team-messages-link team-messages-action" type="button" onClick={event => askAI(event.currentTarget, new Set([message.id]), active)}>@AI</button>}
                    </>}
                  </div>
                </li>)}</ol></WorkRefs.Provider>}
              {detail?.error ? <p className="team-messages-note" role="alert">{detail.error}</p>
                : id && !detail && !history ? <p className="team-messages-note" role="status">正在读取会话…</p>
                : !messages.length ? <p className="team-messages-note">暂无消息</p> : null}
            </div></div>
            {picked && <div className="team-messages-reply" data-slide="input"><div className="team-messages-strip">
              <span role="status">已选 {picked.size} 条</span>
              <span className="team-messages-strip-end">
                <button type="button" className="shell-button team-messages-link" onClick={endPicking}>取消</button>
                <button type="button" className="shell-button team-messages-link" disabled={!picked.size} onClick={event => askAI(event.currentTarget, picked, active)}><b>@AI</b></button>
              </span>
            </div></div>}
            <form className="team-messages-reply" data-slide="input" hidden={picked !== undefined} onSubmit={event => void send(event)}>
              {repliesError && <p className="team-messages-feedback" role="alert">读不到 AI 起草的进度：{repliesError}</p>}
              {ask && <DraftStrip key={ask.id} draft={ask} marked={!listing.outdated} place={fill?.id === ask.id && fill.text === ask.text ? 'box' : draft.trim() ? 'waiting' : 'left'}
                onOpen={() => onOpenSession(ask.session)} onEnd={() => endAsk(ask)} onUse={() => {
                  putIn(active.key, ask);
                  box.current?.focus({ preventScroll: true });
                }} />}
              {replying && <div className="team-messages-strip" data-one-line>
                <span role="status">引用 {senderName(replying, active)}：{excerpt(replying.text)}</span>
                <span className="team-messages-strip-end">
                  <button type="button" className="shell-button team-messages-link" onClick={() => setReplying(undefined)}>取消</button></span></div>}
              {attempt && attempt.phase !== 'sending' && <div className="team-messages-feedback">
                {attempt.phase === 'unknown'
                  ? <ErrorDetail detail={attempt.error}>发送结果未知，草稿已保留，请刷新核对。</ErrorDetail>
                  : <p role={attempt.phase === 'reviewed' ? 'status' : 'alert'}>{attempt.phase === 'reviewed'
                    ? '已刷新，请核对消息记录，确认未送达再重发。' : attempt.error}</p>}
                {attempt.phase === 'unknown' && <button type="button" className="shell-button team-messages-link"
                  disabled={refreshing || sending} onClick={reload}>刷新核对</button>}
              </div>}
              <AttachmentList value={images.map(image => ({ name: image.name, size: image.size, image }))} label="待发送的图片"
                disabled={attempt?.phase === 'sending'} onRemove={index => {
                  // The last row's button goes with it; any other leaves its focus to the next row's.
                  if (index === images.length - 1) picker.current?.focus();
                  chatImages.drop(active.key, [images[index]!]);
                }} />
              <textarea ref={composer} rows={2} aria-label={`给 ${active.name} 的消息`} placeholder="写一条消息…" value={draft}
                aria-invalid={oversized || undefined}
                onChange={event => write(active.key, event.target.value, event.nativeEvent as InputEvent)} onPaste={event => {
                  const files = pastedFiles(event.clipboardData);
                  if (!files.length) return;
                  if (!event.clipboardData.getData('text/plain')) event.preventDefault();
                  void chatImages.add(active.key, files);
                }} />
              {oversized && <p className="team-messages-feedback" role="status">正文最多 {textLimitBytes / 1024} KB，草稿已保留。</p>}
              <div className="team-messages-send">
                <ImagePicker button={picker} unavailable={listing.imagesUnavailable} reading={readingImages} error={chatImages.error(active.key)}
                  onPick={files => void chatImages.add(active.key, files)} />
                <Button kind="primary" type="submit" disabled={!canSend}>{attempt?.phase === 'sending' ? '发送中…'
                  : attempt?.phase === 'reviewed' ? '确认重新发送' : '发送'}</Button>
              </div>
            </form>
          </> : <>
            {notice && <p className="team-messages-note" role="status">{notice}</p>}
            <p className="team-messages-placeholder">{rows.length ? '从右侧选择联系人或群聊' : '暂无联系人或会话'}</p>
          </>}
        </section>
        {!collapsed && <SidebarResize side="right" className="team-messages-divider" label="调整联系人列表宽度" width={width} min={min}
          max={max} onResize={onContactsWidth} />}
        <section className="team-messages-contacts" aria-label="联系人分组">
          <div className="team-messages-contacts-head"><h3>联系人</h3>
            <button type="button" className="shell-button team-messages-link" aria-expanded={!collapsed} aria-controls={contactListId}
              aria-label={collapsed ? '展开联系人' : '收起联系人'} title={collapsed ? '展开联系人' : '收起联系人'}
              onClick={() => setCollapsed(value => !value)}><span aria-hidden="true" /></button>
            {collapsed && unread > 0 && <><Unread count={unread} /><span className="shell-visually-hidden">{unread} 条未读</span></>}
          </div>
          <div className="team-messages-contact-list" id={contactListId} hidden={collapsed}>
            {direct.length > 0 && <section className="team-messages-list" aria-label="单聊"><h3>单聊</h3>{renderRows(direct)}</section>}
            {renderProjects()}
            <section className="team-messages-list" aria-label="群聊">
              <div className="team-messages-list-head"><h3>群聊</h3>
                <button type="button" className="shell-button team-messages-link"
                  onClick={() => { setNotice(undefined); setCreating(true); }}>建群</button></div>
              {renderRows(groups)}
              {!groups.length && <p className="team-messages-note">暂无群聊</p>}
            </section>
          </div>
        </section>
      </div>}
  </>;
}
