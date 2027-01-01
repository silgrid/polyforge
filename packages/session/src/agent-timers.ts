import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { object as record, type AgentTimer, type AgentTimerLast, type AgentTimerRow, type AgentTimers } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { liaisonAgent } from './liaison-agent.ts';
import { validId } from './store.ts';
import { latestDue, nextTimerAt, timerIntervals, validZone } from './timer-times.ts';

type StoredGoing = { at: number; session: string; sent?: boolean };
type StoredLast = { at: number; skipped: string; session?: string };
type StoredTimer = AgentTimer & { next?: number; going?: StoredGoing; last?: StoredLast };
type StoredEntry = { on: boolean; timers: StoredTimer[] };
type SavedTimers = Record<string, StoredEntry>;

export type TimerSessionState = {
  id: string;
  exists: boolean;
  archived?: boolean;
  awaiting?: boolean;
  busy?: boolean;
  unfinished?: boolean;
  runningOpener?: string;
};

export type DutyAdmission =
  | { outcome: 'accepted'; submitted: Promise<void> }
  | { outcome: 'deferred' }
  | { outcome: 'refused'; detail: string };

export type TimerHooks = {
  agent(id: string): { onDuty?: boolean } | undefined;
  open(input: { agent: string; workspace: string; project?: string; timer: string }): Promise<{ sessionId: string; onDuty: boolean }>;
  sendPrompt(sessionId: string, text: string, sendId: string): Promise<void>;
  admitDuty(sessionId: string, text: string, sendId: string, wake: boolean): DutyAdmission;
  onAvailable(sessionId: string, listener: () => void): () => void;
  echoed(sessionId: string, sendId: string): boolean;
  sessionState(sessionId: string): TimerSessionState;
  onChange?(): void;
};

const checkIntervalMs = 10_000;
const fireWindowMs = 60_000;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

export const timerSendId = (timerId: string, at: number) => `timer:${timerId}:${at}`;

export function timerIdFromSendId(sendId?: string): string | undefined {
  if (!sendId?.startsWith('timer:')) return undefined;
  const second = sendId.indexOf(':', 'timer:'.length);
  return second > 'timer:'.length ? sendId.slice('timer:'.length, second) : undefined;
}

const reasonOf = (error: unknown) => error instanceof PfError ? error.detail : errorText(error);
const logError = (error: unknown) => {
  const cause = error instanceof Error && error.cause !== undefined ? ` (${errorText(error.cause)})` : '';
  process.stderr.write(`agent-timers: ${reasonOf(error)}${cause}\n`);
};
const sameSchedule = (a: AgentTimer, b: AgentTimer) =>
  a.at === b.at && a.zone === b.zone && a.every === b.every && isDeepStrictEqual(a.days, b.days);

function parseDays(days: unknown): number[] | undefined {
  if (days === undefined) return undefined;
  if (!Array.isArray(days) || !days.length) throw failure(400, '星期至少选一天。');
  const numbers = days.map(day => typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7 ? day : 0);
  if (numbers.includes(0) || new Set(numbers).size !== numbers.length) throw failure(400, '星期只能选 1 到 7，且不能重复。');
  return numbers.sort((a, b) => a - b);
}

function parseEvery(every: unknown): number | undefined {
  if (every === undefined) return undefined;
  if (typeof every !== 'number' || !(timerIntervals as readonly number[]).includes(every)) {
    throw failure(400, '间隔只能选 1、2、3、4、6、8 或 12 小时。');
  }
  return every;
}

function parseTimer(raw: unknown): AgentTimer {
  const row = record(raw);
  if (!row) throw failure(400, '定时器格式不对。');
  const { id, at, zone, workspace, project, text, paused } = row;
  if (!validId(id)) throw failure(400, '定时器编号无效。');
  if (typeof at !== 'string' || !timePattern.test(at)) throw failure(400, '时间要写成 HH:MM，比如 09:00。');
  const days = parseDays(row.days);
  const every = parseEvery(row.every);
  if (days && every !== undefined) throw failure(400, '星期和间隔不能同时设。');
  if (typeof zone !== 'string' || !validZone(zone)) throw failure(400, '时区名不对。');
  if (typeof workspace !== 'string' || !workspace) throw failure(400, '要选一个工作空间。');
  if (project !== undefined && typeof project !== 'string') throw failure(400, '项目名不对。');
  if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 2000) {
    throw failure(400, '要写明到点做什么，最多 2000 个字。');
  }
  return {
    id,
    at,
    ...(days && { days }),
    ...(every !== undefined && { every }),
    zone,
    workspace,
    ...(project !== undefined && { project }),
    text,
    ...(paused === true && { paused: true }),
  };
}

export function createAgentTimers(state: string, hooks: TimerHooks, options: { now?: () => number } = {}) {
  const file = join(state, 'agent-timers.json');
  const nowOf = options.now ?? (() => Date.now());
  const waiters = new Map<string, () => void>();
  let saved: SavedTimers | undefined;
  let initial: NodeJS.Immediate | undefined;
  let interval: NodeJS.Timeout | undefined;
  let stopped = false;

  const waiterKey = (agentId: string, timerId: string) => `${agentId}\0${timerId}`;

  function load(): SavedTimers {
    if (saved) return saved;
    try {
      const parsed = record(JSON.parse(readFileSync(file, 'utf8')));
      if (parsed) return (saved = parsed as SavedTimers);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return (saved = {});
    }
    throw failure(500, `定时器的文件读不出来，没有改动它：${file}`);
  }

  function persist(data: SavedTimers): void {
    try {
      writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
    } catch (error) {
      saved = undefined;
      throw new PfError('HTTP-503', '无法保存定时器。', undefined, { cause: error });
    }
    hooks.onChange?.();
  }

  function persistSafe(data: SavedTimers): void {
    try {
      persist(data);
    } catch (error) {
      logError(error);
    }
  }

  function cancelWaiter(agentId: string, timerId: string): void {
    const key = waiterKey(agentId, timerId);
    const off = waiters.get(key);
    if (!off) return;
    waiters.delete(key);
    off();
  }

  function cancelAgentWaiters(agentId: string): void {
    const prefix = `${agentId}\0`;
    for (const key of [...waiters.keys()]) {
      if (key.startsWith(prefix)) cancelWaiter(agentId, key.slice(prefix.length));
    }
  }

  function lastOf({ going, last }: StoredTimer): AgentTimerLast | undefined {
    if (last) {
      const state = last.session ? hooks.sessionState(last.session) : undefined;
      return { at: last.at, text: `跳过了：${last.skipped}`, skipped: true, ...(state?.exists && { session: state.id }) };
    }
    if (!going) return undefined;
    const state = hooks.sessionState(going.session);
    if (going.sent === false) return { at: going.at, text: '等值守会话忙完再发', ...(state.exists && { session: state.id }) };
    if (!state.exists) return { at: going.at };
    if (going.sent === true) return { at: going.at, text: '已发给值守会话', session: state.id };
    if (state.awaiting) return { at: going.at, text: '等你答复', session: state.id };
    if (state.busy) return { at: going.at, text: '在做', session: state.id };
    if (state.unfinished) return { at: going.at, text: '停下了没做完', session: state.id };
    return { at: going.at, text: '已完成', session: state.id };
  }

  function view(): Record<string, AgentTimers> {
    const result: Record<string, AgentTimers> = {};
    for (const [agentId, entry] of Object.entries(load())) {
      const rows: AgentTimerRow[] = entry.timers.map(timer => {
        const { next, going: _going, last: _last, ...base } = timer;
        const last = lastOf(timer);
        const active = entry.on && !timer.paused;
        return { ...base, ...(active && next !== undefined && { next }), ...(last && { last }) };
      });
      result[agentId] = { on: entry.on, timers: rows };
    }
    return result;
  }

  function save(id: unknown, on: unknown, timers: unknown, now = nowOf()): void {
    if (typeof id !== 'string' || !hooks.agent(id)) throw failure(404, '这个智能体已经不在了。');
    if (id === liaisonAgent) throw failure(409, '联络员不能设定时启动。');
    if (typeof on !== 'boolean') throw failure(400, '定时启动开关只能写 true 或 false。');
    if (!Array.isArray(timers)) throw failure(400, '定时器列表格式不对。');
    const parsed = timers.map(parseTimer);
    if (new Set(parsed.map(row => row.id)).size !== parsed.length) throw failure(400, '定时器编号重复了。');

    const data = load();
    const before = data[id];
    const keptById = new Map(before?.timers.map(row => [row.id, row]));
    const nextIds = new Set(parsed.map(row => row.id));
    for (const old of before?.timers ?? []) if (!nextIds.has(old.id)) cancelWaiter(id, old.id);

    const updated: StoredTimer[] = parsed.map(row => {
      const old = keptById.get(row.id);
      const active = on && !row.paused;
      const wasActive = Boolean(before?.on && old && !old.paused);
      if (!active) cancelWaiter(id, row.id);
      const next = !active ? undefined
        : wasActive && old && sameSchedule(old, row) && old.next !== undefined ? old.next
        : nextTimerAt(row, now);
      const going = old?.going && (!active && old.going.sent === false ? undefined : old.going);
      return { ...row, ...(next !== undefined && { next }), ...(going && { going }), ...(old?.last && { last: old.last }) };
    });

    if (!on && updated.length === 0) delete data[id];
    else data[id] = { on, timers: updated };
    persist(data);
  }

  function remove(agentId: string): void {
    cancelAgentWaiters(agentId);
    const data = load();
    if (!Object.hasOwn(data, agentId)) return;
    delete data[agentId];
    persist(data);
  }

  function findTimer(agentId: string, timerId: string) {
    const data = load();
    const entry = data[agentId];
    const timer = entry?.timers.find(row => row.id === timerId);
    return entry && timer ? { data, entry, timer } : undefined;
  }

  function recordSkip(agentId: string, timerId: string, at: number, reason: string, session?: string, clearGoing = false): void {
    const found = findTimer(agentId, timerId);
    if (!found) return;
    found.timer.last = { at, skipped: reason, ...(session && { session }) };
    if (clearGoing && found.timer.going?.at === at) delete found.timer.going;
    persistSafe(found.data);
  }

  function unfinishedSession(timerId: string, going?: StoredGoing): string | undefined {
    if (!going) return undefined;
    const state = hooks.sessionState(going.session);
    if (going.sent === false) return state.exists ? state.id : going.session;
    if (going.sent === true) return state.runningOpener === timerSendId(timerId, going.at) ? state.id : undefined;
    return state.exists && !state.archived && state.busy ? state.id : undefined;
  }

  function dutyTarget(agentId: string, timerId: string) {
    const found = findTimer(agentId, timerId);
    if (!found || !found.entry.on || found.timer.paused) return undefined;
    const { going } = found.timer;
    if (!going || going.sent !== false) return undefined;
    const due = going.at;
    const sendId = timerSendId(timerId, due);
    const state = hooks.sessionState(going.session);
    if (state.id !== going.session) {
      going.session = state.id;
      persistSafe(found.data);
    }
    if (!state.exists || state.archived) {
      recordSkip(agentId, timerId, due, state.exists ? '值守会话已归档。' : '值守会话已删除。', undefined, true);
      return undefined;
    }
    if (hooks.echoed(state.id, sendId)) {
      going.sent = true;
      persistSafe(found.data);
      return undefined;
    }
    return { due, sendId, target: state.id, text: found.timer.text };
  }

  function watchSubmission(
    info: { agentId: string; timerId: string; due: number; target: string },
    submitted: Promise<void>,
    done: () => void,
    retry: () => void,
  ): void {
    const { agentId, timerId, due, target } = info;
    submitted.then(() => {
      try {
        done();
        const latest = findTimer(agentId, timerId);
        if (!latest || latest.timer.going?.at !== due) return;
        latest.timer.going.sent = true;
        latest.timer.going.session = hooks.sessionState(target).id;
        persist(latest.data);
      } catch (error) {
        logError(error);
      }
    }, error => {
      try {
        done();
        if (stopped) return;
        if (hooks.sessionState(target).id !== target) return retry();
        recordSkip(agentId, timerId, due, reasonOf(error), undefined, true);
      } catch (inner) {
        logError(inner);
      }
    });
  }

  function deliverDuty(agentId: string, timerId: string): void {
    cancelWaiter(agentId, timerId);
    const key = waiterKey(agentId, timerId);
    let unsubscribe: (() => void) | undefined;
    let watched: string | undefined;
    let inFlight = false;

    const unwatch = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      watched = undefined;
    };
    const cleanup = () => {
      unwatch();
      waiters.delete(key);
    };

    const attempt = (wake: boolean) => {
      if (stopped || inFlight) return;
      const ready = dutyTarget(agentId, timerId);
      if (!ready) return cleanup();
      let admitted: DutyAdmission;
      try {
        admitted = hooks.admitDuty(ready.target, ready.text, ready.sendId, wake);
      } catch (error) {
        cleanup();
        recordSkip(agentId, timerId, ready.due, reasonOf(error), undefined, true);
        return;
      }
      if (admitted.outcome === 'accepted') {
        inFlight = true;
        unwatch();
        const done = () => {
          inFlight = false;
          waiters.delete(key);
        };
        watchSubmission({ agentId, timerId, due: ready.due, target: ready.target }, admitted.submitted, done, () => attempt(false));
        return;
      }
      if (admitted.outcome === 'refused') {
        cleanup();
        recordSkip(agentId, timerId, ready.due, admitted.detail, undefined, true);
        return;
      }
      if (watched !== ready.target) {
        unwatch();
        watched = ready.target;
        unsubscribe = hooks.onAvailable(ready.target, () => attempt(false));
      }
    };

    waiters.set(key, unwatch);
    attempt(true);
  }

  async function fire(agentId: string, timerId: string, due: number): Promise<void> {
    if (stopped) return;
    const found = findTimer(agentId, timerId);
    if (!found || !found.entry.on || found.timer.paused) return;
    const busySession = unfinishedSession(timerId, found.timer.going);
    if (busySession) return recordSkip(agentId, timerId, due, '上一次还没做完', busySession);
    try {
      const { workspace, project } = found.timer;
      const opened = await hooks.open({ agent: agentId, workspace, project, timer: timerId });
      if (stopped) return;
      const latest = findTimer(agentId, timerId);
      if (!latest || !latest.entry.on || latest.timer.paused) return;
      latest.timer.going = { at: due, session: opened.sessionId, ...(opened.onDuty && { sent: false }) };
      delete latest.timer.last;
      persist(latest.data);
      if (opened.onDuty) deliverDuty(agentId, timerId);
      else await hooks.sendPrompt(opened.sessionId, latest.timer.text, timerSendId(timerId, due));
    } catch (error) {
      if (!stopped) recordSkip(agentId, timerId, due, reasonOf(error), undefined, true);
    }
  }

  async function tick(now = nowOf()): Promise<void> {
    if (stopped) return;
    const data = load();
    const pending: { agentId: string; timerId: string; due: number }[] = [];
    let changed = false;
    for (const [agentId, entry] of Object.entries(data)) {
      if (!entry.on) continue;
      for (const timer of entry.timers) {
        if (timer.paused || timer.next === undefined || timer.next > now) continue;
        const { due, next } = latestDue(timer, timer.next, now);
        timer.next = next;
        changed = true;
        if (now - due > fireWindowMs) timer.last = { at: due, skipped: '那时主机关着' };
        else pending.push({ agentId, timerId: timer.id, due });
      }
    }
    if (changed) {
      try {
        persist(data);
      } catch (error) {
        logError(error);
        return;
      }
    }
    await Promise.all(pending.map(({ agentId, timerId, due }) => fire(agentId, timerId, due)));
  }

  function resumePending(): void {
    if (stopped) return;
    const data = load();
    for (const [agentId, entry] of Object.entries(data)) {
      if (!entry.on) continue;
      for (const timer of entry.timers) {
        if (timer.paused || timer.going?.sent !== false) continue;
        try {
          deliverDuty(agentId, timer.id);
        } catch (error) {
          recordSkip(agentId, timer.id, timer.going.at, reasonOf(error), undefined, true);
        }
      }
    }
  }

  function start(): void {
    if (stopped || interval) return;
    initial = setImmediate(() => {
      initial = undefined;
      try {
        resumePending();
      } catch (error) {
        logError(error);
      }
      void tick().catch(logError);
    });
    initial.unref();
    interval = setInterval(() => {
      void tick().catch(logError);
    }, checkIntervalMs);
    interval.unref();
  }

  function stop(): void {
    stopped = true;
    clearImmediate(initial);
    clearInterval(interval);
    initial = undefined;
    interval = undefined;
    for (const off of waiters.values()) off();
    waiters.clear();
  }

  return { view, save, remove, tick, start, stop };
}
