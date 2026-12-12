import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readyOrder } from '@polyforge/contract/host';
import { claimJudgement, type CapabilityFacts, type ReadyItem } from '@polyforge/hub';
import type { ProjectSettings } from '@polyforge/settings';
import type { Guard, GuardBus } from '../guard/index.ts';

interface Cursor { epoch: string; seq: number }
interface Event extends Cursor { topic: string; kind: string; data: unknown }
interface Bus extends GuardBus {
  snapshotOf(topic: string, read: (topic: string) => Promise<unknown>): void;
  publish(topic: string, kind: string, data: unknown): Cursor;
  subscribe(topics: readonly string[], since: Cursor | null,
    receive: (event: Event | { reset: true; snapshot: Record<string, unknown> }) => void,
    onError: (error: unknown) => void): () => void;
}
type Address = `butler:${string}/${string}`;
type Mail = { id: string; text: string; ref?: { wi?: string } };
type Row = { item: Pick<ReadyItem['item'], 'id' | 'project' | 'bundle_name' | 'priority' | 'created_at'>; claim: ReadyItem['claim'] };
type Wake = { kind: string; wi?: string; data: unknown };
export interface ButlerTurn {
  hub: string; project: string; autoStart: boolean; events: Wake[]; prompt: string;
}
export interface ButlerOptions {
  hub: string; project: string; machine: string; root: string; workspace: string; factory: string;
  settings?: ProjectSettings['butler'];
  bus: Bus;
  guard: Pick<Guard, 'list'>;
  mailbox: {
    address: Address;
    box: {
      inbox(address: Address, query: { unread: true }): Promise<Mail[]>;
      ack(address: Address, id: string): Promise<void>;
    };
  };
  queue: { ready(project: string, machine: string): Promise<Row[]> };
  capabilities(): CapabilityFacts;
  filing?: {
    primary(): Promise<string | undefined>;
    count(argv: string[]): Promise<string>;
    /** Use file create --ready so the project's ready_lanes and primary checks also apply at write time. */
    createReady(input: { project: string; lane: string; goal: string; idem: string }): Promise<void>;
  };
  projectHandbook?(): Promise<string | undefined>;
  /** Resolve only when the project session has finished this entire turn. */
  turn(input: ButlerTurn): Promise<void>;
  onError(error: unknown): void;
}

function handbook({ workspace, factory }: ButlerOptions) {
  const path = '_butler/handbook.md';
  const local = join(workspace, '.polyforge/workflows', path);
  return readFileSync(existsSync(local) ? local : join(factory, path), 'utf8');
}

/** One subscription group and one model session per (hub, project). */
export function projectButler(options: ButlerOptions) {
  const { hub, project, machine, guard, bus, mailbox: { address, box }, onError } = options;
  const autoStart = options.settings?.auto_start === true;
  const wiTopic = `wi/${hub}/${project}`;
  const mailTopic = `mailbox/${address}`;
  const butlerTopic = `butler/${hub}/${project}`;
  const runs = () => guard.list().filter(run => run.lane.project === project);
  const listeners = new Map<string, () => void>();
  const pending = new Map<string, Wake>();
  const submitted = new Set<string>();
  const waiting = new Map<string, { since: number; reminded: boolean }>();
  let ready = new Set<string>();
  let busy = false, stopped = true, due = false;
  let window: NodeJS.Timeout | undefined, timer: NodeJS.Timeout | undefined;

  function wake(key: string, event: Wake) {
    if (stopped) return;
    pending.set(key, event);
    if (!window && !due) window = setTimeout(() => {
      window = undefined;
      due = true;
      void drain();
    }, 20_000);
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
      const opened = new Set(runs().map(run => run.wi));
      const lanes = [...tickets].filter((wi): wi is string => !!wi).map(wi => {
        const path = join(options.root, wi, 'lane', 'LANE.md');
        return opened.has(wi) ? `# ${wi} — ${path}\n${readFileSync(path, 'utf8')}` : `# ${wi} — 开跑后读 ${path}`;
      });
      const prompt = [handbook(options), await options.projectHandbook?.(),
        JSON.stringify({ hub, project, auto_start: autoStart, events }), ...lanes].filter(Boolean).join('\n\n');
      if (stopped) return;
      bus.publish(butlerTopic, 'butler.wake', snapshot());
      await options.turn({ hub, project, autoStart, events, prompt });
      for (const [key, event] of batch) {
        if (event.kind === 'msg.to.butler') await box.ack(address, (event.data as Mail).id);
        batch.delete(key);
      }
    } catch (error) {
      onError(error);
      for (const [key, event] of batch) if (!pending.has(key)) wake(key, event);
    } finally {
      busy = false;
      void drain();
    }
  }

  function mail(message: Mail) {
    wake(`mail:${message.id}`, { kind: 'msg.to.butler', wi: message.ref?.wi, data: message });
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
      if ('reset' in event) {
        if (topic === mailTopic) for (const m of (event.snapshot[topic] as Mail[] | null) ?? []) mail(m);
      } else receive(event);
    }, retry);
    listeners.set(topic, unsubscribe);
  }

  function unlisten(topic: string) {
    listeners.get(topic)?.();
    listeners.delete(topic);
  }

  const sessions = new Map<string, string>();
  function watch(wi: string, since: Cursor | null = null) {
    const run = () => runs().find(r => r.wi === wi);
    function session(after: Cursor | null = null) {
      const id = run()?.session;
      const prev = sessions.get(wi);
      if (prev && prev !== id) {
        unlisten(`session/${prev}`);
        sessions.delete(wi);
      }
      if (!id) return;
      sessions.set(wi, id);
      listen(`session/${id}`, ({ kind, data }) => {
        // A session turn end isn't a failed step. Only the guard knows whether it handed off.
        if (['step.stalled', 'step.model_wait', 'step.overtime'].includes(kind) && run()?.session === id) {
          wake(`${kind}:${wi}`, { kind, wi, data });
        }
      }, after);
    }
    listen(`run/${hub}/${wi}`, event => {
      const { kind, data } = event;
      const change = data as { status?: string; cause?: string };
      if (['step.started', 'step.handed_off', 'step.ended', 'step.overtime'].includes(kind)) session(event);
      if (kind === 'run.decided' && (change.status === 'done' || change.status === 'fail')) {
        unlisten(`run/${hub}/${wi}`);
        void refresh();
      }
      if (['step.handed_off', 'step.ended', 'step.overtime', 'step.stalled', 'step.model_wait',
        'landing.lost', 'run.recovered', 'run.resumed'].includes(kind) ||
        (kind === 'tool.done' && change.cause === 'station_restart')) {
        wake(`${kind}:${wi}`, { kind, wi, data });
      }
    }, since);
    session();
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
        if (submitted.delete(wi)) wake(`ready:${wi}`, { kind: 'wi.submitted', wi, data });
        else if (!ready.has(wi)) wake(`ready:${wi}`, { kind: 'wi.ready', wi, data });
      }
      if (!wait.reminded && Date.now() - wait.since >= 30 * 60_000) {
        wait.reminded = true;
        const data = { wi, reason: judgement.reason };
        bus.publish(wiTopic, 'wi.held', data);
        wake(`held:${wi}`, { kind: 'wi.held', wi, data });
      }
    }
    for (const wi of waiting.keys()) if (!present.has(wi)) {
      waiting.delete(wi);
      pending.delete(`held:${wi}`);
      submitted.delete(wi);
      if (!open.has(wi)) unlisten(`run/${hub}/${wi}`);
    }
    for (const wi of ready) if (!next.has(wi)) pending.delete(`ready:${wi}`);
    ready = next;
  }

  let tail = Promise.resolve();
  function refresh() {
    tail = tail.then(() => stopped ? undefined : discover()).catch(onError);
    return tail;
  }

  async function restore() {
    for (const run of runs()) {
      const { wi, awaiting, step, round } = run;
      if (run.status === 'done' || run.status === 'fail') continue;
      watch(wi);
      if (awaiting === 'butler') wake(`run.recovered:${wi}`, { kind: 'run.recovered', wi, data: { step, round } });
    }
    await Promise.all([refresh(), box.inbox(address, { unread: true }).then(list => list.forEach(mail)).catch(onError)]);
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
    bus.snapshotOf(wiTopic, async () => snapshot().ready);
    bus.snapshotOf(butlerTopic, async () => snapshot());
    listen(wiTopic, ({ kind, data }) => {
      if (kind === 'wi.submitted') {
        submitted.add((data as { wi: string }).wi);
        void refresh();
      } else if (kind === 'landings.changed') void refresh();
    });
    listen(mailTopic, ({ kind, data }) => { if (kind === 'msg.to.butler') mail(data as Mail); });
    timer = setInterval(() => { void refresh(); void fileDue(); }, 60_000);
    await Promise.all([restore(), fileDue()]);
  }

  function stop() {
    stopped = true;
    clearInterval(timer);
    clearTimeout(window);
    window = undefined;
    due = false;
    for (const unsubscribe of listeners.values()) unsubscribe();
    listeners.clear();
    sessions.clear();
    pending.clear();
    waiting.clear();
    ready.clear();
    submitted.clear();
  }
  return { start, stop, refresh, watch, snapshot };
}
