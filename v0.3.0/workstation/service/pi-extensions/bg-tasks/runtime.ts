import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  appendEntrySafe, isPathSegment, pathUnder, polyforgeDataRoot, sameProcess, sessionIdOf, wakeSession,
} from '../common.ts';
import type { PiApi, PiContext, WakeTarget } from '../common.ts';
import { spawnBgSupervisedTask } from './supervisor.ts';
import type { BgSupervisorResult, BgSupervisorSpawnOptions, BgSupervisorTask } from './supervisor.ts';
import {
  BG_LOG_MAX_BYTES, BG_MAX_CONCURRENT_PER_SESSION, BG_OUTPUT_MAX_BYTES, BG_TASK_ENTRY_TYPE, BG_TASK_NOTIFICATION_TYPE,
  bgTaskEntry, bgTaskNotificationText,
} from './protocol.ts';
import type { BgTaskInfo, BgTaskOutput, BgTaskStatus } from './protocol.ts';

/**
 * The task registry of one extension instance (one Pi session). Ported from
 * pi-web `lib/bg-runtime.ts` (MIT, see ../SOURCE.md). Dropped: the session
 * wrapper, reopening a closed session, the liveness provider, the deletion
 * gate and the HMR globalThis state — here a task never outlives the Pi
 * process that started it. The wake is `pi.sendMessage` after `ctx.isIdle()`,
 * and every status change is also written as a `polyforge.bg-task` entry.
 *
 * Layout: `<root>/bg-tasks/<piSessionId>/<taskId>/{log,task.json}`.
 */

export interface BgTasksOptions {
  pi: PiApi;
  /** The Polyforge data root; defaults to `~/.pi/agent/polyforge`. */
  root?: string;
  spawnTask?(options: BgSupervisorSpawnOptions): BgSupervisorTask;
  env?: NodeJS.ProcessEnv;
  now?(): number;
  logMaxBytes?: number;
  wakePollMs?: number;
  wakeTimeoutMs?: number;
}

export interface BgTasks {
  /**
   * Starts a task and returns its record once the wrapper can take a stop (it has
   * installed its SIGTERM handler). Refused past the per-session cap.
   */
  run(ctx: PiContext, command: string, toolCallId: string): Promise<BgTaskInfo>;
  /** The session's tasks, or the one task `taskId` names (a record of an earlier Pi process included). */
  status(ctx: PiContext, taskId?: string): BgTaskInfo[];
  /** The tail of a task's log with its byte range. */
  readOutput(ctx: PiContext, taskId: string, maxBytes?: number): BgTaskOutput;
  /** Stops a task's process group; a task already ended keeps its state. */
  stop(ctx: PiContext, taskId: string): BgTaskInfo;
  /** session_start: remembers the context and turns this session's orphaned `running` records into `interrupted`. */
  sessionStart(ctx: PiContext): void;
  /** session_shutdown: no more wakes; every running task is stopped. */
  sessionShutdown(): Promise<void>;
  /** Remembers the newest context, whose isIdle() the wake reads. */
  touch(ctx: PiContext): void;
  /** Resolves once every wake started so far has been sent or dropped (tests). */
  settled(): Promise<void>;
  readonly tasksDir: string;
}

interface InternalTask {
  info: BgTaskInfo;
  supervisor: BgSupervisorTask | null;
}

const TERMINAL: ReadonlySet<BgTaskStatus> = new Set(['succeeded', 'failed', 'stopped', 'interrupted']);

function isTaskInfo(value: unknown): value is BgTaskInfo {
  if (typeof value !== 'object' || value === null) return false;
  const info = value as Partial<BgTaskInfo>;
  return isPathSegment(info.id) && isPathSegment(info.sessionId) && typeof info.toolCallId === 'string'
    && typeof info.command === 'string' && typeof info.cwd === 'string'
    && typeof info.status === 'string' && typeof info.startedAt === 'number'
    && (info.endedAt === null || typeof info.endedAt === 'number')
    && (info.exitCode === null || typeof info.exitCode === 'number')
    && (info.signal === null || typeof info.signal === 'string')
    && (info.reason === null || info.reason === 'log-limit' || info.reason === 'stopped')
    && (info.bytesWritten === null || typeof info.bytesWritten === 'number')
    && typeof info.logPath === 'string' && typeof info.notified === 'boolean'
    && typeof info.wrapperPid === 'number' && (info.wrapperStart === null || typeof info.wrapperStart === 'number');
}

export function createBgTasks(options: BgTasksOptions): BgTasks {
  const { pi } = options;
  const tasksDir = join(options.root ?? polyforgeDataRoot(), 'bg-tasks');
  const spawnTask = options.spawnTask ?? spawnBgSupervisedTask;
  const now = options.now ?? (() => Date.now());
  const logMaxBytes = options.logMaxBytes ?? BG_LOG_MAX_BYTES;
  const tasks = new Map<string, InternalTask>();
  const target: WakeTarget = { disposed: false };
  const wakes = new Set<Promise<unknown>>();

  const taskDir = (sessionId: string, taskId: string) => pathUnder(tasksDir, sessionId, taskId);
  const taskJson = (sessionId: string, taskId: string) => join(taskDir(sessionId, taskId), 'task.json');

  /** Atomic record write: a temp file beside the target, renamed into place. */
  function persist(info: BgTaskInfo): void {
    const dir = taskDir(info.sessionId, info.id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'task.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(info), 'utf8');
    renameSync(`${file}.tmp`, file);
  }

  function readRecord(sessionId: string, taskId: string): BgTaskInfo | null {
    if (!isPathSegment(taskId)) return null;
    let info: unknown;
    try {
      info = JSON.parse(readFileSync(taskJson(sessionId, taskId), 'utf8'));
    } catch {
      return null;
    }
    // A record is this session's task only when it says so, and its log is the one beside it.
    if (!isTaskInfo(info) || info.sessionId !== sessionId || info.id !== taskId ||
        info.logPath !== join(taskDir(sessionId, taskId), 'log')) return null;
    return info;
  }

  function entry(info: BgTaskInfo): void {
    appendEntrySafe(pi, BG_TASK_ENTRY_TYPE, bgTaskEntry(info));
  }

  function wake(info: BgTaskInfo): void {
    const sent = wakeSession(pi, target, {
      customType: BG_TASK_NOTIFICATION_TYPE,
      content: bgTaskNotificationText(info),
      display: true,
      details: { taskId: info.id, status: info.status },
    }, { pollMs: options.wakePollMs, timeoutMs: options.wakeTimeoutMs });
    wakes.add(sent);
    void sent.finally(() => wakes.delete(sent));
  }

  /** One terminal transition: persisted with the once-flag set before anything is sent. */
  function finish(task: InternalTask, update: Partial<BgTaskInfo> & { status: BgTaskStatus }, notify: boolean): void {
    if (TERMINAL.has(task.info.status)) return;
    task.info = { ...task.info, endedAt: now(), ...update, notified: true };
    try {
      persist(task.info);
    } catch {
      // The record in memory and the entry still say what happened.
    }
    entry(task.info);
    if (notify && !target.disposed) wake(task.info);
  }

  function settle(task: InternalTask, end: BgSupervisorResult): void {
    const succeeded = end.reason === null && end.signal === null && end.exitCode === 0;
    finish(task, {
      status: end.reason === 'stopped' ? 'stopped' : succeeded ? 'succeeded' : 'failed',
      exitCode: end.exitCode,
      signal: end.signal,
      reason: end.reason,
      bytesWritten: end.bytesWritten,
    }, true);
  }

  function find(sessionId: string, taskId: string): InternalTask {
    const task = tasks.get(taskId);
    if (task && task.info.sessionId === sessionId) return task;
    if (!task) {
      const record = readRecord(sessionId, taskId);
      // A record still `running` that this process does not own belongs to another Pi
      // process or to a dead one: it reads as interrupted and is never signalled here.
      if (record) return { info: record.status === 'running' ? { ...record, status: 'interrupted', notified: true } : record, supervisor: null };
    }
    throw new Error(`Background task not found: ${taskId}`);
  }

  const sessionTasks = (sessionId: string) =>
    [...tasks.values()].filter(task => task.info.sessionId === sessionId).map(task => ({ ...task.info }));

  return {
    tasksDir,

    async run(ctx, command, toolCallId) {
      if (target.disposed) throw new Error('The session is shutting down; no background task can start.');
      const sessionId = sessionIdOf(ctx);
      target.ctx = ctx;
      const running = [...tasks.values()].filter(task => task.info.sessionId === sessionId && task.info.status === 'running');
      if (running.length >= BG_MAX_CONCURRENT_PER_SESSION) {
        throw new Error(`This session already runs ${running.length} background tasks (limit ${BG_MAX_CONCURRENT_PER_SESSION}); wait for one to end or stop it first`);
      }
      const id = randomUUID();
      const dir = taskDir(sessionId, id);
      mkdirSync(dir, { recursive: true });
      const logPath = join(dir, 'log');
      const supervisor = spawnTask({ command, cwd: ctx.cwd, env: options.env ?? process.env, logPath, logMaxBytes });
      const task: InternalTask = {
        supervisor,
        info: {
          id, sessionId, toolCallId, command, cwd: ctx.cwd, status: 'running', startedAt: now(), endedAt: null, exitCode: null,
          signal: null, reason: null, bytesWritten: null, logPath, wrapperPid: supervisor.pgid,
          wrapperStart: supervisor.start, notified: false,
        },
      };
      tasks.set(id, task);
      try {
        persist(task.info);
      } catch (error) {
        // A registry that cannot be written must not leak a running group.
        tasks.delete(id);
        void supervisor.stop().catch(() => undefined);
        throw error;
      }
      // The running entry hands the host a wrapper pid it may signal: only once the wrapper answers SIGTERM.
      await supervisor.ready;
      if (task.info.status === 'running') entry(task.info);
      void supervisor.done.then(end => settle(task, end));
      return { ...task.info };
    },

    status(ctx, taskId) {
      const sessionId = sessionIdOf(ctx);
      target.ctx = ctx;
      if (taskId === undefined) return sessionTasks(sessionId);
      return [{ ...find(sessionId, taskId).info }];
    },

    readOutput(ctx, taskId, maxBytes) {
      const task = find(sessionIdOf(ctx), taskId);
      target.ctx = ctx;
      let totalBytes = 0;
      try {
        totalBytes = statSync(task.info.logPath).size;
      } catch {
        totalBytes = 0;
      }
      const budget = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.min(Math.floor(maxBytes), BG_OUTPUT_MAX_BYTES) : BG_OUTPUT_MAX_BYTES;
      let startByte = Math.max(0, totalBytes - budget);
      let text = '';
      if (startByte < totalBytes) {
        const fd = openSync(task.info.logPath, 'r');
        try {
          const buffer = Buffer.alloc(totalBytes - startByte);
          const read = readSync(fd, buffer, 0, buffer.length, startByte);
          // A tail may begin mid-character: skip a leading partial UTF-8 sequence.
          let skip = 0;
          while (skip < read && skip < 3) {
            const byte = buffer[skip];
            if (byte < 0x80 || byte >= 0xc0) break;
            skip += 1;
          }
          startByte += skip;
          text = buffer.subarray(skip, read).toString('utf8');
        } finally {
          closeSync(fd);
        }
      }
      return {
        text, startByte, endByte: startByte + Buffer.byteLength(text), totalBytes, logPath: task.info.logPath,
        truncated: startByte > 0, tail: true,
      };
    },

    stop(ctx, taskId) {
      const task = find(sessionIdOf(ctx), taskId);
      target.ctx = ctx;
      if (TERMINAL.has(task.info.status) || !task.supervisor) return { ...task.info };
      finish(task, { status: 'stopped', reason: 'stopped' }, true);
      void task.supervisor.stop().catch(() => undefined);
      return { ...task.info };
    },

    sessionStart(ctx) {
      target.ctx = ctx;
      target.disposed = false;
      let sessionId: string;
      try {
        sessionId = sessionIdOf(ctx);
      } catch {
        return;
      }
      let ids: string[];
      try {
        ids = readdirSync(pathUnder(tasksDir, sessionId));
      } catch {
        return;
      }
      for (const id of ids) {
        if (tasks.has(id)) continue;
        const record = readRecord(sessionId, id);
        if (!record || record.status !== 'running') continue;
        // A wrapper still alive belongs to another live Pi process on this session: leave it to that process.
        if (sameProcess(record.wrapperPid, record.wrapperStart)) continue;
        const task: InternalTask = { info: record, supervisor: null };
        tasks.set(id, task);
        finish(task, { status: 'interrupted' }, false);
      }
    },

    async sessionShutdown() {
      target.disposed = true;
      const stops: Promise<void>[] = [];
      for (const task of tasks.values()) {
        if (task.info.status !== 'running' || !task.supervisor) continue;
        finish(task, { status: 'stopped', reason: 'stopped' }, false);
        stops.push(task.supervisor.stop().catch(() => undefined));
      }
      await Promise.all(stops);
    },

    touch(ctx) {
      target.ctx = ctx;
    },

    async settled() {
      while (wakes.size) await Promise.all([...wakes]);
    },
  };
}
