import { workedBySession, type LocalQueueFacts } from '@polyforge/contract';
import { readyOrder } from '@polyforge/contract/host';
export * from './ready.ts';
import { claimJudgement, type CapabilityFacts, type ReadyItem } from '@polyforge/hub';
import type { ProjectSettings } from '@polyforge/settings';
import { topics, type Bus } from '@polyforge/events';
import { errorText } from '@polyforge/kernel';
import { refusalWords } from '@polyforge/workitem';
import { runButler, type ButlerOptions, type ButlerParts } from '@polyforge/workflow/host';
import { capsuleDir, returnedToDraft, type Guard } from '../guard/index.ts';
import { consumeOwnerAnswer, pendingOwnerAnswers } from '../station/owner-answers.ts';
import { claimHeld, type TicketStarts } from '../station/starts.ts';
import { ticketWords } from './words.ts';

type Row = { item: Pick<ReadyItem['item'], 'id' | 'project' | 'bundle_name' | 'priority' | 'created_at'> & { slug?: string }; claim: ReadyItem['claim'] };
export interface ProgramOptions {
  hub: string; project: string; machine: string;
  settings?: ProjectSettings['butler'];
  bus: Pick<Bus, 'snapshotOf' | 'publish' | 'subscribe'>;
  guard: Pick<Guard, 'list'>;
  queue: { ready(project: string, machine: string): Promise<Row[] | undefined> };
  capabilities(): CapabilityFacts;
  starts: Pick<TicketStarts, 'submission' | 'cancel' | 'kept' | 'claimedOf' | 'launch' | 'leave' | 'wait' | 'reason' | 'failure' | 'settle'>;
  taking(wi: string): boolean;
  remind(item: Row['item'], reason: string): void;
  reminded(wi: string): boolean;
  keep(wis: ReadonlySet<string>): void;
  filing?: {
    primary(): Promise<string | undefined>;
    count(argv: string[]): Promise<string>;
    createReady(input: { project: string; lane: string; goal: string; idem: string }): Promise<void>;
  };
  onError(error: unknown): void;
}
export function projectProgram(options: ProgramOptions) {
  const { hub, project, machine, guard, bus, starts, onError } = options;
  const autoRun = options.settings?.auto_run === true;
  const wiTopic = topics.wi(hub, project);
  const waiting = new Map<string, { since: number; reminded: boolean }>();
  let ready = new Set<string>();
  let read: Pick<LocalQueueFacts, 'unread' | 'tickets'> = {};
  let told = '';
  let stopped = true;
  let timer: NodeJS.Timeout | undefined;
  let unlisten = () => {};

  function listen() {
    unlisten = bus.subscribe([wiTopic], null, event => {
      if (!('reset' in event) && event.kind === 'landings.changed') void refresh();
    }, error => {
      onError(error);
      const retry = setTimeout(() => { listen(); void refresh(); }, 5000);
      unlisten = () => clearTimeout(retry);
    });
  }

  async function discover() {
    const rows = await options.queue.ready(project, machine);
    if (stopped) return;
    if (!rows) {
      const unread = '没有权限读这个项目的就绪队列';
      for (const wi of starts.kept(project)) starts.wait(wi, unread);
      read = { ...read, unread };
      tell();
      return;
    }
    const caps = options.capabilities();
    const open = new Set(guard.list().filter(run => run.lane.project === project && !returnedToDraft(run)).map(run => run.wi));
    const present = new Set<string>();
    const next = new Set<string>();
    const tickets: NonNullable<typeof read.tickets> = [];
    for (const { item, claim } of readyOrder(rows, r => ({
      waitedBy: r.claim.waitedBy, priority: r.item.priority, createdAt: r.item.created_at,
    }))) {
      const wi = item.id;
      if (item.project !== project || !item.bundle_name || open.has(wi)) continue;
      if (workedBySession(item.bundle_name)) { starts.cancel(wi); continue; }
      present.add(wi);
      const judgement = claimJudgement({ ...caps, heldBy: claim.heldBy, required: claim.capabilities });
      const why = claim.heldBy ? refusalWords(claimHeld(claim.heldBy))! : judgement.reason;
      const submitted = starts.submission(wi) !== undefined, taken = !submitted && options.taking(wi);
      const held = !judgement.claim ? why : taken ? '正在被会话领取，等结果' : undefined;
      if (!submitted) tickets.push({ wi, ...(held && { reason: held }) });
      if (judgement.claim) {
        next.add(wi);
        if (!ready.has(wi)) bus.publish(wiTopic, 'wi.ready', { wi, lane: item.bundle_name });
        if (submitted || (autoRun && !taken)) starts.launch({ wi, project, ...(item.slug && { slug: item.slug }) });
      } else if (submitted) starts.wait(wi, why);
      if (!submitted && !autoRun) starts.leave(wi);
      const failure = starts.failure(wi);
      if (!submitted && !autoRun && failure === undefined) { waiting.delete(wi); continue; }
      const wait = waiting.get(wi) ?? { since: Date.now(), reminded: options.reminded(wi) };
      waiting.set(wi, wait);
      if (!wait.reminded && Date.now() - wait.since >= 30 * 60_000) {
        wait.reminded = true;
        const reason = failure ? `没跑起来：${failure}` : held ?? starts.reason(wi) ?? '还在等空位';
        bus.publish(wiTopic, 'wi.held', { wi, reason });
        options.remind(item, reason);
      }
    }
    for (const wi of starts.claimedOf(project)) starts.launch({ wi, project });
    for (const wi of waiting.keys()) if (!present.has(wi)) waiting.delete(wi);
    options.keep(new Set(waiting.keys()));
    ready = next;
    read = { tickets };
    tell();
    for (const wi of starts.kept(project)) if (!present.has(wi) && !open.has(wi)) await starts.settle(wi);
  }

  let tail = Promise.resolve();
  function refresh() {
    tail = tail.then(() => stopped ? undefined : discover()).catch(error => {
      for (const wi of starts.kept(project)) starts.wait(wi, errorText(error));
      read = { ...read, unread: errorText(error) };
      if (!stopped) tell();
      onError(error);
    });
    return tail;
  }

  const last = new Map<string, number>();
  let filing = false;
  async function fileDue() {
    const port = options.filing;
    if (!port || filing) return;
    const now = Date.now();
    const due = options.settings?.file?.filter(rule =>
      now - (last.get(rule.lane) ?? -Infinity) >= rule.every_minutes * 60_000);
    if (!due?.length) return;
    filing = true;
    try {
      if (!machine || await port.primary() !== machine) return;
      for (const rule of due) {
        if (stopped) return;
        last.set(rule.lane, now);
        try {
          const result = JSON.parse(await port.count(rule.count));
          const count = typeof result === 'number' ? result : Number(result.count);
          if (stopped || !Number.isFinite(count) || count < rule.min) continue;
          const key = result.key || new Date(now).toISOString().slice(0, 10);
          const { lane, goal } = rule;
          await port.createReady({ project, lane, goal, idem: `butler:${lane}:${key}` });
          void refresh();
        } catch (error) { onError(error); }
      }
    } catch (error) { onError(error); }
    finally { filing = false; }
  }

  function taker() {
    const opened = new Set(guard.list().filter(run => !returnedToDraft(run)).map(run => run.wi));
    return (wi: string) => opened.has(wi);
  }
  function claimable() {
    const opened = taker();
    return [...ready].filter(wi => !opened(wi));
  }
  function queue(): typeof read {
    const opened = taker();
    return { ...read, ...(read.tickets && { tickets: read.tickets.filter(({ wi }) => !opened(wi))
      .map(({ wi, reason = autoRun ? starts.reason(wi) : undefined }) => ({ wi, ...(reason && { reason }) })) }) };
  }
  function tell() {
    const now = JSON.stringify(queue());
    if (now === told) return;
    told = now;
    bus.publish(wiTopic, 'queue.changed', {});
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    bus.snapshotOf(wiTopic, async () => claimable());
    listen();
    timer = setInterval(() => { void refresh(); void fileDue(); }, 60_000);
    await Promise.all([refresh(), fileDue()]);
  }

  function stop() {
    stopped = true;
    clearInterval(timer);
    unlisten();
    waiting.clear();
    ready.clear();
    read = {};
  }
  return { start, stop, refresh, claimable, queue };
}

export type { ButlerTurn } from '@polyforge/workflow/host';
export type TicketButlerOptions = ButlerOptions & { root: string };
export const butlerParts = (root: string): ButlerParts => ({ dir: wi => capsuleDir(root, wi), words: ticketWords,
  answers: { pending: wi => pendingOwnerAnswers(root, wi), consume: (wi, id) => consumeOwnerAnswer(root, wi, id) } });
export const ticketButler = (options: TicketButlerOptions) => runButler(options, butlerParts(options.root));
