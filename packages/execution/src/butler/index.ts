import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { workedBySession, type LocalQueueFacts } from '@polyforge/contract';
import { readyOrder } from '@polyforge/contract/host';
export * from './ready.ts';
import { claimJudgement, type CapabilityFacts, type ReadyItem } from '@polyforge/hub';
import type { ProjectSettings } from '@polyforge/settings';
import { topics, type Bus, type Cursor, type Event } from '@polyforge/events';
import { errorText } from '@polyforge/kernel';
import { refusalWords } from '@polyforge/workitem';
import { capsuleDir, returnedToDraft, type Guard, type Run } from '../guard/index.ts';
import { consumeOwnerAnswer, pendingOwnerAnswers } from '../station/owner-answers.ts';
import { claimHeld, type TicketStarts } from '../station/starts.ts';
import { progressMark, stuckNote, stuckQuestion, StuckReasonPrefix } from './stuck.ts';

type Row = { item: Pick<ReadyItem['item'], 'id' | 'project' | 'bundle_name' | 'priority' | 'created_at'> & { slug?: string }; claim: ReadyItem['claim'] };
type Wake = { kind: string; wi?: string; data: unknown };
export interface ProgramOptions {
  hub: string; project: string; machine: string;
  settings?: ProjectSettings['butler'];
  bus: Pick<Bus, 'snapshotOf' | 'publish' | 'subscribe'>;
  guard: Pick<Guard, 'list'>;
  /** The ready queue as this machine may claim it; undefined: this connection may not read it. */
  queue: { ready(project: string, machine: string): Promise<Row[] | undefined> };
  capabilities(): CapabilityFacts;
  starts: Pick<TicketStarts, 'submission' | 'cancel' | 'kept' | 'claimedOf' | 'launch' | 'leave' | 'wait' | 'reason' | 'failure' | 'settle'>;
  /** Whether a person is claiming the ticket for a session, or holds it: auto_run keeps away. */
  taking(wi: string): boolean;
  /** Tells the owner, once per wait, why a ready ticket has not started for half an hour. */
  remind(item: Row['item'], reason: string): void;
  /** Whether the owner still has a reminder of this ticket. */
  reminded(wi: string): boolean;
  /** Takes back the project's reminders of every ticket but these, and all but the newest of each. */
  keep(wis: ReadonlySet<string>): void;
  filing?: {
    primary(): Promise<string | undefined>;
    count(argv: string[]): Promise<string>;
    createReady(input: { project: string; lane: string; goal: string; idem: string }): Promise<void>;
  };
  onError(error: unknown): void;
}
export interface ButlerTurn { hub: string; project: string; events: Wake[]; prompt: string }
export interface TicketButlerOptions {
  hub: string; project: string; wi: string; root: string;
  bus: Pick<Bus, 'subscribe'>;
  guard: Pick<Guard, 'list' | 'ledger' | 'members' | 'slots' | 'landing'> & Partial<Pick<Guard, 'view' | 'takeInterrupted'>>;
  /** Parks the run it was judged on, with its one question to the owner. */
  park(run: Run, why: string, question: string): Promise<unknown>;
  /** Resolve only when the session has finished this entire turn. */
  turn(input: ButlerTurn): Promise<void>;
  onError(error: unknown): void;
}

type QueueOptions = {
  hub: string; project: string; root: string;
  turn(input: ButlerTurn): Promise<void>; onError(error: unknown): void;
};
const wakeWindowMs = 1_000;
/** A failed turn's batch waits this long before the retry turn. */
const retryDelayMs = 10_000;
function wakeQueue(options: QueueOptions) {
  const { hub, project, root } = options;
  const onError = (error: unknown) => options.onError(error);
  const pending = new Map<string, Wake>();
  let busy = false, stopped = false, due = false, held = false;
  let window: NodeJS.Timeout | undefined;
  function wake(key: string, event: Wake, afterMs?: number) {
    if (stopped) return;
    pending.set(key, event);
    if (afterMs === 0) {
      clearTimeout(window);
      window = undefined;
      if (!due) {
        window = setTimeout(() => {
          window = undefined;
          due = true;
          void drain();
        }, 0);
      }
      return;
    }
    if (!window && !due) {
      const delay = afterMs ?? wakeWindowMs;
      window = setTimeout(() => {
        window = undefined;
        due = true;
        void drain();
      }, delay);
    }
  }
  async function drain() {
    if (stopped || busy || held || !due) return;
    due = false;
    if (!pending.size) return;
    busy = true;
    const batch = new Map(pending);
    pending.clear();
    try {
      const events = [...batch.values()];
      const tickets = new Set(events.map(e => e.wi));
      const lanes = [...tickets].filter((wi): wi is string => !!wi && existsSync(join(root, wi, 'lane', 'LANE.md')))
        .map(wi => `# ${wi} — ${join(capsuleDir(root, wi), 'lane', 'LANE.md')}`);
      const answers = [...tickets].filter((wi): wi is string => !!wi).flatMap(wi => pendingOwnerAnswers(root, wi));
      const answerLines = answers.map(answer => `# 正式答复 ${answer.wi} — ${answer.id}\n${answer.text}\n冻结车道：${JSON.stringify(answer.frozenLane ?? null)}`);
      const prompt = [JSON.stringify({ hub, project, events }), ...lanes, ...answerLines].filter(Boolean).join('\n\n');
      if (stopped) return;
      await options.turn({ hub, project, events, prompt });
      for (const answer of answers) consumeOwnerAnswer(root, answer.wi, answer.id);
    } catch (error) {
      onError(error);
      // An event of the failed turn waits with it.
      clearTimeout(window);
      window = undefined;
      due = false;
      for (const [key, event] of batch) wake(key, pending.get(key) ?? event, retryDelayMs);
    } finally {
      busy = false;
      void drain();
    }
  }
  function stop() {
    stopped = true;
    held = false;
    clearTimeout(window);
    window = undefined;
    due = false;
    pending.clear();
  }
  return { wake, stop, drain, hold(on: boolean) { held = on; }, start() { stopped = false; },
    get idle() { return !busy && !pending.size; } };
}

/**
 * One project's program: reads the ready queue, starts what was submitted (and, with auto_run, whatever is claimable),
 * files the scheduled tickets and reminds the owner once of a ticket somebody asked for that waits too long.
 */
export function projectProgram(options: ProgramOptions) {
  const { hub, project, machine, guard, bus, starts, onError } = options;
  const autoRun = options.settings?.auto_run === true;
  const wiTopic = topics.wi(hub, project);
  const waiting = new Map<string, { since: number; reminded: boolean }>();
  let ready = new Set<string>();
  /** The ready tickets of the last read that nobody submitted, each with what holds it, for the cards alone. */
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
      // No permission is not an empty queue: what was submitted keeps its place.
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
      // The main session's: nothing starts it, and what was asked for while it had a workflow is dropped.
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
      // The half hour counts from the first read that finds the ticket asked for; a failed start has dropped its submission.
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

  /** Whether a run took the ticket, which the last read may still list. */
  function taker() {
    const opened = new Set(guard.list().filter(run => !returnedToDraft(run)).map(run => run.wi));
    return (wi: string) => opened.has(wi);
  }
  /** The claimable tickets of the last read that no run took since. */
  function claimable() {
    const opened = taker();
    return [...ready].filter(wi => !opened(wi));
  }
  /** The last read as the cards show it. */
  function queue(): typeof read {
    const opened = taker();
    return { ...read, ...(read.tickets && { tickets: read.tickets.filter(({ wi }) => !opened(wi))
      .map(({ wi, reason = autoRun ? starts.reason(wi) : undefined }) => ({ wi, ...(reason && { reason }) })) }) };
  }
  /** Has the pages read the cards again when what they say of the queue changed. */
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

/** One ticket's event driver: wakes its ticket butler session only for that ticket. */
export function ticketButler(options: TicketButlerOptions) {
  const { hub, project, guard, bus, onError, wi } = options;
  const listeners = new Map<string, () => void>();
  const sessions = new Map<string, string>();
  let stopped = true, opened = false;
  const queue = wakeQueue({ hub, project, root: options.root, turn: options.turn, onError });

  function wake(key: string, event: Wake, immediate = false) {
    if (stopped) return;
    queue.wake(key, event, immediate ? 0 : undefined);
  }
  function wakeKey(kind: string, data: unknown) {
    const value = data as { step?: string; id?: string } | undefined;
    const step = value?.step || (value?.id && guard.view?.(value.id)?.step);
    return step ? `${kind}:${wi}:${step}` : `${kind}:${wi}`;
  }
  function wakeOpened(data: unknown) {
    if (opened || stopped) return;
    opened = true;
    queue.wake(`run.opened:${wi}`, { kind: 'run.opened', wi, data }, 0);
  }
  function listen(topic: string, receive: (event: Event) => void, since: Cursor | null = null) {
    if (listeners.has(topic) || stopped) return;
    const retry = (error: unknown) => {
      onError(error);
      const timeout = setTimeout(() => {
        listeners.delete(topic);
        listen(topic, receive);
        void restore();
      }, 5000);
      listeners.set(topic, () => clearTimeout(timeout));
    };
    const unsubscribe = bus.subscribe([topic], since, event => {
      if (!('reset' in event)) receive(event);
    }, retry);
    listeners.set(topic, unsubscribe);
  }
  function unlisten(topic: string) {
    listeners.get(topic)?.();
    listeners.delete(topic);
  }
  function current() {
    return guard.list().find(run => run.wi === wi && run.lane.project === project);
  }
  function watch() {
    const run = () => current();
    function session(after: Cursor | null = null) {
      const id = run()?.session;
      const prev = sessions.get(wi);
      if (prev && prev !== id) {
        unlisten(topics.session(prev));
        sessions.delete(wi);
      }
      if (!id) return;
      sessions.set(wi, id);
      listen(topics.session(id), ({ kind, data }) => {
        // A session turn end isn't a failed step. Only the guard knows whether it handed off.
        if (['step.stalled', 'step.model_wait', 'step.overtime'].includes(kind) && run()?.session === id) {
          wake(wakeKey(kind, data), { kind, wi, data });
        }
      }, after);
    }
    listen(topics.run(hub, wi), event => {
      const { kind, data } = event;
      const change = data as { status?: string; cause?: string };
      if (['step.started', 'step.handed_off', 'step.ended', 'step.overtime'].includes(kind)) session(event);
      if (kind === 'run.decided' && (change.status === 'done' || change.status === 'fail')) {
        unlisten(topics.run(hub, wi));
        const id = sessions.get(wi);
        if (id) unlisten(topics.session(id));
        sessions.delete(wi);
        return;
      }
      if (kind === 'run.opened') {
        if (!opened) wakeOpened(data);
      } else if (['step.handed_off', 'step.ended', 'step.overtime', 'step.stalled', 'step.model_wait',
        'landing.lost', 'landing.granted', 'run.recovered', 'run.resumed', 'member.failed'].includes(kind) ||
        (kind === 'tool.done' && change.cause === 'station_restart')) {
        wake(['member.failed', 'step.overtime', 'step.stalled', 'step.model_wait'].includes(kind) ? wakeKey(kind, data) : `${kind}:${wi}`, { kind, wi, data });
      }
    });
    session();
  }
  async function restore() {
    const run = current();
    if (!run) return;
    watch();
    if (run.status === 'active' && run.awaiting === 'butler') {
      const fresh = guard.ledger(wi).filter(e => e.change.kind !== 'run.settings').length <= 1;
      if (fresh) wakeOpened({ step: run.step, round: run.round });
      else wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step: run.step, round: run.round } });
    } else if (pendingOwnerAnswers(options.root, wi).length > 0 && run.status !== 'done' && run.status !== 'fail') {
      wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step: run.step, round: run.round } });
    }
  }
  async function start() {
    if (!stopped) return;
    stopped = false;
    queue.start();
    if (guard.slots.snapshot().paused) {
      queue.hold(true);
      // Read paused and subscribe with no await between, or a resume event is missed.
      listen('host', () => {
        if (guard.slots.snapshot().paused) return;
        queue.hold(false);
        unlisten('host');
        void queue.drain();
      });
    }
    await restore();
    for (const member of guard.takeInterrupted?.(wi) ?? []) {
      wake(wakeKey('member.failed', member), { kind: 'member.failed', wi, data: member });
    }
  }
  function stop() {
    stopped = true;
    queue.stop();
    for (const unsubscribe of listeners.values()) unsubscribe();
    listeners.clear();
    sessions.clear();
  }
  function ownerReady() {
    if (stopped) return;
    const run = current();
    if (!run) return;
    watch();
    wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step: run.step, round: run.round } });
  }
  let stuckAt: string | undefined;
  /** The minute check: a run that waits on its idle butler with nothing under way wakes it once, then parks. */
  async function checkStuck() {
    // A paused host opens no step, so standing still says nothing; the count starts over when it goes on.
    // Nor does a run that queues for the landing lock: the grant wakes its butler.
    if (guard.slots.snapshot().paused || guard.landing.queues(wi)) { stuckAt = undefined; return; }
    const run = current();
    if (stopped || !queue.idle || run?.status !== 'active' || run.awaiting !== 'butler' ||
        Object.values(guard.members(wi).woken).some(woken => woken.live)) return;
    const at = progressMark(run, guard.ledger(wi));
    if (at !== stuckAt) {
      stuckAt = at;
      wake(`run.stuck:${wi}`, { kind: 'run.stuck', wi, data: { step: run.step, round: run.round, reason: stuckNote } }, true);
      return;
    }
    stuckAt = undefined;
    await options.park(run, `${StuckReasonPrefix}叫醒过一次，仍没有进展`, stuckQuestion);
  }
  return { start, stop, ownerReady, checkStuck };
}
