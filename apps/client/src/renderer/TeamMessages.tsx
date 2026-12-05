import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, CSSProperties, FormEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CommandOutcomeUnknown, errorText } from '../shared/contract.ts';
import { isCount, randomUuid, record } from '../shared/wire.ts';
import { ScopePicker, useScope } from './ScopePicker.tsx';
import type { DataScope } from './ScopePicker.tsx';
import { Button, ConfirmDialog, Dialog, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { fetchWithLogin } from './host-login.ts';
import './team-messages.css';

const endpoint = '/api/team-messages';
const groupsEndpoint = '/api/team-groups';
const textLimitBytes = 4096; // Workstation messaging API limit.
const groupNameLimitBytes = 128; // AIHub's group name limit.
const groupMemberLimit = 63; // AIHub's 64 members per group, the creator included.
const utf8 = new TextEncoder();

type Contact = { id: string; name: string };
type Preview = { text: string; createdAt: string; mine: boolean };
/** A direct conversation names its peer; a group its members, their names and its creator. */
type Conversation = Contact & {
  kind: 'direct' | 'group'; peer?: string; unread: number; last?: Preview;
  members?: string[]; memberNames?: Record<string, string>; createdBy?: string;
};
/** A group message names its author: `sender` is the user ID, `senderName` the name the workstation resolved for it. */
type Message = { id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; sender?: string; senderName?: string };
type Project = { name: string; members: string[] };
type Listing = {
  contacts: Contact[]; conversations: Conversation[]; projects: Project[]; projectsUnavailable?: string; unavailable?: string;
  /** The signed-in user's ID: only the group's creator may delete it. */
  owner?: string;
};
type Thread = { messages: Message[]; unread: number; newestSeq?: number };
type Row = { key: string; id?: string; kind: 'direct' | 'group'; peer?: string; name: string; unread: number; last?: Preview; conversation?: Conversation };
type Attempt = { phase: 'sending' } | { phase: 'rejected' | 'unknown' | 'reviewed'; error: string };
type Params = Readonly<Record<string, string>>;
export type TeamQuoteInsertion = { receipt: symbol; inserted: boolean };
type Props = {
  open: boolean;
  blocked?: string;
  icon: ComponentType<{ name: 'close' | 'refresh' }>;
  onClose: () => void;
  onUnread: (count: number) => void;
  quoteTarget?: string;
  insertion?: TeamQuoteInsertion;
  onQuote: (text: string) => symbol | undefined;
  /** Opens a work item by the reference a message carries: a `wi_…` ID or a `<project>#<seq>` slug. */
  onOpenWorkItem?: (id: string) => void;
  /** The contact list width the owner chose; the workstation keeps it with the page's UI state. */
  contactsWidth?: number;
  onContactsWidth: (width: number) => void;
  /** The workspace whose Cells the panel offers, by default the session's; see ScopePicker. */
  scope?: DataScope;
  /** The shell's workspace signal; see useScope. */
  workspaceRevision?: number;
};

/** A refusal the workstation answered with; `status` tells a deleted or forbidden group from other failures. */
class RequestFailure extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const optionalString = (value: unknown) => value === undefined || typeof value === 'string';
const isContact = (value: unknown): value is Contact => nonempty(record(value).id) && typeof record(value).name === 'string';
function isPreview(value: unknown): value is Preview {
  const { text, createdAt, mine } = record(value);
  return typeof text === 'string' && typeof createdAt === 'string' && typeof mine === 'boolean';
}
function isConversation(value: unknown): value is Conversation {
  const { kind, peer, unread, last, members, memberNames, createdBy } = record(value);
  if (!isContact(value) || !isCount(unread) || (last !== undefined && !isPreview(last))) return false;
  if (kind === 'direct') return nonempty(peer);
  return kind === 'group' && nonempty(value.name) && peer === undefined && Array.isArray(members) && members.every(nonempty)
    && (memberNames === undefined || Object.values(record(memberNames)).every(name => typeof name === 'string'))
    && optionalString(createdBy);
}
function isProject(value: unknown): value is Project {
  const { name, members } = record(value);
  return nonempty(name) && Array.isArray(members) && members.every(nonempty);
}
function isMessage(value: unknown): value is Message {
  const { id, text, createdAt, mine, aboutWi, sender, senderName } = record(value);
  return nonempty(id) && typeof text === 'string' && typeof createdAt === 'string' && typeof mine === 'boolean' && optionalString(aboutWi)
    && optionalString(sender) && optionalString(senderName);
}
const at = (path: string, params: Params) => `${path}?${new URLSearchParams(params)}`;

/**
 * A GET, or a write. A write the workstation marks `outcomeUnknown` (or that got no readable answer) may have taken
 * effect: CommandOutcomeUnknown. Any other refusal wrote nothing. A GET that got no readable answer says so in Chinese.
 */
async function request(url: string, signal: AbortSignal, write?: { method: 'POST' | 'DELETE'; body?: unknown; requestId?: string }) {
  let response: Response;
  let body: Record<string, unknown>;
  let answered = false;
  try {
    response = await fetchWithLogin(url, {
      method: write?.method ?? 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      signal, timeoutMs: 30_000,
      ...(write && {
        headers: { ...(write.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(write.requestId ? { 'idempotency-key': write.requestId } : {}) },
        ...(write.body !== undefined ? { body: JSON.stringify(write.body) } : {}),
      }),
    });
    answered = true;
    body = record(await response.json().catch(error => {
      if (response.ok) throw error;
      return undefined;
    }));
  } catch (cause) {
    if (write) throw new CommandOutcomeUnknown('没有收到可确认的回执。', { cause });
    if (signal.aborted) throw cause;
    throw new Error(answered ? '主机返回了无效的响应。' : '无法连接主机，请稍后重试。', { cause });
  }
  const error = nonempty(body.error) ? body.error : `团队消息请求失败（HTTP ${response.status}）。`;
  if (write && (body.outcomeUnknown === true || response.status === 408 || (response.status >= 500 && !nonempty(body.error)))) {
    throw new CommandOutcomeUnknown(error);
  }
  if (!response.ok) throw new RequestFailure(error, response.status);
  return body;
}

async function readListing(params: Params, signal: AbortSignal): Promise<Listing> {
  // The workstation omits projects when the Cell's projects cannot be read at all.
  const { contacts, conversations, projects = [], projectsUnavailable, unavailable, owner } = await request(at(endpoint, params), signal);
  if (!Array.isArray(contacts) || !contacts.every(isContact) || !Array.isArray(conversations)
      || !conversations.every(isConversation) || !Array.isArray(projects) || !projects.every(isProject)
      || (projectsUnavailable !== undefined && typeof projectsUnavailable !== 'string')
      || (unavailable !== undefined && typeof unavailable !== 'string')
      || (owner !== null && !optionalString(owner))) {
    throw new Error('主机返回了无效的团队消息列表。');
  }
  return { contacts, conversations, projects, projectsUnavailable, unavailable, ...(nonempty(owner) ? { owner } : {}) };
}

/** Reading a conversation has no side effects; `newestSeq` is the newest sequence it returned. */
async function readThread(params: Params, id: string, signal: AbortSignal): Promise<Thread> {
  const { messages, unread, newestSeq } = await request(at(`${endpoint}/${encodeURIComponent(id)}`, params), signal);
  if (!Array.isArray(messages) || !messages.every(isMessage) || !isCount(unread)
      || (newestSeq !== undefined && (!isCount(newestSeq) || !newestSeq))) throw new Error('主机返回了无效的消息正文。');
  return { messages, unread, newestSeq };
}

/** Marks a conversation the owner opened as read up to the sequence it showed; returns the server's remaining unread count. */
async function markRead(params: Params, id: string, seq: number, signal: AbortSignal): Promise<number> {
  const response = await fetchWithLogin(at(`${endpoint}/${encodeURIComponent(id)}/read`, params), {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    signal, timeoutMs: 30_000,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seq }),
  });
  const { unread } = record(await response.json().catch(() => undefined));
  if (!response.ok || !isCount(unread)) throw new Error('主机未能标记会话已读。');
  return unread;
}

/** Sends to a contact (`to`) or into a group (`conversation`). */
async function postMessage(params: Params, target: { to: string } | { conversation: string }, text: string, signal: AbortSignal) {
  let answer: Record<string, unknown>;
  try {
    answer = await request(at(endpoint, params), signal, { method: 'POST', body: { ...target, text }, requestId: randomUuid() });
  } catch (error) {
    if (error instanceof CommandOutcomeUnknown && error.message === '没有收到可确认的回执。') {
      throw new CommandOutcomeUnknown('没有收到可确认的发送回执。', { cause: error });
    }
    throw error;
  }
  const { message, conversationId } = answer;
  if (!isMessage(message) || !message.mine || message.text !== text || !nonempty(conversationId)) {
    throw new CommandOutcomeUnknown('主机返回的发送回执不完整。');
  }
  return { message, conversationId };
}

const contactKey = (id: string) => `contact:${id}`;
const threadKey = (id: string) => `thread:${id}`;
const withEntry = <T,>(entries: Map<string, T>, key: string, value: T) => new Map(entries).set(key, value);
const mergeMessages = (history: Message[], sent: Message[]) => [...new Map([...history, ...sent].map(message => [message.id, message])).values()];
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const dayFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
function timeLabel(value: string, short = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : (short ? dayFormat : dateFormat).format(date);
}
const newer = (a: Preview | undefined, b: Preview | undefined) => !a || (b && Date.parse(b.createdAt) > Date.parse(a.createdAt)) ? b : a;
const goneText = (name: string) => `群「${name}」已被删除或你已不在群内，已从列表移除。`;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Work item references in a message body: a `wi_…` ID, or a slug of a project this Cell maps. */
function workItemPattern(projects: Project[]) {
  const slugs = projects.map(project => escapeRegExp(project.name)).join('|');
  return new RegExp(`(?<![\\w#/-])(?:wi_[A-Za-z0-9]{1,64}${slugs ? `|(?:${slugs})#\\d+` : ''})(?![\\w-])`, 'g');
}

function Avatar({ name, tone }: { name: string; tone: number }) {
  return <span className="team-messages-avatar" data-tone={tone % 3} aria-hidden="true">{Array.from(name.trim())[0]}</span>;
}

function Unread({ count }: { count: number }) {
  return <span className="team-messages-unread" title={`${count} 条未读`} aria-hidden="true">{count > 99 ? '99+' : count}</span>;
}

function WorkItemLink({ id, open, inline = false }: { id: string; open: (id: string) => void; inline?: boolean }) {
  return <button type="button" className={inline ? 'team-messages-inline-ref' : 'shell-button team-messages-link team-messages-ref'}
    title={`打开工单 ${id}`} onClick={() => open(id)}>{id}</button>;
}

function ContactsDivider({ width, min, max, resize }: { width: number; min: number; max: number; resize: (width: number) => void }) {
  const drag = useRef<{ id: number; x: number; width: number }>(undefined);
  return <div className="team-messages-divider" role="separator" tabIndex={0} aria-label="调整联系人列表宽度"
    aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      drag.current = { id: event.pointerId, x: event.clientX, width };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus({ preventScroll: true });
      event.preventDefault();
    }} onPointerMove={event => {
      const start = drag.current;
      if (start?.id === event.pointerId) resize(start.width + start.x - event.clientX);
    }} onLostPointerCapture={event => {
      if (drag.current?.id === event.pointerId) drag.current = undefined;
    }} onKeyDown={event => {
      if (event.key === 'Home') resize(min);
      else if (event.key === 'End') resize(max);
      else if (event.key === 'ArrowLeft') resize(width + 16);
      else if (event.key === 'ArrowRight') resize(width - 16);
      else return;
      event.preventDefault();
    }} />;
}

/**
 * 建群: a name and at least one member picked from the contacts. ×, Esc and 取消 close it at any time (owner 12-03); a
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
        { method: 'POST', body: { name: title, members } });
      if (!isConversation(conversation) || conversation.kind !== 'group') {
        if (closed.current) unknown();
        else setState({ error: '无法确认是否已建群，请关闭后刷新核对，勿重复建群。', unknown: true });
        return;
      }
      if (closed.current) toast(`已建群「${conversation.name}」`);
      onCreated(conversation, closed.current);
    } catch (error) {
      if (!closed.current) {
        setState(error instanceof CommandOutcomeUnknown
          ? { error: '无法确认是否已建群，请关闭后刷新核对，勿重复建群。', detail: errorText(error), unknown: true }
          : { error: errorText(error) });
      } else if (error instanceof CommandOutcomeUnknown) unknown();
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
    <fieldset disabled={locked}>
      <legend>成员（{members.length} 人）</legend>
      {contacts.length ? <ul>{contacts.map(contact => <li key={contact.id}><label>
        <input type="checkbox" checked={members.includes(contact.id)} onChange={event => setMembers(current => event.target.checked
          ? [...current, contact.id] : current.filter(member => member !== contact.id))} />
        <span>{contact.name || contact.id}</span></label></li>)}</ul> : <p className="team-messages-note">暂无联系人</p>}
    </fieldset>
    {state.error && <ErrorDetail className="desktop-form-error" detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}

/**
 * Team messages of one Cell: direct conversations and contacts, the Cell's projects with their members, and groups.
 * The panel picks the workspace and Cell; every request carries both. The picker opens the toolbar row, the inbox puts
 * its contact count and 刷新团队消息 after it (owner 12-05: one row); the inbox remounts per Cell, the picker stays.
 */
export function TeamMessages({ scope, workspaceRevision, ...props }: Props) {
  const { open, blocked, icon: Icon, onClose, onUnread } = props;
  const range = useScope(scope, 'cell', !blocked, workspaceRevision);
  const { status } = range;
  const ready = !blocked && status.kind === 'ready';
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  useEffect(() => { if (!ready) onUnread(0); }, [ready, onUnread]);
  return <aside className="shell-sidepanel team-messages" aria-label="团队消息" hidden={!open}>
    <header><h2>团队消息</h2><button type="button" className="shell-button shell-icon-button" aria-label="关闭团队消息栏"
      title="关闭团队消息栏" onClick={onClose}><Icon name="close" /></button></header>
    {blocked ? <p className="team-messages-note" role="status">{blocked}</p> : <>
      <div ref={setToolbar} className="team-messages-toolbar"><ScopePicker scope={range} className="team-messages-scope" /></div>
      {/* One inbox per Cell: another workspace of the same Cell (or a refreshed scope) keeps drafts and the open conversation. */}
      {status.kind === 'ready' ? <TeamInbox key={range.option?.profile} params={range.params} toolbar={toolbar} {...props} />
        : status.kind === 'loading' ? <p className="team-messages-note" role="status">正在读取工作空间…</p>
          : status.kind === 'error' ? <div className="team-messages-note"><ErrorDetail detail={status.detail}>{status.message}</ErrorDetail>
            <button type="button" className="shell-button team-messages-link" onClick={range.retry}>重试</button></div>
            : <p className="team-messages-note" role="status">{status.message}</p>}
    </>}
  </aside>;
}

function TeamInbox({ params, toolbar, open, icon: Icon, onUnread, quoteTarget, insertion, onQuote, onOpenWorkItem,
  contactsWidth, onContactsWidth }: Omit<Props, 'scope' | 'blocked' | 'workspaceRevision'> & { params: Params; toolbar: HTMLElement | null }) {
  const [listing, setListing] = useState<Listing>();
  // A contact keeps its draft/attempt key when the workstation first assigns it a conversation ID.
  const [bindings, setBindings] = useState(() => new Map<string, string>());
  const [selected, setSelected] = useState<string>();
  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  const [attempts, setAttempts] = useState(() => new Map<string, Attempt>());
  const [histories, setHistories] = useState(() => new Map<string, Message[]>());
  const [confirmed, setConfirmed] = useState(() => new Map<string, Message[]>());
  const [refresh, setRefresh] = useState<{ verify?: Attempt; key?: string }>({});
  const [indexResult, setIndexResult] = useState<{ token: typeof refresh; error?: string }>();
  const [detailResult, setDetailResult] = useState<{ id: string; token: typeof refresh; error?: string }>();
  const [receipt, setReceipt] = useState<{ row: string; id: symbol }>();
  const [collapsed, setCollapsed] = useState(false);
  const [room, setRoom] = useState(388);
  const [notice, setNotice] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [removal, setRemoval] = useState<{ id: string; phase: 'confirm' | 'sending' | 'failed'; error?: string; detail?: string }>();
  // Whether the removal's confirmation is still on screen: closing it never waits for the delete (owner 12-03).
  const removalShown = useRef(removal);
  removalShown.current = removal;
  const closed = useClosed();
  const columns = useRef<HTMLDivElement>(null);
  const stream = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const focusAfterSelection = useRef<{ row?: string }>(undefined);
  const contactButtons = useRef(new Map<string, HTMLButtonElement>());
  const contactListId = useId();
  const sendRequest = useRef<AbortController>(undefined);
  const refreshing = indexResult?.token !== refresh;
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
  const unread = rows.reduce((count, row) => count + row.unread, 0);
  const history = id === undefined ? undefined : histories.get(id);
  const sent = id === undefined ? undefined : confirmed.get(id);
  const messages = mergeMessages(history ?? [], sent ?? []);
  const detail = id !== undefined && detailResult?.id === id && detailResult.token === refresh ? detailResult : undefined;
  const sending = Array.from(attempts.values()).some(value => value.phase === 'sending');
  const oversized = utf8.encode(draft).byteLength > textLimitBytes;
  const canSend = Boolean(active && (active.kind === 'group' ? id : active.peer) && !refreshing && (!id || (detail && !detail.error))
    && !sending && attempt?.phase !== 'unknown' && !oversized && draft.trim());
  const min = Math.min(106, Math.floor(room * .4));
  const max = Math.max(min, Math.min(360, Math.max(Math.floor(room * .4), room - 180)));
  const clampWidth = (width: number) => Math.max(min, Math.min(max, Math.round(width)));
  // Default share as the design (team-messages-preview.js teamMessagesContactsSizing: 36%, 106–210px).
  const width = clampWidth(contactsWidth ?? Math.min(210, Math.max(106, room * .36)));
  const owner = listing?.owner;
  const removable = active?.kind === 'group' && owner !== undefined && active.conversation?.createdBy === owner;

  useEffect(() => {
    const controller = new AbortController();
    void readListing(params, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setListing(next);
      setIndexResult({ token: refresh });
    }).catch(error => {
      if (!controller.signal.aborted) setIndexResult({ token: refresh, error: errorText(error) });
    });
    return () => controller.abort();
  }, [params, refresh]);

  // As the AIHub page does: every 15 s while the page is visible (and at once when it shows again) the list and the
  // open conversation are read again in place; a failed list read keeps what is shown, the next one tries again.
  const [poll, setPoll] = useState(0);
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible' && !sendRequest.current) setPoll(value => value + 1); };
    const timer = window.setInterval(tick, 15_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);
  useEffect(() => {
    if (!poll) return;
    const controller = new AbortController();
    void readListing(params, controller.signal).then(next => { if (!controller.signal.aborted) setListing(next); }, () => undefined);
    return () => controller.abort();
  }, [poll]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reconcile a newly indexed direct conversation with a draft for a previously unstarted contact.
  useLayoutEffect(() => {
    if (!listing || listing.unavailable !== undefined) return;
    setBindings(current => {
      const next = new Map(current);
      const used = new Set(current.values());
      for (const [key] of drafts) {
        if (!key.startsWith('contact:') || used.has(key)) continue;
        const matches = listing.conversations.filter(row => row.peer !== undefined && contactKey(row.peer) === key);
        if (matches.length === 1 && !next.has(matches[0].id)) next.set(matches[0].id, key);
      }
      return next.size === current.size ? current : next;
    });
  }, [listing, drafts]);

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
      if (group !== undefined && error instanceof RequestFailure && (error.status === 404 || error.status === 403)) dropGroup(id, group);
      else setDetailResult({ id, token: refresh, error: errorText(error) });
    });
    return () => controller.abort();
  }, [open, refreshing, available, key, id, refresh, params, poll]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => sendRequest.current?.abort(), []);
  useEffect(() => { onUnread(unread); }, [onUnread, unread]);
  useLayoutEffect(() => {
    if (!columns.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setRoom(entry.contentRect.width);
    });
    observer.observe(columns.current);
    return () => observer.disconnect();
  }, [Boolean(available)]);
  useLayoutEffect(() => {
    if (stream.current) stream.current.scrollTop = stream.current.scrollHeight;
  }, [id, history, sent]);
  useLayoutEffect(() => {
    const target = focusAfterSelection.current;
    if (!target || !open) return;
    focusAfterSelection.current = undefined;
    if (target.row === undefined) backButton.current?.focus({ preventScroll: true });
    else contactButtons.current.get(target.row)?.focus({ preventScroll: true });
  }, [selected, open]);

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
      const target = kind === 'group' && id ? { conversation: id } : { to: peer! };
      const result = await postMessage(params, target, draft, controller.signal);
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
      setAttempts(current => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (kind === 'group' && id && error instanceof RequestFailure && (error.status === 404 || error.status === 403)) {
        setAttempts(current => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
        dropGroup(id, name);
        return;
      }
      setAttempts(current => withEntry(current, key, {
        phase: error instanceof CommandOutcomeUnknown ? 'unknown' : 'rejected', error: errorText(error),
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
      const { deleted } = await request(at(`${groupsEndpoint}/${encodeURIComponent(groupId)}`, params), new AbortController().signal,
        { method: 'DELETE' });
      if (deleted !== true) throw new CommandOutcomeUnknown('主机返回的删群回执不完整。');
      if (closed.current || removalShown.current?.id !== groupId) toast(`已删除群「${row.name}」。`);
      dropGroup(groupId, row.name, `已删除群「${row.name}」。`);
    } catch (error) {
      if (error instanceof RequestFailure && error.status === 404) {
        dropGroup(groupId, row.name, `群「${row.name}」已被删除，已从列表移除。`);
        return;
      }
      const failure = error instanceof CommandOutcomeUnknown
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

  function quote(message: Message, row: Row) {
    const source = senderName(message, row);
    const ref = message.aboutWi ? ` · ${message.aboutWi}` : '';
    const body = message.text.split(/\r\n|\r|\n/).map(line => line ? `> ${line}` : '>').join('\n');
    const id = onQuote(`[引用团队消息] ${source} · ${row.name}${ref}\n${body}`);
    setReceipt(id ? { row: row.key, id } : undefined);
  }

  function select(row: Row) {
    if (row.key === key) return;
    focusAfterSelection.current = {};
    setDetailResult(undefined);
    setReceipt(undefined);
    setNotice(undefined);
    setRemoval(undefined);
    setSelected(row.key);
  }

  function renderRows(group: Row[], startingTone = 0) {
    return group.map((row, i) => {
      const history = row.id === undefined ? [] : histories.get(row.id) ?? [];
      const pending = row.id === undefined ? [] : confirmed.get(row.id) ?? [];
      const last = pending.at(-1) ?? newer(history.at(-1), row.last);
      return <button key={row.key} type="button" className="shell-button team-messages-row" aria-label={row.name}
        aria-description={row.unread ? `${row.unread} 条未读` : undefined} aria-pressed={row.key === key}
        ref={element => {
          if (element) contactButtons.current.set(row.key, element);
          else contactButtons.current.delete(row.key);
        }} onClick={() => select(row)}>
        <Avatar name={row.name} tone={i + startingTone} />
        <span className="team-messages-row-text">
          <span className="team-messages-row-head"><strong>{row.name}</strong>
            {last && <time dateTime={last.createdAt} title={last.createdAt}>{timeLabel(last.createdAt, true)}</time>}</span>
          <small>{last ? `${last.mine ? '你：' : ''}${last.text}`
            : row.kind === 'group' ? `${row.conversation?.members?.length ?? 0} 人` : row.id ? '查看会话' : '尚未开始会话'}</small>
        </span>
        {row.unread > 0 && <Unread count={row.unread} />}
      </button>;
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
          {members.length ? members.map(row => <button key={row.key} type="button" className="shell-button team-messages-row"
            aria-label={row.name} aria-pressed={row.key === key} onClick={() => select(row)}>
            <Avatar name={row.name} tone={direct.indexOf(row)} /><span className="team-messages-row-text"><strong>{row.name}</strong></span>
          </button>) : <p className="team-messages-note">暂无联系人</p>}
        </details>;
      })}
      {listing?.projectsUnavailable && <p className="team-messages-note" role="status">{listing.projectsUnavailable}</p>}
    </section>;
  }

  function messageBody(text: string): ReactNode {
    if (!onOpenWorkItem) return text;
    const parts: ReactNode[] = [];
    let at = 0;
    for (const match of text.matchAll(workItemPattern(projects))) {
      parts.push(text.slice(at, match.index), <WorkItemLink key={match.index} id={match[0]} open={onOpenWorkItem} inline />);
      at = match.index + match[0].length;
    }
    return parts.length ? [...parts, text.slice(at)] : text;
  }

  const quoted = receipt?.row === key && receipt?.id === insertion?.receipt ? insertion : undefined;
  const direct = rows.filter(row => row.kind === 'direct');
  const groups = rows.filter(row => row.kind === 'group');
  const removing = removal && removal.id === id ? removal : undefined;
  return <>
    {toolbar && createPortal(<>
      <span className="team-messages-count">{available ? `${contacts.length} 位联系人` : ''}</span>
      <button type="button" className="shell-button team-messages-link team-messages-refresh" disabled={refreshing || sending} onClick={reload}>
        <Icon name="refresh" />刷新团队消息
      </button>
    </>, toolbar)}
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
      : <div ref={columns} className="team-messages-columns" data-collapsed={collapsed}
        style={{ '--team-contacts-width': `${width}px` } as CSSProperties}>
        <section className="team-messages-conversation" aria-label="消息对话">
          {active ? <>
            <div className="team-messages-thread-head">
              <button ref={backButton} className="shell-button team-messages-link" type="button" onClick={() => {
                focusAfterSelection.current = { row: active.key };
                setCollapsed(false);
                setSelected(undefined);
                setReceipt(undefined);
                setRemoval(undefined);
              }}>← 消息列表</button>
              <Avatar name={active.name} tone={active.kind === 'direct' ? direct.indexOf(active) : 2} /><h3>{active.name}</h3>
              {active.kind === 'group' && <small>{active.conversation?.members?.length ?? 0} 人</small>}
              {removable && !removing && <button type="button" className="shell-button team-messages-link team-messages-danger"
                onClick={() => setRemoval({ id: active.id!, phase: 'confirm' })}>删群</button>}
            </div>
            {removing && <ConfirmDialog title={`删除群「${active.name}」？`} danger busy={removing.phase === 'sending'}
              message={<>
                <p>群内全部消息将一并删除，所有成员都看不到。</p>
                {removing.phase === 'failed' && <ErrorDetail className="desktop-form-error team-messages-removal-error" detail={removing.detail}>{removing.error}</ErrorDetail>}
              </>}
              confirmLabel={removing.phase === 'sending' ? '正在删群…' : removing.phase === 'failed' ? '重试删群' : '确认删群'}
              onConfirm={() => void removeGroup(active)} onCancel={() => setRemoval(undefined)} />}
            <div ref={stream} className="team-messages-stream">
              {messages.length > 0 && <ol aria-label="会话消息">{messages.map(message =>
                <li key={message.id} className="team-messages-bubble" data-mine={message.mine}>
                  <div className="team-messages-meta"><strong>{senderName(message, active)}</strong>
                    <time dateTime={message.createdAt} title={message.createdAt}>{timeLabel(message.createdAt)}</time></div>
                  <p>{messageBody(message.text)}</p>
                  <div className="team-messages-actions">{message.aboutWi && (onOpenWorkItem
                    ? <WorkItemLink id={message.aboutWi} open={onOpenWorkItem} />
                    : <span className="team-messages-ref">{message.aboutWi}</span>)}
                    <button className="shell-button team-messages-link" type="button" disabled={!quoteTarget}
                      title={quoteTarget && `追加到「${quoteTarget}」的草稿`} onClick={() => quote(message, active)}>引用到会话草稿</button>
                  </div>
                </li>)}</ol>}
              {detail?.error ? <p className="team-messages-note" role="alert">{detail.error}</p>
                : id && !detail && !history ? <p className="team-messages-note" role="status">正在读取会话…</p>
                : !messages.length ? <p className="team-messages-note">暂无消息</p> : null}
            </div>
            {quoted && <p className="team-messages-note" role="status">{quoted.inserted
              ? '已填入当前会话草稿。' : '会话草稿空间不足，未添加引用。'}</p>}
            <form className="team-messages-reply" onSubmit={event => void send(event)}>
              {attempt && attempt.phase !== 'sending' && <div className="team-messages-feedback">
                {attempt.phase === 'unknown'
                  ? <ErrorDetail detail={attempt.error}>发送结果未知，草稿已保留，请刷新核对。</ErrorDetail>
                  : <p role={attempt.phase === 'reviewed' ? 'status' : 'alert'}>{attempt.phase === 'reviewed'
                    ? '已刷新，请核对消息记录，确认未送达再重发。' : attempt.error}</p>}
                {attempt.phase === 'unknown' && <button type="button" className="shell-button team-messages-link"
                  disabled={refreshing || sending} onClick={reload}>刷新核对</button>}
              </div>}
              <textarea rows={2} aria-label={`给 ${active.name} 的消息`} placeholder="写一条消息…" value={draft}
                aria-invalid={oversized || undefined}
                onChange={event => setDrafts(current => withEntry(current, active.key, event.target.value))} />
              {oversized && <p className="team-messages-feedback" role="status">正文最多 {textLimitBytes} 字节，草稿已保留。</p>}
              <Button kind="primary" type="submit" disabled={!canSend}>{attempt?.phase === 'sending' ? '发送中…'
                : attempt?.phase === 'reviewed' ? '确认重新发送' : messages.length ? '回复' : '发送'}</Button>
            </form>
          </> : <>
            {notice && <p className="team-messages-note" role="status">{notice}</p>}
            <p className="team-messages-placeholder">{rows.length ? '从右侧选择联系人或群聊' : '暂无联系人或会话'}</p>
          </>}
        </section>
        {!collapsed && <ContactsDivider width={width} min={min} max={max} resize={value => onContactsWidth(clampWidth(value))} />}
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
              {renderRows(groups, 2)}
              {!groups.length && <p className="team-messages-note">暂无群聊</p>}
            </section>
          </div>
        </section>
      </div>}
  </>;
}
