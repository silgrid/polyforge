import type { AgentIndex, AgentParty, AgentRound, AgentRoundGroup, AgentRoundLetter, AgentRoundState } from '@polyforge/contract';
import { OwnerLocalAddress } from '@polyforge/contract';
import type { api, DraftState, MessageDraft } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import type { Drafts } from './drafts.ts';
import type { createMailbox, LocalAddress, LocalRound, RoundParty } from './mailbox/index.ts';
import type { PostOffice, RoundFilter, RoundThere } from './post-office.ts';

export type AgentIndexPorts = {
  mailbox: Pick<ReturnType<typeof createMailbox>, 'rounds' | 'round' | 'local' | 'notices' | 'ticketOf'>;
  office: Pick<PostOffice, 'roundsThere' | 'roundThere' | 'markThere'>;
  drafts: Pick<Drafts, 'list' | 'messages'>;
  /** A session whose history is on this host, and what it is called. */
  session(id: string): { name?: string } | undefined;
  /** A ticket this host works on, as `<project>#<seq>`. */
  ticket(wi: string): string | undefined;
};
/** How many rounds of each group are asked for. */
export type RoundsWanted = Record<AgentRoundGroup, number>;
type Waiting = Pick<AgentRound, 'from' | 'to' | 'gone'>;

const you: AgentParty = { mine: true };
const draftStates: Record<DraftState, AgentRoundState> = { working: 'working', written: 'drafted', unwritten: 'unwritten', sent: 'sent', done: 'done' };

/**
 * What the owner's agents dealt with: the rounds of this host's mailboxes, the replies its sessions draft and the rounds at
 * the AIHubs, in one list. `own` false leaves out what is only on this host.
 */
export function createAgentIndex({ mailbox, office, drafts, session, ticket }: AgentIndexPorts) {
  /** Of a round nobody took yet: from the other side to the owner, naming the session that was to read. */
  function waiting(writer: AgentParty, reader: AgentParty, gone = false): Waiting {
    return { from: writer, to: you, ...(gone && { gone: reader.name ?? '' }) };
  }
  const butler = (wi: string | undefined, slug?: string): Pick<AgentParty, 'agent' | 'wi' | 'workItem'> => {
    const known = slug || (wi && ticket(wi));
    return { agent: 'butler', ...(wi && { wi }), ...(known && { workItem: known }) };
  };

  // ---- this host's mailboxes -----------------------------------------------------

  function partyHere({ address, name, wi }: Pick<RoundParty, 'address' | 'name' | 'wi'>): AgentParty {
    if (address === OwnerLocalAddress) return you;
    if (wi !== undefined || address.startsWith('butler:')) return { mine: true, ...butler(wi) };
    const id = address.slice('session:'.length), known = session(id), called = known?.name ?? name;
    return { mine: true, agent: 'session', ...(called && { name: called }), ...(known && { session: id }) };
  }
  function roundHere({ id, title, state, lastId, lastAt, writer, ...sides }: LocalRound): AgentRound {
    const from = partyHere(sides.from), to = partyHere(sides.to);
    return { id, title, state, lastId, lastAt, from, to,
      ...(state === 'pending' && (writer === 'from' ? waiting(from, to, sides.to.gone) : waiting(to, from, sides.from.gone))) };
  }

  const drafting = ({ session: id, sessionName }: MessageDraft) => partyHere({ address: `session:${id}`, name: sessionName });
  const draftHere = (draft: MessageDraft): AgentRound => ({ id: draft.id, draft: true, title: draft.first, state: draftStates[draft.state],
    lastId: draft.changedAt, lastAt: draft.changedAt, from: { mine: true, chat: draft.name }, to: drafting(draft) });

  // ---- the rounds at the AIHubs --------------------------------------------------

  type Seat = { profile: string; machine: string; user: string };
  function partyThere(at: Seat, { user_id, user_name, agent = '', agent_name: name, machine_id, machine_name }: api.AgentParty): AgentParty {
    const mine = user_id === at.user, who = { mine, ...(!mine && { person: user_name }) };
    const id = agent.slice(agent.indexOf(':') + 1);
    if (!agent) return who;
    if (agent.startsWith('butler:')) return { ...who, ...butler(id, name) };
    const known = mine ? session(id) : undefined, called = name || known?.name;
    return { ...who, agent: 'session', ...(called && { name: called }), ...(known && { session: id }),
      ...(mine && machine_id && machine_id !== at.machine && { host: machine_name ?? machine_id }) };
  }
  function roundThere(at: Seat, row: RoundThere): AgentRound {
    const from = partyThere(at, row.from), to = partyThere(at, row.to), state = row.state as AgentRoundState;
    // It waits for the owner's own side; with both the owner's, for the one without an agent.
    const last = row.writer ?? ((from.mine !== to.mine ? to.mine : !to.agent || row.to.closed) ? 'from' : 'to');
    return { id: row.id, profile: at.profile, title: row.title, state, lastId: row.last_id, lastAt: row.last_at, from, to,
      ...(state === 'pending' && (last === 'from' ? waiting(from, to, row.to.closed) : waiting(to, from, row.from.closed))) };
  }

  const latest = (rows: AgentRound[], count: number) =>
    rows.sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt)).slice(0, count);
  const nameOf = (address: string) => address.startsWith('session:') ? session(address.slice('session:'.length))?.name : undefined;

  return {
    async list(wanted: RoundsWanted, own: boolean): Promise<AgentIndex> {
      const there = await office.roundsThere({ pending: wanted.pending, open: wanted.away, done: wanted.done });
      const here = own ? mailbox.rounds() : [], written = own ? drafts.list() : [];
      const group = (state: RoundFilter, count: number, hubs = there, box = here, asked = written) => {
        const local = box.filter(row => state === 'open' ? row.state !== 'pending' && row.state !== 'done' : row.state === state);
        const drafted = asked.filter(draft => state !== 'pending' && (draft.state === 'sent' || draft.state === 'done') === (state === 'done'));
        return { total: hubs.reduce((sum, at) => sum + at.total[state], local.length + drafted.length),
          // Every source comes latest first: no more than `count` of one can show.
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
    /** Every letter of a round. */
    async letters(id: string, profile?: string): Promise<AgentRoundLetter[]> {
      if (profile !== undefined) {
        const { letters, ...seat } = await office.roundThere(profile, id);
        return letters.map(row => ({ id: row.id, at: row.created_at, text: row.text, ...(row.undelivered_at && { undelivered: true as const }),
          from: partyThere({ profile, ...seat }, { user_id: row.sender_id, user_name: row.sender_name ?? '', agent: row.from_agent, agent_name: row.from_agent_name }) }));
      }
      const draft = drafts.list().find(row => row.id === id);
      if (draft) {
        return [...drafts.messages(id)!.map(({ id, from, text }) => ({ id, text, from: from === '我' ? you : { mine: false, person: from } })),
          ...(draft.text === undefined ? [] : [{ id, text: draft.text, from: drafting(draft) }])];
      }
      const found = mailbox.round(id);
      if (!found) throw new PfError('CORE-404', '找不到这件事。');
      return found.messages.map(message => {
        const { from, sender } = message, address = from as LocalAddress;
        const wi = address.startsWith('butler:') ? message.workItem ?? message.ref?.wi : mailbox.ticketOf(address);
        return { id: message.id, at: message.at, text: message.text, from: partyHere({ address, name: sender?.name, wi }),
          ...(message.status === 'failed' && { undelivered: true as const }) };
      });
    },
    /** The owner marks a round done, or takes that back. */
    async done(id: string, done: boolean, profile?: string): Promise<void> {
      await (profile !== undefined ? office.markThere(profile, id, done) : mailbox.local({ kind: 'user' }).done(id, done));
    },
  };
}
export type AgentRounds = ReturnType<typeof createAgentIndex>;
