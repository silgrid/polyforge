import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AUTOMATION_RUN_ENV, object as record,
  type AutomationRun, type AutomationRunStatus, type AutomationSchedule, type AutomationTrial, type AutomationTrialEvent,
} from '@polyforge/contract';
import { errorText, failure, rotateLogWhileRunning, spawnGrouped, writeFileAtomic, type GroupedRun } from '@polyforge/kernel';
import { allowlistedEnv, cleanupByMarkers, harnessDir, joinPath, killGroup, scanEnvMarkers } from '@polyforge/session/host';
import type { EventStore } from './events.ts';

const DEFAULT_TIMEOUT_MINUTES = 30;
const OUTPUT_TAIL_BYTES = 8 * 1024;
const OUTPUT_TAIL_LINES = 40;
const MAX_READ_LOG_BYTES = 256 * 1024;
const MODULE_PKG_JSON = '{"type":"module"}\n';

export const defaultTiming = {
  tickMs: 5_000,
  backoffBaseMs: 10_000,
  stableMs: 60_000,
  logLimitBytes: 1024 * 1024,
  trialTimeoutMs: 5 * 60_000,
  continuousTrialTimeoutMs: 60_000,
};

export type AutomationTiming = Partial<typeof defaultTiming>;
export type AutomationRuntime = { socket: string; configDir?: string; pfDir?: string };
export type PersistedRun = {
  runId: string; automationId?: string; draftId?: string; trial: boolean; schedule?: AutomationSchedule;
  pid: number; pgid: number; startedAt: number; logFile: string; tempDir?: string;
};
export type OrphanedRun = PersistedRun & { outputTail?: string };

type ActiveProcess = {
  runId: string; automationId?: string; trial: boolean; grouped: GroupedRun; stopReason?: string; done: Promise<void>;
};
type LaunchEnd = { status: AutomationRunStatus; reason?: string; endedAt: number; tail?: string; stoppedByHost: boolean };

export function readLogSlice(file: string, maxBytes: number, maxLines?: number): { output: string; truncated: boolean } | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const size = statSync(file).size;
    if (size === 0) return { output: '', truncated: false };
    const truncated = size > maxBytes;
    const length = truncated ? maxBytes : size;
    const buf = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try { readSync(fd, buf, 0, length, size - length); }
    finally { closeSync(fd); }
    let output = buf.toString('utf8').replace(/^\uFFFD+/, '');
    if (maxLines !== undefined) output = output.trimEnd().split('\n').slice(-maxLines).join('\n');
    return { output, truncated };
  } catch {
    return undefined;
  }
}

export function createAutomationRunner(options: {
  state: string;
  events: EventStore;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  secrets?: readonly string[];
  log?: (line: string) => void;
  timing?: AutomationTiming;
  onTrialChanged?: (targetId: string) => void;
}) {
  const { state, events } = options;
  const nowOf = options.now ?? (() => Date.now());
  const log = options.log ?? (line => { process.stderr.write(`${line}\n`); });
  const logLimit = options.timing?.logLimitBytes ?? defaultTiming.logLimitBytes;
  const trialTimeoutMs = options.timing?.trialTimeoutMs ?? defaultTiming.trialTimeoutMs;
  const continuousTrialTimeoutMs = options.timing?.continuousTrialTimeoutMs ?? defaultTiming.continuousTrialTimeoutMs;
  const runningFile = join(state, 'automation-running.json');

  let runtime: AutomationRuntime | undefined;
  let resolvedPfDir: string | undefined;
  const activeByRun = new Map<string, ActiveProcess>();
  const liveByAutomation = new Map<string, ActiveProcess>();
  const trialByTarget = new Map<string, ActiveProcess>();
  const trials = new Map<string, { script: string; trial: AutomationTrial }>();

  const scriptDirOf = (id: string) => join(state, 'automations', id);
  const runsDirOf = (id: string) => join(state, 'automation-runs', id);

  function readPersisted(): Record<string, PersistedRun> {
    if (!existsSync(runningFile)) return {};
    try { return (record(JSON.parse(readFileSync(runningFile, 'utf8'))) as Record<string, PersistedRun>) ?? {}; }
    catch { return {}; }
  }

  function writePersisted(map: Record<string, PersistedRun>): void {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileAtomic(runningFile, `${JSON.stringify(map, null, 2)}\n`);
  }

  function writeScriptDir(dir: string, script: string): string {
    mkdirSync(join(dir, 'data'), { recursive: true, mode: 0o700 });
    writeFileAtomic(join(dir, 'package.json'), MODULE_PKG_JSON);
    writeFileAtomic(join(dir, 'main.ts'), script);
    return dir;
  }

  async function buildEnv(runId: string): Promise<Record<string, string>> {
    const base = options.env ?? process.env;
    const pfDir = runtime?.pfDir ?? resolvedPfDir ?? (resolvedPfDir = await harnessDir('pf', base.PATH ?? ''));
    const path = joinPath(pfDir, dirname(process.execPath), base.PATH ?? '');
    return allowlistedEnv({
      base,
      additions: {
        [AUTOMATION_RUN_ENV]: runId,
        ...(runtime?.socket && { PF_DAEMON_SOCKET: runtime.socket }),
        ...(runtime?.configDir && { POLYFORGE_CONFIG_DIR: runtime.configDir }),
        ...(path && { PATH: path }),
      },
      secrets: options.secrets,
    });
  }

  async function cleanupOrphans(): Promise<OrphanedRun[]> {
    const entries = Object.values(readPersisted());
    if (entries.length === 0) return [];
    const orphaned: OrphanedRun[] = [];
    for (const entry of entries) {
      const marker = `${AUTOMATION_RUN_ENV}=${entry.runId}`;
      try {
        const marked = await scanEnvMarkers([marker]);
        if (marked.includes(entry.pgid)) {
          await killGroup(entry.pgid, 2_000).catch(error => log(`automation cleanup killGroup: ${errorText(error)}`));
        }
        if (marked.length > 0) {
          await cleanupByMarkers([marker], 2_000).catch(error => log(`automation cleanup markers: ${errorText(error)}`));
        }
      } catch (error) {
        log(`automation cleanup ${entry.runId}: ${errorText(error)}`);
      }
      if (entry.trial && entry.tempDir) rmSync(entry.tempDir, { recursive: true, force: true });
      if (!entry.trial && entry.automationId) {
        const tail = readLogSlice(entry.logFile, OUTPUT_TAIL_BYTES, OUTPUT_TAIL_LINES)?.output;
        orphaned.push({ ...entry, ...(tail !== undefined && { outputTail: tail }) });
      }
    }
    writePersisted({});
    return orphaned;
  }

  function launch(spec: {
    runId: string; startedAt: number; cwd: string; logFile: string; env: Record<string, string>;
    timeoutMs?: number; rotate?: boolean; trial: boolean; schedule?: AutomationSchedule;
    automationId?: string; draftId?: string; tempDir?: string;
    slotMap: Map<string, ActiveProcess>; slotKey: string; timeoutReason: string; okOnTimeout: boolean;
    onSettled: (end: LaunchEnd) => void;
  }): void {
    mkdirSync(dirname(spec.logFile), { recursive: true, mode: 0o700 });
    const out = openSync(spec.logFile, 'a', 0o600);
    let grouped: GroupedRun;
    const args = ['--disable-warning=ExperimentalWarning', '--experimental-transform-types', join(spec.cwd, 'main.ts')];
    try {
      grouped = spawnGrouped(process.execPath, args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['ignore', out, out],
        ...(spec.timeoutMs !== undefined && { timeoutMs: spec.timeoutMs }),
        killMs: 2_000,
        reap: true,
      });
    } finally {
      closeSync(out);
    }
    const rotateMs = logLimit < 65_536 ? 50 : 2_000;
    const rotator = spec.rotate ? setInterval(() => rotateLogWhileRunning(spec.logFile, logLimit), rotateMs) : undefined;
    rotator?.unref();

    const active: ActiveProcess = {
      runId: spec.runId, automationId: spec.automationId, trial: spec.trial, grouped, done: Promise.resolve(),
    };
    activeByRun.set(spec.runId, active);
    spec.slotMap.set(spec.slotKey, active);
    const pid = grouped.child.pid;
    if (pid) {
      const current = readPersisted();
      current[spec.runId] = {
        runId: spec.runId, trial: spec.trial, pid, pgid: pid, startedAt: spec.startedAt, logFile: spec.logFile,
        ...(spec.schedule && { schedule: { ...spec.schedule } }),
        ...(spec.automationId && { automationId: spec.automationId }),
        ...(spec.draftId && { draftId: spec.draftId }),
        ...(spec.tempDir && { tempDir: spec.tempDir }),
      };
      writePersisted(current);
    }

    active.done = grouped.ended.then(end => {
      if (rotator) clearInterval(rotator);
      activeByRun.delete(spec.runId);
      if (spec.slotMap.get(spec.slotKey) === active) spec.slotMap.delete(spec.slotKey);
      let status: AutomationRunStatus = 'ok';
      let reason: string | undefined;
      if (active.stopReason) {
        status = 'stopped';
        reason = active.stopReason;
      } else if (grouped.timedOut) {
        status = spec.okOnTimeout ? 'ok' : 'timeout';
        reason = spec.timeoutReason;
      } else if (end.error) {
        status = 'failed';
        reason = errorText(end.error);
      } else if (end.code !== 0) {
        status = 'failed';
        reason = end.signal ? `收到信号 ${end.signal}` : `退出码 ${end.code}`;
      }
      const tail = readLogSlice(spec.logFile, OUTPUT_TAIL_BYTES, OUTPUT_TAIL_LINES)?.output;
      spec.onSettled({ status, reason, endedAt: nowOf(), tail, stoppedByHost: active.stopReason !== undefined });
      const current = readPersisted();
      if (Object.hasOwn(current, spec.runId)) {
        delete current[spec.runId];
        writePersisted(current);
      }
    });
  }

  async function startLive(spec: {
    automationId: string; script: string; schedule: AutomationSchedule; timeoutMinutes?: number;
    still?: () => boolean; onFinish: (run: AutomationRun, stoppedByHost: boolean) => void;
  }): Promise<AutomationRun | undefined> {
    if (!runtime) throw failure(409, '主机还在启动，稍等再试。');
    const runId = `arun_${randomUUID()}`;
    const startedAt = nowOf();
    const env = await buildEnv(runId);
    if (!runtime || (spec.still && !spec.still())) return undefined;
    const timeoutMinutes = spec.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
    const continuous = spec.schedule.kind === 'continuous';
    launch({
      runId, startedAt, env, trial: false, schedule: spec.schedule, automationId: spec.automationId,
      cwd: writeScriptDir(scriptDirOf(spec.automationId), spec.script),
      logFile: join(runsDirOf(spec.automationId), `${runId}.log`),
      timeoutMs: continuous ? undefined : timeoutMinutes * 60_000,
      rotate: continuous, slotMap: liveByAutomation, slotKey: spec.automationId,
      timeoutReason: `运行超过 ${timeoutMinutes} 分钟，已停止。`, okOnTimeout: false,
      onSettled: ({ status, reason, endedAt, tail, stoppedByHost }) => spec.onFinish({
        id: runId, startedAt, endedAt, durationMs: Math.max(0, endedAt - startedAt), status,
        ...(reason && { reason }), ...(tail !== undefined && { outputTail: tail }),
      }, stoppedByHost),
    });
    return { id: runId, startedAt, status: 'running' };
  }

  async function startTrial(
    spec: { targetId: string; automationId?: string; script: string; continuous: boolean },
  ): Promise<AutomationTrial> {
    if (!runtime) throw failure(409, '主机还在启动，稍等再试。');
    await stopTrial(spec.targetId);
    const runId = `atrial_${randomUUID()}`;
    const startedAt = nowOf();
    const env = await buildEnv(runId);
    if (!runtime) throw failure(409, '主机还在启动，稍等再试。');
    const tempDir = writeScriptDir(mkdtempSync(join(tmpdir(), 'pf-auto-trial-')), spec.script);
    const trialEvents: AutomationTrialEvent[] = [];
    const trial: AutomationTrial = { runId, status: 'running', startedAt, events: trialEvents };
    trials.set(spec.targetId, { script: spec.script, trial });

    const unsubscribe = events.onTrialEvent(notice => {
      if (notice.runId !== runId) return;
      trialEvents.push({
        topic: notice.topic, id: notice.id, title: notice.title,
        ...(notice.data !== undefined && { data: notice.data }), seen: notice.seen, at: notice.at,
      });
      options.onTrialChanged?.(spec.targetId);
    });

    launch({
      runId, startedAt, cwd: tempDir, logFile: join(tempDir, 'trial.log'), env, trial: true,
      automationId: spec.automationId, draftId: spec.targetId, tempDir,
      timeoutMs: spec.continuous ? continuousTrialTimeoutMs : trialTimeoutMs,
      slotMap: trialByTarget, slotKey: spec.targetId, okOnTimeout: spec.continuous,
      timeoutReason: spec.continuous ? '持续运行试跑满 1 分钟，已停止。' : '试跑超过 5 分钟，已停止。',
      onSettled: ({ status, reason, endedAt, tail }) => {
        unsubscribe();
        rmSync(tempDir, { recursive: true, force: true });
        trial.status = status;
        trial.endedAt = endedAt;
        trial.durationMs = Math.max(0, endedAt - startedAt);
        if (reason) trial.reason = reason;
        if (tail !== undefined) trial.outputTail = tail;
        options.onTrialChanged?.(spec.targetId);
      },
    });
    options.onTrialChanged?.(spec.targetId);
    return { ...trial, events: [...trial.events] };
  }

  async function stopProcess(active: ActiveProcess | undefined, reason: string): Promise<void> {
    if (!active) return;
    active.stopReason = reason;
    active.grouped.stop();
    await active.done;
  }

  const stopTrial = (targetId: string, reason = '已手动停止。') => stopProcess(trialByTarget.get(targetId), reason);

  return {
    setRuntime(next: AutomationRuntime | undefined) { runtime = next; },
    isReady: () => runtime !== undefined,
    resolveRun(runId: string) {
      const active = activeByRun.get(runId);
      return active && { ...(active.automationId && { automationId: active.automationId }), trial: active.trial };
    },
    writeScriptFiles: (id: string, script: string) => writeScriptDir(scriptDirOf(id), script),
    removeFiles(id: string) {
      rmSync(scriptDirOf(id), { recursive: true, force: true });
      rmSync(runsDirOf(id), { recursive: true, force: true });
    },
    cleanupOrphans, startLive, startTrial, stopTrial,
    stopLive: (id: string, reason: string) => stopProcess(liveByAutomation.get(id), reason),
    stopAll: (reason: string) => Promise.all([...activeByRun.values()].map(a => stopProcess(a, reason))).then(() => undefined),
    isLiveRunning: (id: string) => liveByAutomation.has(id),
    trialOf(targetId: string, script: string): AutomationTrial | undefined {
      const found = trials.get(targetId);
      return found && found.script === script ? { ...found.trial, events: [...found.trial.events] } : undefined;
    },
    setTrial(targetId: string, script: string, trial: AutomationTrial | undefined) {
      if (trial) trials.set(targetId, { script, trial: { ...trial, events: [...trial.events] } });
      else trials.delete(targetId);
    },
    clearTrial: (targetId: string) => { trials.delete(targetId); },
    readLog: (id: string, runId: string) => readLogSlice(join(runsDirOf(id), `${runId}.log`), MAX_READ_LOG_BYTES),
    pruneLogs(automationId: string, keepRunIds: ReadonlySet<string>): void {
      const dir = runsDirOf(automationId);
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        const base = name.endsWith('.log.1') ? name.slice(0, -6) : name.endsWith('.log') ? name.slice(0, -4) : undefined;
        if (base && !keepRunIds.has(base)) rmSync(join(dir, name), { force: true });
      }
    },
  };
}
