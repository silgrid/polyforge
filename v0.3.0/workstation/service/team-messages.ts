import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { cellOutOfScope, isProfile, scopePairs, scopeUnavailable, workspaceParam } from './data-scope.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { runPf } from './pf-run.ts';
import type { RouteHandler, WorkspaceScope } from './workspace-index.ts';

const textMaxBytes = 4096; // internal/common/api/messaging.go
const sendRequestBytes = 32 * 1024;
const readRequestBytes = 1024;
const groupRequestBytes = 16 * 1024;
const groupNameBytes = 128; // AIHub: a group name of at most 128 bytes
const groupMaxMembers = 64; // AIHub: at most 64 members, the creator included
const historyLimit = 50;
const newestBefore = '9223372036854775807'; // pf's int64 --before cursor
const readTimeoutMs = 5000;
const previewTimeoutMs = 3000;
const sendTimeoutMs = 8000;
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
const conversationId = /^conv_[A-Za-z0-9_]{1,123}$/;
const messageId = /^msg_[A-Za-z0-9_]{1,124}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const requestId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

const identityUnavailable = '无法核实团队消息账号。';
const contactsUnavailable = '当前无法读取团队联系人。';
const conversationsUnavailable = '当前无法读取团队会话。';
const historyUnavailable = '当前无法读取会话正文。';
const projectsUnavailable = '当前无法读取项目成员。';
const readUnavailable = '当前无法标记团队会话已读。';
const sendUnknown = '无法确认消息是否已发送。请先检查会话记录。';
const conversationMissing = '未找到当前账号的团队会话。';
const groupGone = '此群聊已删除或你已不在群内。';
// Transition: an AIHub without polyforge#288 has no POST /api/v1/conversations; pf reports its router's untyped 405
// (or a proxy's untyped 404) as HTTP-405 (HTTP-404), exit 1. Delete condition: once the PUBLIC AIHub deploys a
// version that includes polyforge#288/#290.
const groupsUnsupported = '此 Cell 连接的 AIHub 版本过旧，暂不支持群聊。';
const hubWithoutGroups = /^HTTP-40[45]$/;
const createUnknown = '无法确认群聊是否已创建。请先刷新团队消息核对。';
const deleteUnknown = '无法确认群聊是否已删除。请先刷新团队消息核对。';

type Contact = { id: string; name: string };
type Preview = { text: string; createdAt: string; mine: boolean };
type Direct = { id: string; kind: 'direct'; peer: string; name: string; unread: number; last?: Preview };
type Group = {
  id: string; kind: 'group'; name: string; members: string[]; memberNames: Record<string, string>; createdBy: string;
  unread: number; last?: Preview;
};
type Conversation = Direct | Group;
type Listed = Conversation & { lastSeq: number };
/** sender and senderName are set on group messages: a group has more than one other side. */
type Message = { id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; sender?: string; senderName?: string };
type Sequenced = Message & { seq: number; from: string };
type Project = { name: string; members: string[] };
type Verify = () => void;
/** One (Cell, workspace) request: pf runs with --profile in cwd; projects are the Cell's projects in scope. */
type Target = Readonly<{ cwd: string; projects: readonly string[] }>;
// refused: pf exited 1 and declined (typed code, or a local usage error).
// failed: anything else (missing pf, timeout, unreadable output, other exit), where a write's outcome is unknown.
type Run =
  | { kind: 'json'; value: Data | undefined }
  | { kind: 'refused'; code?: string; detail?: string }
  | { kind: 'failed' };
type SendInput = { to: string; text: string } | { conversation: string; text: string };

function bounded(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length <= maxBytes && value.isWellFormed() && Buffer.byteLength(value) <= maxBytes;
}

function token(value: unknown, pattern: RegExp): value is string {
  return bounded(value, 128) && !controls.test(value) && pattern.test(value);
}

function label(value: unknown): string {
  return bounded(value, 1024) && !controls.test(value) ? value.trim() : '';
}

function messageText(value: unknown): value is string {
  return bounded(value, textMaxBytes) && !!value.trim() && !value.includes('\0');
}

function createdAt(value: unknown): value is string {
  if (!token(value, timestamp)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A group answer of AIHub that the request may not see (deleted, or the owner left it elsewhere). */
function gone(result: Run): boolean {
  return result.kind === 'refused' && (result.code === 'CORE-404' || result.code === 'AUTH-403');
}

/** pf's own refusal text, one line, for a group write pf refused. */
function pfText(result: Run): string | undefined {
  if (result.kind !== 'refused' || !result.detail) return;
  const detail = result.detail.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 2000);
  return result.code ? `${result.code}: ${detail}` : detail;
}

function projectMessage(raw: unknown, conv: string, owner: string, sender: (id: string) => boolean): Sequenced | undefined {
  const row = record(raw);
  if (!row || row.conversation_id !== conv || !token(row.id, messageId) || !bounded(row.text, textMaxBytes) || !row.text
      || !token(row.sender_id, userId) || !sender(row.sender_id)
      || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1 || !createdAt(row.created_at)) return;
  const message: Sequenced = {
    id: row.id, text: row.text, createdAt: row.created_at, mine: row.sender_id === owner, seq: row.seq, from: row.sender_id,
  };
  if (bounded(row.about_wi, 200) && row.about_wi && !controls.test(row.about_wi)) message.aboutWi = row.about_wi;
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

function preview(message: Sequenced): Preview & { seq: number } {
  const chars = Array.from(message.text.replace(/\s+/g, ' ').trim());
  const text = chars.length > previewChars ? `${chars.slice(0, previewChars).join('')}…` : chars.join('');
  return { text, createdAt: message.createdAt, mine: message.mine, seq: message.seq };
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
  const unread = row.unread === undefined ? 0 : count(row.unread); // Go omitempty for zero
  if (unread === undefined) return;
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
  const unread = row.unread === undefined ? 0 : count(row.unread);
  if (unread === undefined) return;
  const names = record(row.member_names);
  return { id: row.id, kind: 'direct', peer, name: names && Object.hasOwn(names, peer) ? label(names[peer]) : '', unread };
}

function validSend(input: Data): SendInput {
  const { to, conversation, text } = input;
  if (Object.keys(input).length !== 2 || !messageText(text) ||
      (to !== undefined ? !token(to, userId) : !token(conversation, conversationId))) {
    throw new HttpError(400, '请提供有效的联系人 ID 或群聊 ID，以及非空正文（最多 4096 字节）。');
  }
  return to !== undefined ? { to: to as string, text } : { conversation: conversation as string, text };
}

function validRead(input: Data): number {
  const { seq } = input;
  if (Object.keys(input).length !== 1 || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
    throw new HttpError(400, '请提供有效的已读消息序号。');
  }
  return seq;
}

function validGroup(input: Data): { name: string; members: string[] } {
  const { name, members } = input;
  if (Object.keys(input).length !== 2 || typeof name !== 'string' || !name.trim() || !bounded(name.trim(), groupNameBytes) ||
      controls.test(name) || !Array.isArray(members) || members.length < 1 || members.length >= groupMaxMembers ||
      !members.every(member => token(member, userId)) || new Set(members).size !== members.length) {
    throw new HttpError(400, `请提供群名（最多 ${groupNameBytes} 字节）和 1–${groupMaxMembers - 1} 位不重复的成员。`);
  }
  return { name: name.trim(), members: members as string[] };
}

/** One Cell's team messages: its own identity, previews and in-flight sends. */
function createTeamCell(pf: string, profile: string) {
  const sends = new Set<string>();

  async function exec(target: Target, args: string[], timeout = readTimeoutMs): Promise<Run> {
    if (!isAbsolute(pf) || pf.includes('\0') || !isAbsolute(target.cwd)) return { kind: 'failed' };
    const result = await runPf(pf, ['--profile', profile, '--json', ...args], { cwd: target.cwd, timeoutMs: timeout });
    if (result.kind === 'json') return { kind: 'json', value: record(result.value) };
    // An exit 0 whose stdout does not parse is an unusable answer, not a refusal.
    if (result.kind === 'refused' && result.exit === 0) return { kind: 'json', value: undefined };
    if (result.kind !== 'refused' || result.exit !== 1) return { kind: 'failed' };
    return { kind: 'refused', ...(result.code ? { code: result.code } : {}), detail: result.detail };
  }

  async function run(target: Target, args: string[], timeout = readTimeoutMs): Promise<Data | undefined> {
    const result = await exec(target, args, timeout);
    return result.kind === 'json' ? result.value : undefined;
  }

  async function readOwner(target: Target): Promise<string | undefined> {
    const row = await run(target, ['config', 'get', 'user_id']);
    if (row?.key === 'user_id' && row.source === 'file' && token(row.value, userId)) return row.value;
  }

  async function readContacts(target: Target, owner: string): Promise<Contact[] | undefined> {
    const raw = await run(target, ['msg', 'contacts']);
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
    const raw = await run(target, ['msg', 'list']);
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
    const owner = await readOwner(target);
    verify();
    if (!owner) throw new HttpError(503, identityUnavailable);
    const conversations = await readConversations(target, owner);
    verify();
    if (!conversations) throw new HttpError(503, conversationsUnavailable);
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
      const result = await exec(target, ['msg', 'list', '--conversation', conversation.id, '--before', newestBefore, '--limit', '1'],
        previewTimeoutMs);
      if (conversation.kind === 'group' && gone(result)) dropped.add(conversation.id);
      const raw = result.kind === 'json' ? result.value : undefined;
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
      const raw = await run(target, ['projects', 'get', name]);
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
    throw new HttpError(404, groupGone);
  }

  return {
    async list(target: Target, verify: Verify) {
      const owner = await readOwner(target);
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
      if (!conversation) throw new HttpError(404, conversationMissing);
      const result = await exec(target, ['msg', 'list', '--conversation', id, '--before', newestBefore, '--limit', String(historyLimit)]);
      verify();
      if (conversation.kind === 'group' && gone(result)) dropGroup(id);
      const raw = result.kind === 'json' ? result.value : undefined;
      if (!Array.isArray(raw?.messages) || raw.messages.length > historyLimit) throw new HttpError(502, historyUnavailable);
      const messages: Sequenced[] = [];
      const ids = new Set<string>();
      let newest: Sequenced | undefined;
      for (const row of raw.messages) {
        const message = projectMessage(row, id, owner, senders(conversation, owner));
        if (!message || ids.has(message.id)) throw new HttpError(502, historyUnavailable);
        ids.add(message.id);
        messages.push(message);
        if (!newest || message.seq > newest.seq) newest = message;
      }
      if (conversation.kind === 'group') {
        // A member who left the group is no longer in member_names: fall back to the contacts, then to the id.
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
      if (!conversation) throw new HttpError(404, conversationMissing);
      if (!conversation.unread) return { unread: 0 };
      const ack = await exec(target, ['msg', 'ack', id, '--seq', String(seq)]);
      verify();
      if (conversation.kind === 'group' && gone(ack)) dropGroup(id);
      if (ack.kind !== 'json' || ack.value?.ok !== true) throw new HttpError(502, readUnavailable);
      // Messages after the shown sequence stay unread; the next listing counts them.
      return { unread: seq >= conversation.lastSeq ? 0 : conversation.unread };
    },

    async send(target: Target, input: SendInput, verify: Verify) {
      const key = 'to' in input ? input.to : input.conversation;
      const { text } = input;
      if (sends.has(key)) throw new HttpError(409, '此收件人已有发送请求正在处理。');
      sends.add(key);
      try {
        const owner = await readOwner(target);
        verify();
        if (!owner) throw new HttpError(503, identityUnavailable);
        let existing: Listed | undefined;
        let conversations: Listed[] | undefined;
        let args: string[];
        if ('to' in input) {
          if (input.to === owner) throw new HttpError(400, '不能给自己发送团队消息。');
          let contacts: Contact[] | undefined;
          [contacts, conversations] = await Promise.all([readContacts(target, owner), readConversations(target, owner)]);
          verify();
          existing = conversations?.find(c => c.kind === 'direct' && c.peer === input.to);
          if (!existing && !contacts?.some(contact => contact.id === input.to)) {
            if (!contacts || !conversations) throw new HttpError(503, '当前无法核实团队消息收件人。');
            throw new HttpError(403, '只能向联系人或已有私聊的对方发送消息。');
          }
          // Go's string flags take the next argv entry literally.
          args = ['msg', 'send', '--to', input.to, '--text', text];
        } else {
          conversations = await readConversations(target, owner);
          verify();
          if (!conversations) throw new HttpError(503, conversationsUnavailable);
          existing = conversations.find(c => c.id === input.conversation);
          if (!existing) throw new HttpError(404, groupGone);
          if (existing.kind !== 'group') throw new HttpError(400, '私聊请按联系人 ID 发送。');
          args = ['msg', 'send', '--conversation', input.conversation, '--text', text];
        }

        const result = await exec(target, args, sendTimeoutMs);
        try {
          verify();
        } catch (error) {
          if (error instanceof HttpError) throw new HttpError(error.status, error.message, { outcomeUnknown: true });
          throw error;
        }
        // A refusal that wrote nothing: a group deleted or left elsewhere.
        if ('conversation' in input && gone(result)) dropGroup(input.conversation);
        const raw = result.kind === 'json' ? result.value : undefined;
        const id = raw?.conversation_id;
        // The send receipt has no recipient field, so pin it to the known conversation:
        // the group, or the direct one with the recipient (a new one when none is listed).
        const pinned = 'to' in input
          ? (!existing || existing.id === id) && !conversations?.some(c => c.id === id && !(c.kind === 'direct' && c.peer === input.to))
          : existing?.id === id;
        if (token(id, conversationId) && pinned) {
          const message = projectMessage(raw, id, owner, sender => sender === owner);
          if (message?.mine && message.text === text) {
            if (message.seq > (previews.get(id)?.seq ?? 0)) previews.set(id, preview(message));
            const sent = withoutSeq(message);
            if (existing?.kind === 'group') {
              sent.sender = owner;
              sent.senderName = existing.memberNames[owner] ?? owner;
            }
            return { message: sent, conversationId: id };
          }
        }
        // A timeout, failed subprocess, or unusable receipt cannot undo the upstream write.
        throw new HttpError(502, sendUnknown, { outcomeUnknown: true });
      } finally {
        sends.delete(key);
      }
    },

    /** `pf msg group create`: the owner creates the group and is its first member. */
    async createGroup(target: Target, input: { name: string; members: string[] }, verify: Verify) {
      const owner = await readOwner(target);
      verify();
      if (!owner) throw new HttpError(503, identityUnavailable);
      if (input.members.includes(owner)) throw new HttpError(400, '群成员不需要包含自己。');
      const result = await exec(target, ['msg', 'group', 'create', '--name', input.name,
        ...input.members.flatMap(member => ['--member', member])], sendTimeoutMs);
      verify();
      // Transition: delete once the PUBLIC AIHub deploys a version that includes polyforge#288/#290 (see groupsUnsupported).
      if (result.kind === 'refused' && hubWithoutGroups.test(result.code ?? '')) {
        throw new HttpError(501, groupsUnsupported, { unsupported: true });
      }
      const created = result.kind === 'json' && result.value ? groupRow(result.value, owner) : undefined;
      if (created && created.createdBy === owner) return { conversation: created };
      const refusal = pfText(result);
      if (refusal) throw new HttpError(502, refusal);
      throw new HttpError(502, createUnknown, { outcomeUnknown: true });
    },

    /** `pf msg group delete`: only the group's creator deletes it, its messages included. */
    async deleteGroup(target: Target, id: string, verify: Verify) {
      const { owner, conversation } = await listed(target, id, verify);
      if (!conversation) dropGroup(id);
      if (conversation.kind !== 'group') throw new HttpError(400, '只能删除群聊。');
      if (conversation.createdBy !== owner) throw new HttpError(403, '只有群的创建者可以删除群聊。');
      const result = await exec(target, ['msg', 'group', 'delete', id], sendTimeoutMs);
      verify();
      if (result.kind === 'refused' && result.code === 'CORE-404') dropGroup(id);
      if (result.kind === 'refused' && result.code === 'AUTH-403') throw new HttpError(403, pfText(result) ?? '只有群的创建者可以删除群聊。');
      if (result.kind === 'json' && result.value?.ok === true) {
        previews.delete(id);
        return { deleted: true };
      }
      const refusal = pfText(result);
      if (refusal) throw new HttpError(502, refusal);
      throw new HttpError(502, deleteUnknown, { outcomeUnknown: true });
    },
  };
}

/**
 * /api/team-messages[/<conv>[/read]] and /api/team-groups[/<conv>], always
 * ?profile=[&workspace=]: the messages of one Cell that has a pair in the
 * request's scope. Each Cell gets its own instance on first use.
 */
export function createTeamMessagesRoute(pf: string, scope: WorkspaceScope): RouteHandler {
  const cells = new Map<string, ReturnType<typeof createTeamCell>>();
  const requests = new Map<string, { fingerprint: string; receipt: Promise<Data>; expiresAt: number }>();

  return async (req, res, url, { token: session, verify }) => {
    const messagesRoute = /^\/api\/team-messages(?:\/([^/]+)(\/read)?)?$/.exec(url.pathname);
    const groupsRoute = messagesRoute ? null : /^\/api\/team-groups(?:\/([^/]+))?$/.exec(url.pathname);
    if (!messagesRoute && !groupsRoute) return false;
    const { method } = req;
    const [, id, read] = messagesRoute ?? groupsRoute ?? [];
    if (messagesRoute ? (read ? method !== 'POST' : method !== 'GET' && (method !== 'POST' || id))
      : (id ? method !== 'DELETE' : method !== 'POST')) throw new HttpError(405, 'Method not allowed.');
    const query = url.searchParams;
    for (const key of query.keys()) {
      if ((key !== 'profile' && key !== 'workspace') || query.getAll(key).length !== 1) {
        throw new HttpError(400, '团队消息接口只接受 profile 与 workspace 查询参数。');
      }
    }
    const profile = query.get('profile');
    if (!isProfile(profile)) throw new HttpError(400, '请指定有效的 Cell。');
    const workspace = workspaceParam(query.get('workspace'));
    if (id !== undefined && !token(id, conversationId)) throw new HttpError(400, '团队会话 ID 无效。');

    // Everything the browser sends is checked before the scope or pf is read.
    let action: (cell: ReturnType<typeof createTeamCell>, target: Target) => Promise<Data>;
    if (groupsRoute) {
      if (id) action = (cell, target) => cell.deleteGroup(target, id, verify);
      else {
        const group = validGroup(await readJson(req, groupRequestBytes));
        verify();
        action = (cell, target) => cell.createGroup(target, group, verify);
      }
    } else if (read) {
      const seq = validRead(await readJson(req, readRequestBytes));
      verify();
      action = (cell, target) => cell.markRead(target, id, seq, verify);
    } else if (method === 'POST') {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !requestId.test(key)) throw new HttpError(400, '团队消息需要有效的请求 ID。');
      const raw = await readJson(req, sendRequestBytes);
      const input = validSend(raw);
      verify();
      action = (cell, target) => {
        const now = Date.now();
        for (const [saved, request] of requests) if (request.expiresAt <= now) requests.delete(saved);
        const saved = `${session}:${profile}:${key.toLowerCase()}`;
        const fingerprint = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
        let request = requests.get(saved);
        if (request && request.fingerprint !== fingerprint) throw new HttpError(409, '此请求 ID 已用于另一条团队消息。');
        if (!request) {
          if (requests.size >= messageRetryLimit) throw new HttpError(429, '发送请求过多，请稍后再试。');
          const receipt = cell.send(target, input, verify);
          const pending = { fingerprint, receipt, expiresAt: Infinity };
          const expire = () => { pending.expiresAt = Date.now() + messageRetryWindowMs; };
          void receipt.then(expire, expire);
          requests.set(saved, pending);
          request = pending;
        }
        return request.receipt;
      };
    } else if (id) {
      action = (cell, target) => cell.show(target, id, verify);
    } else {
      action = (cell, target) => cell.list(target, verify);
    }

    const pairs = await scopePairs(scope, workspace);
    verify();
    if (!pairs) {
      if (method !== 'GET' || id) throw new HttpError(503, scopeUnavailable);
      json(res, 200, { owner: null, contacts: [], conversations: [], projects: [], unavailable: scopeUnavailable });
      return true;
    }
    const mine = pairs.filter(pair => pair.profile === profile);
    if (!mine.length) throw new HttpError(403, cellOutOfScope);
    const target: Target = { cwd: mine[0].workspace, projects: [...new Set(mine.map(pair => pair.project))] };
    let cell = cells.get(profile);
    if (!cell) cells.set(profile, cell = createTeamCell(pf, profile));
    const result = await action(cell, target);
    verify();
    json(res, 200, result);
    return true;
  };
}
