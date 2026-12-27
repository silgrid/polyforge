/**
 * polyforge-bg-tasks: background shell tasks for a native Pi session, and its question tool (ask-question.ts).
 *
 * Loaded by the Polyforge host with `pi -e <station>/pi-extensions/bg-tasks/index.ts`
 * (never installed into `~/.pi/agent`). The four `bg_*` tools keep pi-web's names and
 * contract — ported from pi-web `lib/bg-tools.ts` (MIT, see ../SOURCE.md) —
 * as a plain extension factory. The host protocol is in ../PROTOCOL.md.
 */

import { sendHandshake } from '../common.ts';
import type { PiApi, PiContext, ToolResult } from '../common.ts';
import { registerAskQuestion } from './ask-question.ts';
import { createBgTasks } from './runtime.ts';
import type { BgTasks, BgTasksOptions } from './runtime.ts';
import {
  BG_LOG_MAX_BYTES, BG_MAX_CONCURRENT_PER_SESSION, BG_OUTPUT_MAX_BYTES, BG_TOOL_NAMES, utf8SkipLeading,
} from './protocol.ts';
import type { BgTaskInfo, BgTaskOutput } from './protocol.ts';

/** Bytes reserved for bg_output's own prompt lines (header, range, log path). */
const BG_OUTPUT_RESERVE_BYTES = 256;

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatDuration(startedAt: number, endedAt: number | null): string {
  const seconds = Math.max(0, ((endedAt ?? Date.now()) - startedAt) / 1000);
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${Math.round(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h${Math.floor((seconds % 3600) / 60)}m`;
}

export function statusLine(info: BgTaskInfo): string {
  const running = info.status === 'running';
  const duration = running || info.endedAt !== null ? formatDuration(info.startedAt, info.endedAt) : '';
  const outcome = info.status === 'succeeded'
    ? `succeeded${info.exitCode !== null ? ` (exit ${info.exitCode})` : ''}`
    : info.status === 'failed'
      ? info.reason === 'log-limit'
        ? `failed: log reached the ${BG_LOG_MAX_BYTES / (1024 * 1024)} MiB cap`
        : info.exitCode !== null ? `failed: exit ${info.exitCode}` : info.signal !== null ? `failed: ${info.signal}` : 'failed'
      : info.status;
  const size = info.bytesWritten !== null ? ` ${formatBytes(info.bytesWritten)}` : '';
  return `- ${info.id} ${outcome}${duration ? ` ${duration}` : ''}${size} · ${info.command}`;
}

/** bg_output's answer: the excerpt, then the byte range and the full log path, all within the budget. */
export function formatOutput(id: string, output: BgTaskOutput): ToolResult {
  const header = `Output of background task ${id}:\n`;
  let text = output.text;
  let startByte = output.startByte;
  const footerOf = () => `\n--- log: ${output.logPath} (bytes ${startByte}-${startByte + utf8Bytes(text)} of ${output.totalBytes}${startByte > 0 || output.truncated ? ', tail excerpt' : ', full log'})`;
  let footer = footerOf();
  // An over-budget excerpt is cut from its front, never losing the log's latest bytes.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const total = utf8Bytes(header) + utf8Bytes(text) + utf8Bytes(footer);
    if (total <= BG_OUTPUT_MAX_BYTES) break;
    const { text: kept, skipped } = utf8SkipLeading(text, total - BG_OUTPUT_MAX_BYTES);
    text = kept;
    startByte += skipped;
    footer = footerOf();
  }
  return { content: [{ type: 'text', text: `${header}${text}${footer}` }] };
}

const text = (value: string): ToolResult['content'] => [{ type: 'text', text: value }];
const taskIdParam = { type: 'string', minLength: 1, maxLength: 128, description: 'The task\'s id (as bg_run returned).' };

/** Registers the tools and the lifecycle on `pi`; the options are for tests. */
export function registerBgTasks(pi: PiApi, options: Omit<BgTasksOptions, 'pi'> = {}): BgTasks {
  const tasks = createBgTasks({ ...options, pi });

  pi.registerTool({
    name: 'bg_run',
    label: 'Run in background',
    description: `Run a shell command in the background of this session and return at once with a task id. The command runs as /bin/sh -c in the session's cwd, in its own process group, its output written to a log file (capped at ${BG_LOG_MAX_BYTES / (1024 * 1024)} MiB; past the cap the task is stopped and fails). At most ${BG_MAX_CONCURRENT_PER_SESSION} tasks may run at once per session. When the command ends, this session receives one notification with the exit code or signal, the duration and the log path. Read output with bg_output, check state with bg_status, stop a task with bg_stop.`,
    promptSnippet: 'Run long shell commands in the background',
    promptGuidelines: [
      'Use bg_run for commands whose output nobody waits on (builds, watches, long tests).',
      'A bg_run task ends on its own; the session is notified once it does.',
    ],
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', minLength: 1, description: 'The shell command line, run as /bin/sh -c in the session cwd.' } },
      required: ['command'],
      additionalProperties: false,
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const command = typeof params.command === 'string' ? params.command.trim() : '';
      if (!command) throw new Error('bg_run: command must be a non-empty string');
      const info = await tasks.run(ctx, command, toolCallId);
      return {
        content: text(`Started background task ${info.id}.\nLog: ${info.logPath}\nThe session will be notified once it ends; bg_status/bg_output/bg_stop take this task id.`),
        details: { task: info },
      };
    },
  });

  pi.registerTool({
    name: 'bg_status',
    label: 'Background task status',
    description: 'List this session\'s background tasks (id, state, duration, output size, command), or report one task when task_id names it.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: { task_id: { ...taskIdParam, description: 'One task\'s id (as bg_run returned). Omit to list every task of this session.' } },
      additionalProperties: false,
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const taskId = typeof params.task_id === 'string' && params.task_id.trim() ? params.task_id.trim() : undefined;
      const list = tasks.status(ctx, taskId);
      if (list.length === 0) {
        return { content: text(taskId ? `No background task ${taskId} in this session.` : 'This session runs no background tasks.') };
      }
      return { content: text(`${list.length} background task(s):\n${list.map(statusLine).join('\n')}`), details: { tasks: list } };
    },
  });

  pi.registerTool({
    name: 'bg_output',
    label: 'Read background output',
    description: `Read the tail of one background task's log. The whole answer (excerpt, byte range and log path) stays within ${BG_OUTPUT_MAX_BYTES} bytes; the range names where the excerpt sits in the full log, whose path the answer also carries.`,
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        task_id: taskIdParam,
        max_bytes: {
          type: 'integer', minimum: 1, maximum: BG_OUTPUT_MAX_BYTES,
          description: `The excerpt's own byte cap, at most ${BG_OUTPUT_MAX_BYTES}. Default: the whole budget.`,
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const taskId = typeof params.task_id === 'string' ? params.task_id.trim() : '';
      if (!taskId) throw new Error('bg_output: task_id must be a non-empty string');
      const requested = params.max_bytes;
      const cap = BG_OUTPUT_MAX_BYTES - BG_OUTPUT_RESERVE_BYTES;
      const maxBytes = typeof requested === 'number' && Number.isInteger(requested) && requested > 0 ? Math.min(requested, cap) : cap;
      return formatOutput(taskId, tasks.readOutput(ctx, taskId, maxBytes));
    },
  });

  pi.registerTool({
    name: 'bg_stop',
    label: 'Stop background task',
    description: 'Stop one background task: its whole process group is terminated. Calling it again, or naming a task that already ended, is fine — the task keeps its terminal state.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: { task_id: taskIdParam },
      required: ['task_id'],
      additionalProperties: false,
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const taskId = typeof params.task_id === 'string' ? params.task_id.trim() : '';
      if (!taskId) throw new Error('bg_stop: task_id must be a non-empty string');
      const [current] = tasks.status(ctx, taskId);
      if (current && current.status !== 'running') {
        return { content: text(`Background task ${taskId} already ${current.status}; nothing to stop.`) };
      }
      const stopped = tasks.stop(ctx, taskId);
      return { content: text(`Stopped background task ${stopped.id}.`), details: { task: stopped } };
    },
  });

  pi.on('session_start', (_event, ctx: PiContext) => {
    tasks.sessionStart(ctx);
    sendHandshake(ctx, 'bg-tasks', BG_TOOL_NAMES);
  });
  pi.on('session_shutdown', () => tasks.sessionShutdown());
  return tasks;
}

export default function polyforgeBgTasks(pi: PiApi): void {
  registerBgTasks(pi);
  registerAskQuestion(pi);
}
