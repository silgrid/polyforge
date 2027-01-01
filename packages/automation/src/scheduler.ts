import { randomUUID } from 'node:crypto';
import type { AutomationRun, AutomationText } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { AutomationRuntime, createAutomationRunner } from './runner.ts';
import {
  CONTINUOUS_BACKOFF_BASE_MS,
  CONTINUOUS_BACKOFF_MAX_MS,
  continuousBackoffMs,
  evaluateSchedule,
  nextAutomationAt,
  sameSchedule,
} from './schedule.ts';
import {
  automationInUse,
  type createAutomationStore,
  type StoredAutomationState,
} from './store.ts';

const REPEAT_FAILURE_NOTICE_AT = 3;
const CONTINUOUS_FAILURE_DISABLE_AT = 6;
const DEFAULT_TICK_INTERVAL_MS = 5_000;
const DEFAULT_CONTINUOUS_STABLE_MS = 60_000;

export type AutomationNotice = {
  automationId: string;
  name: string;
  kind: 'repeat-failed' | 'continuous-stopped';
  consecutiveFailures: number;
  reason: string;
  at: number;
};

export type SchedulerOptions = {
  store: ReturnType<typeof createAutomationStore>;
  runner: ReturnType<typeof createAutomationRunner>;
  serial: <T>(task: () => Promise<T>) => Promise<T>;
  now: () => number;
  log: (line: string) => void;
  notify?: (notice: AutomationNotice) => void;
  onChange?: (detail: { kind: string; id?: string }) => void;
  tickIntervalMs?: number;
  continuousBackoffBaseMs?: number;
  continuousBackoffMaxMs?: number;
  continuousStableMs?: number;
};

export function createAutomationScheduler(options: SchedulerOptions) {
  const { store, runner, serial, now: nowOf, log } = options;
  const backoffBaseMs = options.continuousBackoffBaseMs ?? CONTINUOUS_BACKOFF_BASE_MS;
  const backoffMaxMs = options.continuousBackoffMaxMs ?? CONTINUOUS_BACKOFF_MAX_MS;
  const stableMs = options.continuousStableMs ?? DEFAULT_CONTINUOUS_STABLE_MS;
  const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;

  const retryTimers = new Map<string, NodeJS.Timeout>();
  let tickTimer: NodeJS.Timeout | undefined;
  let running = false;

  function cancelRetry(id: string): void {
    const timer = retryTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    retryTimers.delete(id);
  }

  function scheduleContinuousRetry(id: string, delayMs: number): void {
    cancelRetry(id);
    const states = store.loadStates();
    store.stateOf(states, id).nextAt = nowOf() + delayMs;
    store.saveStates(states);
    const timer = setTimeout(() => {
      retryTimers.delete(id);
      void serial(() => launchIfContinuous(id)).catch(error => log(`automation continuous retry ${id}: ${errorText(error)}`));
    }, delayMs);
    timer.unref();
    retryTimers.set(id, timer);
  }

  function finishContinuous(id: string, name: string, entry: StoredAutomationState, run: AutomationRun): void {
    const failures = (run.durationMs ?? 0) >= stableMs ? 1 : (entry.consecutiveFailures ?? 0) + 1;
    entry.consecutiveFailures = failures;
    if (run.status === 'ok') {
      run.status = 'failed';
      run.reason = run.reason ?? '持续运行脚本意外退出';
    }
    if (failures >= CONTINUOUS_FAILURE_DISABLE_AT) {
      entry.enabled = false;
      delete entry.nextAt;
      options.notify?.({
        automationId: id,
        name,
        kind: 'continuous-stopped',
        consecutiveFailures: failures,
        reason: `自动化任务「${name}」连续 ${failures} 次启动失败，已停用${run.reason ? `：${run.reason}` : '。'}`,
        at: nowOf(),
      });
      return;
    }
    if (entry.enabled && running) {
      scheduleContinuousRetry(id, continuousBackoffMs(failures, backoffBaseMs, backoffMaxMs));
    }
  }

  function finishRepeat(id: string, name: string, entry: StoredAutomationState, run: AutomationRun): void {
    if (run.status === 'ok') {
      entry.consecutiveFailures = 0;
      return;
    }
    if (run.status !== 'failed' && run.status !== 'timeout') return;
    const failures = (entry.consecutiveFailures ?? 0) + 1;
    entry.consecutiveFailures = failures;
    if (failures === REPEAT_FAILURE_NOTICE_AT) {
      options.notify?.({
        automationId: id,
        name,
        kind: 'repeat-failed',
        consecutiveFailures: failures,
        reason: `自动化任务「${name}」连续失败 ${failures} 次${run.reason ? `：${run.reason}` : '。'}`,
        at: nowOf(),
      });
    }
  }

  function handleLiveFinish(id: string, run: AutomationRun, stoppedByHost: boolean): void {
    const kept = store.loadAutomations()[id];
    const current = kept ? automationInUse(kept) : undefined;
    const states = store.loadStates();
    const entry = store.stateOf(states, id);
    store.upsertRun(entry, run);
    runner.pruneLogs(id, new Set(entry.runs.map(item => item.id)));
    if (current?.schedule.kind === 'once') {
      entry.enabled = false;
      delete entry.nextAt;
    } else if (current && !stoppedByHost) {
      if (current.schedule.kind === 'continuous') {
        finishContinuous(id, current.name, entry, run);
      } else {
        finishRepeat(id, current.name, entry, run);
      }
    }
    store.saveStates(states);
    options.onChange?.({ kind: 'automation.changed', id });
  }

  async function launchLive(id: string): Promise<void> {
    if (!running || !runner.isReady()) return;
    const kept = store.loadAutomations()[id];
    if (!kept) return;
    const current = automationInUse(kept);
    const run = await runner.startLive({
      automationId: id,
      script: current.script,
      continuous: current.schedule.kind === 'continuous',
      timeoutMinutes: current.timeoutMinutes,
      still: () => running && store.loadStates()[id]?.enabled === true,
      onFinish: (finished, stoppedByHost) => handleLiveFinish(id, finished, stoppedByHost),
    });
    if (!run) return;
    const states = store.loadStates();
    const entry = store.stateOf(states, id);
    store.upsertRun(entry, run);
    store.saveStates(states);
    runner.pruneLogs(id, new Set(entry.runs.map(item => item.id)));
    options.onChange?.({ kind: 'automation.changed', id });
  }

  async function launchIfContinuous(id: string): Promise<void> {
    if (!running || !runner.isReady() || runner.isLiveRunning(id)) return;
    const kept = store.loadAutomations()[id];
    const states = store.loadStates();
    if (!kept || !states[id]?.enabled) return;
    if (automationInUse(kept).schedule.kind !== 'continuous') return;
    delete states[id]!.nextAt;
    store.saveStates(states);
    await launchLive(id);
  }

  async function applyScheduleChange(id: string, before: AutomationText, after: AutomationText): Promise<void> {
    if (!store.loadStates()[id]?.enabled) return;
    if (before.schedule.kind === 'continuous' || after.schedule.kind === 'continuous') {
      cancelRetry(id);
      await runner.stopLive(id, '脚本已更新');
      const states = store.loadStates();
      const entry = states[id];
      if (!entry?.enabled) return;
      if (after.schedule.kind === 'continuous') {
        delete entry.nextAt;
        entry.consecutiveFailures = 0;
        store.saveStates(states);
        await launchIfContinuous(id);
        return;
      }
      entry.nextAt = nextAutomationAt(after.schedule, nowOf());
      store.saveStates(states);
      return;
    }
    if (!sameSchedule(before.schedule, after.schedule)) {
      const states = store.loadStates();
      const entry = states[id];
      if (!entry?.enabled) return;
      entry.nextAt = nextAutomationAt(after.schedule, nowOf());
      store.saveStates(states);
    }
  }

  async function tickNow(now = nowOf()): Promise<void> {
    if (!running || !runner.isReady()) return;
    const saved = store.loadAutomations();
    const states = store.loadStates();
    const toLaunch: string[] = [];
    let changed = false;

    for (const [id, kept] of Object.entries(saved)) {
      const entry = states[id];
      if (!entry?.enabled) continue;
      const current = automationInUse(kept);
      if (current.schedule.kind === 'continuous') continue;
      if (entry.nextAt === undefined) {
        if (current.schedule.kind === 'once') {
          entry.enabled = false;
        } else {
          entry.nextAt = nextAutomationAt(current.schedule, now);
        }
        changed = true;
        continue;
      }
      if (entry.nextAt > now) continue;

      const decision = evaluateSchedule(current.schedule, entry.nextAt, now);
      if (decision.nextAt !== undefined) entry.nextAt = decision.nextAt;
      else delete entry.nextAt;
      changed = true;

      if (decision.action === 'advance') continue;
      if (decision.action === 'missed') {
        store.upsertRun(entry, {
          id: `amiss_${randomUUID()}`,
          startedAt: decision.due,
          endedAt: now,
          durationMs: 0,
          status: 'missed',
          reason: '那时主机关着',
        });
        if (current.schedule.kind === 'once') entry.enabled = false;
        continue;
      }
      if (runner.isLiveRunning(id)) {
        store.upsertRun(entry, {
          id: `askip_${randomUUID()}`,
          startedAt: now,
          endedAt: now,
          durationMs: 0,
          status: 'skipped',
          reason: '上一次还没跑完',
        });
        continue;
      }
      toLaunch.push(id);
    }

    if (changed) {
      store.saveStates(states);
      options.onChange?.({ kind: 'automation.changed' });
    }
    await Promise.all(toLaunch.map(id => launchLive(id).catch(error => log(`automation launch ${id}: ${errorText(error)}`))));
  }

  function start(runtime: AutomationRuntime): Promise<void> {
    return serial(async () => {
      runner.setRuntime(runtime);
      const orphans = await runner.cleanupOrphans();
      const saved = store.loadAutomations();
      store.recordOrphans(orphans, saved, nowOf());
      running = true;
      const states = store.loadStates();
      for (const [id, kept] of Object.entries(saved)) {
        if (states[id]?.enabled && automationInUse(kept).schedule.kind === 'continuous') {
          await launchIfContinuous(id);
        }
      }
      await tickNow();
      if (!tickTimer) {
        tickTimer = setInterval(() => {
          void tick().catch(error => log(`automation tick: ${errorText(error)}`));
        }, tickIntervalMs);
        tickTimer.unref();
      }
    });
  }

  function stop(): Promise<void> {
    running = false;
    clearInterval(tickTimer);
    tickTimer = undefined;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    return serial(async () => {
      await runner.stopAll('主机停止');
      runner.setRuntime(undefined);
    });
  }

  function tick(now?: number): Promise<void> {
    return serial(() => tickNow(now));
  }

  return {
    start,
    stop,
    tick,
    cancelRetry,
    launchIfContinuous,
    applyScheduleChange,
  };
}
