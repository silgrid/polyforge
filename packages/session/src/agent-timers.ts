import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { object as record, type AgentTimer, type AgentTimerLast, type AgentTimerRow, type AgentTimers } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { liaisonAgent } from './agents.ts';
import { validId } from './store.ts';
import { latestDue, nextTimerAt, timerIntervals, validZone } from './timer-times.ts';

type StoredGoing = { at: number; session: string; sent?: boolean };
type StoredLast = { at: number; skipped: string; session?: string };
type StoredTimer = AgentTimer & { next?: number; going?: StoredGoing; last?: StoredLast };
type StoredEntry = { on: boolean; timers: StoredTimer[] };
type SavedTimers = Record<string, StoredEntry>;

export type TimerSessionState = {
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
  agentExists(id: string): boolean;
  agentOnDuty(id: string): boolean;
  workspaceRegistered(path: string): boolean;
  resolveProject(workspace: string, project: string): Promise<string | undefined>;
  openSession(input: { agent: string; workspace: string; project?: string; timer: string }): Promise<{ sessionId: string; onDuty: boolean }>;
  sendPrompt(sessionId: string, text: string, sendId: string): Promise<void>;
  admitDuty(sessionId: string, text: string, sendId: string): DutyAdmission;
  onAvailable(sessionId: string, listener: () => void): () => void;
  heir(sessionId: string): string;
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

function reasonOf(error: unknown): string {
  return error instanceof PfError ? error.detail : errorText(error);
}

function sameSchedule(a: AgentTimer, b: AgentTimer): boolean {
  return a.at === b.at && a.zone === b.zone && a.every === b.every && isDeepStrictEqual(a.days, b.days);
}

function userFields({ id, at, days, every, zone, workspace, project, text, paused }: AgentTimer): AgentTimer {
  return {
    id,
    at,
    ...(days && { days }),
    ...(every !== undefined && { every }),
    zone,
    workspace,
    ...(project !== undefined && { project }),
    text,
    ...(paused && { paused: true }),
  };
}

function parseTimer(raw: unknown): AgentTimer {
  const row = record(raw);
  if (!row) throw failure(400, '定时器格式不对。');
  const { id, at, days, every, zone, workspace, project, text, paused } = row;
  if (!validId(id)) throw failure(400, '定时器编号无效。');
  if (typeof at !== 'string' || !timePattern.test(at)) throw failure(400, '时间要写成 HH:MM，比如 09:00。');
  let parsedDays: number[] | undefined;
  if (days !== undefined) {
    if (!Array.isArray(days) || !days.length) throw failure(400, '星期至少选一天。');
    const numbers = days.map(day => typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7 ? day : 0);
    if (numbers.includes(0) || new Set(numbers).size !== numbers.length) {
      throw failure(400, '星期只能选 1 到 7，且不能重复。');
    }
    parsedDays = numbers.sort((a, b) => a - b);
  }
  let parsedEvery: number | undefined;
  if (every !== undefined) {
    if (typeof every !== 'number' || !(timerIntervals as readonly number[]).includes(every)) {
      throw failure(400, '间隔只能选 1、2、3、4、6、8 或 12 小时。');
    }
    parsedEvery = every;
  }
  if (parsedDays && parsedEvery !== undefined) throw failure(400, '星期和间隔不能同时设。');
  if (typeof zone !== 'string' || !validZone(zone)) throw failure(400, '时区名不对。');
  if (typeof workspace !== 'string' || !isAbsolute(workspace) || /[\u0000-\u001f\u007f]/.test(workspace)) {
    throw failure(400, '要选一个工作空间。');
  }
  let parsedProject: string | undefined;
  if (project !== undefined) {
    if (typeof project !== 'string' || !project.includes('/') || project.trim() !== project || /[\u0000-\u001f\u007f]/.test(project)) {
      throw failure(400, '项目名不对。');
    }
    parsedProject = project;
  }
  if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Array.from(text).length > 2000) {
    throw failure(400, '要写明到点做什么，最多 2000 个字。');
  }
  if (paused !== undefined && typeof paused !== 'boolean') throw failure(400, '暂停状态只能写 true 或 false。');
  return userFields({
    id,
    at,
    ...(parsedDays && { days: parsedDays }),
    ...(parsedEvery !== undefined && { every: parsedEvery }),
    zone,
    workspace,
    ...(parsedProject !== undefined && { project: parsedProject }),
    text,
    ...(paused === true && { paused: true }),
  });
}

export function createAgentTimers(state: string, hooks: TimerHooks, options: { everyMs?: number; now?: () => number } = {}) {
  const file = join(state, 'agent-timers.json');
  const nowOf = options.now ?? (() => Date.now());
  const everyMs = options.everyMs ?? checkIntervalMs;
  const waiters = new Map<string, () => void>();
  let saved: SavedTimers | undefined;
  let initial: NodeJS.Immediate | undefined;
  let interval: NodeJS.Timeout | undefined;
  let resumed = false;
  let stopped = false;

  const waiterKey = (agentId: string, timerId: string) => `${agentId}\0${timerId}`;

  function load(): SavedTimers {
    if (saved) return saved;
    try {
      const parsed = record(JSON.parse(readFileSync(file, 'utf8')));
      if (parsed) {
        saved = parsed as SavedTimers;
        return saved;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        saved = {};
        return saved;
      }
    }
    throw failure(500, `定时器的文件读不出来，没有改动它：${file}`);
  }

  function persist(data: SavedTimers): void {
    try {
      writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
    } catch {
      throw failure(503, '无法保存定时器。');
    }
    hooks.onChange?.();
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
    for (const [key, off] of waiters) {
      if (!key.startsWith(prefix)) continue;
      waiters.delete(key);
      off();
    }
  }

  function lastOf(timer: StoredTimer): AgentTimerLast | undefined {
    const { going, last } = timer;
    if (last && (!going || last.at >= going.at)) {
      const session = last.session ? hooks.heir(last.session) : undefined;
      const alive = session && hooks.sessionState(session).exists ? session : undefined;
      return { at: last.at, text: `跳过了：${last.skipped}`, skipped: true, ...(alive && { session: alive }) };
    }
    if (!going) return undefined;
    const current = hooks.heir(going.session);
    const state = hooks.sessionState(current);
    if (going.sent === false) {
      return { at: going.at, text: '等值守会话忙完再发', ...(state.exists && { session: current }) };
    }
    if (!state.exists) return { at: going.at };
    if (going.sent === true) return { at: going.at, text: '已发给值守会话', session: current };
    if (state.awaiting) return { at: going.at, text: '等你回答', session: current };
    if (state.busy) return { at: going.at, text: '在做', session: current };
    if (state.unfinished) return { at: going.at, text: '停下了没做完', session: current };
    return { at: going.at, text: '已完成', session: current };
  }

  function view(): Record<string, AgentTimers> {
    const data = load();
    const result: Record<string, AgentTimers> = {};
    for (const [agentId, entry] of Object.entries(data)) {
      const rows: AgentTimerRow[] = entry.timers.map(timer => {
        const last = lastOf(timer);
        const active = entry.on && !timer.paused;
        return {
          ...userFields(timer),
          ...(active && timer.next !== undefined && { next: timer.next }),
          ...(last && { last }),
        };
      });
      result[agentId] = { on: entry.on, timers: rows };
    }
    return result;
  }

  function save(id: unknown, on: unknown, timers: unknown, now = nowOf()): void {
    if (typeof id !== 'string' || !hooks.agentExists(id)) throw failure(404, '这个智能体已经不在了。');
    if (id === liaisonAgent) throw failure(409, '联络员不能设定时启动。');
    if (typeof on !== 'boolean') throw failure(400, '定时启动开关只能写 true 或 false。');
    if (!Array.isArray(timers)) throw failure(400, '定时器列表格式不对。');
    const parsed = timers.map(parseTimer);
    if (new Set(parsed.map(row => row.id)).size !== parsed.length) throw failure(400, '定时器编号重复了。');

    const data = load();
    const before = data[id];
    const keptById = new Map(before?.timers.map(row => [row.id, row]));
    const nextIds = new Set(parsed.map(row => row.id));
    for (const old of before?.timers ?? []) {
      if (!nextIds.has(old.id)) cancelWaiter(id, old.id);
    }

    const updated: StoredTimer[] = parsed.map(row => {
      const old = keptById.get(row.id);
      const active = on && !row.paused;
      const wasActive = Boolean(before?.on && old && !old.paused);
      if (!active) cancelWaiter(id, row.id);
      const next = !active ? undefined
        : wasActive && old && sameSchedule(old, row) && old.next !== undefined ? old.next
        : nextTimerAt(row, now);
      const going = old?.going && (!active && old.going.sent === false ? undefined : old.going);
      return {
        ...row,
        ...(next !== undefined && { next }),
        ...(going && { going }),
        ...(old?.last && { last: old.last }),
      };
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

  function findTimer(agentId: string, timerId: string): { data: SavedTimers; entry: StoredEntry; timer: StoredTimer } | undefined {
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
    persist(found.data);
  }

  function unfinishedSession(timerId: string, going?: StoredGoing): string | undefined {
    if (!going) return undefined;
    const current = hooks.heir(going.session);
    const state = hooks.sessionState(current);
    if (going.sent === false) return state.exists ? current : going.session;
    if (going.sent === true) return state.runningOpener === timerSendId(timerId, going.at) ? current : undefined;
    return state.exists && !state.archived && state.busy ? current : undefined;
  }

  function deliverDuty(agentId: string, timerId: string): void {
    cancelWaiter(agentId, timerId);
    const key = waiterKey(agentId, timerId);
    let unsubscribe: (() => void) | undefined;
    let watched: string | undefined;
    let inFlight = false;

    const cleanup = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      watched = undefined;
      waiters.delete(key);
    };

    const attempt = () => {
      if (stopped || inFlight) return;
      const found = findTimer(agentId, timerId);
      if (!found || !found.entry.on || found.timer.paused || !found.timer.going || found.timer.going.sent !== false) {
        cleanup();
        return;
      }
      const due = found.timer.going.at;
      const sendId = timerSendId(timerId, due);
      const target = hooks.heir(found.timer.going.session);
      if (target !== found.timer.going.session) {
        found.timer.going.session = target;
        persist(found.data);
      }
      const state = hooks.sessionState(target);
      if (!state.exists || state.archived) {
        cleanup();
        recordSkip(agentId, timerId, due, state.exists ? '值守会话已归档。' : '值守会话已删除。', undefined, true);
        return;
      }
      if (hooks.echoed(target, sendId)) {
        cleanup();
        found.timer.going.sent = true;
        persist(found.data);
        return;
      }
      const admitted = hooks.admitDuty(target, found.timer.text, sendId);
      if (admitted.outcome === 'accepted') {
        inFlight = true;
        unsubscribe?.();
        unsubscribe = undefined;
        watched = undefined;
        admitted.submitted.then(() => {
          inFlight = false;
          waiters.delete(key);
          const latest = findTimer(agentId, timerId);
          if (!latest || latest.timer.going?.at !== due) return;
          latest.timer.going.sent = true;
          latest.timer.going.session = hooks.heir(target);
          persist(latest.data);
        }, error => {
          inFlight = false;
          if (stopped) {
            waiters.delete(key);
            return;
          }
          if (hooks.heir(target) !== target) {
            attempt();
            return;
          }
          waiters.delete(key);
          recordSkip(agentId, timerId, due, reasonOf(error), undefined, true);
        });
        return;
      }
      if (admitted.outcome === 'refused') {
        cleanup();
        recordSkip(agentId, timerId, due, admitted.detail, undefined, true);
        return;
      }
      if (watched !== target) {
        unsubscribe?.();
        watched = target;
        unsubscribe = hooks.onAvailable(target, attempt);
      }
    };

    waiters.set(key, () => {
      unsubscribe?.();
      unsubscribe = undefined;
      watched = undefined;
    });
    attempt();
  }

  async function fire(agentId: string, timerId: string, due: number): Promise<void> {
    if (stopped) return;
    const found = findTimer(agentId, timerId);
    if (!found || !found.entry.on || found.timer.paused) return;
    const timer = found.timer;
    if (!hooks.workspaceRegistered(timer.workspace)) {
      recordSkip(agentId, timerId, due, '工作空间已注销');
      return;
    }
    const busySession = unfinishedSession(timerId, timer.going);
    if (busySession) {
      recordSkip(agentId, timerId, due, '上一次还没做完', busySession);
      return;
    }
    try {
      const onDuty = hooks.agentOnDuty(agentId);
      const project = !onDuty && timer.project !== undefined
        ? await hooks.resolveProject(timer.workspace, timer.project)
        : undefined;
      if (stopped) return;
      const opened = await hooks.openSession({ agent: agentId, workspace: timer.workspace, project, timer: timerId });
      if (stopped) return;
      const latest = findTimer(agentId, timerId);
      if (!latest || !latest.entry.on || latest.timer.paused) return;
      if (opened.onDuty) {
        latest.timer.going = { at: due, session: opened.sessionId, sent: false };
        delete latest.timer.last;
        persist(latest.data);
        deliverDuty(agentId, timerId);
        return;
      }
      latest.timer.going = { at: due, session: opened.sessionId };
      delete latest.timer.last;
      persist(latest.data);
      await hooks.sendPrompt(opened.sessionId, latest.timer.text, timerSendId(timerId, due));
    } catch (error) {
      if (stopped) return;
      recordSkip(agentId, timerId, due, reasonOf(error), undefined, true);
    }
  }

  async function tick(now = nowOf()): Promise<void> {
    if (stopped) return;
    ensureResumed();
    let data: SavedTimers;
    try {
      data = load();
    } catch (error) {
      process.stderr.write(`agent-timers: ${reasonOf(error)}\n`);
      return;
    }
    const pending: { agentId: string; timerId: string; due: number }[] = [];
    let changed = false;
    for (const [agentId, entry] of Object.entries(data)) {
      if (!entry.on) continue;
      for (const timer of entry.timers) {
        if (timer.paused || timer.next === undefined || timer.next > now) continue;
        const { due, next } = latestDue(timer, timer.next, now);
        timer.next = next;
        changed = true;
        if (now - due > fireWindowMs) {
          timer.last = { at: due, skipped: '那时主机关着' };
        } else {
          pending.push({ agentId, timerId: timer.id, due });
        }
      }
    }
    if (changed) persist(data);
    await Promise.all(pending.map(({ agentId, timerId, due }) => fire(agentId, timerId, due)));
  }

  function ensureResumed(): void {
    if (resumed || stopped) return;
    resumed = true;
    let data: SavedTimers;
    try {
      data = load();
    } catch (error) {
      process.stderr.write(`agent-timers: ${reasonOf(error)}\n`);
      return;
    }
    for (const [agentId, entry] of Object.entries(data)) {
      if (!entry.on) continue;
      for (const timer of entry.timers) {
        if (!timer.paused && timer.going?.sent === false) deliverDuty(agentId, timer.id);
      }
    }
  }

  function start(): void {
    if (stopped || interval) return;
    initial = setImmediate(() => {
      initial = undefined;
      ensureResumed();
      void tick();
    });
    initial.unref();
    interval = setInterval(() => { void tick(); }, everyMs);
    interval.unref();
  }

  function stop(): void {
    stopped = true;
    if (initial) {
      clearImmediate(initial);
      initial = undefined;
    }
    if (interval) {
      clearInterval(interval);
      interval = undefined;
    }
    for (const off of waiters.values()) off();
    waiters.clear();
  }

  return { view, save, remove, tick, start, stop };
}
