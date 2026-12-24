import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType, CSSProperties, FormEvent, ReactNode, Ref } from 'react';
import { createPortal } from 'react-dom';
import { CommandOutcomeUnknown, errorText } from '@polyforge/contract';
import { isCount, randomUuid } from '@polyforge/contract';
import { dateMinute } from '../kit/format.ts';
import { ScopePicker, useScope } from '../kit/ScopePicker.tsx';
import type { DataScope, Scope } from '../kit/ScopePicker.tsx';
import { useClientState } from '../kit/client-state.ts';
import { SidebarResize } from '../kit/SidebarResize.tsx';
import { usePoll } from '../kit/poll.ts';
import { Button, ConfirmDialog, Dialog, ErrorDetail, Field, toast, useClosed } from '../kit/ui/index.ts';
import { connectionLost, HostError, hostJson, outcomeUnknown } from '../kit/host-login.ts';
import { continueMarkdownLists } from '../kit/markdown-list-continuation.ts';
import '../kit/settings/inline.css';
import './team-messages.css';
import { useReadAgain } from '../kit/after-outage.ts';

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
type Message = { id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; replyTo?: string; sender?: string; senderName?: string };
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
type PanelIcon = ComponentType<{ name: 'close' | 'refresh' }>;
/** The list column's width (px) and its bounds, the same on both tabs. */
type ListWidth = { width: number; min: number; max: number };
export type TeamQuoteInsertion = { receipt: symbol; inserted: boolean };
type Props = {
  open: boolean;
  blocked?: string;
  icon: PanelIcon;
  onClose: () => void;
  onUnread: (count: number) => void;
  /** Whether a tab's boxes hold a message not sent, which only this panel keeps. */
  onDraft?: (tab: 'team' | 'local', unsent: boolean) => void;
  quoteTarget?: string;
  insertion?: TeamQuoteInsertion;
  onQuote: (text: string) => symbol | undefined;
  /** Opens a work item by the reference a message carries: a `wi_…` ID or a `<project>#<seq>` slug. */
  onOpenWorkItem?: (id: string) => void;
  /** The contact list width the owner chose; the workstation keeps it with the page's UI state. */
  contactsWidth?: number;
  onContactsWidth: (width: number) => void;
  /** The session's workspace: its first AIHub is read until the owner picks one; see useHub. */
  scope?: DataScope;
  /** The shell's workspace signal; see useScope. */
  workspaceRevision?: number;
  /** Local agent controls are hidden for paired devices. */
  local?: boolean;
};

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const at = (path: string, params: Params) => `${path}?${new URLSearchParams(params)}`;

const unreadText = (count: number) => count ? `${count} 条未读` : undefined;

/**
 * A GET, or a write. A write the workstation marks `outcome: 'unknown'` (or that got no readable answer) may have taken
 * effect (outcomeUnknown); any other refusal wrote nothing. A refusal's `status` tells a deleted or forbidden group.
 */
const request = (url: string, signal: AbortSignal, write?: { method: 'POST' | 'DELETE'; body?: unknown; requestId?: string }) =>
  hostJson(url, { signal, timeoutMs: 30_000, ...(write && { method: write.method, body: write.body, requestId: write.requestId }) });

async function readListing(params: Params, signal: AbortSignal): Promise<Listing> {
  // The workstation omits projects when the Cell's projects cannot be read at all.
  const { contacts, conversations, projects = [], projectsUnavailable, unavailable, owner } = await request(at(endpoint, params), signal);
  return { contacts, conversations, projects, projectsUnavailable, unavailable, ...(nonempty(owner) ? { owner } : {}) } as Listing;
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

/** Sends to a contact (`to`) or into a group (`conversation`). */
async function postMessage(params: Params, target: { to: string; reply_to?: string } | { conversation: string }, text: string, signal: AbortSignal) {
  const { message, conversationId } = await request(at(endpoint, params), signal,
    { method: 'POST', body: { ...target, text }, requestId: randomUuid() }) as { message: Message; conversationId: string };
  if (!message.mine || message.text !== text || !nonempty(conversationId)) {
    throw new CommandOutcomeUnknown('主机返回的发送回执不完整。');
  }
  return { message, conversationId };
}

const contactKey = (id: string) => `contact:${id}`;
const threadKey = (id: string) => `thread:${id}`;
const withEntry = <T,>(entries: Map<string, T>, key: string, value: T) => new Map(entries).set(key, value);
const mergeMessages = (history: Message[], sent: Message[]) => [...new Map([...history, ...sent].map(message => [message.id, message])).values()];
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dayFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
function timeLabel(value: string, short = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : short ? dayFormat.format(date) : dateMinute(date);
}
const newer = (a: Preview | undefined, b: Preview | undefined) => !a || (b && Date.parse(b.createdAt) > Date.parse(a.createdAt)) ? b : a;
/** The start of a message being answered, on one line. */
const excerpt = (text: string) => Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 80).join('');
const goneText = (name: string) => `群「${name}」已被删除或你已不在群内，已从列表移除。`;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Work item references in a message body: a `wi_…` ID, or a slug of a project this Cell maps. */
function workItemPattern(projects: Project[]) {
  const slugs = projects.map(project => escapeRegExp(project.name)).join('|');
  return new RegExp(`(?<![\\w#/-])(?:wi_[A-Za-z0-9]{1,64}${slugs ? `|(?:${slugs})#\\d+` : ''})(?![\\w-])`, 'g');
}

function Unread({ count }: { count: number }) {
  return <span className="team-messages-unread" title={unreadText(count)} aria-hidden="true">{count > 99 ? '99+' : count}</span>;
}

function WorkItemLink({ id, label = id, open, inline = false }: { id: string; label?: string; open: (id: string) => void; inline?: boolean }) {
  return <button type="button" className={inline ? 'team-messages-inline-ref' : 'shell-button team-messages-link team-messages-ref'}
    title={label === id ? `打开工单 ${id}` : '打开工单'} onClick={() => open(id)}>{label}</button>;
}

/** One row of either tab's list: a name and a time, under them one line of text and the unread count. */
function ListRow({ name, title, at, sub, unread = 0, pressed, onSelect, ref }: {
  name: string; title?: string; at?: string; sub?: string; unread?: number; pressed: boolean; onSelect: () => void; ref?: Ref<HTMLButtonElement>;
}) {
  return <button ref={ref} type="button" className="shell-button team-messages-row" aria-label={name} title={title}
    aria-description={unreadText(unread)} aria-pressed={pressed} onClick={onSelect}>
    <strong title={title ? `${name} · ${title}` : name}>{name}</strong>
    {at && <time dateTime={at} title={at}>{timeLabel(at, true)}</time>}
    {sub && <small>{sub}</small>}
    {unread > 0 && <Unread count={unread} />}
  </button>;
}

function RefreshButton({ icon: Icon, label, disabled, onRefresh }: { icon: PanelIcon; label: string; disabled?: boolean; onRefresh: () => void }) {
  return <button type="button" className="shell-button shell-icon-button" aria-label={label} title="刷新" disabled={disabled}
    onClick={onRefresh}><Icon name="refresh" /></button>;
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

/** `name` is the session's name as the session list shows it; `mailed`: the owner and it have written to each other. */
type LocalAgent = { address: string; name: string; state: string; mailed: boolean };
type LocalMail = {
  id: string; from: string; to: string; text: string; at: string; read: boolean; status?: string; replyTo?: string; source?: string; notice?: boolean;
  workItem?: string; step?: string; ref?: { wi?: string; step?: string }; dispatch?: { step?: string };
  /** The work item's readable name. */
  slug?: string;
  /** Why the work item did not start; a reminder without one says it in `text`. */
  reason?: string;
};
type LocalSend = { id: string; state: string; from: string; to: string };
const localAgentId = (value: string) => value.startsWith('agent:') ? value.slice(6).split('@')[0]! :
  value.startsWith('session:') ? value.slice(8) : '';
const localNotice = (message: LocalMail) => message.notice === true || message.source === 'system';
const localOwner = 'user:owner@localhost';
/** Who wrote a letter that no listed session sent: steps and ticket butlers are not in the session list. */
function letterSender({ source, step, ref, dispatch }: LocalMail) {
  if (source === 'butler') return '票管家';
  const name = step ?? ref?.step ?? dispatch?.step;
  return source !== 'step' ? '其他会话' : name ? `步骤 ${name}` : '步骤';
}
const sendState: Record<string, string> = { pending: '等待送达', delivered: '已送达', failed: '没有送到' };
const byTime = (a: LocalMail, b: LocalMail) => a.at.localeCompare(b.at);
const letters = 'letters';
const reminders = 'reminders';
/** The reminders of one kind are one card, by the start of their IDs; what is no known kind goes to the last. */
const reminderKinds = [
  { prefix: 'ready-wait:', title: (count: number) => `${count} 张票提交后一直没开跑` },
  { prefix: 'failure:', title: (count: number) => `${count} 条回复没有送到` },
  { prefix: '', title: (count: number) => `${count} 条其他提醒` },
];
function reminderCards(notices: LocalMail[]) {
  const kindOf = (id: string) => reminderKinds.find(kind => id.startsWith(kind.prefix))!;
  return reminderKinds.flatMap(kind => {
    const rows = notices.filter(notice => kindOf(notice.id) === kind).sort((a, b) => byTime(b, a));
    return rows.length ? [{ kind: kind.prefix, title: kind.title(rows.length), at: rows[0]!.at, rows }] : [];
  });
}

function ReminderCards({ cards, agents, onOpenWorkItem }: {
  cards: ReturnType<typeof reminderCards>; agents: LocalAgent[]; onOpenWorkItem?: (id: string) => void;
}) {
  const names = new Map(agents.map(agent => [localAgentId(agent.address), agent.name]));
  // Several letters to one session read as one line.
  const undelivered = (rows: LocalMail[]) => {
    const counts = new Map<string, number>();
    for (const { from } of rows) {
      const name = names.get(localAgentId(from));
      const line = name ? `会话「${name}」没有收到` : '一个已经不在的会话';
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return [...counts].map(([line, count]) => <li key={line}><span>{line}{count > 1 && `（${count} 条）`}</span></li>);
  };
  return cards.map(({ kind, title, at, rows }, index) => <details key={kind} className="team-messages-card" open={index === 0}>
    <summary><strong>{title}</strong><time dateTime={at} title={at}>{timeLabel(at, true)}</time></summary>
    <ul>{kind === 'failure:' ? undelivered(rows) : rows.map(({ id, ref, slug, reason, text }) => <li key={id}>
      {ref?.wi && (onOpenWorkItem ? <WorkItemLink id={ref.wi} label={slug} open={onOpenWorkItem} inline /> : <b>{slug ?? ref.wi}</b>)}
      <span>{reason ?? text}</span></li>)}</ul>
  </details>);
}

type LocalRead = { agents: LocalAgent[]; self: string; mail: LocalMail[] };
/** The local session list and the owner's local mail, read again every 15 s as the team inbox is, so its unread count shows on a closed panel too. */
function useLocalMail(enabled: boolean) {
  const [data, setData] = useState<LocalRead>({ agents: [], self: localOwner, mail: [] });
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(enabled);
  const [refresh, setRefresh] = useState(0);
  const again = useRef(refresh);
  const lost = useReadAgain(() => setRefresh(value => value + 1));
  usePoll(async signal => {
    // A failed repeat keeps what is shown; the first read and 刷新 say what went wrong.
    const asked = loading || again.current !== refresh;
    again.current = refresh;
    if (asked) { setLoading(true); setError(undefined); }
    try {
      const [{ agents, self }, { messages }] = await Promise.all([
        hostJson('/api/local-agents', { signal, timeoutMs: 30_000 }), hostJson('/api/local-messages', { signal, timeoutMs: 30_000 })]);
      if (signal.aborted) return;
      const own = (self as { address?: unknown } | undefined)?.address;
      setData({ agents: Array.isArray(agents) ? agents as LocalAgent[] : [], self: nonempty(own) ? own : localOwner,
        mail: Array.isArray(messages) ? messages as LocalMail[] : [] });
    } catch (caught) {
      if (signal.aborted) return;
      if (connectionLost(caught)) { lost(); return; }
      if (asked) setError(errorText(caught));
    }
    if (!signal.aborted) setLoading(false);
  }, enabled ? 15_000 : undefined, [enabled, refresh], enabled);
  const listed = new Set(data.agents.map(agent => localAgentId(agent.address)));
  const outside = data.mail.filter(message => !localNotice(message) && message.from !== localOwner && !listed.has(localAgentId(message.from)));
  const notices = data.mail.filter(localNotice);
  return { ...data, letters: outside, notices, unread: [...outside, ...notices].filter(message => !message.read).length, error, loading,
    reload: () => setRefresh(value => value + 1),
    read: (ids: string[]) => setData(current => ({ ...current, mail: current.mail.map(message => ids.includes(message.id) ? { ...message, read: true } : message) })) };
}

/** Reports a tab's unsent message until it is sent, cleared or gone with the tab. */
function useDraft(tab: 'team' | 'local', unsent: boolean, report: Props['onDraft']) {
  useEffect(() => {
    if (!unsent) return;
    report?.(tab, true);
    return () => report?.(tab, false);
  }, [tab, unsent, report]);
}

/** 本机: the reminders, the letters of steps and ticket butlers, and the sessions that run or the owner has written with. */
function LocalMessages({ open, local, listWidth, onDraft, onOpenWorkItem }: Pick<Props, 'onDraft' | 'onOpenWorkItem'> & {
  open: boolean; local: ReturnType<typeof useLocalMail>; listWidth: number;
}) {
  const { agents, self, mail, notices, loading } = local;
  const [sent, setSent] = useState<LocalMail[]>([]);
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState('');
  useDraft('local', Boolean(draft.trim()), onDraft);
  const [replyTo, setReplyTo] = useState<LocalMail>();
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);

  // The letters or reminders are on screen: acknowledge them. One that fails stays unread and is tried again with the next read.
  const shown = !open ? [] : selected === letters ? local.letters : selected === reminders ? notices : [];
  const unseen = shown.filter(message => !message.read).map(message => message.id).join('\n');
  useEffect(() => {
    if (!unseen) return;
    const controller = new AbortController();
    const ids = unseen.split('\n');
    void Promise.allSettled(ids.map(id => hostJson('/api/inbox/ack', { method: 'POST', body: { id }, signal: controller.signal, timeoutMs: 30_000 })))
      .then(results => {
        const done = ids.filter((_, index) => results[index]!.status === 'fulfilled');
        if (done.length && !controller.signal.aborted) local.read(done);
      });
    return () => controller.abort();
  }, [unseen, mail]); // eslint-disable-line react-hooks/exhaustive-deps

  const agent = agents.find(row => row.address === selected);
  const cards = reminderCards(notices);
  const title = agent?.name ?? (selected === letters && local.letters.length ? '来信' : selected === reminders && cards.length ? '系统提醒' : undefined);
  const mine = (message: LocalMail) => message.from === localOwner || message.from === self;
  const talk = new Map<string, LocalMail[]>();
  for (const message of [...mail.filter(row => !localNotice(row)), ...sent].sort(byTime)) {
    const id = localAgentId(mine(message) ? message.to : message.from);
    talk.set(id, [...talk.get(id) ?? [], message]);
  }
  const talkWith = (row: LocalAgent) => talk.get(localAgentId(row.address)) ?? [];
  const thread = agent ? talkWith(agent)
    : [...local.letters, ...sent.filter(message => local.letters.some(letter => letter.id === message.replyTo))].sort(byTime);
  const term = query.trim().toLowerCase();
  const running = (row: LocalAgent) => row.state === 'running';
  const sessions = agents.filter(row => term ? row.name.toLowerCase().includes(term)
    : running(row) || row.mailed || row === agent || talkWith(row).length > 0)
    .sort((a, b) => Number(running(b)) - Number(running(a)) || (talkWith(b).at(-1)?.at ?? '').localeCompare(talkWith(a).at(-1)?.at ?? ''));
  const sessionLine = (row: LocalAgent) => {
    const last = talkWith(row).at(-1);
    return running(row) ? '运行中' : last ? `${mine(last) ? '你：' : ''}${last.text}` : row.mailed ? '有过来往' : '还没有消息';
  };
  const newest = (rows: LocalMail[]) => [...rows].sort(byTime).at(-1)?.at;
  const unreadOf = (rows: LocalMail[]) => rows.filter(message => !message.read).length;
  const select = (key: string) => {
    if (key === selected) return;
    setSelected(key);
    setReplyTo(undefined);
    setError(undefined);
  };

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!(agent || replyTo) || !draft.trim() || sending) return;
    setSending(true);
    setError(undefined);
    try {
      const answer = await hostJson(replyTo ? '/api/local-messages/reply' : '/api/local-messages', {
        method: 'POST', body: replyTo ? { id: replyTo.id, text: draft } : { to: agent!.address, text: draft },
        signal: new AbortController().signal, timeoutMs: 30_000, requestId: randomUuid(),
      }) as unknown as LocalSend;
      if (!nonempty(answer.id) || !nonempty(answer.state)) throw new CommandOutcomeUnknown('主机返回的本机发送回执不完整。');
      setSent(current => [...current, { id: answer.id, from: answer.from || self, to: answer.to || agent?.address || '',
        text: draft, at: new Date().toISOString(), read: false, status: answer.state, ...(replyTo && { replyTo: replyTo.id }) }]);
      setDraft('');
      setReplyTo(undefined);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSending(false);
    }
  }

  const peer = agent ? agent.name : replyTo && letterSender(replyTo);
  return <>
    {local.error && <p className="team-messages-note" role="alert">{local.error}</p>}
    {loading && !agents.length ? <p className="team-messages-note" role="status">正在读取本机消息…</p>
      : <div className="team-messages-columns" style={{ '--team-contacts-width': `${listWidth}px` } as CSSProperties}>
        <section className="team-messages-conversation" aria-label="本机消息">
          {title === undefined ? <p className="team-messages-placeholder">从右侧选一个</p> : <>
            <div className="team-messages-thread-head"><h3 title={title}>{title}</h3></div>
            <div className="team-messages-stream">
              {selected === reminders ? <ReminderCards cards={cards} agents={agents} onOpenWorkItem={onOpenWorkItem} />
                : thread.length ? <ol aria-label="本机消息记录">{thread.map(message => {
                  const own = mine(message);
                  const wi = agent || own ? undefined : message.workItem ?? message.ref?.wi;
                  return <li key={message.id} className="team-messages-bubble" data-mine={own} data-state={message.status}>
                    <div className="team-messages-meta"><strong>{own ? '你' : agent ? agent.name : letterSender(message)}</strong>
                      {wi && onOpenWorkItem && <WorkItemLink id={wi} label={message.slug ?? '工单'} open={onOpenWorkItem} />}
                      <time dateTime={message.at} title={message.at}>{timeLabel(message.at)}</time></div>
                    <p>{message.text}</p>
                    <div className="team-messages-actions">{own
                      ? <small className="team-messages-status">{sendState[message.status ?? 'pending'] ?? sendState.pending}</small>
                      : <button type="button" className="shell-button team-messages-link" onClick={() => setReplyTo(message)}>回信</button>}
                    </div>
                  </li>;
                })}</ol> : <p className="team-messages-note">暂无消息</p>}
            </div>
            {peer !== undefined && selected !== reminders && <form className="team-messages-reply" onSubmit={event => void send(event)}>
              {replyTo && <p className="team-messages-note team-messages-quote-preview" role="status">
                回复 {peer}：{excerpt(replyTo.text)}
                <button type="button" className="shell-button team-messages-link" onClick={() => setReplyTo(undefined)}>取消回复</button></p>}
              {error && <p className="team-messages-feedback" role="alert">{error}</p>}
              <textarea rows={2} aria-label={`给 ${peer} 的本机消息`} placeholder="写一条消息…"
                value={draft} onChange={event => setDraft(event.target.value)} />
              <Button kind="primary" type="submit" disabled={!draft.trim() || sending}>{sending ? '发送中…' : '发送'}</Button>
            </form>}
          </>}
        </section>
        <section className="team-messages-contacts" aria-label="本机列表">
          <div className="team-messages-contact-list">
            {(cards.length > 0 || local.letters.length > 0) && <div className="team-messages-list">
              {cards.length > 0 && <ListRow name="系统提醒" at={newest(notices)} sub={cards.map(card => card.title).join('，')}
                unread={unreadOf(notices)} pressed={selected === reminders} onSelect={() => select(reminders)} />}
              {local.letters.length > 0 && <ListRow name="来信" at={newest(local.letters)} sub="步骤、票管家发来的"
                unread={unreadOf(local.letters)} pressed={selected === letters} onSelect={() => select(letters)} />}
            </div>}
            <section className="team-messages-list" aria-label="会话"><h3>会话</h3>
              <input type="search" className="team-messages-search" aria-label="找其他会话" placeholder="找其他会话" value={query}
                onChange={event => setQuery(event.target.value)} />
              {sessions.map(row => <ListRow key={row.address} name={row.name} title={row.address} at={talkWith(row).at(-1)?.at}
                sub={sessionLine(row)} pressed={row === agent} onSelect={() => select(row.address)} />)}
              {!sessions.length && <p className="team-messages-note">{term ? '没有找到' : '暂无会话'}</p>}
            </section>
          </div>
        </section>
      </div>}
  </>;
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
 * The messages panel: 团队 (one AIHub's conversations, contacts, projects and groups) and 本机 (this host's sessions). The
 * head is one row: the tabs with their unread counts, 团队's AIHub, 刷新 and ×. Both tabs stay mounted, so each keeps
 * its draft, its open conversation and its unread count while the other shows; the team inbox remounts per AIHub.
 */
export function TeamMessages({ scope, workspaceRevision, local = true, ...props }: Props) {
  const { open, blocked, icon: Icon, onClose, onUnread, contactsWidth } = props;
  const range = useHub(scope, !blocked, workspaceRevision);
  const { status } = range;
  const ready = !blocked && status.kind === 'ready';
  const [refreshSlot, setRefreshSlot] = useState<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<'team' | 'local'>('team');
  const [teamUnread, setTeamUnread] = useState(0);
  const localMail = useLocalMail(local && !blocked);
  useEffect(() => { if (!ready) setTeamUnread(0); }, [ready]);
  const unread = blocked ? 0 : teamUnread + localMail.unread;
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
  const min = Math.min(106, Math.floor(room * .4));
  const max = Math.max(min, Math.min(360, Math.max(Math.floor(room * .4), room - 180)));
  const clampWidth = (width: number) => Math.max(min, Math.min(max, Math.round(width)));
  // Default share as the design (team-messages-preview.js teamMessagesContactsSizing: 36%, 106–210px).
  const list = { min, max, width: clampWidth(contactsWidth ?? Math.min(210, Math.max(106, room * .36))) };

  const tabs: { key: typeof tab; label: string; count: number }[] = [{ key: 'team', label: '团队', count: blocked ? 0 : teamUnread },
    ...local ? [{ key: 'local' as const, label: '本机', count: blocked ? 0 : localMail.unread }] : []];
  return <aside ref={panel} className="shell-sidepanel team-messages" aria-label="团队消息" hidden={!open}>
    <header>
      <div className="pf-inline-segments team-messages-tabs" data-raised role="tablist" aria-label="消息类型">
        {tabs.map(({ key, label, count }) => <button key={key} type="button" role="tab" aria-selected={tab === key}
          aria-description={unreadText(count)} onClick={() => setTab(key)}>{label}{count > 0 && <Unread count={count} />}</button>)}
      </div>
      {ready && tab === 'team' && <ScopePicker scope={range} className="team-messages-scope" />}
      <div ref={setRefreshSlot} className="team-messages-refresh">
        {blocked ? null : tab === 'local' ? <RefreshButton icon={Icon} label="刷新本机消息" disabled={localMail.loading} onRefresh={localMail.reload} />
          : !ready && <RefreshButton icon={Icon} label="刷新团队消息" disabled={status.kind === 'loading'} onRefresh={range.retry} />}
      </div>
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭团队消息栏"
        title="关闭团队消息栏" onClick={onClose}><Icon name="close" /></button>
    </header>
    {blocked ? <p className="team-messages-note" role="status">{blocked}</p> : <>
      <div className="team-messages-body" hidden={tab !== 'team'}>
        {/* One inbox per AIHub: a refreshed scope keeps drafts and the open conversation. */}
        {status.kind === 'ready' ? <TeamInbox key={range.option?.profile} params={range.params} refreshSlot={refreshSlot} {...props} list={list}
          open={open && tab === 'team'} onUnread={setTeamUnread} onContactsWidth={width => props.onContactsWidth(clampWidth(width))} />
          : status.kind === 'loading' ? <p className="team-messages-note" role="status">正在读取工作空间…</p>
            : status.kind === 'error' ? <div className="team-messages-note"><ErrorDetail detail={status.detail}>{status.message}</ErrorDetail>
              <button type="button" className="shell-button team-messages-link" onClick={range.retry}>重试</button></div>
              : <p className="team-messages-note" role="status">{status.message}</p>}
      </div>
      {local && <div className="team-messages-body" hidden={tab !== 'local'}>
        <LocalMessages open={open && tab === 'local'} local={localMail} listWidth={list.width} onDraft={props.onDraft} onOpenWorkItem={props.onOpenWorkItem} />
      </div>}
    </>}
  </aside>;
}

function TeamInbox({ params, refreshSlot, open, icon, onUnread, onDraft, quoteTarget, insertion, onQuote, onOpenWorkItem, list: { width, min, max },
  onContactsWidth }: Omit<Props, 'scope' | 'blocked' | 'workspaceRevision' | 'contactsWidth'> & { params: Params; refreshSlot: HTMLElement | null; list: ListWidth }) {
  const [listing, setListing] = useState<Listing>();
  // A contact keeps its draft/attempt key when the workstation first assigns it a conversation ID.
  const [bindings, setBindings] = useState(() => new Map<string, string>());
  const [selected, setSelected] = useState<string>();
  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  useDraft('team', [...drafts.values()].some(text => text.trim()), onDraft);
  const [attempts, setAttempts] = useState(() => new Map<string, Attempt>());
  const [histories, setHistories] = useState(() => new Map<string, Message[]>());
  const [confirmed, setConfirmed] = useState(() => new Map<string, Message[]>());
  const [refresh, setRefresh] = useState<{ verify?: Attempt; key?: string }>({});
  const [indexResult, setIndexResult] = useState<{ token: typeof refresh; error?: string }>();
  const [detailResult, setDetailResult] = useState<{ id: string; token: typeof refresh; error?: string }>();
  const [receipt, setReceipt] = useState<{ row: string; id: symbol }>();
  const [collapsed, setCollapsed] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [removal, setRemoval] = useState<{ id: string; phase: 'confirm' | 'sending' | 'failed'; error?: string; detail?: string }>();
  const [replying, setReplying] = useState<Message>();
  // Whether the removal's confirmation is still on screen: closing it never waits for the delete.
  const removalShown = useRef(removal);
  removalShown.current = removal;
  const closed = useClosed();
  const stream = useRef<HTMLDivElement>(null);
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
  const unread = rows.reduce((count, row) => count + row.unread, 0);
  const history = id === undefined ? undefined : histories.get(id);
  const sent = id === undefined ? undefined : confirmed.get(id);
  const messages = mergeMessages(history ?? [], sent ?? []);
  const detail = id !== undefined && detailResult?.id === id && detailResult.token === refresh ? detailResult : undefined;
  const sending = Array.from(attempts.values()).some(value => value.phase === 'sending');
  const oversized = utf8.encode(draft).byteLength > textLimitBytes;
  const canSend = Boolean(active && (active.kind === 'group' ? id : active.peer) && !refreshing && (!id || (detail && !detail.error))
    && !sending && attempt?.phase !== 'unknown' && !oversized && draft.trim());
  const owner = listing?.owner;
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
      if (group !== undefined && error instanceof HostError && (error.status === 404 || error.status === 403)) dropGroup(id, group);
      else if (connectionLost(error)) lost();
      else setDetailResult({ id, token: refresh, error: errorText(error) });
    });
    return () => controller.abort();
  }, [open, refreshing, available, key, id, refresh, params, poll]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => sendRequest.current?.abort(), []);
  useEffect(() => { onUnread(unread); }, [onUnread, unread]);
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
      const target = kind === 'group' && id ? { conversation: id } : { to: peer!, ...(replying && { reply_to: replying.id }) };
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
      const { deleted } = await request(at(`${groupsEndpoint}/${encodeURIComponent(groupId)}`, params), new AbortController().signal,
        { method: 'DELETE' });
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
    setReplying(undefined);
    setSelected(row.key);
  }

  function renderRows(group: Row[]) {
    return group.map(row => {
      const history = row.id === undefined ? [] : histories.get(row.id) ?? [];
      const pending = row.id === undefined ? [] : confirmed.get(row.id) ?? [];
      const last = pending.at(-1) ?? newer(history.at(-1), row.last);
      return <ListRow key={row.key} name={row.name} at={last?.createdAt} unread={row.unread} pressed={row.key === key} onSelect={() => select(row)}
        sub={last ? `${last.mine ? '你：' : ''}${last.text}`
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
        <section className="team-messages-conversation" aria-label="消息对话">
          {active ? <>
            <div className="team-messages-thread-head">
              <button ref={backButton} className="shell-button team-messages-link" type="button" onClick={() => {
                focusAfterSelection.current = { row: active.key };
                setCollapsed(false);
                setSelected(undefined);
                setReceipt(undefined);
                setRemoval(undefined);
                setReplying(undefined);
              }}>← 消息列表</button>
              <h3 title={active.name}>{active.name}</h3>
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
                    {active.kind === 'direct' && <button className="shell-button team-messages-link" type="button"
                      onClick={() => setReplying(message)}>回复此消息</button>}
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
            {replying && active.kind === 'direct' && <p className="team-messages-note team-messages-quote-preview" role="status">
              回复 {senderName(replying, active)}：{excerpt(replying.text)}
              <button type="button" className="shell-button team-messages-link" onClick={() => setReplying(undefined)}>取消回复</button></p>}
            <form className="team-messages-reply" onSubmit={event => void send(event)}>
              {attempt && attempt.phase !== 'sending' && <div className="team-messages-feedback">
                {attempt.phase === 'unknown'
                  ? <ErrorDetail detail={attempt.error}>发送结果未知，草稿已保留，请刷新核对。</ErrorDetail>
                  : <p role={attempt.phase === 'reviewed' ? 'status' : 'alert'}>{attempt.phase === 'reviewed'
                    ? '已刷新，请核对消息记录，确认未送达再重发。' : attempt.error}</p>}
                {attempt.phase === 'unknown' && <button type="button" className="shell-button team-messages-link"
                  disabled={refreshing || sending} onClick={reload}>刷新核对</button>}
              </div>}
              <textarea ref={continueMarkdownLists} rows={2} aria-label={`给 ${active.name} 的消息`} placeholder="写一条消息…" value={draft}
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
