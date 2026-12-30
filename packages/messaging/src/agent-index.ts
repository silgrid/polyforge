import type { AgentIndex, AgentParty, AgentRound, AgentRoundGroup, AgentRoundLetter, AgentRoundState, LetterSender } from '@polyforge/contract';
import { OwnerLocalAddress, stoppedLetterPrefix } from '@polyforge/contract';
import type { api, DraftState, MessageDraft } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import type { Drafts } from './drafts.ts';
import type { Address, createMailbox, HubAddress, LocalAddress, LocalRound, Message, RoundParty } from './mailbox/index.ts';
import { progressOf, type PostOffice, type RoundFilter, type RoundThere } from './post-office.ts';
import type { Progress } from './progress.ts';

export type AgentIndexPorts = {
  mailbox: Pick<ReturnType<typeof createMailbox>, 'rounds' | 'round' | 'local' | 'notices' | 'ticketOf' | 'now'>;
  office: Pick<PostOffice, 'roundsThere' | 'roundThere' | 'markThere'>;
  drafts: Pick<Drafts, 'list' | 'messages'>;
  progress: Pick<Progress, 'standing'>;
  session(id: string): { name?: string } | undefined;
  ticket(wi: string): string | undefined;
};
export type Unanswered = { writer: Address; sender?: LetterSender; letters: AgentRoundLetter[]; byStarter: boolean; person?: string };
export type RoundsWanted = Record<AgentRoundGroup, number>;
type Waiting = Pick<AgentRound, 'from' | 'to' | 'gone'>;

const you: AgentParty = { mine: true };
const draftStates: Record<DraftState, AgentRoundState> = { working: 'working', written: 'drafted', unwritten: 'unwritten', sent: 'sent', done: 'done' };

export function createAgentIndex({ mailbox, office, drafts, progress: here, session, ticket }: AgentIndexPorts) {
  function waiting(writer: AgentParty, reader: AgentParty, gone = false): Waiting {
    return { from: writer, to: you, ...(gone && { gone: reader.name ?? '' }) };
  }
  const butler = (wi: string | undefined, slug?: string): Pick<AgentParty, 'agent' | 'wi' | 'workItem'> => {
    const known = slug || (wi && ticket(wi));
    return { agent: 'butler', ...(wi && { wi }), ...(known && { workItem: known }) };
  };

  function partyHere({ address, name, wi }: Pick<RoundParty, 'address' | 'name' | 'wi'>): AgentParty {
    if (address === OwnerLocalAddress) return you;
    if (wi !== undefined || address.startsWith('butler:')) return { mine: true, ...butler(wi) };
    const id = address.slice('session:'.length), known = session(id), called = known?.name ?? name;
    return { mine: true, agent: 'session', ...(called && { name: called }), ...(known && { session: id }) };
  }
  function roundHere({ id, title, state, lastId, lastAt, writer, ...sides }: LocalRound): AgentRound {
    const from = partyHere(sides.from), to = partyHere(sides.to);
    const { answer, progress } = state === 'waiting' && sides.to.address.startsWith('session:') ? here.standing(lastId, sides.to.address) : {};
    return { id, title, state: answer === 'stopped' ? 'stopped' : state, lastId, lastAt, from, to, ...(progress && { progress }), ...(writer === 'from' && { byStarter: true }),
      ...(state === 'pending' && (writer === 'from' ? waiting(from, to, sides.to.gone) : waiting(to, from, sides.from.gone))) };
  }

  const drafting = ({ session: id, sessionName }: MessageDraft) => partyHere({ address: `session:${id}`, name: sessionName });
  const draftHere = (draft: MessageDraft): AgentRound => ({ id: draft.id, draft: true, title: draft.first, state: draftStates[draft.state],
    lastId: draft.changedAt, lastAt: draft.changedAt, from: { mine: true, chat: draft.name }, to: drafting(draft) });

  type Seat = { profile: string; machine: string; user: string };
  function partyThere(at: Seat, { user_id, user_name, agent = '', agent_name: name, machine_id, machine_name }: api.AgentParty): AgentParty {
    const mine = user_id === at.user, who = { mine, ...(!mine && { person: user_name }) };
    const id = agent.slice(agent.indexOf(':') + 1);
    if (!agent) return who;
    if (agent.startsWith('butler:')) return { ...who, ...butler(id, name) };
    const now = mine ? mailbox.now(`session:${id}`).slice('session:'.length) : id, known = mine ? session(now) : undefined;
    const called = now === id ? name || known?.name : known?.name;
    return { ...who, agent: 'session', ...(called && { name: called }), ...(known && { session: now }),
      ...(mine && machine_id && machine_id !== at.machine && { host: machine_name ?? machine_id }) };
  }
  function roundThere(at: Seat, row: RoundThere): AgentRound {
    const from = partyThere(at, row.from), to = partyThere(at, row.to), { progress } = row;
    const state = row.state === 'answered' && row.last_id.startsWith(stoppedLetterPrefix) ? 'stopped' : row.state as AgentRoundState;
    const last = row.writer ?? ((from.mine !== to.mine ? to.mine : !to.agent || row.to.closed) ? 'from' : 'to');
    return { id: row.id, profile: at.profile, title: row.title, state, lastId: row.last_id, lastAt: row.last_at, from, to,
      ...(progress && { progress: progressOf(progress) }), ...((state === 'waiting' || state === 'working' || (state === 'pending' && last === 'from')) && { byStarter: true }),
      ...(state === 'pending' && (last === 'from' ? waiting(from, to, row.to.closed) : waiting(to, from, row.from.closed))) };
  }

  const letterThere = (at: Seat, row: api.Message): AgentRoundLetter => ({ id: row.id, at: row.created_at, text: row.text, ...(row.undelivered_at && { undelivered: true as const }),
    from: partyThere(at, { user_id: row.sender_id, user_name: row.sender_name ?? '', agent: row.from_agent, agent_name: row.from_agent_name }) });
  function letterHere(message: Message): AgentRoundLetter {
    const { from, sender } = message, address = from as LocalAddress;
    const wi = address.startsWith('butler:') ? message.workItem ?? message.ref?.wi : mailbox.ticketOf(address);
    return { id: message.id, at: message.at, text: message.text, from: partyHere({ address, name: sender?.name, wi }),
      ...(message.status === 'failed' && { undelivered: true as const }) };
  }
  function messagesHere(id: string): Message[] {
    const found = mailbox.round(id);
    if (!found) throw new PfError('CORE-404', '找不到这件事。');
    return found.messages;
  }

  const latest = (rows: AgentRound[], count: number) =>
    rows.sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt)).slice(0, count);
  const nameOf = (address: string) => address.startsWith('session:') ? session(address.slice('session:'.length))?.name : undefined;

  return {
    async list(wanted: RoundsWanted, owner: boolean, profile?: string): Promise<AgentIndex> {
      const own = owner && profile === undefined;
      const there = await office.roundsThere({ pending: wanted.pending, open: wanted.away, done: wanted.done }, profile);
      const here = own ? mailbox.rounds() : [], written = own ? drafts.list() : [];
      const group = (state: RoundFilter, count: number, hubs = there, box = here, asked = written) => {
        const local = box.filter(row => state === 'open' ? row.state !== 'pending' && row.state !== 'done' : row.state === state);
        const drafted = asked.filter(draft => state !== 'pending' && (draft.state === 'sent' || draft.state === 'done') === (state === 'done'));
        return { total: hubs.reduce((sum, at) => sum + at.total[state], local.length + drafted.length),
          rows: latest([...hubs.flatMap(at => at.rows[state].map(row => roundThere(at, row))), ...local.slice(0, count).map(roundHere),
            ...drafted.slice(0, count).map(draftHere)], count) };
      };
      return {
        groups: { pending: group('pending', wanted.pending), away: group('open', wanted.away, there, [], []),
          ...(own && { local: group('open', wanted.local, []) }), done: group('done', wanted.done) },
        notices: !own ? [] : mailbox.notices('').map(({ id, at, text, read, ref, workItem, slug, reason, from }) => {
          const wi = ref?.wi ?? workItem, called = nameOf(from);
          return { id, at, text, read, ...(wi && { wi }), ...(slug && { slug }), ...(reason && { reason }), ...(called && { session: called }) };
        }),
        missing: there.flatMap(({ profile, missing: reason }) => reason ? [{ profile, reason }] : []),
        hubs: there.flatMap(({ profile, missing, total: { pending, open: away, done } }) => missing ? [] : [{ profile, total: { pending, away, done } }]),
      };
    },
    async open(profile?: string): Promise<AgentRound[]> {
      if (profile === undefined) return mailbox.rounds().filter(({ state }) => state !== 'done').map(roundHere);
      const [at] = await office.roundsThere({ pending: Infinity, open: Infinity, done: 0 }, profile);
      if (at?.missing) throw new PfError('CORE-409', at.missing);
      return at ? [...at.rows.pending, ...at.rows.open].map(row => roundThere(at, row)) : [];
    },
    async letters(id: string, profile?: string): Promise<AgentRoundLetter[]> {
      if (profile !== undefined) {
        const { letters, ...seat } = await office.roundThere(profile, id);
        return letters.map(row => letterThere({ profile, ...seat }, row));
      }
      const draft = drafts.list().find(row => row.id === id);
      if (draft) {
        return [...drafts.messages(id)!.map(({ id, from, text }) => ({ id, text, from: from === '我' ? you : { mine: false, person: from } })),
          ...(draft.text === undefined ? [] : [{ id, text: draft.text, from: drafting(draft) }])];
      }
      return messagesHere(id).map(letterHere);
    },
    async unanswered(id: string, profile?: string): Promise<Unanswered> {
      const since = <Row>(rows: Row[], writer: (row: Row) => unknown) => rows.slice(rows.findLastIndex(row => writer(row) !== writer(rows.at(-1)!)) + 1);
      if (profile === undefined) {
        const rows = since(messagesHere(id), ({ from }) => mailbox.now(from as LocalAddress)), last = rows.at(-1)!;
        return { writer: last.from, sender: last.sender, byStarter: mailbox.round(id)!.round.writer === 'from', letters: rows.map(letterHere) };
      }
      const { letters, ...seat } = await office.roundThere(profile, id), rows = since(letters, row => row.from_start === true), last = rows.at(-1)!;
      return { writer: `${last.from_agent}@aihub` as HubAddress, sender: { own: last.sender_id === seat.user, owner: last.sender_name, ...(last.from_agent_name && { name: last.from_agent_name }) },
        byStarter: last.from_start === true, letters: rows.map(row => letterThere({ profile, ...seat }, row)),
        ...(last.sender_id !== seat.user && { person: last.sender_id }) };
    },
    async done(id: string, done: boolean, profile?: string): Promise<void> {
      await (profile !== undefined ? office.markThere(profile, id, done) : mailbox.local({ kind: 'user' }).done(id, done));
    },
  };
}
export type AgentRounds = ReturnType<typeof createAgentIndex>;
