import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AUTOMATION_RUN_ENV,
  object as record,
  type AutomationRun,
  type AutomationRunStatus,
  type AutomationTrial,
  type AutomationTrialEvent,
} from '@polyforge/contract';
import {
  errorText,
  failure,
  rotateLogWhileRunning,
  spawnGrouped,
  writeFileAtomic,
  type GroupedRun,
} from '@polyforge/kernel';
import {
  allowlistedEnv,
  cleanupByMarkers,
  harnessDir,
  joinPath,
  killGroup,
  scanEnvMarkers,
} from '@polyforge/session/host';
import type { EventStore } from './events.ts';

export const DEFAULT_TIMEOUT_MINUTES = 30;
export const TRIAL_TIMEOUT_MS = 5 * 60_000;
export const CONTINUOUS_TRIAL_TIMEOUT_MS = 60_000;
export const CONTINUOUS_LOG_LIMIT_BYTES = 1024 * 1024;
const OUTPUT_TAIL_BYTES = 8 * 1024;
const OUTPUT_TAIL_LINES = 40;
const MAX_READ_LOG_BYTES = 256 * 1024;
const MODULE_PKG_JSON = '{"type":"module"}\n';

export type AutomationRuntime = {
  socket: string;
  configDir?: string;
  pfDir?: string;
};

export type PersistedRun = {
  runId: string;
  automationId?: string;
  draftId?: string;
  trial: boolean;
  pid: number;
  pgid: number;
  startedAt: number;
  logFile: string;
  tempDir?: string;
};

export type OrphanedRun = PersistedRun & { outputTail?: string };

export type LiveRunSpec = {
  automationId: string;
  script: string;
  continuous: boolean;
  timeoutMinutes?: number;
  still?: () => boolean;
  onFinish: (run: AutomationRun, stoppedByHost: boolean) => void;
};

export type TrialRunSpec = {
  targetId: string;
  automationId?: string;
  script: string;
  continuous: boolean;
  still?: () => boolean;
};

type ActiveProcess = {
  runId: string;
  automationId?: string;
  targetId?: string;
  trial: boolean;
  startedAt: number;
  logFile: string;
  grouped: GroupedRun;
  stopReason?: string;
  done: Promise<void>;
};

export type RunnerOptions = {
  state: string;
  events: EventStore;
  now?: () => number;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  secrets?: readonly string[];
  nodeBin?: string;
  log?: (line: string) => void;
  continuousLogLimitBytes?: number;
  trialTimeoutMs?: number;
  continuousTrialTimeoutMs?: number;
  onTrialChanged?: (targetId: string, trial: AutomationTrial) => void;
};

export function readOutputTail(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const size = statSync(file).size;
    if (size === 0) return '';
    const length = Math.min(size, OUTPUT_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try { readSync(fd, buf, 0, length, size - length); }
    finally { closeSync(fd); }
    return buf.toString('utf8').replace(/^\uFFFD+/, '').trimEnd().split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
  } catch {
    return undefined;
  }
}

export function readLogFile(file: string): { output: string; truncated: boolean } | undefined {
  if (!existsSync(file)) return undefined;
  const size = statSync(file).size;
  if (size <= MAX_READ_LOG_BYTES) {
    return { output: readFileSync(file, 'utf8'), truncated: false };
  }
  const buf = Buffer.alloc(MAX_READ_LOG_BYTES);
  const fd = openSync(file, 'r');
  try { readSync(fd, buf, 0, MAX_READ_LOG_BYTES, size - MAX_READ_LOG_BYTES); }
  finally { closeSync(fd); }
  return { output: buf.toString('utf8').replace(/^\uFFFD+/, ''), truncated: true };
}

export function createAutomationRunner(options: RunnerOptions) {
  const { state, events } = options;
  const nowOf = options.now ?? (() => Date.now());
  const nodeBin = options.nodeBin ?? process.execPath;
  const log = options.log ?? (line => { process.stderr.write(`${line}\n`); });
  const continuousLogLimit = options.continuousLogLimitBytes ?? CONTINUOUS_LOG_LIMIT_BYTES;
  const trialTimeoutMs = options.trialTimeoutMs ?? TRIAL_TIMEOUT_MS;
  const continuousTrialTimeoutMs = options.continuousTrialTimeoutMs ?? CONTINUOUS_TRIAL_TIMEOUT_MS;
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
    try {
      const parsed = record(JSON.parse(readFileSync(runningFile, 'utf8')));
      return parsed ? (parsed as Record<string, PersistedRun>) : {};
    } catch {
      return {};
    }
  }

  function writePersisted(map: Record<string, PersistedRun>): void {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileAtomic(runningFile, `${JSON.stringify(map, null, 2)}\n`);
  }

  function savePersistedRun(entry: PersistedRun): void {
    const current = readPersisted();
    current[entry.runId] = entry;
    writePersisted(current);
  }

  function removePersistedRun(runId: string): void {
    const current = readPersisted();
    if (!Object.hasOwn(current, runId)) return;
    delete current[runId];
    writePersisted(current);
  }

  function writeScriptFiles(id: string, script: string): string {
    const dir = scriptDirOf(id);
    mkdirSync(join(dir, 'data'), { recursive: true, mode: 0o700 });
    writeFileAtomic(join(dir, 'package.json'), MODULE_PKG_JSON);
    writeFileAtomic(join(dir, 'main.ts'), script);
    return dir;
  }

  async function buildEnv(runId: string): Promise<Record<string, string>> {
    const base = options.baseEnv ?? process.env;
    const pfDir = runtime?.pfDir ?? resolvedPfDir ?? (resolvedPfDir = await harnessDir('pf', base.PATH ?? ''));
    const path = joinPath(pfDir, dirname(nodeBin), base.PATH ?? '');
    const additions: Record<string, string> = {
      [AUTOMATION_RUN_ENV]: runId,
      ...(runtime?.socket && { PF_DAEMON_SOCKET: runtime.socket }),
      ...(runtime?.configDir && { POLYFORGE_CONFIG_DIR: runtime.configDir }),
      ...(path && { PATH: path }),
    };
    return allowlistedEnv({ base, additions, secrets: options.secrets });
  }

  async function cleanupOrphans(): Promise<OrphanedRun[]> {
    const saved = readPersisted();
    const entries = Object.values(saved);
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
      if (entry.trial && entry.tempDir) {
        rmSync(entry.tempDir, { recursive: true, force: true });
      }
      if (!entry.trial && entry.automationId) {
        orphaned.push({ ...entry, outputTail: readOutputTail(entry.logFile) });
      }
    }
    writePersisted({});
    return orphaned;
  }

  function classifyEnd(
    active: ActiveProcess,
    end: { code: number | null; signal?: string | null; error?: Error },
    timeoutReason: string,
    continuousTrial: boolean,
  ): { status: AutomationRunStatus; reason?: string } {
    if (active.stopReason) return { status: 'stopped', reason: active.stopReason };
    if (active.grouped.timedOut) {
      if (continuousTrial) return { status: 'ok', reason: timeoutReason };
      return { status: 'timeout', reason: timeoutReason };
    }
    if (end.error) return { status: 'failed', reason: errorText(end.error) };
    if (end.code === 0) return { status: 'ok' };
    return { status: 'failed', reason: end.signal ? `收到信号 ${end.signal}` : `退出码 ${end.code}` };
  }

  function spawnScript(cwd: string, mainFile: string, logFile: string, env: Record<string, string>, timeoutMs?: number): GroupedRun {
    mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
    const out = openSync(logFile, 'a', 0o600);
    try {
      return spawnGrouped(nodeBin, ['--disable-warning=ExperimentalWarning', '--experimental-transform-types', mainFile], {
        cwd,
        env,
        stdio: ['ignore', out, out],
        ...(timeoutMs !== undefined && { timeoutMs }),
        killMs: 2_000,
        reap: true,
      });
    } finally {
      closeSync(out);
    }
  }

  async function startLive(spec: LiveRunSpec): Promise<AutomationRun | undefined> {
    if (!runtime) throw failure(409, '主机还在启动，稍等再试。');
    const runId = `arun_${randomUUID()}`;
    const startedAt = nowOf();
    const env = await buildEnv(runId);
    if (!runtime || (spec.still && !spec.still())) return undefined;
    const dir = writeScriptFiles(spec.automationId, spec.script);
    const logFile = join(runsDirOf(spec.automationId), `${runId}.log`);
    const timeoutMinutes = spec.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
    const timeoutMs = spec.continuous ? undefined : timeoutMinutes * 60_000;
    const grouped = spawnScript(dir, join(dir, 'main.ts'), logFile, env, timeoutMs);
    const pid = grouped.child.pid;
    const rotateMs = continuousLogLimit < 65_536 ? 50 : 2_000;
    const rotator = spec.continuous
      ? setInterval(() => rotateLogWhileRunning(logFile, continuousLogLimit), rotateMs)
      : undefined;
    rotator?.unref();

    const active: ActiveProcess = {
      runId,
      automationId: spec.automationId,
      trial: false,
      startedAt,
      logFile,
      grouped,
      done: Promise.resolve(),
    };
    activeByRun.set(runId, active);
    liveByAutomation.set(spec.automationId, active);
    if (pid) {
      savePersistedRun({ runId, automationId: spec.automationId, trial: false, pid, pgid: pid, startedAt, logFile });
    }

    active.done = grouped.ended.then(end => {
      if (rotator) clearInterval(rotator);
      activeByRun.delete(runId);
      if (liveByAutomation.get(spec.automationId) === active) liveByAutomation.delete(spec.automationId);
      const endedAt = nowOf();
      const outcome = classifyEnd(active, end, `运行超过 ${timeoutMinutes} 分钟，已停止。`, false);
      const tail = readOutputTail(logFile);
      spec.onFinish(
        {
          id: runId,
          startedAt,
          endedAt,
          durationMs: Math.max(0, endedAt - startedAt),
          status: outcome.status,
          ...(outcome.reason && { reason: outcome.reason }),
          ...(tail !== undefined && { outputTail: tail }),
        },
        active.stopReason !== undefined,
      );
      removePersistedRun(runId);
    });

    return { id: runId, startedAt, status: 'running' };
  }

  async function startTrial(spec: TrialRunSpec): Promise<AutomationTrial> {
    if (!runtime) throw failure(409, '主机还在启动，稍等再试。');
    await stopTrial(spec.targetId);
    const runId = `atrial_${randomUUID()}`;
    const startedAt = nowOf();
    const env = await buildEnv(runId);
    if (!runtime || (spec.still && !spec.still())) throw failure(409, '主机还在启动，稍等再试。');
    const tempDir = mkdtempSync(join(tmpdir(), 'pf-auto-trial-'));
    mkdirSync(join(tempDir, 'data'), { recursive: true, mode: 0o700 });
    writeFileAtomic(join(tempDir, 'package.json'), MODULE_PKG_JSON);
    writeFileAtomic(join(tempDir, 'main.ts'), spec.script);
    const logFile = join(tempDir, 'trial.log');
    const timeoutMs = spec.continuous ? continuousTrialTimeoutMs : trialTimeoutMs;
    const trialEvents: AutomationTrialEvent[] = [];
    const trial: AutomationTrial = { runId, status: 'running', startedAt, events: trialEvents };
    trials.set(spec.targetId, { script: spec.script, trial });

    const unsubscribe = events.onTrialEvent(notice => {
      if (notice.runId !== runId) return;
      trialEvents.push({
        topic: notice.topic,
        id: notice.id,
        title: notice.title,
        ...(notice.data !== undefined && { data: notice.data }),
        seen: notice.seen,
        at: notice.at,
      });
      options.onTrialChanged?.(spec.targetId, structuredClone(trial));
    });

    const grouped = spawnScript(tempDir, join(tempDir, 'main.ts'), logFile, env, timeoutMs);
    const pid = grouped.child.pid;
    const active: ActiveProcess = {
      runId,
      automationId: spec.automationId,
      targetId: spec.targetId,
      trial: true,
      startedAt,
      logFile,
      grouped,
      done: Promise.resolve(),
    };
    activeByRun.set(runId, active);
    trialByTarget.set(spec.targetId, active);
    if (pid) {
      savePersistedRun({
        runId,
        ...(spec.automationId && { automationId: spec.automationId }),
        draftId: spec.targetId,
        trial: true,
        pid,
        pgid: pid,
        startedAt,
        logFile,
        tempDir,
      });
    }
    options.onTrialChanged?.(spec.targetId, structuredClone(trial));

    active.done = grouped.ended.then(end => {
      unsubscribe();
      activeByRun.delete(runId);
      if (trialByTarget.get(spec.targetId) === active) trialByTarget.delete(spec.targetId);
      const endedAt = nowOf();
      const timeoutReason = spec.continuous ? '持续运行试跑满 1 分钟，已停止。' : '试跑超过 5 分钟，已停止。';
      const outcome = classifyEnd(active, end, timeoutReason, spec.continuous);
      const tail = readOutputTail(logFile);
      rmSync(tempDir, { recursive: true, force: true });
      trial.status = outcome.status;
      trial.endedAt = endedAt;
      trial.durationMs = Math.max(0, endedAt - startedAt);
      if (outcome.reason) trial.reason = outcome.reason;
      if (tail !== undefined) trial.outputTail = tail;
      removePersistedRun(runId);
      options.onTrialChanged?.(spec.targetId, structuredClone(trial));
    });

    return structuredClone(trial);
  }

  async function stopProcess(active: ActiveProcess | undefined, reason: string): Promise<void> {
    if (!active) return;
    active.stopReason = reason;
    active.grouped.stop();
    await active.done;
  }

  async function stopLive(automationId: string, reason: string): Promise<void> {
    await stopProcess(liveByAutomation.get(automationId), reason);
  }

  async function stopTrial(targetId: string, reason = '已手动停止。'): Promise<void> {
    await stopProcess(trialByTarget.get(targetId), reason);
  }

  async function stopAll(reason: string): Promise<void> {
    const running = [...activeByRun.values()];
    await Promise.all(running.map(active => stopProcess(active, reason)));
  }

  function pruneLogs(automationId: string, keepRunIds: ReadonlySet<string>): void {
    const dir = runsDirOf(automationId);
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const base = name.endsWith('.log.1') ? name.slice(0, -'.log.1'.length)
        : name.endsWith('.log') ? name.slice(0, -'.log'.length)
        : undefined;
      if (base && !keepRunIds.has(base)) {
        rmSync(join(dir, name), { force: true });
      }
    }
  }

  return {
    setRuntime(next: AutomationRuntime | undefined) { runtime = next; },
    isReady: () => runtime !== undefined,
    resolveRun(runId: string): { automationId?: string; trial: boolean } | undefined {
      const active = activeByRun.get(runId);
      if (!active) return undefined;
      return { ...(active.automationId && { automationId: active.automationId }), trial: active.trial };
    },
    writeScriptFiles,
    removeFiles(automationId: string) {
      rmSync(scriptDirOf(automationId), { recursive: true, force: true });
      rmSync(runsDirOf(automationId), { recursive: true, force: true });
    },
    cleanupOrphans,
    startLive,
    startTrial,
    stopLive,
    stopTrial,
    stopAll,
    isLiveRunning: (automationId: string) => liveByAutomation.has(automationId),
    trialOf: (targetId: string, script: string) => {
      const found = trials.get(targetId);
      return found && found.script === script ? structuredClone(found.trial) : undefined;
    },
    setTrial(targetId: string, script: string, trial: AutomationTrial | undefined) {
      if (trial) trials.set(targetId, { script, trial: structuredClone(trial) });
      else trials.delete(targetId);
    },
    clearTrial: (targetId: string) => { trials.delete(targetId); },
    readLog: (automationId: string, runId: string) => readLogFile(join(runsDirOf(automationId), `${runId}.log`)),
    pruneLogs,
  };
}
