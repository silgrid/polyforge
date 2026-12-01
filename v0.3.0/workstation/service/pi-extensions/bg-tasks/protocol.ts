/**
 * Vocabulary of the background-task extension: limits, the record and entry
 * shapes, the notification text, UTF-8 helpers.
 *
 * Ported from pi-web `lib/bg-protocol.ts` (MIT, see ../SOURCE.md): the pi-web
 * client snapshot and restart-refusal code are gone, the record gained the
 * wrapper's identity (`wrapperPid`, `wrapperStart`) the host needs to stop a
 * task, and the message and entry types moved to the `polyforge.` namespace.
 */

/** The per-task log cap (64 MiB). */
export const BG_LOG_MAX_BYTES = 64 * 1024 * 1024;

/** How many tasks one session may run at once. */
export const BG_MAX_CONCURRENT_PER_SESSION = 4;

/** `bg_output`'s whole answer, text and prompt lines together, stays under this many UTF-8 bytes. */
export const BG_OUTPUT_MAX_BYTES = 8192;

/** The custom message that wakes the model when a task ends. */
export const BG_TASK_NOTIFICATION_TYPE = 'polyforge.bg-task-notification';

/** The custom entry written on every status change; the host reads it from `entry_appended`. */
export const BG_TASK_ENTRY_TYPE = 'polyforge.bg-task';

export const BG_TOOL_NAMES = ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] as const;

export type BgTaskStatus = 'running' | 'succeeded' | 'failed' | 'stopped' | 'interrupted';

/** A task record as `task.json` and the tools carry it. */
export interface BgTaskInfo {
  id: string;
  sessionId: string;
  /** The bg_run call that started the task (the host maps it to its transcript card). */
  toolCallId: string;
  command: string;
  cwd: string;
  status: BgTaskStatus;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  /** `log-limit` when the byte cap stopped the task, `stopped` when a stop did. */
  reason: 'log-limit' | 'stopped' | null;
  bytesWritten: number | null;
  logPath: string;
  /** The wrapper process: its pid is also the task's process group id. */
  wrapperPid: number;
  /** The wrapper's start time (`/proc/<pid>/stat` field 22); null where /proc is unavailable. */
  wrapperStart: number | null;
  /** Whether the completion notification was already sent (once per task). */
  notified: boolean;
}

/** The `polyforge.bg-task` entry: the record without the internal once-flag. */
export type BgTaskEntry = Omit<BgTaskInfo, 'notified'>;

export function bgTaskEntry(info: BgTaskInfo): BgTaskEntry {
  const { notified: _notified, ...entry } = info;
  return entry;
}

/** A `bg_output` read: the excerpt, its byte range in the full log, and the log's size. */
export interface BgTaskOutput {
  text: string;
  startByte: number;
  endByte: number;
  totalBytes: number;
  logPath: string;
  truncated: boolean;
  tail: true;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Drops up to `bytes` leading UTF-8 bytes of `text` without splitting a
 * character, keeping the tail; returns how many bytes actually went.
 */
export function utf8SkipLeading(text: string, bytes: number): { text: string; skipped: number } {
  if (!Number.isFinite(bytes) || bytes <= 0 || text.length === 0) return { text, skipped: 0 };
  const encoded = utf8Encoder.encode(text);
  if (encoded.length <= bytes) return { text: '', skipped: encoded.length };
  let skip = bytes;
  // A skip landing mid-character moves up to the character's start.
  while (skip > 0 && (encoded[skip] & 0xc0) === 0x80) skip -= 1;
  const kept = utf8Decoder.decode(encoded.subarray(skip));
  // A cut mid-character decodes to one leading replacement character: drop it.
  const clean = kept.startsWith('\uFFFD') ? kept.slice(1) : kept;
  return { text: clean, skipped: skip + (kept.length - clean.length) };
}

/** The completion notification: outcome, exit code or signal, duration, log path. */
export function bgTaskNotificationText(info: BgTaskInfo): string {
  const id = info.id.slice(0, 8);
  const head = info.status === 'stopped'
    ? `Background task \`${id}\` was stopped`
    : info.status === 'failed'
      ? info.reason === 'log-limit'
        ? `Background task \`${id}\` failed: its log reached the ${BG_LOG_MAX_BYTES / (1024 * 1024)} MiB cap and the task was stopped`
        : `Background task \`${id}\` failed`
      : info.status === 'interrupted'
        ? `Background task \`${id}\` was interrupted by a restart`
        : `Background task \`${id}\` succeeded`;
  const outcome = info.exitCode !== null
    ? `exit code ${info.exitCode}`
    : info.signal !== null
      ? `signal ${info.signal}`
      : '';
  const duration = info.endedAt !== null
    ? `duration ${((info.endedAt - info.startedAt) / 1000).toFixed(1)}s`
    : '';
  const details = [`command: ${info.command}`, outcome, duration, `log: ${info.logPath}`].filter(Boolean).join(' · ');
  return `${head}\n${details}`;
}
