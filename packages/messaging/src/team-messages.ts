import { createHash } from 'node:crypto';
import { isCount, messageImageLimits, messageImageTypes, object as record, type Principal } from '@polyforge/contract';
import { matchesMime, PfRefusal, pfStatus, type Mime } from '@polyforge/contract/host';
import { AgentMailVersion, MessageImagesVersion } from '@polyforge/hub/host';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import type { Drafts } from './drafts.ts';

type Data = Record<string, unknown>;

const textMaxBytes = 16 * 1024; // internal/common/api/messaging.go
const groupNameBytes = 128; // AIHub: a group name of at most 128 bytes
const groupMaxMembers = 64; // AIHub: at most 64 members, the creator included
const historyLimit = 50;
// One listing refreshes at most this many stale previews; the rest keep their
// cached preview (or none) until a later listing.
const previewFetchLimit = 12;
const previewConcurrency = 4;
const previewChars = 80;
const maxProjects = 8;
const projectsTtlMs = 2 * 60 * 1000;
const messageRetryWindowMs = 10 * 60 * 1000;
const messageRetryLimit = 256;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const userId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const conversationId = /^conv_[A-Za-z0-9_]{1,123}$/;
export const messageId = /^msg_[A-Za-z0-9_]{1,124}$/;
const imageId = /^img_[A-Za-z0-9]{1,124}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const requestId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

const identityUnavailable = '无法核实团队消息账号。';
const contactsUnavailable = '无法读取团队联系人。';
const conversationsUnavailable = '无法读取团队会话。';
const historyUnavailable = '无法读取会话正文。';
const projectsUnavailable = '无法读取项目成员。';
const readUnavailable = '无法标记会话已读。';
const sendUnknown = '无法确认消息是否已发送，请刷新核对。';
const draftElsewhere = '这条草稿不是这个聊天的，没有发出去。';
const conversationMissing = '未找到当前账号的团队会话。';
const groupGone = '此群聊已删除或你已不在群内。';
const createUnknown = '无法确认群聊是否已创建，请刷新核对。';
const deleteUnknown = '无法确认群聊是否已删除，请刷新核对。';
const membersUnknown = '无法确认群成员是否已更改，请刷新核对。';
const removalUnsupported = 'AIHub 版本太旧，升级后才能移人。';
const imagesUnsupported = 'AIHub 版本太旧，升级后才能发图。';
const imagesUnconfirmed = '正在确认 AIHub 版本，稍后再试。';
const imagesOversized = '最多发送 4 张图片，单张不超过 2 MB，合计不超过 4 MB。';
const imagesInvalid = '图片无效，请选择 PNG、JPEG、GIF 或 WebP。';
const imageGone = '图片已删除，或你看不到这条消息。';
const imageUnavailable = '无法读取图片。';
const imageDeleteUnknown = '无法确认图片是否已删除，请刷新核对。';
/** The text of a message of images alone, for a page that shows no images; packages/ui/src/messaging/message-images.ts leaves it out. */
const imagesOnlyText = '[图片]';

type Contact = { id: string; name: string };
type SentImage = { mime: string; data: string };
type MessageImage = { id: string; mime: string; size: number; deleted?: true };
type Preview = { text: string; createdAt: string; mine: boolean };
type Direct = { id: string; kind: 'direct'; peer: string; name: string; unread: number; last?: Preview };
type Group = {
  id: string; kind: 'group'; name: string; members: string[]; memberNames: Record<string, string>; createdBy: string;
  unread: number; last?: Preview;
};
type Conversation = Direct | Group;
type Listed = Conversation & { lastSeq: number };
/** sender and senderName are set on group messages: a group has more than one other side. aiDrafted: a session wrote it, its sender sent it. */
type Message = { id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; replyTo?: string; aiDrafted?: true; images?: MessageImage[]; sender?: string; senderName?: string };
type Sequenced = Message & { seq: number; from: string };
type Project = { name: string; members: string[] };
type Verify = () => void;
// Queued reads follow the caller's lifetime. A send has no signal: its retries share it.
type Target = Readonly<{ cwd: string; projects: readonly string[]; signal?: AbortSignal }>;
type SendInput = ({ to: string } | { conversation: string }) & { text: string; replyTo?: string; images?: SentImage[] };

function bounded(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length <= maxBytes && value.isWellFormed() && Buffer.byteLength(value) <= maxBytes;
}

export function token(value: unknown, pattern: RegExp): value is string {
  return bounded(value, 128) && !controls.test(value) && pattern.test(value);
}

export function label(value: unknown): string {
  return bounded(value, 1024) && !controls.test(value) ? value.trim() : '';
}

export function messageText(value: unknown): value is string {
  return bounded(value, textMaxBytes) && !!value.trim() && !value.includes('\0');
}

function createdAt(value: unknown): value is string {
  if (!token(value, timestamp)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

export type TeamHub = {
  who(target: Target): Promise<{ owner?: string }>;
  contacts(target: Target): Promise<unknown>;
  conversations(target: Target): Promise<unknown>;
  history(target: Target, conversation: string, limit: number): Promise<unknown>;
  project(target: Target, name: string): Promise<unknown>;
  ack(target: Target, conversation: string, seq: number): Promise<unknown>;
  send(target: Target, input: { to: string; conversation_id: string; text: string; reply_to?: string; ai_drafted?: true; images?: SentImage[] }): Promise<unknown>;
  image(target: Target, message: string, image: string): Promise<{ mime: string; data: Buffer } | PfRefusal>;
  deleteImage(target: Target, message: string, image: string): Promise<unknown>;
  create(target: Target, input: { name: string; members: string[] }): Promise<unknown>;
  remove(target: Target, conversation: string): Promise<unknown>;
  addMembers(target: Target, conversation: string, members: string[]): Promise<unknown>;
  removeMember(target: Target, conversation: string, user: string): Promise<unknown>;
  leave(target: Target, conversation: string): Promise<unknown>;
};
/** What a send needs of the host: the drafts of its sessions, and how new an AIHub is (null before it said). */
export type TeamPorts = { version(profile: string): number | null; drafts: Pick<Drafts, 'find' | 'sent'> };

function declined(result: unknown): result is PfRefusal {
  return result instanceof PfRefusal && result.declined;
}

/** A group answer of AIHub that the request may not see (deleted, or the owner left it elsewhere). */
function gone(result: unknown): boolean {
  return declined(result) && (result.code === 'CORE-404' || result.code === 'AUTH-403');
}

/** A group write pf declined (it wrote nothing), as the route answers it with pf's own text; any other outcome is none. */
function groupRefusal(result: unknown): PfError | undefined {
  if (!declined(result) || !result.reason()) return;
  return new PfError(`HTTP-${pfStatus(result)}`, result.reason(), new GoRawJSON(JSON.stringify({
    ...(result.code && { code: result.code }), ok: false, outcome: 'refused',
  })));
}

/** pf's answer as a JSON object; undefined for anything else (a refusal, an answer of another shape). */
function answer(result: unknown): Data | undefined {
  return result instanceof Error ? undefined : record(result);
}

/** A write whose outcome is unknown: it may have taken effect. */
const unknownOutcome = new GoRawJSON(JSON.stringify({ ok: false, outcome: 'unknown' }));

function projectMessage(raw: unknown, conv: string, owner: string, sender: (id: string) => boolean): Sequenced | undefined {
  const row = record(raw);
  if (!row || row.conversation_id !== conv || !token(row.id, messageId) || !bounded(row.text, textMaxBytes) || !row.text
      || !token(row.sender_id, userId) || !sender(row.sender_id)
      || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1 || !createdAt(row.created_at)) return;
  const message: Sequenced = {
    id: row.id, text: row.text, createdAt: row.created_at, mine: row.sender_id === owner, seq: row.seq, from: row.sender_id,
  };
  if (bounded(row.about_wi, 200) && row.about_wi && !controls.test(row.about_wi)) message.aboutWi = row.about_wi;
  if (row.reply_to !== undefined) {
    if (!token(row.reply_to, messageId)) return;
    message.replyTo = row.reply_to;
  }
  if (row.ai_drafted === true) message.aiDrafted = true;
  const images = Array.isArray(row.images) ? row.images.flatMap((entry): MessageImage[] => {
    const { id, mime, size, deleted } = record(entry) ?? {};
    return token(id, imageId) && typeof mime === 'string' && isCount(size) ? [{ id, mime, size, ...(deleted === true && { deleted }) }] : [];
  }) : [];
  if (images.length) message.images = images;
  return message;
}

/** Who may have written into a conversation: the two sides of a direct one; any user of a group, members who left included. */
function senders(conversation: Listed | undefined, owner: string): (id: string) => boolean {
  if (conversation?.kind === 'group') return () => true;
  return id => id === owner || id === conversation?.peer;
}

function withoutSeq({ seq: _seq, from: _from, ...message }: Sequenced): Message {
  return message;
}

/** The head of a message, on one line. */
export function headOf(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > previewChars ? `${chars.slice(0, previewChars).join('')}…` : chars.join('');
}

function preview(message: Sequenced): Preview & { seq: number } {
  return { text: headOf(message.text), createdAt: message.createdAt, mine: message.mine, seq: message.seq };
}

async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

/** A group row of `pf msg list` / `msg group create` the owner is a member of. */
function groupRow(row: Data, owner: string): Group | undefined {
  const { members } = row;
  const name = label(row.name);
  if (row.kind !== 'group' || !token(row.id, conversationId) || !name || Buffer.byteLength(name) > groupNameBytes ||
      !Array.isArray(members) || members.length > groupMaxMembers || !members.every(member => token(member, userId)) ||
      new Set(members).size !== members.length || !members.includes(owner) || !token(row.created_by, userId)) return;
  const { unread = 0 } = row;
  if (!isCount(unread)) return;
  const names = record(row.member_names);
  const memberNames: Record<string, string> = {};
  for (const member of members as string[]) {
    const known = names && Object.hasOwn(names, member) ? label(names[member]) : '';
    if (known) memberNames[member] = known;
  }
  return { id: row.id, kind: 'group', name, members: members as string[], memberNames, createdBy: row.created_by, unread };
}

/** A direct row the owner is one of the two members of. */
function directRow(row: Data, owner: string): Direct | undefined {
  // The upstream listing may include non-member conversations when the operator is a Hub admin.
  if (row.kind !== 'direct' || !token(row.id, conversationId)
      || !Array.isArray(row.members) || row.members.length !== 2 || !row.members.includes(owner)) return;
  const peer = row.members.find(member => member !== owner);
  if (!token(peer, userId)) return;
  const { unread = 0 } = row;
  if (!isCount(unread)) return;
  const names = record(row.member_names);
  return { id: row.id, kind: 'direct', peer, name: names && Object.hasOwn(names, peer) ? label(names[peer]) : '', unread };
}

/** AIHub's own checks of a message's images, before it is asked: how many, how large, and that the bytes are of the type named. */
function validImages(images: unknown): SentImage[] {
  const oversized = () => new PfError('HTTP-413', imagesOversized), invalid = () => new PfError('HTTP-400', imagesInvalid);
  if (!Array.isArray(images)) throw invalid();
  if (images.length > messageImageLimits.count) throw oversized();
  let total = 0;
  return images.map(entry => {
    const { mime, data } = record(entry) ?? {};
    if (typeof mime !== 'string' || !messageImageTypes.includes(mime) || typeof data !== 'string') throw invalid();
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > messageImageLimits.bytes || (total += bytes.length) > messageImageLimits.totalBytes) throw oversized();
    if (bytes.toString('base64') !== data || !matchesMime(bytes, mime as Mime)) throw invalid();
    return { mime, data };
  });
}

function validSend(input: Data): SendInput {
  const { to, conversation, reply_to, draft } = input;
  const images = input.images === undefined ? [] : validImages(input.images);
  const text = images.length && input.text === '' ? imagesOnlyText : input.text;
  const direct = to !== undefined;
  if (!Object.keys(input).every(key => [direct ? 'to' : 'conversation', 'text', 'images', 'reply_to', 'draft'].includes(key)) || !messageText(text) ||
      (direct ? !token(to, userId) : !token(conversation, conversationId)) ||
      (reply_to !== undefined && !token(reply_to, messageId)) || (draft !== undefined && typeof draft !== 'string')) {
    throw new PfError('HTTP-400', '收件人或正文无效（正文最多 16 KB）。');
  }
  return { ...(direct ? { to: to as string } : { conversation: conversation as string }), text, ...(typeof reply_to === 'string' && { replyTo: reply_to }),
    ...(images.length && { images }) };
}

function validRead(input: Data): number {
  const { seq } = input;
  if (Object.keys(input).length !== 1 || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
    throw new PfError('HTTP-400', '请提供有效的已读消息序号。');
  }
  return seq;
}

/** The people a group write names: distinct, and fewer than a group holds, for its creator is in it. */
function validMembers(members: unknown): members is string[] {
  return Array.isArray(members) && members.length >= 1 && members.length < groupMaxMembers &&
    members.every(member => token(member, userId)) && new Set(members).size === members.length;
}

function validGroup(input: Data): { name: string; members: string[] } {
  const { name, members } = input;
  if (Object.keys(input).length !== 2 || typeof name !== 'string' || !name.trim() || !bounded(name.trim(), groupNameBytes) ||
      controls.test(name) || !validMembers(members)) {
    throw new PfError('HTTP-400', `群名最多 ${groupNameBytes} 字节，成员需 1–${groupMaxMembers - 1} 位且不重复。`);
  }
  return { name: name.trim(), members };
}

/** One Cell's team messages: its own identity, previews and in-flight sends. */
function createTeamCell(hub: TeamHub) {
  const sends = new Set<string>();

  const { history } = hub;

  /**
   * The owner: the user the Cell's AIHub key answers for (`pf whoami`, as the projects page reads it). Not the local
   * user_id — a Cell added in Settings has none, and where one is set and names someone else, the key's user is who
   * AIHub sends and lists as.
   */
  const readOwner = hub.who;

  async function readContacts(target: Target, owner: string): Promise<Contact[] | undefined> {
    // the contacts are the members of the projects the Cell's mapping names
    const raw = answer(await hub.contacts(target));
    if (!Array.isArray(raw?.contacts)) return;
    const contacts = new Map<string, Contact>();
    for (const entry of raw.contacts) {
      const row = record(entry);
      if (!row || !token(row.id, userId) || row.id === owner || typeof row.display_name !== 'string' || contacts.has(row.id)) continue;
      contacts.set(row.id, { id: row.id, name: label(row.display_name) });
    }
    return [...contacts.values()];
  }

  async function readConversations(target: Target, owner: string): Promise<Listed[] | undefined> {
    const raw = answer(await hub.conversations(target));
    if (!Array.isArray(raw?.conversations)) return;
    const conversations = new Map<string, Listed>();
    for (const entry of raw.conversations) {
      const row = record(entry);
      const conversation = row && (directRow(row, owner) ?? groupRow(row, owner));
      if (!row || !conversation) continue;
      if (conversations.has(conversation.id)) return;
      const lastSeq = typeof row.last_seq === 'number' && Number.isSafeInteger(row.last_seq) && row.last_seq > 0 ? row.last_seq : 0;
      conversations.set(conversation.id, { ...conversation, lastSeq });
    }
    return [...conversations.values()];
  }

  async function listed(target: Target, id: string, verify: Verify) {
    const { owner } = await readOwner(target);
    verify();
    if (!owner) throw new PfError('HTTP-503', identityUnavailable);
    const conversations = await readConversations(target, owner);
    verify();
    if (!conversations) throw new PfError('HTTP-503', conversationsUnavailable);
    return { owner, conversations, conversation: conversations.find(c => c.id === id) };
  }

  // Messages are append-only, so a conversation's newest message changes only
  // when its last_seq moves past the cached one. Entries for conversations that
  // leave the listing are dropped, which bounds the cache by the listing.
  const previews = new Map<string, Preview & { seq: number }>();

  async function attachPreviews(target: Target, owner: string, conversations: Listed[]): Promise<Conversation[]> {
    const ids = new Set(conversations.map(c => c.id));
    for (const id of previews.keys()) if (!ids.has(id)) previews.delete(id);
    const dropped = new Set<string>();
    const stale = conversations.filter(c => c.lastSeq > (previews.get(c.id)?.seq ?? 0))
      .sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0)).slice(0, previewFetchLimit);
    await eachLimited(stale, previewConcurrency, async conversation => {
      const result = await history(target, conversation.id, 1);
      if (conversation.kind === 'group' && gone(result)) dropped.add(conversation.id);
      const raw = answer(result);
      if (!Array.isArray(raw?.messages) || raw.messages.length !== 1) return;
      const message = projectMessage(raw.messages[0], conversation.id, owner, senders(conversation, owner));
      if (message) previews.set(conversation.id, preview(message));
    });
    for (const id of dropped) previews.delete(id);
    return conversations.filter(c => !dropped.has(c.id)).map(({ lastSeq: _lastSeq, ...conversation }): Conversation => {
      const cached = previews.get(conversation.id);
      if (!cached) return conversation;
      const { seq: _seq, ...last } = cached;
      return { ...conversation, last };
    });
  }

  // The project face lists the members of the Cell's projects in the request's
  // scope (`pf projects get`); `pf projects list` is admin-only upstream.
  let projectCache: { key: string; at: number; projects: Project[] } | undefined;

  async function readProjects(target: Target, owner: string): Promise<Project[] | undefined> {
    const names = target.projects.slice(0, maxProjects);
    const key = JSON.stringify([owner, names]);
    if (projectCache?.key === key && Date.now() - projectCache.at < projectsTtlMs) return projectCache.projects;
    const projects = await Promise.all(names.map(async (name): Promise<Project | undefined> => {
      const raw = answer(await hub.project(target, name));
      if (raw?.name !== name || !Array.isArray(raw.members)) return;
      const members = new Set<string>();
      for (const member of raw.members) {
        const user = record(member)?.user_id;
        if (token(user, userId) && user !== owner) members.add(user);
      }
      return { name, members: [...members] };
    }));
    if (!projects.every(project => project !== undefined)) return;
    projectCache = { key, at: Date.now(), projects };
    return projects;
  }

  /** A group the request learned is deleted or left: drop it here, and tell the client to drop it. */
  function dropGroup(id: string): never {
    previews.delete(id);
    throw new PfError('HTTP-404', groupGone);
  }

  /** Passes for a group the owner created, which `act` needs. */
  async function ownGroup(target: Target, id: string, verify: Verify, act: string) {
    const { owner, conversation } = await listed(target, id, verify);
    if (!conversation) dropGroup(id);
    if (conversation.kind !== 'group') throw new PfError('HTTP-400', `只能${act}。`);
    if (conversation.createdBy !== owner) throw new PfError('HTTP-403', `只有群的创建者可以${act}。`);
    return owner;
  }

  return {
    async list(target: Target, verify: Verify) {
      const { owner } = await readOwner(target);
      verify();
      if (!owner) return { owner: null, contacts: [], conversations: [], projects: [], unavailable: identityUnavailable };
      const [contacts, rows, projects] = await Promise.all([
        readContacts(target, owner), readConversations(target, owner), readProjects(target, owner)]);
      verify();
      const conversations = rows && await attachPreviews(target, owner, rows);
      verify();
      const unavailable = [!contacts && contactsUnavailable, !conversations && conversationsUnavailable].filter(Boolean).join('');
      // Members are listed only as known human contacts: the project face also
      // carries machine users, which are not message addresses.
      const known = new Set((contacts ?? []).map(contact => contact.id));
      return {
        owner, contacts: contacts ?? [], conversations: conversations ?? [],
        projects: (projects ?? []).map(project => ({ name: project.name, members: project.members.filter(id => known.has(id)) })),
        ...(projects ? {} : { projectsUnavailable }),
        ...(unavailable ? { unavailable } : {}),
      };
    },

    /** Reads the newest page without side effects. `newestSeq` is the newest
     * sequence shown, which the client acknowledges through `markRead` when
     * the owner actually opens the conversation. */
    async show(target: Target, id: string, verify: Verify) {
      const { owner, conversation } = await listed(target, id, verify);
      if (!conversation) throw new PfError('HTTP-404', conversationMissing);
      const result = await history(target, id, historyLimit);
      verify();
      if (conversation.kind === 'group' && gone(result)) dropGroup(id);
      const raw = answer(result);
      if (!Array.isArray(raw?.messages) || raw.messages.length > historyLimit) throw new PfError('HTTP-502', historyUnavailable);
      const messages: Sequenced[] = [];
      const ids = new Set<string>();
      let newest: Sequenced | undefined;
      for (const row of raw.messages) {
        const message = projectMessage(row, id, owner, senders(conversation, owner));
        if (!message || ids.has(message.id)) throw new PfError('HTTP-502', historyUnavailable);
        ids.add(message.id);
        messages.push(message);
        if (!newest || message.seq > newest.seq) newest = message;
      }
      if (conversation.kind === 'group') {
        // A member who left the group is missing from member_names: fall back to the contacts, then to the id.
        const { memberNames } = conversation;
        const unnamed = messages.some(message => !Object.hasOwn(memberNames, message.from));
        const contacts = unnamed ? await readContacts(target, owner) : undefined;
        verify();
        const names = new Map(contacts?.flatMap(contact => contact.name ? [[contact.id, contact.name]] : []));
        for (const message of messages) {
          message.sender = message.from;
          message.senderName = (Object.hasOwn(memberNames, message.from) ? memberNames[message.from] : names.get(message.from)) ?? message.from;
        }
      }
      if (newest && newest.seq > (previews.get(id)?.seq ?? 0)) previews.set(id, preview(newest));
      return { messages: messages.map(withoutSeq), unread: conversation.unread, ...(newest ? { newestSeq: newest.seq } : {}) };
    },

    /** The owner opened the conversation: acknowledge exactly the sequence it
     * showed (`pf msg ack --seq`), never a later unseen one. */
    async markRead(target: Target, id: string, seq: number, verify: Verify) {
      const { conversation } = await listed(target, id, verify);
      if (!conversation) throw new PfError('HTTP-404', conversationMissing);
      if (!conversation.unread) return { unread: 0 };
      const ack = await hub.ack(target, id, seq);
      verify();
      if (conversation.kind === 'group' && gone(ack)) dropGroup(id);
      if (answer(ack)?.ok !== true) throw new PfError('HTTP-502', readUnavailable);
      // Messages after the shown sequence stay unread; the next listing counts them.
      return { unread: seq >= conversation.lastSeq ? 0 : conversation.unread };
    },

    /** `draftOf`: the conversation of the draft the text began as; `marked`: it goes out as an AI's. */
    async send(target: Target, input: SendInput, draftOf: string | undefined, marked: boolean, verify: Verify) {
      const key = 'to' in input ? input.to : input.conversation;
      const { text } = input;
      if (sends.has(key)) throw new PfError('HTTP-409', '此收件人已有发送请求正在处理。');
      sends.add(key);
      try {
        const { owner } = await readOwner(target);
        verify();
        if (!owner) throw new PfError('HTTP-503', identityUnavailable);
        let existing: Listed | undefined;
        let conversations: Listed[] | undefined;
        let send: { to: string; conversation_id: string };
        if ('to' in input) {
          if (input.to === owner) throw new PfError('HTTP-400', '不能给自己发送团队消息。');
          let contacts: Contact[] | undefined;
          [contacts, conversations] = await Promise.all([readContacts(target, owner), readConversations(target, owner)]);
          verify();
          existing = conversations?.find(c => c.kind === 'direct' && c.peer === input.to);
          const isContact = contacts?.some(contact => contact.id === input.to) === true;
          if (!existing && !isContact) {
            if (!contacts || !conversations) throw new PfError('HTTP-503', '无法核实收件人。');
            throw new PfError('HTTP-403', '只能向联系人或已有私聊的对方发送消息。');
          }
          send = { to: input.to, conversation_id: '' };
        } else {
          conversations = await readConversations(target, owner);
          verify();
          if (!conversations) throw new PfError('HTTP-503', conversationsUnavailable);
          existing = conversations.find(c => c.id === input.conversation);
          if (!existing) throw new PfError('HTTP-404', groupGone);
          if (existing.kind !== 'group') throw new PfError('HTTP-400', '私聊请按联系人 ID 发送。');
          send = { to: '', conversation_id: input.conversation };
        }
        if (draftOf !== undefined && !conversations) throw new PfError('HTTP-503', conversationsUnavailable);
        if (draftOf !== undefined && draftOf !== existing?.id) throw new PfError('HTTP-400', draftElsewhere);

        const result = await hub.send(target, { ...send, text, ...(input.replyTo && { reply_to: input.replyTo }),
          ...(marked && { ai_drafted: true }), ...(input.images && { images: input.images }) });
        try {
          verify();
        } catch (error) {
          if (error instanceof PfError) throw new PfError(error.code, error.detail, unknownOutcome);
          throw error;
        }
        // A refusal that wrote nothing: a group deleted or left elsewhere.
        if ('conversation' in input && gone(result)) dropGroup(input.conversation);
        const raw = answer(result);
        const id = raw?.conversation_id;
        // The send receipt has no recipient field, so pin it to the known conversation:
        // the group, or the direct one with the recipient (a new one when none is listed).
        const pinned = 'to' in input
          ? (!existing || existing.id === id) && !conversations?.some(c => c.id === id && !(c.kind === 'direct' && c.peer === input.to))
          : existing?.id === id;
        if (token(id, conversationId) && pinned) {
          const message = projectMessage(raw, id, owner, sender => sender === owner);
          if (message?.mine && message.text === text) {
            if (input.replyTo && !message.replyTo) message.replyTo = input.replyTo;
            if (message.seq > (previews.get(id)?.seq ?? 0)) previews.set(id, preview(message));
            const sent = withoutSeq(message);
            if (existing?.kind === 'group') {
              sent.sender = owner;
              sent.senderName = existing.memberNames[owner] ?? owner;
            }
            return { message: sent, conversationId: id };
          }
        }
        // A timeout, a refusal or an unusable receipt cannot undo the upstream write.
        throw new PfError('HTTP-502', sendUnknown, unknownOutcome);
      } finally {
        sends.delete(key);
      }
    },

    async readImage(target: Target, message: string, image: string) {
      const result = await hub.image(target, message, image);
      if (!(result instanceof PfRefusal)) return result;
      throw gone(result) ? new PfError('HTTP-404', imageGone) : new PfError('HTTP-502', imageUnavailable);
    },

    /** Only the message's sender deletes an image of it, for everyone and for good. */
    async deleteImage(target: Target, message: string, image: string) {
      const result = await hub.deleteImage(target, message, image);
      if (answer(result)?.ok === true) return { deleted: true };
      if (declined(result) && result.code === 'AUTH-403') throw new PfError('HTTP-403', '只能删除自己发的图片。');
      throw gone(result) ? new PfError('HTTP-404', imageGone) : new PfError('HTTP-502', imageDeleteUnknown, unknownOutcome);
    },

    /** `pf msg group create`: the owner creates the group and is its first member. */
    async createGroup(target: Target, input: { name: string; members: string[] }, verify: Verify) {
      const { owner } = await readOwner(target);
      verify();
      if (!owner) throw new PfError('HTTP-503', identityUnavailable);
      if (input.members.includes(owner)) throw new PfError('HTTP-400', '群成员不需要包含自己。');
      const result = await hub.create(target, input);
      verify();
      const value = answer(result);
      const created = value ? groupRow(value, owner) : undefined;
      if (created && created.createdBy === owner) return { conversation: created };
      throw groupRefusal(result) ?? new PfError('HTTP-502', createUnknown, unknownOutcome);
    },

    /** `pf msg group delete`: only the group's creator deletes it, its messages included. */
    async deleteGroup(target: Target, id: string, verify: Verify) {
      await ownGroup(target, id, verify, '删除群聊');
      const result = await hub.remove(target, id);
      verify();
      if (declined(result) && result.code === 'CORE-404') dropGroup(id);
      if (answer(result)?.ok === true) {
        previews.delete(id);
        return { deleted: true };
      }
      throw groupRefusal(result) ?? new PfError('HTTP-502', deleteUnknown, unknownOutcome);
    },

    /** Only the group's creator adds members; whoever is in it already stays as they are. */
    async addMembers(target: Target, id: string, members: string[], verify: Verify) {
      const owner = await ownGroup(target, id, verify, '给群聊加人');
      const result = await hub.addMembers(target, id, members);
      verify();
      const value = answer(result), group = value ? groupRow(value, owner) : undefined;
      if (group?.id === id) return { conversation: group };
      throw groupRefusal(result) ?? new PfError('HTTP-502', membersUnknown, unknownOutcome);
    },

    /** Only the group's creator takes a member out. AIHub does not answer the members left: the page reads them again. */
    async removeMember(target: Target, id: string, user: string, verify: Verify) {
      await ownGroup(target, id, verify, '从群聊移人');
      const result = await hub.removeMember(target, id, user);
      verify();
      if (answer(result)?.ok === true) return { ok: true };
      // An AIHub that cannot remove members has no such route.
      if (declined(result) && result.code === 'HTTP-404') throw new PfError('HTTP-409', removalUnsupported);
      throw groupRefusal(result) ?? new PfError('HTTP-502', membersUnknown, unknownOutcome);
    },

    async leaveGroup(target: Target, id: string, verify: Verify) {
      const { conversation } = await listed(target, id, verify);
      if (!conversation) dropGroup(id);
      if (conversation.kind !== 'group') throw new PfError('HTTP-400', '只能退出群聊。');
      const result = await hub.leave(target, id);
      verify();
      if (gone(result)) dropGroup(id);
      if (answer(result)?.ok === true) {
        previews.delete(id);
        return { left: true };
      }
      throw groupRefusal(result) ?? new PfError('HTTP-502', membersUnknown, unknownOutcome);
    },
  };
}

type TeamInput = { profile: string; verify: Verify; resolve(): Promise<Omit<Target, 'signal'>> };
export type TeamSendRequest = TeamInput & Write & { key?: string; session: string };
type WithId = { id: string };
type WithImage = { message: string; image: string };
type Write = { body: Data };
type Cell = ReturnType<typeof createTeamCell>;

export function createTeam(connect: (profile: string) => TeamHub, { version, drafts }: TeamPorts) {
  const cells = new Map<string, Cell>();
  const requests = new Map<string, { fingerprint: string; receipt: Promise<Data>; expiresAt: number }>();

  /** Why the AIHub takes no images; none once its version is known to. */
  function imagesUnavailable(profile: string): string | undefined {
    const known = version(profile);
    if (known === null) return imagesUnconfirmed;
    if (known < MessageImagesVersion) return imagesUnsupported;
  }

  function operation<I extends TeamInput, R extends Data = Data>(prepare: (input: I) => (cell: Cell, target: Target) => Promise<R>, listing = false) {
    return async (_principal: Principal, input: I, signal: AbortSignal): Promise<R> => {
      const { profile, verify } = input;
      if ('id' in input && !token(input.id, conversationId)) throw new PfError('HTTP-400', '团队会话 ID 无效。');
      const invoke = prepare(input);
      let resolved;
      try { resolved = await input.resolve(); } catch (error) {
        verify();
        if (!listing || !(error instanceof PfError) || error.httpStatus !== 503) throw error;
        return { owner: null, contacts: [], conversations: [], projects: [], unavailable: error.detail } as Data as R;
      }
      verify();
      let cell = cells.get(profile);
      if (!cell) cells.set(profile, cell = createTeamCell(connect(profile)));
      const result = await invoke(cell, { ...resolved, signal });
      verify();
      return result;
    };
  }

  const send = operation<TeamSendRequest>(({ body: raw, key, profile, session, verify }) => {
    if (!key || !requestId.test(key)) throw new PfError('HTTP-400', '团队消息需要有效的请求 ID。');
    const input = validSend(raw);
    return (cell, target) => {
      const now = Date.now();
      for (const [saved, request] of requests) if (request.expiresAt <= now) requests.delete(saved);
      const saved = `${session}:${profile}:${key.toLowerCase()}`;
      const fingerprint = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
      let request = requests.get(saved);
      if (request && request.fingerprint !== fingerprint) throw new PfError('HTTP-409', '此请求 ID 已用于另一条团队消息。');
      if (!request) {
        if (requests.size >= messageRetryLimit) throw new PfError('HTTP-429', '发送请求过多，请稍后再试。');
        const noImages = input.images && imagesUnavailable(profile);
        if (noImages) throw new PfError('HTTP-409', noImages);
        // the receipt answers this request's retries too: no request's end takes its calls out of the queue
        const id = raw.draft as string | undefined, draft = id === undefined ? undefined : drafts.find(id);
        if (id !== undefined && draft?.profile !== profile) throw new PfError('HTTP-400', draftElsewhere);
        // A text the session wrote is an AI's whenever it goes out: after the chat was handed over again, and a second time.
        const written = draft?.text !== undefined, marks = (version(profile) ?? AgentMailVersion) >= AgentMailVersion;
        const receipt = cell.send({ cwd: target.cwd, projects: target.projects }, input, draft?.conversation, written && marks, verify).then(sent => {
          if (written && draft.state !== 'sent') drafts.sent(id!);
          return sent;
        });
        const pending = { fingerprint, receipt, expiresAt: Infinity };
        const expire = () => { pending.expiresAt = Date.now() + messageRetryWindowMs; };
        void receipt.then(expire, expire);
        requests.set(saved, pending);
        request = pending;
      }
      return request.receipt;
    };
  });

  function withImage<R extends Data>(run: (cell: Cell, target: Target, message: string, image: string) => Promise<R>) {
    return operation<TeamInput & WithImage, R>(({ message, image }) => {
      if (!token(message, messageId) || !token(image, imageId)) throw new PfError('HTTP-400', '图片编号无效。');
      return (cell, target) => run(cell, target, message, image);
    });
  }

  return {
    send,
    readImage: withImage((cell, target, message, image) => cell.readImage(target, message, image)),
    deleteImage: withImage((cell, target, message, image) => cell.deleteImage(target, message, image)),
    // `outdated`: the AIHub drops the mark of a session's text, and shows newcomers of a group what was written before them.
    list: operation<TeamInput>(({ profile, verify }) => async (cell, target) => ({ ...await cell.list(target, verify),
      ...((version(profile) ?? AgentMailVersion) < AgentMailVersion && { outdated: true }),
      ...(imagesUnavailable(profile) && { imagesUnavailable: imagesUnavailable(profile) }) }), true),
    show: operation<TeamInput & WithId>(({ id, verify }) => (cell, target) => cell.show(target, id, verify)),
    markRead: operation<TeamInput & WithId & Write>(({ id, body, verify }) => {
      const seq = validRead(body);
      return (cell, target) => cell.markRead(target, id, seq, verify);
    }),
    createGroup: operation<TeamInput & Write>(({ body, verify }) => {
      const group = validGroup(body);
      return (cell, target) => cell.createGroup(target, group, verify);
    }),
    deleteGroup: operation<TeamInput & WithId>(({ id, verify }) => (cell, target) => cell.deleteGroup(target, id, verify)),
    addMembers: operation<TeamInput & WithId & Write>(({ id, body, verify }) => {
      const { members } = body;
      if (Object.keys(body).length !== 1 || !validMembers(members)) throw new PfError('HTTP-400', `请选择 1–${groupMaxMembers - 1} 位不重复的成员。`);
      return (cell, target) => cell.addMembers(target, id, members, verify);
    }),
    removeMember: operation<TeamInput & WithId & { user: string }>(({ id, user, verify }) => {
      if (!token(user, userId)) throw new PfError('HTTP-400', '成员 ID 无效。');
      return (cell, target) => cell.removeMember(target, id, user, verify);
    }),
    leaveGroup: operation<TeamInput & WithId>(({ id, verify }) => (cell, target) => cell.leaveGroup(target, id, verify)),
  };
}
