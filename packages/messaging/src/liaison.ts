import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { partyName, type AgentIndex, type AgentRound, type AgentRoundGroup, type AgentRoundLetter } from '@polyforge/contract';
import { errorText, PfError, write } from '@polyforge/kernel';
import type { AgentRounds, RoundsWanted, Unanswered } from './agent-index.ts';
import type { SessionNow } from './hand-back.ts';
import type { Bound, Overviews } from './liaison-overviews.ts';
import { arrived, type LetterResult } from './local-mail.ts';
import type { createMailbox, LocalAddress, Project } from './mailbox/index.ts';
import { passedPrefix, type PostOffice } from './post-office.ts';

export type LiaisonPorts = {
  state: string;
  mailbox: Pick<ReturnType<typeof createMailbox>, 'acceptAgain' | 'failure' | 'flush' | 'now' | 'pending' | 'round'>;
  office: Pick<PostOffice, 'receiver' | 'shared' | 'conversationOf'>;
  rounds: Pick<AgentRounds, 'list' | 'open' | 'unanswered' | 'done'>;
  overviews: Pick<Overviews, 'tend' | 'path'>;
  session(): (Pick<SessionNow, 'running' | 'opener'> & { id: string }) | undefined;
  open(): Promise<string>;
  reader(id: string): Project[] | undefined;
  name(id: string): string | undefined;
  bound(): Promise<Bound[]>;
  log(line: string): void;
};
type Given = { session: string; last: string };
type Book = { seen: string[]; given: Record<string, Given> };
type Matter = { key: string; row: AgentRound; direct: boolean; taker?: string };
export type PassInput = { id: string; to: string; note?: string; profile?: string; byLiaison?: true };
export type Passed = Pick<LetterResult, 'id' | 'from' | 'to' | 'state'>;

const here = '';
const boxOf = (id: string): LocalAddress => `session:${id}`;
const cameId = (key: string, letter: string) => `came:${key}:${letter}`;
const quoted = (letters: AgentRoundLetter[]) => letters.map(({ from, text }) => `${partyName(from, true)}：${text}`.split('\n').map(line => `> ${line}`).join('\n'));
const settledMeanwhile = () => new PfError('CORE-404', '没有找到这封没人接的信：可能已经有人回了，或者办完了。');

export function createLiaison({ state, mailbox, office, rounds, overviews, session, open, reader, name, bound, log }: LiaisonPorts) {
  const file = join(state, 'liaison.json');
  let kept = existsSync(file) ? readFileSync(file, 'utf8') : '{}', trouble = '';
  const books = JSON.parse(kept) as Record<string, Book>;
  const receivers = new Map<string, string | undefined>(), scanning = new Set<string>(), finished = new Set<string>(), turns = new Map<string, Promise<unknown>>();
  const receives = (profile: string) => receivers.has(profile) && receivers.get(profile) === undefined;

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

  const answers = (key: string, id: string) => reader(id)?.some(({ hub }) => hub === key) || (key === here && reader(id) !== undefined);
  function takerOf(key: string, id: string): string | undefined {
    const given = books[key]?.given[id], now = given && mailbox.now(boxOf(given.session)).slice('session:'.length);
    return now && answers(key, now) && !mailbox.failure(boxOf(now), `${passedPrefix(key)}${given.last}`) ? now : undefined;
  }
  function matters(rows: AgentRound[]): Matter[] {
    const own = session()?.id;
    return rows.flatMap((row): Matter[] => {
      const key = row.profile ?? here, taker = takerOf(key, row.id);
      const direct = own !== undefined && row.to.session === own && (row.state === 'waiting' || row.state === 'working' || (key === here && row.state === 'undelivered'));
      if (!direct && row.state !== 'pending') return [];
      return [{ key, direct, row: direct ? { ...row, state: 'pending', to: { mine: true } } : row, ...(taker && { taker }) }];
    });
  }
  const mattersAt = async (key: string) => matters(await rounds.open(key || undefined));
  async function unanswered(key: string, id: string): Promise<Unanswered | undefined> {
    const read = await rounds.unanswered(id, key || undefined), now = (await mattersAt(key)).find(({ row }) => row.id === id);
    return now?.row.lastId === read.letters.at(-1)!.id ? read : undefined;
  }

  function give(key: string, id: string, to: string, { letters, writer, sender }: Unanswered, note = ''): { letter: string; read: Promise<void> } {
    const book = books[key]!, last = takerOf(key, id) === to ? book.given[id]!.last : undefined;
    const { id: signal, from } = letters.at(-1)!, fresh = letters.slice(letters.findIndex(letter => letter.id === last) + 1);
    const letter = `${passedPrefix(key)}${signal}`, flags = key && `--profile ${key} `;
    if (fresh.length) {
      mailbox.acceptAgain({ id: letter, from: writer, to: boxOf(to), at: new Date().toISOString(), source: 'system', ...(sender && { sender }), covers: fresh.map(row => row.id),
        text: [`${partyName(from)} 的来信（信号 ${signal}，${key ? `AIHub ${key}` : '本机的信'}），由你来回。直接用 \`pf ${flags}msg reply ${signal} --text "回信"\` 回对方。`,
          ...(note && [`附言：${note}`]), ...quoted(fresh)].join('\n') });
    }
    book.given[id] = { session: to, last: signal };
    book.seen = [...new Set([...book.seen, signal])];
    save();
    return { letter, read: mailbox.flush(boxOf(to)) };
  }

  async function wake(key: string, { letters, writer, sender, person }: Unanswered): Promise<void> {
    const to = await open(), { id: signal, from } = letters.at(-1)!;
    const own = key ? (await bound()).filter(({ hub }) => hub === key).map(({ project }) => project) : [];
    const projects = key ? (person ? await office.shared(key, person, own) : own).map(project => ({ hub: key, project }))
      : reader(mailbox.now(writer as LocalAddress).slice('session:'.length)) ?? [];
    const notes = projects.flatMap(({ hub, project }) => overviews.path(hub, project) ?? []);
    mailbox.acceptAgain({ id: cameId(key, signal), from: writer, to: boxOf(to), at: new Date().toISOString(), source: 'system', ...(sender && { sender }),
      text: [`${partyName(from)} 来信，没有会话在接（信号 ${signal}，${key ? `AIHub ${key}` : '本机的信'}）。`,
        projects.length ? `共同的项目：${projects.map(({ project }) => project).join('、')}` : '没有共同的项目。', ...quoted(letters),
        ...(notes.length ? ['项目概览：', ...notes] : [])].join('\n') });
    books[key]!.seen = [...new Set([...books[key]!.seen, signal])];
    save();
  }

  async function look(key: string): Promise<void> {
    const all = await mattersAt(key), before = books[key];
    const ids = new Set(all.map(({ row }) => row.id)), last = all.map(({ row }) => row.lastId);
    const book = books[key] = { seen: before ? before.seen.filter(id => last.includes(id)) : last,
      given: Object.fromEntries(Object.entries(before?.given ?? {}).filter(([id]) => ids.has(id))) };
    save();
    const told = (id: string) => book.seen.includes(id) && !mailbox.failure(boxOf(session()?.id ?? ''), cameId(key, id));
    for (const { taker, direct, row: { id, lastId } } of all) {
      if (taker ? book.given[id]!.last === lastId : direct || told(lastId)) continue;
      const read = await unanswered(key, id);
      if (read && taker) void give(key, id, taker, read).read;
      else if (read) await wake(key, read);
    }
  }

  async function find(id: string, profile?: string): Promise<{ key: string; id: string }> {
    if (profile && !receives(profile)) throw new PfError('CORE-409', `AIHub「${profile}」的信由主机 ${receivers.get(profile) ?? '别的主机'} 收。`);
    async function at(key: string) {
      const all = await mattersAt(key), known = all.find(({ row }) => row.id === id || row.lastId === id);
      const matter = known?.row.id ?? (key ? await office.conversationOf(key, id) : mailbox.round(id)?.round.id);
      return all.flatMap(({ row }) => row.id === matter ? [{ key, id: row.id }] : []);
    }
    const [own] = profile === undefined ? await at(here) : [];
    if (own) return own;
    const asked = await Promise.allSettled((profile === undefined ? [...receivers.keys()].filter(receives) : [profile]).map(at));
    const found = asked.flatMap(answer => answer.status === 'fulfilled' ? answer.value : []);
    if (found.length > 1) throw new PfError('CORE-409', `几个 AIHub 都有这封信，用 --profile 写明是哪一个：${found.map(({ key }) => key).join('、')}。`);
    if (!found.length) throw asked.find(answer => answer.status === 'rejected')?.reason ?? settledMeanwhile();
    return found[0]!;
  }
  const waitsHere = async (id: string) => (await mattersAt(here)).some(({ row, taker }) => row.id === id && !taker);

  return {
    speaks: (id: string): boolean => session()?.id === id,
    receives,
    registers: (profile: string, id: string): boolean => receives(profile) && session()?.id === id,
    handed: (profile: string, conversation: string, reader: LocalAddress): boolean =>
      reader === boxOf(session()?.id ?? '') && takerOf(profile, conversation) !== undefined,
    async settle(profile: string): Promise<void> {
      receivers.set(profile, await office.receiver(profile));
      if (receives(profile)) return;
      delete books[profile];
      save();
    },
    async scan(profile: string): Promise<void> {
      if (scanning.has(profile)) return;
      scanning.add(profile);
      const failed: string[] = [];
      for (const run of [() => inTurn(here, () => look(here)), ...(receives(profile) ? [() => inTurn(profile, () => look(profile)), () => overviews.tend(profile)] : [])]) {
        await run().catch(error => failed.push(errorText(error)));
      }
      scanning.delete(profile);
      const now = failed.join('；');
      if (now && now !== trouble) log(`${profile}: 联络员：${now}`);
      trouble = now;
    },
    async list(wanted: RoundsWanted, owner: boolean, profile?: string): Promise<AgentIndex> {
      const own = session(), index = await rounds.list({ ...wanted, pending: Infinity, ...(own && { away: Infinity, local: Infinity }) }, owner, profile);
      const { pending, away, local, ...rest } = index.groups;
      const open = matters([...pending!.rows.filter(row => row.profile), ...away!.rows, ...(profile === undefined ? await rounds.open() : [])])
        .filter(({ key, taker }) => !taker && (key === here || receives(key)));
      const at = new Set([...own?.running ? [own.opener] : [], ...own ? mailbox.pending([boxOf(own.id)]).map(({ message }) => message.id) : []]);
      const rows = open.map(({ key, row }): AgentRound => {
        const given = books[key]?.given[row.id], returned = given && name(given.session);
        return { ...row, ...(returned && { returned }), ...((at.has(cameId(key, row.lastId)) || at.has(row.lastId)) && { reading: true as const }) };
      }).sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
      const moved = new Set(open.flatMap(({ key, direct, row }) => direct ? [`${key}/${row.id}`] : []));
      const left = ({ total, rows }: AgentIndex['groups'][AgentRoundGroup] & {}, count: number) => {
        const kept = rows.filter(row => !moved.has(`${row.profile ?? here}/${row.id}`));
        return { total: total - (rows.length - kept.length), rows: kept.slice(0, count) };
      };
      return { ...index, groups: { ...rest, pending: { total: rows.length, rows: rows.slice(0, wanted.pending) }, away: left(away!, wanted.away), ...(local && { local: left(local, wanted.local) }) },
        hubs: index.hubs.map(({ profile, total }) => {
          const mine = open.filter(({ key }) => key === profile);
          return { profile, total: { ...total, pending: mine.length, away: total.away! - mine.filter(({ direct }) => direct).length }, ...(receivers.get(profile) && { receiver: receivers.get(profile) }) };
        }) };
    },
    waitsHere,
    finished: (id: string): boolean => finished.has(id),
    async mark(id: string, done: boolean, profile?: string): Promise<void> {
      if (done && profile === undefined && await waitsHere(id)) finished.add(id);
      await rounds.done(id, done, profile);
    },
    async pass({ id, to, note, profile, byLiaison }: PassInput): Promise<Passed> {
      const projects = reader(to);
      if (!projects) throw new PfError('CORE-409', '转不过去：它不是本机的普通会话，或者已经归档了。');
      const { key, id: matter } = await find(id, profile);
      if (!answers(key, to)) throw new PfError('CORE-409', `转不过去：那个会话的工作空间没有绑 AIHub「${key}」的项目，它回不了信。`);
      if (key && byLiaison) {
        const { person } = await rounds.unanswered(matter, key);
        if (person && !(await office.shared(key, person, projects.flatMap(({ hub, project }) => hub === key ? [project] : []))).length) {
          throw new PfError('CORE-409', '转不过去：那个会话做的项目，对方都不在里面。换一个，或者留给用户。');
        }
      }
      const { letter, writer, read } = await inTurn(key, async () => {
        if (!books[key]) await look(key);
        const now = await unanswered(key, matter);
        if (!now) throw settledMeanwhile();
        return { ...give(key, matter, to, now, note), writer: now.writer };
      });
      await read;
      const reason = mailbox.failure(boxOf(to), letter);
      return arrived({ id: letter, from: writer, to: `agent:${to}@localhost`, state: reason ? 'failed' : 'sent', reason });
    },
  };
}
export type Liaison = ReturnType<typeof createLiaison>;
