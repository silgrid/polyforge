import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readyOrder } from '@polyforge/contract/host';
export * from './ready.ts';
import { claimJudgement, type CapabilityFacts, type ReadyItem } from '@polyforge/hub';
import type { ProjectSettings } from '@polyforge/settings';
import { topics, type Bus, type Cursor, type Event } from '@polyforge/events';
import { returnedToDraft, ticketOpen, type Guard } from '../guard/index.ts';
import { consumeOwnerAnswer, pendingOwnerAnswers } from '../station/owner-answers.ts';

type Row = { item: Pick<ReadyItem['item'], 'id' | 'project' | 'bundle_name' | 'priority' | 'created_at'>; claim: ReadyItem['claim'] };
type Wake = { kind: string; wi?: string; data: unknown };
export interface ButlerTurn {
  hub: string; project: string; autoStart: boolean; events: Wake[]; prompt: string;
}
export interface ButlerOptions {
  hub: string; project: string; machine: string; root: string;
  settings?: ProjectSettings['butler'];
  pendingSubmissions?: Set<string>;
  bus: Pick<Bus, 'snapshotOf' | 'publish' | 'subscribe'>;
  guard: Pick<Guard, 'list'> & Partial<Pick<Guard, 'ledger' | 'view' | 'takeInterrupted'>>;
  queue: { ready(project: string, machine: string): Promise<Row[]> };
  capabilities(): CapabilityFacts;
  filing?: {
    primary(): Promise<string | undefined>;
    count(argv: string[]): Promise<string>;
    /** Use file create --ready so the project's ready_lanes and primary checks also apply at write time. */
    createReady(input: { project: string; lane: string; goal: string; idem: string }): Promise<void>;
  };
  /** Resolve only when the project session has finished this entire turn. */
  turn(input: ButlerTurn): Promise<void>;
  onError(error: unknown): void;
}

type QueueOptions = {
  hub: string; project: string; root: string; autoStart: () => boolean;
  turn(input: ButlerTurn): Promise<void>; onError(error: unknown): void;
  beforeTurn?: () => void;
  windowMs?: number;
};
function wakeQueue(options: QueueOptions) {
  const { hub, project, root } = options;
  const onError = (error: unknown) => options.onError(error);
  const windowMs = options.windowMs ?? 20_000;
  const pending = new Map<string, Wake>();
  let busy = false, stopped = false, due = false;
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
      const delay = afterMs ?? windowMs;
      window = setTimeout(() => {
        window = undefined;
        due = true;
        void drain();
      }, delay);
    }
  }
  async function drain() {
    if (stopped || busy || !due) return;
    due = false;
    if (!pending.size) return;
    busy = true;
    const batch = new Map(pending);
    pending.clear();
    try {
      const events = [...batch.values()];
      const tickets = new Set(events.map(e => e.wi));
      const lanes = [...tickets].filter((wi): wi is string => !!wi && existsSync(join(root, wi, 'lane', 'LANE.md')))
        .map(wi => `# ${wi} — ${join(root, wi, 'lane', 'LANE.md')}`);
      const answers = [...tickets].filter((wi): wi is string => !!wi).flatMap(wi => pendingOwnerAnswers(root, wi));
      const answerLines = answers.map(answer => `# 正式答复 ${answer.wi} — ${answer.id}\n${answer.text}\n冻结车道：${JSON.stringify(answer.frozenLane ?? null)}`);
      const prompt = [JSON.stringify({ hub, project, auto_run: options.autoStart(), events }), ...lanes, ...answerLines].filter(Boolean).join('\n\n');
      if (stopped) return;
      options.beforeTurn?.();
      await options.turn({ hub, project, autoStart: options.autoStart(), events, prompt });
      for (const answer of answers) consumeOwnerAnswer(root, answer.wi, answer.id);
    } catch (error) {
      onError(error);
      for (const [key, event] of batch) if (!pending.has(key)) wake(key, event);
    } finally {
      busy = false;
      void drain();
    }
  }
  function stop() {
    stopped = true;
    clearTimeout(window);
    window = undefined;
    due = false;
    pending.clear();
  }
  return { wake, stop, start() { stopped = false; }, pending, get stopped() { return stopped; } };
}

/** One subscription group and one model session per (hub, project). */
export function projectButler(options: ButlerOptions) {
  const { hub, project, machine, guard, bus, onError } = options;
  const autoStart = options.settings?.auto_run === true;
  const wiTopic = topics.wi(hub, project);
  const butlerTopic = topics.butler(hub, project);
  const runs = () => guard.list().filter(run => run.lane.project === project && !returnedToDraft(run));
  const listeners = new Map<string, () => void>();
  const submitted = options.pendingSubmissions ?? new Set<string>();
  const waiting = new Map<string, { since: number; reminded: boolean }>();
  let ready = new Set<string>();
  let stopped = true;
  let timer: NodeJS.Timeout | undefined;
  const queue = wakeQueue({
    hub, project, root: options.root, autoStart: () => autoStart, turn: options.turn, onError,
    beforeTurn: () => { bus.publish(butlerTopic, 'butler.wake', snapshot()); },
  });

  function wake(key: string, event: Wake, immediate = false) {
    if (stopped) return;
    queue.wake(key, event, immediate ? 0 : undefined);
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

  function watch(wi: string, since: Cursor | null = null) {
    listen(topics.run(hub, wi), event => {
      const { kind, data } = event;
      const change = data as { status?: string; awaiting?: string; step?: string; round?: number };
      if (kind === 'run.decided' && change.status === 'active' && change.awaiting === 'acceptance') {
        wake(`ticket.accept_requested:${wi}`, { kind: 'ticket.accept_requested', wi, data }, true);
      }
      if (kind === 'run.decided' && (change.status === 'done' || change.status === 'fail')) {
        unlisten(topics.run(hub, wi));
        void refresh();
        wake(`ticket.finished:${wi}`, { kind: 'ticket.finished', wi, data });
      }
    }, since);
  }

  async function discover() {
    const rows = await options.queue.ready(project, machine);
    if (stopped) return;
    const caps = options.capabilities();
    const open = new Set(runs().map(r => r.wi));
    const present = new Set<string>();
    const next = new Set<string>();
    for (const { item, claim } of readyOrder(rows, r => ({
      waitedBy: r.claim.waitedBy, priority: r.item.priority, createdAt: r.item.created_at,
    }))) {
      const wi = item.id;
      if (item.project !== project || !item.bundle_name || open.has(wi)) continue;
      present.add(wi);
      const wait = waiting.get(wi) ?? { since: Date.now(), reminded: false };
      waiting.set(wi, wait);
      const judgement = claimJudgement({ ...caps, heldBy: claim.heldBy, required: claim.capabilities });
      if (judgement.claim) {
        next.add(wi);
        const data = { wi, lane: item.bundle_name };
        // No run exists to snapshot yet. Start at the ready event so even an immediate open is observed.
        if (!ready.has(wi)) watch(wi, bus.publish(wiTopic, 'wi.ready', data));
        if (submitted.delete(wi)) wake(`ready:${wi}`, { kind: 'wi.submitted', wi, data }, true);
        else if (!ready.has(wi)) wake(`ready:${wi}`, { kind: 'wi.ready', wi, data });
      }
      if (!wait.reminded && Date.now() - wait.since >= 30 * 60_000) {
        wait.reminded = true;
        const reason = judgement.claim ? (autoStart ? 'the ticket has not started yet' : 'auto_run is off') : judgement.reason;
        const data = { wi, reason };
        bus.publish(wiTopic, 'wi.held', data);
        wake(`held:${wi}`, { kind: 'wi.held', wi, data });
      }
    }
    for (const wi of waiting.keys()) if (!present.has(wi)) {
      waiting.delete(wi);
      queue.pending.delete(`held:${wi}`);
      submitted.delete(wi);
      if (!open.has(wi)) unlisten(topics.run(hub, wi));
    }
    for (const wi of ready) if (!next.has(wi)) queue.pending.delete(`ready:${wi}`);
    ready = next;
  }

  let tail = Promise.resolve();
  function refresh() {
    tail = tail.then(() => stopped ? undefined : discover()).catch(onError);
    return tail;
  }

  async function restore() {
    for (const run of runs()) {
      const { wi, awaiting, step, round, status } = run;
      if (status === 'done' || status === 'fail') continue;
      if (status === 'active' || ticketOpen(run)) watch(wi);
      if (status === 'active' && awaiting === 'acceptance') {
        wake(`ticket.accept_requested:${wi}`, { kind: 'ticket.accept_requested', wi, data: { step, round, status, awaiting } }, true);
      } else if (!ticketOpen(run) && pendingOwnerAnswers(options.root, wi).length > 0) {
        wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step, round } });
      }
    }
    await refresh();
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

  function snapshot() {
    const list = runs();
    const opened = new Set(list.map(run => run.wi));
    return {
      awaiting: list.filter(run => run.awaiting === 'butler').map(run => run.wi),
      ready: [...ready].filter(wi => !opened.has(wi)),
    };
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    queue.start();
    bus.snapshotOf(wiTopic, async () => snapshot().ready);
    bus.snapshotOf(butlerTopic, async () => snapshot());
    listen(wiTopic, ({ kind, data }) => {
      if (kind === 'wi.submitted') {
        submitted.add((data as { wi: string }).wi);
        void refresh();
      } else if (kind === 'landings.changed') void refresh();
      else if (kind === 'ticket.start_failed') {
        const value = data as { wi: string; error?: string };
        wake(`ticket.start_failed:${value.wi}`, { kind: 'ticket.start_failed', wi: value.wi, data }, true);
      }
    });
    timer = setInterval(() => { void refresh(); void fileDue(); }, 60_000);
    await Promise.all([restore(), fileDue()]);
  }

  function stop() {
    stopped = true;
    const pendingEvents = [...queue.pending.values()];
    queue.stop();
    clearInterval(timer);
    for (const unsubscribe of listeners.values()) unsubscribe();
    listeners.clear();
    // A replacement driver must recheck eligibility for submissions still in the wake window.
    for (const event of pendingEvents) if (event.kind === 'wi.submitted' && event.wi) submitted.add(event.wi);
    waiting.clear();
    ready.clear();
    if (!options.pendingSubmissions) submitted.clear();
  }
  function ownerReady(wi: string) {
    if (stopped) return;
    const run = guard.list().find(r => r.wi === wi && r.lane.project === project);
    if (!run) return;
    watch(wi);
    if (!ticketOpen(run) && pendingOwnerAnswers(options.root, wi).length > 0) {
      wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step: run.step, round: run.round } });
    }
  }
  return { start, stop, refresh, watch, ownerReady, snapshot };
}

/** One ticket's event driver: wakes its ticket butler session only for that ticket. */
export function ticketButler(options: ButlerOptions & { wi: string }) {
  const { hub, project, guard, bus, onError, wi } = options;
  const autoStart = options.settings?.auto_run === true;
  const listeners = new Map<string, () => void>();
  const sessions = new Map<string, string>();
  let stopped = true, opened = false;
  const queue = wakeQueue({
    hub, project, root: options.root, autoStart: () => autoStart, turn: options.turn, onError,
  });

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
  function watch(wi: string, since: Cursor | null = null) {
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
      const change = data as { status?: string; cause?: string; awaiting?: string };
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
        'landing.lost', 'run.recovered', 'run.resumed', 'member.failed'].includes(kind) ||
        (kind === 'tool.done' && change.cause === 'station_restart')) {
        wake(['member.failed', 'step.overtime', 'step.stalled', 'step.model_wait'].includes(kind) ? wakeKey(kind, data) : `${kind}:${wi}`, { kind, wi, data });
      }
    }, since);
    session();
  }
  async function restore() {
    const run = current();
    if (!run) return;
    watch(wi);
    if (run.status === 'active' && run.awaiting === 'butler') {
      const entries = guard.ledger ? guard.ledger(wi).filter(e => e.change.kind !== 'run.settings') : undefined;
      const fresh = entries ? entries.length <= 1 : run.seq <= 1;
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
  function ownerReady(wi: string) {
    if (stopped || wi !== options.wi) return;
    const run = current();
    if (!run) return;
    watch(options.wi);
    wake(`run.recovered:${options.wi}`, { kind: 'run.recovered', wi: options.wi, data: { step: run.step, round: run.round } });
  }
  return { start, stop, refresh: async () => {}, watch, ownerReady, snapshot: () => ({ awaiting: [], ready: [] }) };
}
