import { harnessLabel, readHandover, readLetter, sameModel, type Session as Row } from '@polyforge/contract';
import { errorText, PfError } from '@polyforge/kernel';
import { classifyExitFacts } from '../exit-cause.ts';
import type { Harness, Session, SessionStore } from '../store.ts';
import type { Turns } from './turns.ts';

/** A model a session can start with: what the agent leaves open is filled in. */
export type Choice = { harness: Harness; requested?: Session['requested'] };
export type Fault = { error: string; resetsAt?: number };
type Tried = NonNullable<Row['modelOut']>['tried'];
export type Place = { at: Choice; behind: Choice[]; tried: Tried };

const ownFault = /SIGKILL|stopReason=refusal|safeguards flagged|usage policy|flagged for possible|content.?filter|too long|request_too_large|context.?(?:window|length)|token limit|too many tokens|maximum prompt length|no longer authorized|could not record runtime output/iu;
/** Another model helps, unless the host or the task itself is at fault. */
export const helps = (error: string) => !ownFault.test(error) && classifyExitFacts({ stderrTail: '', lastErrors: [error], turnError: false }) !== 'exit_host';
export const modelName = ({ harness, requested }: Choice) => `${requested?.model?.id ?? '默认模型'}（${harnessLabel(harness)}）`;
/** Whichever effort they have. */
export const same = (a: Choice, b: Choice) => a.harness === b.harness && sameModel(a.requested?.model, b.requested?.model);
const spent = '额度用完了';
const words = (error: unknown) => error instanceof PfError ? error.detail : errorText(error);
const away = (until: number) => {
  const minutes = Math.ceil((until - Date.now()) / 60_000);
  return minutes < 90 ? `约 ${minutes} 分钟后恢复` : `约 ${Math.round(minutes / 60)} 小时后恢复`;
};
/** How long, not when: the host does not know the time where it is read. */
export const lines = (tried: Tried) => tried.map(({ model, why, until = 0 }) => `${model}：${why}${until > Date.now() ? `，${away(until)}` : ''}`).join('\n');

export function modelChain({ store, hostFor, holdSession, switching, choices, refusal, account, fit, start, passOn, moved, over, changed, byItself, pressAll }: Pick<Turns, 'hostFor' | 'holdSession' | 'switching'> & {
  store: SessionStore; choices(session: Session): Choice[]; refusal(choice: Choice, session: Pick<Session, 'access'>): Promise<string | undefined>;
  account(harness: Harness): string | undefined; fit(choice: Choice): Promise<Choice>; start(old: Session, choice: Choice): Session;
  passOn(from: string, to: string, more: string): void; moved(from: string): Promise<void>; over(id: string, why: string): Promise<unknown>; changed(): void;
  byItself(session: Session): boolean; pressAll(session: Session): Promise<void>;
}) {
  const rests = new Map<string, number>(), offers = new Map<string, { tried: Tried; next?: Choice; behind: Choice[] }>(), asking = new Map<string, object>();
  /** What each session that failed was at, whole: every model after it takes up the same. */
  const redo = new Map<string, string>();
  /** Those whose background work goes on after the round: what it was for is not done. */
  const unfinished = new Set<string>();
  /** Where a session stands in its chain: it only ever goes on from there, whatever the host's own model becomes. */
  const places = new Map<string, Place>();
  const key = ({ harness, requested }: Choice) => JSON.stringify([harness, account(harness), requested?.model]);

  /** The last input, and before a letter what the user asked. A turn the harness opened by itself is at a letter only while that is unfinished. */
  function atWork(id: string, text: string | undefined, opener: string | undefined): string {
    const goesOn = opener?.startsWith('go-on:') || (text !== undefined && readHandover(text) !== undefined), own = text === undefined;
    if ((own || goesOn) && redo.has(id)) return redo.get(id)!;
    const found: { text: string; letter: boolean }[] = [];
    const hear = (said: string, requestId?: string): boolean => {
      const source = readLetter(said)?.source, letter = source !== undefined && source !== 'user';
      if (!requestId?.startsWith('go-on:') && !(letter && ((own && !unfinished.has(id)) || found.length))) found.push({ text: said, letter });
      return found.at(-1)?.letter !== false;
    };
    if (own || hear(text, opener)) store.heard(id, hear);
    return found.reverse().map(({ text, letter }) => `${letter ? '没做完的来信' : '最后的要求'}：\n\n${text}`).join('\n\n');
  }

  /** The first of these that can be used, those behind it, and why those before it cannot. */
  async function pick(among: Choice[], session: Pick<Session, 'access'>): Promise<{ next?: Choice; behind: Choice[]; skipped: Tried }> {
    const skipped: Tried = [];
    for (const [at, choice] of among.entries()) {
      const until = rests.get(key(choice)) ?? 0, why = until > Date.now() ? spent : await refusal(choice, session);
      if (!why) return { next: await fit(choice), behind: among.slice(at + 1), skipped };
      skipped.push({ model: modelName(choice), why, ...(until > Date.now() && { until }) });
    }
    return { behind: [], skipped };
  }

  /** `undefined`: another model does not help, or none is behind it because it is not one of the agent's. */
  function out(session: Session, { error, resetsAt }: Fault): { behind: Choice[]; tried: Tried } | undefined {
    const chain = choices(session), at = chain.findIndex(choice => same(choice, session)), kept = places.get(session.id), place = kept && same(kept.at, session) ? kept : undefined;
    if (!helps(error) || (!place && (chain.length < 2 || at < 0))) return undefined;
    if (resetsAt) rests.set(key(session), resetsAt);
    return { behind: place?.behind ?? chain.slice(at + 1), tried: [...place?.tried ?? [], { model: modelName(session), why: resetsAt ? spent : error, ...(resetsAt && { until: resetsAt }) }] };
  }

  async function move(old: Session, { behind, tried: before }: { behind: Choice[]; tried: Tried }): Promise<string | undefined> {
    await new Promise(resolve => setImmediate(resolve));
    const { next, behind: left, skipped } = await pick(behind, old), all = [...before, ...skipped];
    const stuck = await hostFor(old).stopFor('停下').then(() => undefined, words);
    if (stuck) return `${lines(all)}\n没有换模型：${stuck}`;
    if (!store.sessions.has(old.id) || [old, store.sessions.get(old.startedBy!)].some(row => row?.archived)) return '会话已归档，没做完。';
    if (!next) return `几个模型都用不了：\n${lines(all)}`;
    // No await up to `moved`: the task is in the new session before the old one points to it.
    const session = start(old, next), { model, why } = before.at(-1)!;
    places.set(session.id, { at: next, behind: left, tried: all });
    hostFor(session).note(`${lines(all)}\n换成备用：${modelName(next)}，接着做。`);
    passOn(old.id, session.id, `前一个模型 ${model} 停下了：${why}。换你接着做。先看工作目录现在的样子，做完的不要重做。它的完整记录：${store.historyFile(old.id)}`);
    store.update(old, { archived: true, handedTo: session.id, inFlight: false });
    await moved(old.id);
  }

  async function ask(session: Session, among: Choice[], before: Tried): Promise<void> {
    const mark = {};
    asking.set(session.id, mark);
    const { next, behind, skipped } = await pick(among, session);
    if (asking.get(session.id) !== mark) return;
    offers.set(session.id, { tried: [...before, ...skipped], ...(next && { next }), behind });
    changed();
  }

  /** Takes back what was offered, and what is still being looked for. */
  function withdraw(id: string): void {
    offers.delete(id);
    asking.delete(id);
  }

  return {
    pick, places, withdraw, redo,
    /** A started session failed at its task: `true` when the next model takes it. */
    takesOver(id: string, fault: Fault): boolean {
      if (switching(id)) return true;
      const old = store.sessions.get(id)!, found = out(old, fault);
      if (!found) return false;
      store.update(old, { inFlight: true });
      holdSession(id, move(old, found).catch(words).then(async why => {
        if (why !== undefined) {
          await over(id, why);
          store.update(old, { inFlight: false });
        }
        changed();
      }));
      return true;
    },
    /** A round of a session somebody talks in ended; its user is asked, or the host goes on by itself. */
    ended(session: Session, text: string | undefined, opener: string | undefined, fault?: Fault): void {
      if (text === undefined && !fault) return void unfinished.delete(session.id);
      if (text !== undefined) unfinished[hostFor(session).backgroundRunning ? 'add' : 'delete'](session.id);
      const found = fault && out(session, fault);
      withdraw(session.id);
      if (!found) return void redo.delete(session.id);
      redo.set(session.id, atWork(session.id, text, opener));
      const asked = ask(session, found.behind, found.tried);
      if (byItself(session)) holdSession(session.id, asked.then(() => pressAll(session)));
    },
    offer: (id: string) => offers.get(id),
    /** The offered model did not start. */
    async refused(session: Session, why: string): Promise<void> {
      const { behind, tried: before, next } = offers.get(session.id)!;
      await ask(session, behind, [...before, { model: modelName(next!), why }]);
    },
    taken(from: string, to: string): void {
      const { next, behind, tried } = offers.get(from)!;
      places.set(to, { at: next!, behind, tried });
      redo.set(to, redo.get(from)!);
      offers.delete(from);
    },
  };
}
