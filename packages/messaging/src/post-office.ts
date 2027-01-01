import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { api } from '@polyforge/contract/host';
import { canonicalAgentAddress, parseAddress, stoppedLetterPrefix, type AgentProgress, type LetterStanding, type ParsedAddress } from '@polyforge/contract';
import { AihubTransportError, AihubDecodeError, AihubError, decodeStruct, machineNotRegistered, type AihubClient } from '@polyforge/hub';
import { asPfError, errorText, PfError } from '@polyforge/kernel';
import type { createMailbox, LocalActor, LocalAddress, LocalMessageStatus, LocalSendInput, LocalSendResult, HubAddress, Message } from './mailbox/index.ts';
import { notStarter } from './mailbox/rounds.ts';
import { outbox, type Outgoing } from './mailbox/outbox.ts';

const letterMaxBytes = 16 * 1024;
const activityMs = 10 * 60_000;
const firstRetryMs = 1_000, lastRetryMs = 60_000;
const settleMs = 300;

export type HubLine = {
  client: Pick<AihubClient, 'me' | 'reportAgents' | 'sendAgentLetter' | 'reportMail' | 'getMessage' | 'projectContacts' | 'getWorkItem' | 'setRoundDone' | 'listAgents' |
    'agentConversations' | 'listMessages'>;
  machine: string;
  version(): number | null;
  user(): string;
  builtin: boolean;
};
export type PostOfficePorts = {
  state: string;
  mailbox: ReturnType<typeof createMailbox>;
  log(line: string): void;
  agents(profile: string): api.AgentRow[] | undefined;
  butler(profile: string, wi: string): LocalAddress | 'ended' | undefined;
  handed?(profile: string, conversation: string, reader: LocalAddress, byStarter: boolean): LocalAddress | undefined;
  now?(): number;
  answerMs?: number;
};
export type PostInput = { to: string; text: string; profile?: string } & Pick<LocalSendInput, 'ref' | 'options' | 'inputId' | 'scope' | 'workItem' | 'step'>;
export type PostResult = Omit<LocalSendResult, 'to' | 'from'> & { from: string; to: string };
export type AgentSearch = { name?: string; wi?: string; project?: string };
export type AgentsThere = { profile: string; user: string; agents: api.AgentEntry[]; more: boolean; missing?: string };
export type RoundsThere = {
  profile: string; machine: string; user: string; missing?: string;
  rows: Record<RoundFilter, RoundThere[]>; total: Record<RoundFilter, number>;
};
export type RoundThere = api.AgentConversation & { writer?: 'from' | 'to' };
export type RoundFilter = 'pending' | 'open' | 'done';
const pageAnswerMs = 3_000;
const pageRows = 200;
export type PostOffice = ReturnType<typeof createPostOffice>;

type Writer = { from: string; box: LocalAddress; wi?: string };
type Line = HubLine & {
  profile: string; box: ReturnType<typeof outbox>;
  known?: string; active?: string; at: number;
  registering: Promise<void>; sending: Promise<void>;
  held: Map<string, number>;
  retryMs: number; retry?: NodeJS.Timeout; stopped: boolean;
};
const notConnected = (profile: string) => new PfError('CORE-409', `AIHub「${profile}」现在没有连上。`);
function refusalOf(error: unknown, { to, replyTo }: Outgoing): PfError {
  const refused = asPfError(error) ?? new PfError('', errorText(error));
  const words = refused.code === 'CORE-404' && !replyTo ? `没有找到收信人 ${to}。`
    : refused.extra && (JSON.parse(refused.extra.text) as { reason?: string }).reason === 'TICKET_NOT_RUNNING' ? `工单没有在运行，${to} 收不了信。`
    : refused.detail;
  return new PfError(refused.code, words, refused.extra, { cause: error });
}
const unknownMachine = (error: unknown) => error instanceof AihubError && error.code === 'AUTH-401' && machineNotRegistered(error.detail);
function passing(error: unknown): boolean {
  if (error instanceof AihubTransportError || error instanceof AihubDecodeError || unknownMachine(error)) return true;
  const status = error instanceof AihubError ? error.httpStatus : 500;
  return status >= 500 || status === 429;
}

export const progressOf = ({ id: _id, ...progress }: api.LetterProgress) => progress as AgentProgress;
export const stoppedOf = (letter: string) => `${stoppedLetterPrefix}${letter.slice('msg_'.length)}`;

/** A letter is on disk before AIHub hears of it, and stored in the reader's mailbox before AIHub is told so. */
export function createPostOffice({ state, mailbox, log, agents, butler, handed, now = Date.now, answerMs = 10_000 }: PostOfficePorts) {
  const lines = new Map<string, Line>();
  const awaited = new Map<string, (error: PfError) => void>();
  let changing: NodeJS.Timeout | undefined;

  const carries = (line: Line) => !line.builtin && line.version() !== null;

  async function registerNow(line: Line) {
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

  function tellWriter(line: Line, { id, at, from, to, box, text, replyTo }: Outgoing, kind: 'refused' | 'undelivered', reason: string) {
    if (id.startsWith(stoppedLetterPrefix)) return;
    const wi = from.startsWith('butler:') ? from.slice('butler:'.length) : undefined;
    if (!wi) mailbox.unsent({ id, at, from: box, to, text, toName: replyTo && mailbox.letter(replyTo)?.sender?.name }, reason);
    const reader = wi ? butler(line.profile, wi) : box;
    if (reader && reader !== 'ended') mailbox.tell(reader, { id: `${kind}:${id}`, from: to,
      text: `你写给 ${to} 的信（${id}）${kind === 'refused' ? `没有发出去：${reason}` : reason}`, ...(wi && { workItem: wi }) });
  }
  function refuse(line: Line, letter: Outgoing, error: unknown) {
    const { id } = letter, refused = refusalOf(error, letter), reason = refused.detail;
    const caller = awaited.get(id);
    if (!caller) tellWriter(line, letter, 'refused', reason);
    line.box.failed(id, reason);
    caller?.(refused);
  }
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

  function writerOf(actor: LocalActor): Writer {
    const { address, source } = mailbox.actor(actor);
    if (source === 'user') throw new PfError('CORE-409', '给别的主机的会话写信，要在会话里写；人之间的聊天用 pf msg send --to <用户>。');
    if (source === 'step' || mailbox.stepAddress(address)) throw new PfError('AUTH-403', '步骤只能给本工单的步骤和启动智能体写信。');
    const wi = mailbox.ticketOf(address);
    return { from: wi ? `butler:${wi}` : `agent:${address.slice('session:'.length)}`, box: address, ...(wi && { wi }) };
  }
  const speaksFor = (line: Line, writer: Writer) => writer.wi !== undefined ? butler(line.profile, writer.wi) !== undefined
    : agents(line.profile)?.some(row => `agent:${row.id}` === writer.from) === true;

  function linesFor(writer: Writer, named: string | undefined): Line[] {
    const own = [...lines.values()].filter(line => speaksFor(line, writer));
    if (!own.length && [...lines.values()].some(line => !agents(line.profile))) throw new PfError('CORE-409', '主机还在启动，稍后再试。');
    const usable = own.filter(line => !line.builtin && (named === undefined || line.profile === named));
    if (!usable.length) {
      throw new PfError('CORE-409', own.some(line => line.builtin) && named === undefined ? '主机自带的 AIHub 只有这一台主机，寄不了跨主机的信。'
        : named !== undefined ? `这个会话的工作空间没有绑 AIHub「${named}」的项目，寄不了。`
        : '这个会话的工作空间没有绑 AIHub 的项目，寄不了跨主机的信。');
    }
    return usable;
  }
  async function shared(line: Line, person: string, projects: Iterable<string>): Promise<string[]> {
    const found = await Promise.all([...new Set(projects)].map(async project => {
      try { return (await line.client.projectContacts(project))?.some(({ id }) => id === person) ? [project] : []; }
      catch (error) {
        if (passing(error)) throw error;
        return [];
      }
    }));
    return found.flat();
  }
  async function finds(line: Line, writer: Writer, to: ParsedAddress): Promise<boolean | undefined> {
    try {
      if (to.kind === 'user') {
        if (to.id === line.user()) return true;
        return (await shared(line, to.id, agents(line.profile)?.flatMap(row => writer.wi || `agent:${row.id}` === writer.from ? row.projects ?? [] : []) ?? [])).length > 0;
      }
      return to.kind === 'butler' ? Boolean((await line.client.getWorkItem(to.id)).id) : undefined;
    } catch (error) { return passing(error) ? undefined : false; }
  }
  async function answered<T>(line: Line, asked: Promise<T>, waitMs = answerMs): Promise<T> {
    const late = new AbortController();
    try {
      return await Promise.race([asked, sleep(waitMs, undefined, { signal: late.signal }).then(() => {
        throw new PfError('CORE-409', `AIHub「${line.profile}」没有答复`);
      })]);
    } catch (error) {
      if (!(error instanceof AihubTransportError)) throw error;
      log(`${line.profile}: ${errorText(error)}`);
      throw new PfError('CORE-409', `连不上 AIHub「${line.profile}」`, undefined, { cause: error });
    } finally { late.abort(); }
  }
  async function search(line: Line, { name, wi, project }: AgentSearch, rest: Record<string, string>) {
    const { agents, next_cursor: next } = await answered(line, line.client.listAgents({ ...rest,
      ...(name !== undefined && name !== 'butler' && { q: name }), ...(wi && { wi }), ...(project && { project }) }));
    const called = (agent: api.AgentEntry) => agent.address.startsWith('butler:') ? 'butler' : agent.name;
    return { agents: (agents ?? []).filter(agent => name === undefined || called(agent) === name), more: Boolean(next) };
  }
  async function partOf<T extends object>(ask: () => Promise<T>): Promise<T | { missing: string }> {
    try { return await ask(); }
    catch (error) { return { missing: asPfError(error)?.detail ?? errorText(error) }; }
  }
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
  async function roundsThere(wanted: Record<RoundFilter, number>, profile?: string): Promise<RoundsThere[]> {
    const states = Object.keys(wanted) as RoundFilter[], asked = states.filter(state => wanted[state] > 0);
    return Promise.all([...lines.values()].filter(line => !line.builtin && (profile === undefined || line.profile === profile)).map(async line => {
      const none = { pending: [], open: [], done: [] }, zero = { pending: 0, open: 0, done: 0 };
      return { profile: line.profile, machine: line.machine, user: line.user(), rows: none, total: zero,
        ...await partOf(async () => {
          const pages = await answered(line, Promise.all((asked.length ? asked : ['pending'] as const).map(async state =>
            ({ state, ...await roundsOf(line, state, wanted[state]) }))), Math.min(pageAnswerMs, answerMs));
          return { total: pages[0]!.total, rows: { ...none, ...Object.fromEntries(pages.map(({ state, rows }) => [state, rows])) } };
        }) };
    }));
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
  /** A letter may still be in hand while its AIHub is not connected. */
  const boxAt = (profile: string) => lines.get(profile)?.box ?? outbox(state, profile);
  function lineOf(profile: string): Line {
    const line = lines.get(profile);
    if (!line) throw notConnected(profile);
    return line;
  }

  function trace(id: string, prefer?: LocalAddress, named?: string) {
    for (const { profile, box } of lines.values()) {
      const own = named === undefined || named === profile ? box.get(id) : undefined;
      if (own) return { profile, peer: own.letter.to, ...(own.state.state === 'sent' && { conversation: own.state.conversation }) };
    }
    const kept = mailbox.letter(id, prefer);
    if (kept?.aihub && (named === undefined || named === kept.aihub)) return { profile: kept.aihub, conversation: kept.conversation, peer: kept.from as HubAddress };
  }
  async function fetched(writer: Writer, id: string, named: string | undefined) {
    const able = linesFor(writer, named);
    if (able.length > 1) throw new PfError('CORE-409', `连着几个 AIHub，用 --profile 写明是哪一个：${able.map(line => line.profile).join('、')}。`);
    const [line] = able, message = decodeStruct(api.Message, await answered(line!, line!.client.getMessage(id)));
    if (!message.from_agent) throw new PfError('CORE-409', '聊天由人发，会话里不能回单聊和群里的消息。');
    return { profile: line!.profile, conversation: message.conversation_id, peer: `${message.from_agent}@aihub` as HubAddress };
  }
  function checkTurn(writer: Writer, known: ReturnType<typeof trace>, id: string) {
    if (writer.wi === undefined) return;
    const kept = mailbox.letter(id);
    if (!known || (kept ? kept.workItem !== writer.wi : !lines.get(known.profile)?.box.get(id)?.letter.from.endsWith(`:${writer.wi}`))) {
      throw new PfError('AUTH-403', '启动智能体只能回写给它的信。');
    }
  }

  const readerOf = (profile: string, address: string): LocalAddress | undefined => {
    const id = address.slice(address.indexOf(':') + 1);
    if (address.startsWith('agent:')) return agents(profile)?.some(row => row.id === id) ? `session:${id}` : undefined;
    const box = butler(profile, id);
    return box === undefined || box === 'ended' ? 'user:owner@localhost' : box;
  };
  function store(line: Line, mail: api.AgentMail): string {
    const reader = readerOf(line.profile, mail.to_agent);
    if (!reader) {
      line.known = undefined;
      return 'agent_gone';
    }
    const wi = mail.to_agent.startsWith('butler:') ? mail.to_agent.slice('butler:'.length) : undefined;
    if (wi && mailbox.letter(mail.id)) return 'stored';
    const taker = handed?.(line.profile, mail.conversation_id, reader, mail.from_start === true), to = taker ?? reader;
    if (mailbox.has(to, line.profile, mail.id)) return 'stored';
    if (mail.id.startsWith(stoppedLetterPrefix)) {
      const forMate = mail.sender_id !== line.user() ? true as const : undefined;
      mailbox.tell(to, { id: mail.id, from: `${mail.from_agent}@aihub` as HubAddress, text: mail.text, ...(wi && { workItem: wi }), ...(forMate && { forMate }) });
      return 'stored';
    }
    mailbox.accept({ id: mail.id, from: `${mail.from_agent}@aihub` as HubAddress, to, ...(taker && { first: reader }), text: mail.text, at: mail.created_at,
      source: mail.from_agent.startsWith('butler:') ? 'butler' : 'agent', ...(wi && { workItem: wi }),
      ...(mail.reply_to && { replyTo: mail.reply_to }), aihub: line.profile, conversation: mail.conversation_id, fromStart: mail.from_start === true,
      sender: { own: mail.sender_id === line.user(), owner: mail.sender_name,
        ...(mail.from_agent_name && { name: mail.from_agent_name }), ...(mail.from_machine_name && { host: mail.from_machine_name }) } });
    return 'stored';
  }
  /** AIHub takes the last one that wrote in a matter for its side. */
  const lastFrom = (line: Line, conversation: string, address: LocalAddress) => line.box.last(conversation, box => mailbox.now(box) === address)?.from;
  async function returnUnread(line: Line) {
    if (line.stopped || !carries(line) || !agents(line.profile)) return;
    const letters = await mailbox.unread(line.profile);
    if (!letters.length) return;
    line.known = undefined;
    await line.client.reportMail(letters.map(({ address, first, conversation, id }) => ({ id, outcome: 'agent_gone',
      agent: lastFrom(line, conversation, address) ?? `agent:${first.slice('session:'.length)}` })));
    for (const letter of letters) await mailbox.givenBack(letter);
  }
  function giveBack(line: Line, { id, created_at: at, from_agent: from, to_agent: to, text, reply_to: replyTo }: api.AgentMail) {
    tellWriter(line, line.box.get(id)?.letter ?? { id, at, from, to: `${to}@aihub` as HubAddress, box: `session:${from.slice('agent:'.length)}`, text, replyTo },
      'undelivered', '7 天没有送到，不再送了。');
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
    faces(profile: string): 'queries' | 'queries,messages' {
      const line = lines.get(profile);
      return line && carries(line) && agents(profile) ? 'queries,messages' : 'queries';
    },
    starting(profile: string): boolean {
      const line = lines.get(profile);
      return !line || (carries(line) && !agents(profile));
    },
    /** A letter that cannot be written down throws, so that AIHub answers it again. */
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
    async sync(profile: string): Promise<void> {
      const line = lines.get(profile);
      if (!line) return;
      await register(line).catch(error => log(`${profile}: registering sessions: ${errorText(error)}`));
      await returnUnread(line).catch(error => log(`${profile}: giving unread letters back: ${errorText(error)}`));
      if (line.box.pending().length) await flush(line);
    },
    sessionsChanged() {
      if (changing) return;
      changing = setTimeout(() => {
        changing = undefined;
        for (const line of lines.values()) void register(line).catch(error => log(`${line.profile}: registering sessions: ${errorText(error)}`));
      }, settleMs);
      changing.unref?.();
    },
    async send(actor: LocalActor, { to, text, profile, ...rest }: PostInput): Promise<PostResult> {
      const writer = writerOf(actor), reader = parseAddress(to);
      if (reader?.domain !== 'aihub') throw new PfError('CORE-400', 'Expected an address at AIHub.');
      const here = (address: string) => mailbox.local(actor).send({ ...rest, to: address, text });
      if (reader.kind === 'agent' && mailbox.here(`session:${reader.id}`)) return here(canonicalAgentAddress(reader.id));
      if (reader.kind === 'butler') {
        for (const line of lines.values()) {
          const box = profile === undefined || line.profile === profile ? butler(line.profile, reader.id) : undefined;
          if (box === 'ended') throw new PfError('CORE-409', '工单已结束');
          if (box?.startsWith('butler:')) {
            if (!line.builtin) break;
            throw new PfError('CORE-409', '工单刚领到，还在准备，稍后再写。');
          }
          if (box) return here(box);
        }
      }
      if (rest.ref?.wi || rest.options?.length) {
        throw new PfError('CORE-400', '跨主机的信不带 --about-wi 和 --option：把工单号和选项写进正文再发。');
      }
      return post(await pick(writer, reader, profile), writer, reader.canonical, text);
    },
    async reply(actor: LocalActor, id: string, { text, profile, ...rest }: Omit<PostInput, 'to'>): Promise<PostResult> {
      const { address, source } = mailbox.actor(actor);
      const known = trace(id, address, profile);
      if (!known && ((profile === undefined && mailbox.letter(id, address)) || !id.startsWith('msg_') || source === 'user' || source === 'step')) {
        return mailbox.local(actor).reply(id, { ...rest, text });
      }
      const writer = writerOf(actor);
      checkTurn(writer, known, id);
      const { profile: over, peer } = known ?? await fetched(writer, id, profile);
      return post(lineOf(over), writer, peer, text, id);
    },
    async done(actor: LocalActor, id: string, done = true, profile?: string): Promise<void> {
      const { address } = mailbox.actor(actor), known = trace(id, address, profile);
      if (!known && ((profile === undefined && mailbox.letter(id, address)) || !id.startsWith('msg_'))) return mailbox.local(actor).done(id, done);
      const writer = writerOf(actor);
      const { profile: over, conversation } = known ?? await fetched(writer, id, profile);
      if (!conversation) throw new PfError('CORE-409', '这封信还没有发到 AIHub，不能标。');
      const line = lineOf(over);
      try { await answered(line, line.client.setRoundDone(conversation, done, lastFrom(line, conversation, address) ?? writer.from)); }
      catch (error) {
        // AIHub refuses an agent it does not know with the same code.
        if (error instanceof AihubError && error.code === 'AUTH-403' && error.detail.startsWith('only the agent acting for')) throw notStarter(error);
        throw error;
      }
    },
    answered: (letter: Message, session: string, since: string) => boxAt(letter.aihub!).answered(letter, `agent:${session}`, since),
    /** AIHub takes one id once, so a letter is called unanswered once. */
    stopped(letter: Message, session: string, text: string): void {
      boxAt(letter.aihub!).add({ id: stoppedOf(letter.id), at: new Date(now()).toISOString(), from: `agent:${session}`, box: `session:${session}`,
        to: letter.from as HubAddress, text, replyTo: letter.id });
      const line = lines.get(letter.aihub!);
      if (line) void flush(line);
    },
    /** What AIHub says of a letter this host sent, asked by the last letter of its matter. */
    async progressThere(sent: string, last = sent): Promise<LetterStanding> {
      const [there] = await roundsThere({ pending: 0, open: pageRows, done: 0 }, trace(sent)!.profile);
      if (!there || there.missing) return { answer: 'unreachable' };
      const progress = there.rows.open.find(row => row.last_id === last)?.progress;
      return { ...(progress && { progress: progressOf(progress) }) };
    },
    status(actor: LocalActor, id: string): Omit<LocalMessageStatus, 'to'> & { to: string } | undefined {
      const { address } = mailbox.actor(actor);
      for (const { box } of lines.values()) {
        const own = box.get(id);
        if (!own || mailbox.now(own.letter.box) !== address) continue;
        const { letter, state } = own;
        return { id, state: state.state, ...(state.state === 'failed' && { reason: state.reason }), at: letter.at, read: false,
          from: `${letter.from}@aihub` as HubAddress, to: letter.to, ...(letter.replyTo && { replyTo: letter.replyTo }) };
      }
    },
    async find(actor: LocalActor, selector: AgentSearch, profile?: string): Promise<{ profile: string; address: HubAddress }[]> {
      const found = await Promise.all(linesFor(writerOf(actor), profile).map(async line =>
        (await search(line, selector, { limit: '200' })).agents.map(({ address }) => ({ profile: line.profile, address: `${address}@aihub` as HubAddress }))));
      return found.flat();
    },
    async agentsThere(actor: LocalActor, selector: AgentSearch, profile?: string): Promise<AgentsThere[]> {
      const reader = actor.kind === 'user' ? undefined : writerOf(actor);
      const asked = [...lines.values()].filter(line => !line.builtin && (profile === undefined || line.profile === profile) &&
        (!reader || speaksFor(line, reader)));
      return Promise.all(asked.map(async line => ({ profile: line.profile, user: line.user(), agents: [], more: false,
        ...await partOf(() => search(line, selector, { not_machine: line.machine })) })));
    },
    roundsThere,
    async roundThere(profile: string, conversation: string): Promise<{ machine: string; user: string; letters: api.Message[] }> {
      const line = lineOf(profile);
      return { machine: line.machine, user: line.user(), letters: await answered(line, lettersOf(line, conversation)) };
    },
    async markThere(profile: string, conversation: string, done: boolean): Promise<void> {
      const line = lineOf(profile);
      await answered(line, line.client.setRoundDone(conversation, done));
    },
    async receiver(profile: string): Promise<string | undefined> {
      const line = lineOf(profile), { primary_machine_id: primary = '' } = JSON.parse(String(await answered(line, line.client.me()))) as { primary_machine_id?: string };
      return primary === line.machine ? undefined : primary.replace(/^m-/, '');
    },
    shared: (profile: string, person: string, projects: string[]) => shared(lineOf(profile), person, projects),
    async conversationOf(profile: string, id: string): Promise<string | undefined> {
      const line = lineOf(profile);
      try { return decodeStruct(api.Message, await answered(line, line.client.getMessage(id))).conversation_id; }
      catch (error) {
        if (error instanceof AihubError && error.code === 'CORE-404') return undefined;
        throw error;
      }
    },
    serving: () => [...lines.values()].filter(carries).map(line => line.profile),
  };
}
