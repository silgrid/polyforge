/** Adapted from an MIT source (../SOURCE.md). */

export const BG_LOG_MAX_BYTES = 64 * 1024 * 1024;

export const BG_MAX_CONCURRENT_PER_SESSION = 4;

/** For bg_output's whole answer, prompt lines included. */
export const BG_OUTPUT_MAX_BYTES = 8192;

export const BG_TASK_NOTIFICATION_TYPE = 'polyforge.bg-task-notification';

/** Written on every status change; the host reads it from `entry_appended`. */
export const BG_TASK_ENTRY_TYPE = 'polyforge.bg-task';

export const BG_TOOL_NAMES = ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] as const;

export type BgTaskStatus = 'running' | 'succeeded' | 'failed' | 'stopped' | 'interrupted';

export interface BgTaskInfo {
  id: string;
  sessionId: string;
  /** The host maps the task to its transcript card by it. */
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
  /** Also the task's process group id. */
  wrapperPid: number;
  /** Null when it cannot be read. */
  wrapperStart: number | null;
  /** The completion notification is sent once per task. */
  notified: boolean;
}

export type BgTaskEntry = Omit<BgTaskInfo, 'notified'>;

export function bgTaskEntry(info: BgTaskInfo): BgTaskEntry {
  const { notified: _notified, ...entry } = info;
  return entry;
}

/** The byte range is in the full log. */
export interface BgTaskOutput {
  text: string;
  startByte: number;
  endByte: number;
  totalBytes: number;
  logPath: string;
  truncated: boolean;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/** Drops up to `bytes` leading UTF-8 bytes without splitting a character; `skipped` is how many went. */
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

export function bgTaskNotificationText(info: BgTaskInfo): string {
  const id = info.id;
  const head = info.status === 'stopped'
    ? `Background task \`${id}\` was stopped`
    : info.status === 'failed'
      ? info.reason === 'log-limit'
        ? `Background task \`${id}\` failed: its log reached the ${BG_LOG_MAX_BYTES / (1024 * 1024)} MiB cap and the task was stopped`
        : `Background task \`${id}\` failed`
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
