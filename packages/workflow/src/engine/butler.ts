import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { topics, type Bus, type Cursor, type Event } from '@polyforge/events';
import type { Run } from '../model/run.ts';
import type { Guard } from './guard.ts';
import { progressMark, stuckNote, stuckQuestion, StuckReasonPrefix } from './stuck.ts';

type Wake = { kind: string; wi?: string; data: unknown };
export interface ButlerTurn { hub: string; project: string; events: Wake[]; prompt: string }
export interface ButlerOptions {
  hub: string; project: string; wi: string; root: string;
  bus: Pick<Bus, 'subscribe'>;
  guard: Pick<Guard, 'list' | 'ledger' | 'members' | 'slots' | 'landing'> & Partial<Pick<Guard, 'view' | 'takeInterrupted'>>;
  park(run: Run, why: string, question: string): Promise<unknown>;
  turn(input: ButlerTurn): Promise<void>;
  onError(error: unknown): void;
}

/** What the engine does not know about a run's directory and its owner's answers. */
export type ButlerParts = {
  dir(wi: string): string;
  answers: { pending(wi: string): { id: string; wi: string; text: string; frozenLane?: unknown }[]; consume(wi: string, id: string): unknown };
};
type QueueOptions = {
  hub: string; project: string; root: string; parts: ButlerParts;
  turn(input: ButlerTurn): Promise<void>; onError(error: unknown): void; barred(event: Wake): boolean;
};
const stepAlerts = ['member.failed', 'step.overtime', 'step.stalled', 'step.model_wait'];
const wakeWindowMs = 1_000;
const retryDelayMs = 10_000;
function wakeQueue(options: QueueOptions) {
  const { hub, project, root, parts: { dir, answers: said } } = options;
  const onError = (error: unknown) => options.onError(error);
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
      const delay = afterMs ?? wakeWindowMs;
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
    const batch = new Map([...pending].filter(([, event]) => !options.barred(event)));
    pending.clear();
    if (!batch.size) return;
    busy = true;
    try {
      const events = [...batch.values()];
      const tickets = new Set(events.map(e => e.wi));
      const lanes = [...tickets].filter((wi): wi is string => !!wi && existsSync(join(root, wi, 'lane', 'LANE.md')))
        .map(wi => `# ${wi} — ${join(dir(wi), 'lane', 'LANE.md')}`);
      const answers = [...tickets].filter((wi): wi is string => !!wi).flatMap(wi => said.pending(wi));
      const answerLines = answers.map(answer => `# 正式答复 ${answer.wi} — ${answer.id}\n${answer.text}\n冻结车道：${JSON.stringify(answer.frozenLane ?? null)}`);
      const prompt = [JSON.stringify({ hub, project, events }), ...lanes, ...answerLines].filter(Boolean).join('\n\n');
      if (stopped) return;
      await options.turn({ hub, project, events, prompt });
      for (const answer of answers) said.consume(answer.wi, answer.id);
    } catch (error) {
      onError(error);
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
    clearTimeout(window);
    window = undefined;
    due = false;
    pending.clear();
  }
  return { wake, stop, start() { stopped = false; }, get busy() { return busy; },
    get idle() { return !busy && !pending.size; } };
}

/** Wakes the session that runs a run: once when it opens, then for what it has to act on. */
export function runButler(options: ButlerOptions, parts: ButlerParts) {
  const { hub, project, guard, bus, onError, wi } = options;
  const listeners = new Map<string, () => void>();
  const sessions = new Map<string, string>();
  let stopped = true, opened = false;
  const paused = () => guard.slots.snapshot().paused;
  const queue = wakeQueue({ hub, project, root: options.root, parts, turn: options.turn, onError,
    barred: ({ kind }) => paused() && !stepAlerts.includes(kind) });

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
        wake(stepAlerts.includes(kind) ? wakeKey(kind, data) : `${kind}:${wi}`, { kind, wi, data });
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
      if (fresh && !opened) wakeOpened({ step: run.step, round: run.round });
      else wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step: run.step, round: run.round } });
    } else if (parts.answers.pending(wi).length > 0 && run.status !== 'done' && run.status !== 'fail') {
      wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step: run.step, round: run.round } });
    }
  }
  async function start() {
    if (!stopped) return;
    stopped = false;
    queue.start();
    let wasPaused = paused();
    listen('host', () => {
      if (paused() === wasPaused) return;
      wasPaused = !wasPaused;
      if (!wasPaused) void catchUp();
    });
    if (wasPaused) watch(); else await catchUp();
  }
  async function catchUp() {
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
  async function checkStuck() {
    if (paused() || guard.landing.queues(wi)) { stuckAt = undefined; return; }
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
  return { start, stop, ownerReady, checkStuck, get busy() { return queue.busy; } };
}
