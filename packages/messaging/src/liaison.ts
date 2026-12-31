import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cameId, cameText, passedId, passedText, type AgentIndex, type AgentRound, type AgentRoundGroup } from '@polyforge/contract';
import { errorText, PfError, write } from '@polyforge/kernel';
import type { AgentRounds, RoundsWanted, Unanswered } from './agent-index.ts';
import type { SessionNow } from './hand-back.ts';
import type { Bound, Overviews } from './liaison-overviews.ts';
import { arrived, type LetterResult } from './local-mail.ts';
import type { createMailbox, LocalAddress, Pass, Project } from './mailbox/index.ts';
import type { PostOffice } from './post-office.ts';

export type LiaisonPorts = {
  state: string;
  mailbox: Pick<ReturnType<typeof createMailbox>, 'accept' | 'acceptAgain' | 'failure' | 'flush' | 'has' | 'now' | 'passes' | 'pending' | 'round'>;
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
type Matter = { key: string; row: AgentRound; direct: boolean; pass?: Pass; taker?: LocalAddress };
export type PassInput = { id: string; to: string; note?: string; profile?: string; lastId?: string; byLiaison?: true };
export type Passed = Pick<LetterResult, 'id' | 'from' | 'to' | 'state'>;

const here = '';
const boxOf = (id: string): LocalAddress => `session:${id}`;
const idOf = (box: LocalAddress) => box.slice('session:'.length);
const settledMeanwhile = () => new PfError('CORE-404', '没有找到这封没人接的信：可能已经有人回了，或者办完了。');

export function createLiaison({ state, mailbox, office, rounds, overviews, session, open, reader, name, bound, log }: LiaisonPorts) {
  const file = join(state, 'liaison.json');
  let kept = existsSync(file) ? readFileSync(file, 'utf8') : '{}', trouble = '';
  const books = JSON.parse(kept) as Record<string, string[]>;
  const receivers = new Map<string, string | undefined>(), scanning = new Set<string>(), finished = new Set<string>(), unsure = new Map<string, string>(), turns = new Map<string, Promise<unknown>>();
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

  const elsewhere = (key: string) => key && !receives(key) ? new PfError('CORE-409', `AIHub「${key}」的信由主机 ${receivers.get(key) ?? '别的主机'} 收。`) : undefined;
  const answers = (key: string, id: string) => reader(id)?.some(({ hub }) => hub === key) || (key === here && reader(id) !== undefined);
  const has = (key: string, pass: Pass | undefined) => pass && !pass.failed && answers(key, idOf(pass.reader)) ? pass.reader : undefined;
  function matters(rows: AgentRound[]): Matter[] {
    const own = session()?.id;
    return rows.flatMap((row): Matter[] => {
      const key = row.profile ?? here, direct = own !== undefined && row.to.session === own && row.byStarter === true && row.state !== 'pending' && row.state !== 'done';
      if (!direct && row.state !== 'pending') return [];
      const [pass] = mailbox.passes(key, row.id, row.byStarter === true);
      return [{ key, direct, pass, taker: has(key, pass), row: direct ? { ...row, state: 'pending', to: { mine: true } } : row }];
    });
  }
  const mattersAt = async (key: string) => matters(await rounds.open(key || undefined));
  const waits = async (key: string, id: string, { letters }: Unanswered) =>
    (await mattersAt(key)).some(({ row }) => row.id === id && row.lastId === letters.at(-1)!.id) && !elsewhere(key);
  async function asSeen(key: string, id: string, lastId: string): Promise<void> {
    const now = (await mattersAt(key)).find(({ row }) => row.id === id);
    if (!now) throw settledMeanwhile();
    if (now.taker) throw new PfError('CORE-409', '这封信已经转给别的会话了。');
    if (now.row.lastId !== lastId) throw new PfError('CORE-409', '又来了一封新信，先看一眼再处理。');
  }

  function give(key: string, id: string, to: LocalAddress, { letters, writer, sender, byStarter }: Unanswered, note = ''): string {
    const [pass] = mailbox.passes(key, id, byStarter), fresh = has(key, pass) === to ? letters.filter(letter => !mailbox.has(to, key, letter.id)) : letters;
    if (!fresh.length) return pass!.id;
    const signal = letters.at(-1)!.id, letter = passedId(key, randomUUID());
    mailbox.accept({ id: letter, from: writer, to, at: new Date().toISOString(), source: 'system', ...(sender && { sender }), passed: { hub: key, matter: id, byStarter, covers: fresh.map(row => row.id) },
      text: passedText({ hub: key, signal, letters: fresh }, note) });
    return letter;
  }

  async function wake(key: string, id: string, told: string[]): Promise<void> {
    const read = await rounds.unanswered(id, key || undefined), { letters, writer, sender, person } = read, signal = letters.at(-1)!.id;
    const own = key ? (await bound()).filter(({ hub }) => hub === key).map(({ project }) => project) : [];
    const projects = key ? (person ? await office.shared(key, person, own) : own).map(project => ({ hub: key, project }))
      : reader(idOf(mailbox.now(writer as LocalAddress))) ?? [];
    const notes = projects.flatMap(({ hub, project }) => overviews.path(hub, project) ?? []), to = boxOf(await open());
    if (!await waits(key, id, read)) return;
    mailbox.acceptAgain({ id: cameId(key, signal), from: writer, to, at: new Date().toISOString(), source: 'system', ...(sender && { sender }),
      text: cameText({ hub: key, signal, letters }, projects.map(({ project }) => project), notes) });
    told.push(signal);
    save();
  }

  async function look(key: string): Promise<void> {
    const all = await mattersAt(key), last = all.map(({ row }) => row.lastId), told = books[key] = books[key]?.filter(id => last.includes(id)) ?? last;
    save();
    const own = boxOf(session()?.id ?? '');
    for (const { taker, pass, direct, row: { id, lastId } } of all) {
      if (taker) {
        if (mailbox.has(taker, key, lastId)) continue;
        const read = await rounds.unanswered(id, key || undefined);
        if (await waits(key, id, read)) give(key, id, taker, read);
      } else if (!direct && !pass?.covers.includes(lastId) && !mailbox.has(own, key, lastId)) {
        const lost = mailbox.failure(own, cameId(key, lastId));
        if (!told.includes(lastId) || lost) await wake(key, id, told);
      }
    }
  }

  async function find(id: string, profile?: string): Promise<{ key: string; id: string }> {
    const refused = profile && elsewhere(profile);
    if (refused) throw refused;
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
    handed: (profile: string, conversation: string, reader: LocalAddress, byStarter: boolean): LocalAddress | undefined =>
      reader === boxOf(session()?.id ?? '') ? has(profile, mailbox.passes(profile, conversation, byStarter)[0]) : undefined,
    async settle(profile: string): Promise<void> {
      try { receivers.set(profile, await office.receiver(profile)); }
      catch (error) {
        const why = errorText(error);
        if (unsure.get(profile) !== why) log(`${profile}: 联络员：${why}`);
        return void unsure.set(profile, why);
      }
      unsure.delete(profile);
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
      const rows = open.map(({ key, row, pass }): AgentRound => {
        const had = pass && idOf(pass.reader);
        return { ...row, ...(had && { returned: { name: name(had) ?? '', why: pass!.failed ? 'undelivered' : reader(had) ? 'unbound' : 'gone' } as const }), ...((at.has(cameId(key, row.lastId)) || at.has(row.lastId)) && { reading: true as const }) };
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
    async mark(id: string, done: boolean, profile?: string, lastId?: string): Promise<void> {
      await inTurn(profile ?? here, async () => {
        if (lastId !== undefined) await asSeen(profile ?? here, id, lastId);
        if (done && profile === undefined && await waitsHere(id)) finished.add(id);
        await rounds.done(id, done, profile);
        if (!done && profile === undefined) finished.delete(id);
      });
    },
    async pass({ id, to, note, profile, lastId, byLiaison }: PassInput): Promise<Passed> {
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
      const { letter, writer } = await inTurn(key, async () => {
        const read = await rounds.unanswered(matter, key || undefined);
        if (lastId !== undefined) await asSeen(key, matter, lastId);
        if (!await waits(key, matter, read)) throw elsewhere(key) ?? settledMeanwhile();
        return { letter: give(key, matter, mailbox.now(boxOf(to)), read, note), writer: read.writer };
      });
      await mailbox.flush(boxOf(to));
      const reason = mailbox.failure(boxOf(to), letter);
      return arrived({ id: letter, from: writer, to: `agent:${to}@localhost`, state: reason ? 'failed' : 'sent', reason });
    },
  };
}
export type Liaison = ReturnType<typeof createLiaison>;
