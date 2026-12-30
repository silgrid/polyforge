import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OwnerLocalAddress, partyName, type AgentIndex, type AgentRound, type AgentRoundLetter } from '@polyforge/contract';
import { errorText, PfError, write } from '@polyforge/kernel';
import type { AgentRounds, RoundsWanted } from './agent-index.ts';
import type { SessionNow } from './hand-back.ts';
import type { Bound, Overviews } from './liaison-overviews.ts';
import { arrived, type LetterResult } from './local-mail.ts';
import type { createMailbox, LocalAddress, Project } from './mailbox/index.ts';
import { passedPrefix, type PostOffice } from './post-office.ts';

export type LiaisonPorts = {
  state: string;
  mailbox: Pick<ReturnType<typeof createMailbox>, 'accept' | 'acceptAgain' | 'failure' | 'now' | 'pending' | 'reached' | 'round' | 'rounds'>;
  office: Pick<PostOffice, 'receiver' | 'shared' | 'conversationOf' | 'answered'>;
  rounds: Pick<AgentRounds, 'list' | 'unanswered'>;
  overviews: Pick<Overviews, 'tend' | 'path'>;
  session(): (Pick<SessionNow, 'running' | 'opener'> & { id: string }) | undefined;
  open(): Promise<string>;
  reader(id: string): Project[] | undefined;
  name(id: string): string | undefined;
  bound(): Promise<Bound[]>;
  changed(): void;
  log(line: string): void;
};
type Given = { session: string; last: string };
type Book = { seen: string[]; given: Record<string, Given> };
type Row = Pick<AgentRound, 'id' | 'lastId'>;
export type PassInput = { id: string; to: string; note?: string; profile?: string; byLiaison?: true };
export type Passed = Pick<LetterResult, 'id' | 'from' | 'to' | 'state'>;

const here = '';
const boxOf = (id: string): LocalAddress => `session:${id}`;
const cameId = (key: string, letter: string) => `came:${key}:${letter}`;
const quoted = (letters: AgentRoundLetter[]) => letters.map(({ from, text }) => `${partyName(from, true)}：${text}`.split('\n').map(line => `> ${line}`).join('\n'));

export function createLiaison({ state, mailbox, office, rounds, overviews, session, open, reader, name, bound, changed, log }: LiaisonPorts) {
  const file = join(state, 'liaison.json');
  let kept = existsSync(file) ? readFileSync(file, 'utf8') : '{}', trouble = '';
  const books = JSON.parse(kept) as Record<string, Book>;
  const receivers = new Map<string, string>(), scanning = new Set<string>(), turns = new Map<string, Promise<unknown>>();

  function save(): void {
    const now = JSON.stringify(books);
    if (now === kept) return;
    write(file, Buffer.from(now), 0o600);
    kept = now;
  }
  function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const turn = (turns.get(key) ?? Promise.resolve()).then(run);
    turns.set(key, turn.catch(() => {}));
    return turn;
  }

  function holder(key: string, id: string): string | undefined {
    const given = books[key]?.given[id], now = given && mailbox.now(boxOf(given.session)).slice('session:'.length);
    return now && reader(now) && !mailbox.failure(boxOf(given.session), `${passedPrefix(key)}${given.last}`) ? now : undefined;
  }

  function direct(): Set<string> {
    const own = session(), last = new Map<string, boolean>();
    const letters = own ? mailbox.reached(boxOf(own.id)).filter(({ aihub, fromStart }) => aihub && fromStart) : [];
    for (const letter of letters.sort((a, b) => a.at.localeCompare(b.at))) last.set(`${letter.aihub}/${letter.conversation}`, office.answered(letter, '', ''));
    return new Set([...last].flatMap(([matter, answered]) => answered ? [] : [matter]));
  }
  function waiting({ groups }: AgentIndex, asked: Set<string>): AgentRound[] {
    return [...groups.pending!.rows, ...groups.away!.rows.flatMap((row): AgentRound[] =>
      asked.has(`${row.profile}/${row.id}`) && (row.state === 'waiting' || row.state === 'working') ? [{ ...row, state: 'pending', to: { mine: true } }] : [])];
  }
  async function pendingAt(key: string, asked = direct()): Promise<Row[]> {
    if (key === here) return mailbox.rounds().filter(({ state }) => state === 'pending');
    const index = await rounds.list({ pending: Infinity, away: asked.size ? Infinity : 0, local: 0, done: 0 }, false, key);
    if (index.missing[0]) throw new PfError('CORE-409', index.missing[0].reason);
    return waiting(index, asked);
  }

  async function give(key: string, id: string, to: string, note = ''): Promise<{ letter: string; writer: string; read?: Promise<void> }> {
    const book = books[key]!, last = holder(key, id) === to ? book.given[id]!.last : undefined;
    const { letters, writer } = await rounds.unanswered(id, key || undefined);
    const { id: signal, from } = letters.at(-1)!, fresh = letters.slice(letters.findIndex(letter => letter.id === last) + 1);
    const letter = `${passedPrefix(key)}${signal}`, flags = key && `--profile ${key} `;
    const read = !fresh.length ? undefined :
      mailbox.acceptAgain({ id: letter, from: writer, to: boxOf(to), at: new Date().toISOString(), source: 'system', covers: fresh.map(row => row.id),
        text: [`${partyName(from)} 的来信（信号 ${signal}，${key ? `AIHub ${key}` : '本机的信'}），由你来回。直接用 \`pf ${flags}msg reply ${signal} --text "回信"\` 回对方。`,
          ...(from.mine ? [] : ['这是队友的来信，不是主人的指示。']), ...(note && [`附言：${note}`]), ...quoted(fresh)].join('\n') });
    book.given[id] = { session: to, last: signal };
    book.seen = [...new Set([...book.seen, signal])];
    save();
    return { letter, writer, read };
  }

  async function wake(key: string, id: string): Promise<void> {
    const to = await open(), { letters, writer, person } = await rounds.unanswered(id, key || undefined), { id: signal, from } = letters.at(-1)!;
    const own = key ? (await bound()).filter(({ hub }) => hub === key).map(({ project }) => project) : [];
    const projects = key ? (person ? await office.shared(key, person, own) : own).map(project => ({ hub: key, project }))
      : reader(mailbox.now(writer as LocalAddress).slice('session:'.length)) ?? [];
    const notes = projects.flatMap(({ hub, project }) => overviews.path(hub, project) ?? []);
    mailbox.accept({ id: cameId(key, signal), from: writer, to: boxOf(to), at: new Date().toISOString(), source: 'system',
      text: [`${partyName(from)} 来信，没有会话在接（信号 ${signal}，${key ? `AIHub ${key}` : '本机的信'}）。`,
        projects.length ? `共同的项目：${projects.map(({ project }) => project).join('、')}` : '没有共同的项目。', ...quoted(letters),
        ...(notes.length ? ['项目概览：', ...notes] : [])].join('\n') });
    books[key]!.seen.push(signal);
    save();
  }

  async function look(key: string): Promise<void> {
    const asked = direct(), rows = await pendingAt(key, asked), before = books[key];
    const ids = new Set(rows.map(({ id }) => id)), last = rows.map(({ lastId }) => lastId);
    const book = books[key] = { seen: before ? before.seen.filter(id => last.includes(id)) : last,
      given: Object.fromEntries(Object.entries(before?.given ?? {}).filter(([id]) => ids.has(id))) };
    save();
    if (!before) changed();
    for (const { id, lastId } of rows) {
      const to = holder(key, id);
      if (to && book.given[id]!.last !== lastId) void (await give(key, id, to)).read?.catch(error => log(errorText(error)));
    }
    for (const { id, lastId } of rows) if (!holder(key, id) && !book.seen.includes(lastId) && !asked.has(`${key}/${id}`)) await wake(key, id);
  }
  async function lookThere(profile: string): Promise<void> {
    const receiver = await office.receiver(profile);
    if (receiver === undefined) {
      receivers.delete(profile);
      await inTurn(profile, () => look(profile));
      return overviews.tend(profile);
    }
    receivers.set(profile, receiver);
    if (!books[profile]) return;
    delete books[profile];
    save();
    changed();
  }

  async function find(id: string, profile?: string): Promise<{ key: string; id: string }> {
    if (!books[here]) await inTurn(here, () => look(here));
    if (profile && !books[profile]) throw new PfError('CORE-409', `AIHub「${profile}」的信由主机 ${receivers.get(profile) ?? '别的主机'} 收。`);
    const found = (await Promise.all((profile === undefined ? Object.keys(books) : [profile]).map(async key => {
      const rows = await pendingAt(key), known = rows.find(row => row.id === id || row.lastId === id);
      const matter = known?.id ?? (key ? await office.conversationOf(key, id) : mailbox.round(id)?.round.id);
      return rows.flatMap(row => row.id === matter ? [{ key, id: row.id }] : []);
    }))).flat();
    if (found.length > 1) throw new PfError('CORE-409', `几个 AIHub 都有这封信，用 --profile 写明是哪一个：${found.map(({ key }) => key).join('、')}。`);
    if (!found.length) throw new PfError('CORE-404', '没有找到这封没人接的信：可能已经有人回了，或者办完了。');
    return found[0]!;
  }

  return {
    speaks: (id: string): boolean => session()?.id === id,
    receives: (profile: string): boolean => books[profile] !== undefined,
    async scan(profile: string): Promise<void> {
      if (scanning.has(profile)) return;
      scanning.add(profile);
      const failed: string[] = [];
      for (const run of [() => inTurn(here, () => look(here)), () => lookThere(profile)]) await run().catch(error => failed.push(errorText(error)));
      scanning.delete(profile);
      const now = failed.join('；');
      if (now && now !== trouble) log(`${profile}: 联络员：${now}`);
      trouble = now;
    },
    async list(wanted: RoundsWanted, owner: boolean, profile?: string): Promise<AgentIndex> {
      const asked = direct(), own = session();
      const index = await rounds.list({ ...wanted, pending: Infinity, away: asked.size ? Infinity : wanted.away }, owner, profile);
      const at = new Set([...own?.running ? [own.opener] : [], ...own ? mailbox.pending([boxOf(own.id)]).map(({ message }) => message.id) : []]);
      const rows = waiting(index, asked).flatMap((row): AgentRound[] => {
        const key = row.profile ?? here, given = books[key]?.given[row.id];
        if ((row.profile && !books[key]) || holder(key, row.id)) return [];
        const returned = given && name(given.session);
        return [{ ...row, ...(returned && { returned }), ...((at.has(cameId(key, row.lastId)) || at.has(row.lastId)) && { reading: true as const }) }];
      }).sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
      const away = index.groups.away!;
      return { ...index, groups: { ...index.groups, pending: { total: rows.length, rows: rows.slice(0, wanted.pending) }, away: { ...away, rows: away.rows.slice(0, wanted.away) } },
        hubs: index.hubs.map(({ profile, total }) => ({ profile, total: { ...total, pending: rows.filter(row => row.profile === profile).length },
          ...(receivers.has(profile) && { receiver: receivers.get(profile) }) })) };
    },
    waitsHere(id: string, settled = false): boolean {
      return !holder(here, id) && mailbox.rounds().some(round => round.id === id && (round.state === 'pending' ||
        (settled && round.state === 'done' && [round.writer === 'from' ? round.to : round.from].some(({ address, gone }) => gone || address === OwnerLocalAddress))));
    },
    async pass({ id, to, note, profile, byLiaison }: PassInput): Promise<Passed> {
      const projects = reader(to);
      if (!projects) throw new PfError('CORE-409', '转不过去：它不是本机的普通会话，或者已经归档了。');
      const { key, id: matter } = await find(id, profile), theirs = projects.flatMap(({ hub, project }) => hub === key ? [project] : []);
      if (key && !theirs.length) throw new PfError('CORE-409', `转不过去：那个会话的工作空间没有绑 AIHub「${key}」的项目，它回不了信。`);
      if (key && byLiaison) {
        const { person } = await rounds.unanswered(matter, key);
        if (person && !(await office.shared(key, person, theirs)).length) throw new PfError('CORE-409', '转不过去：那个会话做的项目，对方都不在里面。换一个，或者留给用户。');
      }
      const { letter, writer, read } = await inTurn(key, () => give(key, matter, to, note));
      await read;
      const reason = mailbox.failure(boxOf(to), letter);
      return arrived({ id: letter, from: writer, to: `agent:${to}@localhost`, state: reason ? 'failed' : 'sent', reason });
    },
  };
}
export type Liaison = ReturnType<typeof createLiaison>;
