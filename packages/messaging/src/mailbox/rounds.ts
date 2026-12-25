import { OwnerLocalAddress } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { formalOwner, type LocalAddress, type LocalRound, type Message, type MessageState, type RoundParty, type RoundState } from './model.ts';

const titleChars = 80;
export const notStarter = (cause?: unknown) => new PfError('AUTH-403', '只有发起这件事的会话能标「办完了」。', undefined, { cause });

/** What the rounds read of the mailbox around the stored letters. */
export type RoundPorts = {
  letters(): { address: LocalAddress; message: Message }[];
  state(address: LocalAddress, id: string): MessageState | undefined;
  done(address: LocalAddress, id: string): string | null | undefined;
  /** The rounds that ended before it count as done. */
  since: string;
  step(message: Message): boolean;
  /** The ticket whose butler reads or writes there. */
  ticket(address: LocalAddress): string | undefined;
  agent(address: LocalAddress): { name?: string; gone?: boolean };
  ended(message: Message, wi: string): boolean;
};
type Kept = { address: LocalAddress; message: Message };
/** A letter in its round: `start` when the side that opened it wrote it, `depth` how many it answers down to the first. */
type Placed = Kept & { root: string; start: boolean; depth: number };

/** The matters between this host's sessions, ticket butlers and owner, joined by `replyTo`; no letter is stored for them. */
export function localRounds(ports: RoundPorts) {
  /** One writer or reader through its butler's generations. */
  const who = (address: string, message: Message) =>
    address.startsWith('butler:') ? message.workItem ?? message.ref?.wi ?? address : ports.ticket(address as LocalAddress) ?? address;

  /** Every round's letters, by its first letter's id. */
  function collect(): Map<string, Placed[]> {
    const letters = new Map<string, Kept>();
    // A letter handed on stands in two boxes: the one it was handed to speaks for it.
    const rank = ({ address, message }: Kept) => message.was ? 2 : address.startsWith('butler:') ? 0 : 1;
    for (const { address, message } of ports.letters()) {
      if (message.notice || message.aihub || message.source === 'system' || formalOwner(message) || message.from === 'owner' || message.to === 'owner' ||
          message.from.endsWith('@aihub') || (message.from === OwnerLocalAddress && message.to === OwnerLocalAddress) || ports.step(message)) continue;
      const row = { address, message }, known = letters.get(message.id);
      if (!known || rank(row) > rank(known)) letters.set(message.id, row);
    }
    const placed = new Map<string, Omit<Placed, 'start'>>();
    function place(row: Kept): Omit<Placed, 'start'> {
      const { message } = row, known = placed.get(message.id);
      if (known) return known;
      const parent = message.replyTo !== undefined && message.replyTo !== message.id ? letters.get(message.replyTo) : undefined;
      const above = parent && place(parent);
      const out = { ...row, root: above?.root ?? message.id, depth: above ? above.depth + 1 : 0 };
      placed.set(message.id, out);
      return out;
    }
    const rounds = new Map<string, Placed[]>();
    for (const row of [...letters.values()].map(place).sort((a, b) =>
      a.message.at < b.message.at ? -1 : a.message.at > b.message.at ? 1 : a.depth - b.depth)) {
      const { message, root } = row, round = rounds.get(root) ?? [], writer = who(message.from, message);
      // A writer goes on for the side it wrote for last; a new one speaks for the side opposite the letter it answers. AIHub's rule too.
      const last = round.findLast(earlier => who(earlier.message.from, earlier.message) === writer);
      const start = last ? last.start : !round.find(earlier => earlier.message.id === message.replyTo)?.start;
      rounds.set(root, [...round, { ...row, start }]);
    }
    return rounds;
  }

  function party(address: LocalAddress, message: Message, name?: string): RoundParty {
    if (address === OwnerLocalAddress) return { address };
    const wi = address.startsWith('butler:') ? message.workItem ?? message.ref?.wi : ports.ticket(address);
    const known: { name?: string; gone?: boolean } = wi ? { gone: ports.ended(message, wi) } : ports.agent(address), called = known.name ?? name;
    return { address, ...(called && { name: called }), ...(wi && { wi }), ...(known.gone && { gone: true as const }) };
  }

  function view(rows: readonly Placed[]): LocalRound {
    const { address, message: opening } = rows[0]!, last = rows.at(-1)!;
    const sides: { from?: RoundParty; to?: RoundParty } = {};
    for (const { message, start } of rows) {
      const [mine, other] = start ? ['from', 'to'] as const : ['to', 'from'] as const;
      sides[mine] = party(message.from as LocalAddress, message, message.sender?.name);
      sides[other] = message.was ? { ...party(message.was.address, message, message.was.name), gone: true }
        : party(message.to, message, message.toName);
    }
    const reader = last.start ? sides.to! : sides.from!;
    const mark = ports.done(address, opening.id), arrived = ports.state(last.address, last.message.id);
    // An answer the asking session got before it was gone waits for nobody; a question does until it is answered. AIHub's rule too.
    const taken = !last.start && last.address !== OwnerLocalAddress && arrived === 'delivered';
    const state: RoundState = mark === last.message.id || (mark === undefined && last.message.at < ports.since) ? 'done'
      : (reader.address === OwnerLocalAddress || reader.gone) && !taken ? 'pending'
      : arrived === 'failed' ? 'undelivered'
      : last.start ? 'waiting' : 'answered';
    const line = opening.text.trim().split('\n', 1)[0]!, chars = Array.from(line);
    return { id: opening.id, title: chars.length > titleChars ? `${chars.slice(0, titleChars).join('')}…` : line,
      from: sides.from!, to: sides.to!, state, at: opening.at, lastId: last.message.id, lastAt: last.message.at,
      writer: last.start ? 'from' : 'to' };
  }

  /** The letters of the round a letter is in. */
  const lettersOf = (id: string) => [...collect().values()].find(rows => rows.some(row => row.message.id === id));
  return {
    list: () => [...collect().values()].map(view).sort((a, b) => a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0),
    find(id: string) {
      const rows = lettersOf(id);
      return rows && { box: rows[0]!.address, round: view(rows), messages: rows.map(({ address, message }) =>
        ({ ...structuredClone(message), status: ports.state(address, message.id) ?? message.status })) };
    },
    /** Who acts now for the side that a letter's writer wrote to. */
    peer(id: string): RoundParty | undefined {
      const rows = lettersOf(id), letter = rows?.find(row => row.message.id === id);
      if (!rows || !letter) return;
      const { from, to } = view(rows);
      return letter.start ? to : from;
    },
    /** Who acts now for the side that wrote a letter. */
    writer(id: string): RoundParty | undefined {
      const rows = lettersOf(id), letter = rows?.find(row => row.message.id === id);
      if (!rows || !letter) return;
      const { from, to } = view(rows);
      return letter.start ? from : to;
    },
  };
}
