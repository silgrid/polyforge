import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { api } from '@polyforge/contract/host';
import { canonicalAgentAddress, parseAddress, type ParsedAddress } from '@polyforge/contract';
import { AgentMailVersion } from '@polyforge/hub/host';
import { AihubTransportError, AihubDecodeError, AihubError, decodeStruct, machineNotRegistered, type AihubClient } from '@polyforge/hub';
import { asPfError, errorText, PfError } from '@polyforge/kernel';
import type { createMailbox, LocalActor, LocalAddress, LocalMessageStatus, LocalSendInput, LocalSendResult, HubAddress } from './mailbox/index.ts';
import { notStarter } from './mailbox/rounds.ts';
import { outbox, type Outgoing } from './mailbox/outbox.ts';

/** AIHub: the longest letter, in bytes. */
const letterMaxBytes = 16 * 1024;
/** Activity alone is reported at most this often; whatever teammates see of a session, at once. */
const activityMs = 10 * 60_000;
const firstRetryMs = 1_000, lastRetryMs = 60_000;
const settleMs = 300;

/** What one AIHub connection lends the post office. */
export type HubLine = {
  client: Pick<AihubClient, 'reportAgents' | 'sendAgentLetter' | 'reportMail' | 'getMessage' | 'projectContacts' | 'getWorkItem' | 'setRoundDone' | 'listAgents' |
    'agentConversations' | 'listMessages'>;
  /** This host's machine id there. */
  machine: string;
  /** The machine_face_version of the last heartbeat answer; null before the first one. */
  version(): number | null;
  /** The AIHub user this host works for. */
  user(): string;
  /** The host's own AIHub: no other host is on it. */
  builtin: boolean;
};
export type PostOfficePorts = {
  state: string;
  mailbox: ReturnType<typeof createMailbox>;
  log(line: string): void;
  /** The ordinary sessions this connection registers; undefined until its sessions and workspaces are read. */
  agents(profile: string): api.AgentRow[] | undefined;
  /**
   * The mailbox of a ticket's butler on this host; the box its project's butlers share while the ticket is claimed here
   * and its run is not open yet; `ended` for a finished ticket, undefined for one that is not here.
   */
  butler(profile: string, wi: string): LocalAddress | 'ended' | undefined;
  now?(): number;
  /** How long a command waits for AIHub's answer: `send` then leaves the letter to be sent later. */
  answerMs?: number;
};
export type PostInput = { to: string; text: string; profile?: string } & Pick<LocalSendInput, 'ref' | 'options' | 'inputId' | 'scope' | 'workItem' | 'step'>;
export type PostResult = Omit<LocalSendResult, 'to' | 'from'> & { from: string; to: string };
/** What narrows the agents AIHub is asked for: a session's name or `butler`, a ticket by id or slug, a project. */
export type AgentSearch = { name?: string; wi?: string; project?: string };
/** One AIHub's part of a listing: its most recently active agents of other hosts, or why it has none to give. */
export type AgentsThere = { profile: string; user: string; agents: api.AgentEntry[]; more: boolean; missing?: string };
/** One AIHub's part of the owner's rounds: as many of each state as asked for, and how many there are; or why it has none to give. */
export type RoundsThere = {
  profile: string; machine: string; user: string; missing?: string;
  rows: Record<RoundFilter, RoundThere[]>; total: Record<RoundFilter, number>;
};
/** `writer`: the side that wrote last, asked for where the two sides alone do not tell which of them waits. */
export type RoundThere = api.AgentConversation & { writer?: 'from' | 'to' };
/** The states AIHub pages through each on its own: `open` is every one but the other two. */
export type RoundFilter = 'pending' | 'open' | 'done';
/** How long the page's list waits for an AIHub before it shows the rest without it. */
const pageAnswerMs = 3_000;
/** The most rounds or letters AIHub answers at once. */
const pageRows = 200;
export type PostOffice = ReturnType<typeof createPostOffice>;

type Writer = { from: string; box: LocalAddress; wi?: string };
type Line = HubLine & {
  profile: string; box: ReturnType<typeof outbox>;
  /** What was last registered, less the activity; the activity; and when. */
  known?: string; active?: string; at: number;
  registering: Promise<void>; sending: Promise<void>;
  /** The senders over their limit, each until when. */
  held: Map<string, number>;
  retryMs: number; retry?: NodeJS.Timeout; stopped: boolean;
  /** It answered that it has no such route: too old, whether or not it takes this host's heartbeats. */
  lacks?: boolean;
};
const oldHub = ({ profile }: Line) => `AIHub「${profile}」版本太旧，要先升级`;
const tooOld = (line: Line) => new PfError('CORE-409', `${oldHub(line)}，才能给别的主机写信。`);
const notConnected = (profile: string) => new PfError('CORE-409', `AIHub「${profile}」现在没有连上。`);
/** AIHub's refusal of a letter in its sender's words, its code and reason kept. */
function refusalOf(line: Line, error: unknown, { to, replyTo }: Outgoing): PfError {
  const refused = asPfError(error) ?? new PfError('', errorText(error));
  const words = refused.code === 'HTTP-404' ? tooOld(line).detail : refused.code === 'CORE-404' && !replyTo ? `没有找到收信人 ${to}。`
    : refused.extra && (JSON.parse(refused.extra.text) as { reason?: string }).reason === 'TICKET_NOT_RUNNING' ? `票没在跑，${to} 收不了信。`
    : refused.detail;
  return new PfError(refused.code === 'HTTP-404' ? 'CORE-409' : refused.code, words, refused.extra, { cause: error });
}
const unknownMachine = (error: unknown) => error instanceof AihubError && error.code === 'AUTH-401' && machineNotRegistered(error.detail);
/** Whether AIHub may still take it when asked again: it did not answer, failed, asked to wait, or waits for this machine's heartbeat. */
function passing(error: unknown): boolean {
  if (error instanceof AihubTransportError || error instanceof AihubDecodeError || unknownMachine(error)) return true;
  const status = error instanceof AihubError ? error.httpStatus : 500;
  return status >= 500 || status === 429;
}

/**
 * The host's post office: whoever is here is reached here; everybody else through AIHub, which knows the sessions this
 * host registers. A letter is on disk before AIHub hears of it, and stored in the reader's mailbox before AIHub is told so.
 */
export function createPostOffice({ state, mailbox, log, agents, butler, now = Date.now, answerMs = 10_000 }: PostOfficePorts) {
  const lines = new Map<string, Line>();
  /** The letters whose sender waits for the answer: it gets a refusal as its own, nobody needs to tell it later. */
  const awaited = new Map<string, (error: PfError) => void>();
  let changing: NodeJS.Timeout | undefined;

  const carries = (line: Line) => !line.builtin && (line.version() ?? 0) >= AgentMailVersion;
  const outdated = (line: Line) => !carries(line) && (line.version() !== null || line.lacks === true);

  // ---- the directory -------------------------------------------------------------

  async function registerNow(line: Line) {
    // An AIHub that went back to an older version, or lost its machines, has no sessions either.
    if (!carries(line)) line.known = undefined;
    const rows = line.stopped || !carries(line) ? undefined : agents(line.profile);
    if (!rows) return;
    const known = JSON.stringify(rows.map(({ last_active_at: _at, ...row }) => row));
    const active = JSON.stringify(rows.map(row => row.last_active_at));
    if (known === line.known && (active === line.active || now() - line.at < activityMs)) return;
    const at = now(), { refused } = await line.client.reportAgents({ agents: rows });
    Object.assign(line, { known, active, at });
    if (refused?.length) log(`${line.profile}: AIHub has these sessions on another person's host: ${refused.join(', ')}`);
  }
  function register(line: Line): Promise<void> {
    line.registering = line.registering.catch(() => {}).then(() => registerNow(line));
    return line.registering;
  }

  // ---- out -----------------------------------------------------------------------

  /** Tells the session or the ticket's present butler that wrote a letter what became of it, once whatever happens. */
  function tellWriter(line: Line, from: string, box: LocalAddress | undefined, notice: { id: string; from: HubAddress; text: string }) {
    const wi = from.startsWith('butler:') ? from.slice('butler:'.length) : undefined;
    const reader = wi ? butler(line.profile, wi) : box;
    if (reader && reader !== 'ended') mailbox.tell(reader, { ...notice, ...(wi && { workItem: wi }) });
  }
  function refuse(line: Line, letter: Outgoing, error: unknown) {
    const { id, box, from, to } = letter, refused = refusalOf(line, error, letter), reason = refused.detail;
    const caller = awaited.get(id);
    // Told first: a crash in between says it again under the same id.
    if (!caller) tellWriter(line, from, box, { id: `refused:${id}`, from: to, text: `你写给 ${to} 的信（${id}）没有发出去：${reason}` });
    line.box.failed(id, reason);
    caller?.(refused);
  }
  /** AIHub takes a letter only from a session it knows. Whatever keeps the registration back is no word on the letter. */
  async function registered(line: Line) {
    try { await register(line); }
    catch (error) { throw new Error(`registering sessions: ${errorText(error)}`, { cause: error }); }
  }
  async function deliver(line: Line, { id, from, to, text, replyTo }: Outgoing): Promise<string> {
    const reader = parseAddress(to)!;
    const letter = { id, from_agent: from, text,
      ...(replyTo ? { reply_to: replyTo } : reader.kind === 'user' ? { to_user: reader.id } : { to_agent: `${reader.kind}:${reader.id}` }) };
    await registered(line);
    try { return (await line.client.sendAgentLetter(letter)).conversation_id; }
    catch (error) {
      // A restored AIHub has lost the sessions it was told of.
      if (unknownMachine(error)) line.known = undefined;
      if (!from.startsWith('agent:') || !(error instanceof AihubError) || error.code !== 'AUTH-403') throw error;
    }
    line.known = undefined;
    await registered(line);
    return (await line.client.sendAgentLetter(letter)).conversation_id;
  }
  async function sendWaiting(line: Line) {
    clearTimeout(line.retry);
    if (line.stopped || !carries(line)) return;
    let wait: number | undefined;
    for (const letter of line.box.pending()) {
      const { id, from } = letter;
      // One sender's letters keep their order, and none is tried before AIHub's time is up.
      if ((line.held.get(from) ?? 0) > now()) continue;
      line.held.delete(from);
      try {
        line.box.sent(id, await deliver(line, letter));
        line.retryMs = firstRetryMs;
      } catch (error) {
        if (!passing(error)) { refuse(line, letter, error); continue; }
        const limited = error instanceof AihubError && error.httpStatus === 429;
        if (limited) line.held.set(from, now() + (error.retryAfterMs ?? line.retryMs));
        else wait = line.retryMs;
        line.retryMs = Math.min(line.retryMs * 2, lastRetryMs);
        if (!limited) break;
      }
    }
    // While AIHub fails, its own wait rules: a sender whose time is up was not tried either.
    const next = wait ?? Math.min(...[...line.held.values()].map(until => Math.max(until - now(), 0)));
    if (next === Infinity || line.stopped) return;
    line.retry = setTimeout(() => void flush(line), next);
    line.retry.unref?.();
  }
  function flush(line: Line): Promise<void> {
    line.sending = line.sending.then(() => sendWaiting(line)).catch(error => log(`${line.profile}: sending letters: ${errorText(error)}`));
    return line.sending;
  }

  async function post(line: Line, writer: Writer, to: HubAddress, text: string, replyTo?: string): Promise<PostResult> {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new PfError('CORE-400', 'Invalid message text.');
    if (Buffer.byteLength(text) > letterMaxBytes) throw new PfError('CORE-413', '跨主机的信最多 16 KB。');
    // Before the first heartbeat answer only a missing route tells that the AIHub is too old: else the letter waits.
    if (line.version() === null) await answered(line, line.client.listAgents({ limit: '1' }), pageAnswerMs).catch(() => {});
    if (outdated(line)) throw tooOld(line);
    // Replaced meanwhile: the new connection has read the outbox already and would not see the letter.
    if (line.stopped) throw notConnected(line.profile);
    const id = `msg_${randomUUID().replaceAll('-', '')}`;
    line.box.add({ id, at: new Date(now()).toISOString(), from: writer.from, box: writer.box, to, text, ...(replyTo && { replyTo }) });
    const refused = new Promise<never>((_, reject) => awaited.set(id, reject));
    refused.catch(() => {});
    const late = new AbortController();
    try { await Promise.race([flush(line), refused, sleep(answerMs, undefined, { signal: late.signal })]); }
    finally { awaited.delete(id); late.abort(); }
    return { id, state: line.box.get(id)!.state.state === 'sent' ? 'sent' : 'pending', from: `${writer.from}@aihub`, to };
  }

  // ---- who writes, and over which AIHub ------------------------------------------

  function writerOf(actor: LocalActor): Writer {
    const { address, source } = mailbox.actor(actor);
    if (source === 'user') throw new PfError('CORE-409', '给别的主机的会话写信，要在会话里写；人之间的聊天用 pf msg send --to <用户>。');
    if (source === 'step' || mailbox.stepAddress(address)) throw new PfError('AUTH-403', '步骤只能给本票的步骤和票管家写信。');
    const wi = mailbox.ticketOf(address);
    return { from: wi ? `butler:${wi}` : `agent:${address.slice('session:'.length)}`, box: address, ...(wi && { wi }) };
  }
  const speaksFor = (line: Line, writer: Writer) => writer.wi !== undefined ? butler(line.profile, writer.wi) !== undefined
    : agents(line.profile)?.some(row => `agent:${row.id}` === writer.from) === true;

  /** The connections a writer may use: all it belongs to, or the one it names. */
  function linesFor(writer: Writer, named: string | undefined): Line[] {
    const own = [...lines.values()].filter(line => speaksFor(line, writer));
    if (!own.length && [...lines.values()].some(line => !agents(line.profile))) throw new PfError('CORE-409', '主机还在启动，稍后再试。');
    const usable = own.filter(line => !line.builtin && (named === undefined || line.profile === named));
    if (!usable.length) {
      throw new PfError('CORE-409', own.some(line => line.builtin) && named === undefined ? '主机自带的 AIHub 只有这一台主机，寄不了跨主机的信。'
        : named !== undefined ? `这个会话的工作空间没有绑 AIHub「${named}」的项目，寄不了。`
        : '这个会话的工作空间没有绑 AIHub 的项目，寄不了跨主机的信。');
    }
    const known = usable.filter(line => !outdated(line));
    if (known.length) return known;
    // Without a heartbeat answer it is asked again: a proxy may have said 404, or the AIHub is upgraded by now.
    const unsure = usable.filter(line => line.version() === null);
    if (!unsure.length) throw tooOld(usable[0]!);
    return unsure;
  }
  /** Whether an AIHub has the reader; undefined when it does not say: it did not answer, or a session is asked for, which only a letter finds out. */
  async function finds(line: Line, writer: Writer, to: ParsedAddress): Promise<boolean | undefined> {
    try {
      if (to.kind === 'user') {
        if (to.id === line.user()) return true;
        const projects = new Set(agents(line.profile)?.flatMap(row => writer.wi || `agent:${row.id}` === writer.from ? row.projects ?? [] : []));
        for (const project of projects) if ((await line.client.projectContacts(project))?.some(contact => contact.id === to.id)) return true;
        return false;
      }
      return to.kind === 'butler' ? Boolean((await line.client.getWorkItem(to.id)).id) : undefined;
    } catch (error) { return passing(error) ? undefined : false; }
  }
  /** AIHub's answer to a command, in time; an AIHub that cannot be reached is said so in plain words, the particulars logged. */
  async function answered<T>(line: Line, asked: Promise<T>, waitMs = answerMs): Promise<T> {
    const late = new AbortController();
    try {
      const answer = await Promise.race([asked, sleep(waitMs, undefined, { signal: late.signal }).then(() => {
        throw new PfError('CORE-409', `AIHub「${line.profile}」没有答复`);
      })]);
      line.lacks = false;
      return answer;
    } catch (error) {
      if (error instanceof AihubError && error.code === 'HTTP-404') {
        line.lacks = true;
        throw new PfError('CORE-409', oldHub(line), undefined, { cause: error });
      }
      if (!(error instanceof AihubTransportError)) throw error;
      log(`${line.profile}: ${errorText(error)}`);
      throw new PfError('CORE-409', `连不上 AIHub「${line.profile}」`, undefined, { cause: error });
    } finally { late.abort(); }
  }
  /** One page of an AIHub's directory; its own search is by part of a word, so a name is matched here. */
  async function search(line: Line, { name, wi, project }: AgentSearch, rest: Record<string, string>) {
    const { agents, next_cursor: next } = await answered(line, line.client.listAgents({ ...rest,
      ...(name !== undefined && name !== 'butler' && { q: name }), ...(wi && { wi }), ...(project && { project }) }));
    const called = (agent: api.AgentEntry) => agent.address.startsWith('butler:') ? 'butler' : agent.name;
    return { agents: (agents ?? []).filter(agent => name === undefined || called(agent) === name), more: Boolean(next) };
  }
  /** One AIHub's part of a listing, or why it has none to give. */
  async function partOf<T extends object>(line: Line, ask: () => Promise<T>): Promise<T | { missing: string }> {
    if (line.version() !== null && outdated(line)) return { missing: oldHub(line) };
    try { return await ask(); }
    catch (error) { return { missing: asPfError(error)?.detail ?? errorText(error) }; }
  }
  /** A waiting round between two agents of one person, both gone: only its last letter tells which one it waits for. */
  async function withWriter(line: Line, row: api.AgentConversation): Promise<RoundThere> {
    const gone = ({ agent, closed }: api.AgentParty) => !agent || closed;
    if (row.state !== 'pending' || row.from.user_id !== row.to.user_id || !gone(row.from) || !gone(row.to)) return row;
    const { from_start: start } = decodeStruct(api.Message, await line.client.getMessage(row.last_id));
    return { ...row, writer: start ? 'from' : 'to' };
  }
  async function roundsOf(line: Line, state: RoundFilter, count: number) {
    const rows: api.AgentConversation[] = [];
    for (let before = 0; ;) {
      const page = await line.client.agentConversations({ state, limit: String(Math.min(Math.max(count - rows.length, 1), pageRows)),
        ...(before && { before: String(before) }) });
      rows.push(...page.conversations ?? []);
      before = page.next_before ?? 0;
      if (before && rows.length < count) continue;
      return { rows: await Promise.all(rows.slice(0, count).map(row => withWriter(line, row))),
        total: { pending: page.pending, open: page.open, done: page.done } };
    }
  }
  async function lettersOf(line: Line, conversation: string): Promise<api.Message[]> {
    const letters: api.Message[] = [];
    for (let after = 0; ;) {
      const { messages, last_seq: last } = decodeStruct(api.MessagePage, await line.client.listMessages(conversation, after, 0, pageRows));
      letters.push(...messages ?? []);
      if ((messages?.length ?? 0) < pageRows) return letters;
      after = last;
    }
  }
  async function pick(writer: Writer, to: ParsedAddress, named: string | undefined): Promise<Line> {
    const able = linesFor(writer, named);
    if (able.length === 1) return able[0]!;
    const found = await Promise.all(able.map(async line => ({ line, has: await finds(line, writer, to) })));
    const has = found.filter(row => row.has), open = found.filter(row => row.has !== false);
    if (has.length === 1 && open.length === 1) return has[0]!.line;
    if (!open.length) throw new PfError('CORE-404', `没有找到收信人 ${to.canonical}。`);
    throw new PfError('CORE-409', `有几个 AIHub 可能有 ${to.canonical}，用 --profile 写明是哪一个：${open.map(row => row.line.profile).join('、')}。`);
  }
  function lineOf(profile: string): Line {
    const line = lines.get(profile);
    if (!line) throw notConnected(profile);
    return line;
  }

  /** Where a letter is on this side of AIHub: the one it came or went over, its round there and who is at the other end. */
  function trace(id: string, prefer?: LocalAddress) {
    for (const { profile, box } of lines.values()) {
      const own = box.get(id);
      if (own) return { profile, peer: own.letter.to, ...(own.state.state === 'sent' && { conversation: own.state.conversation }) };
    }
    const kept = mailbox.letter(id, prefer);
    if (kept?.aihub) return { profile: kept.aihub, conversation: kept.conversation, peer: kept.from as HubAddress };
  }
  /** A letter only AIHub has: one that waits for the owner to pick a session. */
  async function fetched(writer: Writer, id: string, named: string | undefined) {
    const able = linesFor(writer, named);
    if (able.length > 1) throw new PfError('CORE-409', `连着几个 AIHub，用 --profile 写明是哪一个：${able.map(line => line.profile).join('、')}。`);
    const [line] = able, message = decodeStruct(api.Message, await answered(line!, line!.client.getMessage(id)));
    if (!message.from_agent) throw new PfError('CORE-409', '聊天由人发，会话里不能回单聊和群里的消息。');
    return { profile: line!.profile, conversation: message.conversation_id, peer: `${message.from_agent}@aihub` as HubAddress };
  }
  /** Only an ordinary session takes over somebody else's round. */
  function checkTurn(writer: Writer, known: ReturnType<typeof trace>, id: string) {
    if (writer.wi === undefined) return;
    const kept = mailbox.letter(id);
    if (!known || (kept ? kept.workItem !== writer.wi : !lines.get(known.profile)?.box.get(id)?.letter.from.endsWith(`:${writer.wi}`))) {
      throw new PfError('AUTH-403', '票管家只能回写给它的信。');
    }
  }

  // ---- in ------------------------------------------------------------------------

  const readerOf = (profile: string, address: string): LocalAddress | undefined => {
    const id = address.slice(address.indexOf(':') + 1);
    if (address.startsWith('agent:')) return agents(profile)?.some(row => row.id === id) ? `session:${id}` : undefined;
    const box = butler(profile, id);
    // AIHub gives an ended ticket's round back to the owner by itself; the letter is only kept.
    return box === undefined || box === 'ended' ? 'user:owner@localhost' : box;
  };
  function store(line: Line, mail: api.AgentMail): string {
    const to = readerOf(line.profile, mail.to_agent);
    if (!to) {
      // AIHub closes the session on this word: the next registration opens it again should it be back by then.
      line.known = undefined;
      return 'agent_gone';
    }
    const wi = mail.to_agent.startsWith('butler:') ? mail.to_agent.slice('butler:'.length) : undefined;
    // A ticket butler's letter moves with its butler: the id tells it is here.
    if (wi && mailbox.letter(mail.id)) return 'stored';
    mailbox.accept({ id: mail.id, from: `${mail.from_agent}@aihub` as HubAddress, to, text: mail.text, at: mail.created_at,
      source: mail.from_agent.startsWith('butler:') ? 'butler' : 'agent', ...(wi && { workItem: wi }),
      ...(mail.reply_to && { replyTo: mail.reply_to }), aihub: line.profile, conversation: mail.conversation_id,
      sender: { own: mail.sender_id === line.user(), owner: mail.sender_name,
        ...(mail.from_agent_name && { name: mail.from_agent_name }), ...(mail.from_machine_name && { host: mail.from_machine_name }) } });
    return 'stored';
  }
  /** Takes back the word that a letter arrived when its session went away before reading it. It stays pending here until AIHub heard. */
  async function returnUnread(line: Line) {
    if (line.stopped || !carries(line) || !agents(line.profile)) return;
    const letters = await mailbox.unread(line.profile);
    if (!letters.length) return;
    // AIHub closes the sessions on this word, as in `store`.
    line.known = undefined;
    await line.client.reportMail(letters.map(({ address, id }) => ({ id, agent: `agent:${address.slice('session:'.length)}`, outcome: 'agent_gone' })));
    for (const letter of letters) await mailbox.givenBack(letter);
  }
  function giveBack(line: Line, { id, from_agent, to_agent }: api.AgentMail) {
    const own = line.box.get(id)?.letter, to = own?.to ?? (`${to_agent}@aihub` as HubAddress);
    tellWriter(line, from_agent, own?.box ?? `session:${from_agent.slice('agent:'.length)}`, { id: `undelivered:${id}`, from: to,
      text: `你写给 ${to} 的信（${id}）7 天没有送到，不再送了。` });
  }

  return {
    attach(profile: string, hub: HubLine) {
      if (lines.has(profile)) return;
      const line: Line = { ...hub, profile, box: outbox(state, profile), at: 0, registering: Promise.resolve(), sending: Promise.resolve(),
        held: new Map(), retryMs: firstRetryMs, stopped: false };
      lines.set(profile, line);
    },
    detach(profile: string) {
      const line = lines.get(profile);
      if (!line) return;
      line.stopped = true;
      clearTimeout(line.retry);
      lines.delete(profile);
    },
    /** What this connection's long poll asks for now: letters once AIHub is new enough and this host knows its sessions. */
    faces(profile: string): 'queries' | 'queries,messages' {
      const line = lines.get(profile);
      return line && carries(line) && agents(profile) ? 'queries,messages' : 'queries';
    },
    /** Whether the letters' half is still coming up, so that the next question may ask for more. */
    starting(profile: string): boolean {
      const line = lines.get(profile);
      return !line || (carries(line) && !agents(profile));
    },
    /**
     * Takes in what the long poll brought. A letter that cannot be written down now throws, after the ones before it were
     * reported: AIHub answers it again.
     */
    async receive(profile: string, inbox: api.MachineInbox): Promise<void> {
      const line = lines.get(profile);
      if (!line) return;
      const receipts: api.MailReceipt[] = [];
      let broken: { error: unknown } | undefined;
      try {
        for (const mail of inbox.messages ?? []) receipts.push({ id: mail.id, agent: mail.to_agent, outcome: store(line, mail) });
        for (const mail of inbox.undelivered ?? []) { giveBack(line, mail); receipts.push({ id: mail.id, agent: mail.from_agent, outcome: 'sender_told' }); }
      } catch (error) { broken = { error }; }
      if (receipts.length) await line.client.reportMail(receipts);
      if (broken) throw broken.error;
    },
    /** The connection answered: registers what changed, gives back what nobody read and sends what waits. */
    async sync(profile: string): Promise<void> {
      const line = lines.get(profile);
      if (!line) return;
      await register(line).catch(error => log(`${profile}: registering sessions: ${errorText(error)}`));
      await returnUnread(line).catch(error => log(`${profile}: giving unread letters back: ${errorText(error)}`));
      if (line.box.pending().length) await flush(line);
    },
    /** Sessions came, went or changed: their registrations follow in a moment. */
    sessionsChanged() {
      if (changing) return;
      changing = setTimeout(() => {
        changing = undefined;
        for (const line of lines.values()) void register(line).catch(error => log(`${line.profile}: registering sessions: ${errorText(error)}`));
      }, settleMs);
      changing.unref?.();
    },
    /** Sends a session's or a ticket butler's letter to an address that is `@aihub`, or not on this host. */
    async send(actor: LocalActor, { to, text, profile, ...rest }: PostInput): Promise<PostResult> {
      const writer = writerOf(actor), reader = parseAddress(to);
      if (reader?.domain !== 'aihub') throw new PfError('CORE-400', 'Expected an address at AIHub.');
      const here = (address: string) => mailbox.local(actor).send({ ...rest, to: address, text });
      if (reader.kind === 'agent' && mailbox.here(`session:${reader.id}`)) return here(canonicalAgentAddress(reader.id));
      if (reader.kind === 'butler') {
        for (const line of lines.values()) {
          const box = profile === undefined || line.profile === profile ? butler(line.profile, reader.id) : undefined;
          if (box === 'ended') throw new PfError('CORE-409', '票已结束');
          // No butler to write to yet: AIHub brings the letter back here once it has the claim too.
          if (box?.startsWith('butler:')) {
            if (!outdated(line)) break;
            throw new PfError('CORE-409', '票刚领到，还在准备，稍后再写。');
          }
          if (box) return here(box);
        }
      }
      if (rest.ref?.wi || rest.options?.length) {
        throw new PfError('CORE-400', '跨主机的信不带 --about-wi 和 --option：把票号和选项写进正文再发。');
      }
      return post(await pick(writer, reader, profile), writer, reader.canonical, text);
    },
    /** Answers a letter the way it came: here, or over the AIHub it is from. */
    async reply(actor: LocalActor, id: string, { text, profile, ...rest }: Omit<PostInput, 'to'>): Promise<PostResult> {
      const { address, source } = mailbox.actor(actor);
      const known = trace(id, address);
      if (!known && (mailbox.letter(id, address) || !id.startsWith('msg_') || source === 'user' || source === 'step')) {
        return mailbox.local(actor).reply(id, { ...rest, text });
      }
      const writer = writerOf(actor);
      checkTurn(writer, known, id);
      const { profile: over, peer } = known ?? await fetched(writer, id, profile);
      return post(lineOf(over), writer, peer, text, id);
    },
    /** Marks a letter's round done, or takes that back. */
    async done(actor: LocalActor, id: string, done = true, profile?: string): Promise<void> {
      const { address } = mailbox.actor(actor), known = trace(id, address);
      if (!known && (mailbox.letter(id, address) || !id.startsWith('msg_'))) return mailbox.local(actor).done(id, done);
      const writer = writerOf(actor);
      const { profile: over, conversation } = known ?? await fetched(writer, id, profile);
      if (!conversation) throw new PfError('CORE-409', '这封信还没有发到 AIHub，不能标。');
      const line = lineOf(over);
      try { await answered(line, line.client.setRoundDone(conversation, done, writer.from)); }
      catch (error) {
        // AIHub refuses an agent it does not know with the same code.
        if (error instanceof AihubError && error.code === 'AUTH-403' && error.detail.startsWith('only the agent acting for')) throw notStarter(error);
        throw error;
      }
    },
    /** How a letter that went over AIHub stands; undefined for one that did not. */
    status(actor: LocalActor, id: string): Omit<LocalMessageStatus, 'to'> & { to: string } | undefined {
      const { address } = mailbox.actor(actor);
      for (const { box } of lines.values()) {
        const own = box.get(id);
        if (!own || own.letter.box !== address) continue;
        const { letter, state } = own;
        return { id, state: state.state, ...(state.state === 'failed' && { reason: state.reason }), at: letter.at, read: false,
          from: `${letter.from}@aihub` as HubAddress, to: letter.to, ...(letter.replyTo && { replyTo: letter.replyTo }) };
      }
    },
    /** The machine_face_version a connection's AIHub last named; null before that. */
    version: (profile: string): number | null => lines.get(profile)?.version() ?? null,
    /** The agents of any host that go by a name, each with the AIHub that has it; refused where the writer could not write to them. */
    async find(actor: LocalActor, selector: AgentSearch, profile?: string): Promise<{ profile: string; address: HubAddress }[]> {
      const found = await Promise.all(linesFor(writerOf(actor), profile).map(async line =>
        (await search(line, selector, { limit: '200' })).agents.map(({ address }) => ({ profile: line.profile, address: `${address}@aihub` as HubAddress }))));
      return found.flat();
    },
    /** The agents of other hosts, from every AIHub the reader belongs to (the owner: all), or the one named. */
    async agentsThere(actor: LocalActor, selector: AgentSearch, profile?: string): Promise<AgentsThere[]> {
      const reader = actor.kind === 'user' ? undefined : writerOf(actor);
      const asked = [...lines.values()].filter(line => !line.builtin && (profile === undefined || line.profile === profile) &&
        (!reader || speaksFor(line, reader)));
      return Promise.all(asked.map(async line => ({ profile: line.profile, user: line.user(), agents: [], more: false,
        ...await partOf(line, () => search(line, selector, { not_machine: line.machine })) })));
    },
    /** The owner's rounds at every AIHub but the host's own, the latest first. */
    async roundsThere(wanted: Record<RoundFilter, number>): Promise<RoundsThere[]> {
      const states = Object.keys(wanted) as RoundFilter[], asked = states.filter(state => wanted[state] > 0);
      return Promise.all([...lines.values()].filter(line => !line.builtin).map(async line => {
        const none = { pending: [], open: [], done: [] }, zero = { pending: 0, open: 0, done: 0 };
        return { profile: line.profile, machine: line.machine, user: line.user(), rows: none, total: zero,
          ...await partOf(line, async () => {
            // Any one state's answer counts them all.
            const pages = await answered(line, Promise.all((asked.length ? asked : ['pending'] as const).map(async state =>
              ({ state, ...await roundsOf(line, state, wanted[state]) }))), Math.min(pageAnswerMs, answerMs));
            return { total: pages[0]!.total, rows: { ...none, ...Object.fromEntries(pages.map(({ state, rows }) => [state, rows])) } };
          }) };
      }));
    },
    /** Every letter of a round at an AIHub, the first one first. */
    async roundThere(profile: string, conversation: string): Promise<{ machine: string; user: string; letters: api.Message[] }> {
      const line = lineOf(profile);
      return { machine: line.machine, user: line.user(), letters: await answered(line, lettersOf(line, conversation)) };
    },
    /** The owner's own word that a round is done, or not after all. */
    async markThere(profile: string, conversation: string, done: boolean): Promise<void> {
      const line = lineOf(profile);
      await answered(line, line.client.setRoundDone(conversation, done));
    },
    /** The connections that carry letters now. */
    serving: () => [...lines.values()].filter(carries).map(line => line.profile),
  };
}
