import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { utf8Truncate } from '../common.ts';

/**
 * Steering a running subagent: the model's `steer_subagent` tool and the host's inbox (a steer typed in the page)
 * share one path, `Subagents.steer`. Steers are Pi's queue (./rpc-child.ts): delivered once the subagent's current
 * step ends, never interrupting it.
 *
 * The inbox is `<agentDir>/inbox/` (PROTOCOL.md §3, §7): the host writes `<uuid>.req.json` = `{"message"}` (a
 * `.tmp` file renamed into place) and waits for `<uuid>.ack.json` = `{"disposition":"queued"}` or
 * `{"error","message"}`, which it removes once read. The extension watches the directory (fs.watch, and a scan every
 * second in case an event is missed), takes each request (removes it), steers and writes the answer. When the run
 * ends every request still there is answered `ended`; the directory stays (the host removes it with the session).
 */

export const STEER_TOOL_NAME = 'steer_subagent';
export const STEER_ENTRY_TYPE = 'polyforge.subagent-steer';
/** The longest steer, in UTF-8 bytes (the host route takes the same). */
export const STEER_MAX_BYTES = 8 * 1024;
/** The text a steer entry and a notification keep of each steer. */
export const STEER_NOTE_BYTES = 1024;
/** The page steers a completion notification or a foreground result lists (the latest ones). */
export const STEER_NOTES_SHOWN = 3;
const INBOX_SCAN_MS = 1_000;
const REQUEST_LIMIT_BYTES = 64 * 1024;

export type SteerErrorCode = 'unknown' | 'ended' | 'not-steerable' | 'invalid';

export class SteerError extends Error {
  readonly code: SteerErrorCode;
  constructor(code: SteerErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** One steer a run received, as its entry and its notification keep it. */
export interface SteerNote {
  by: 'model' | 'user';
  text: string;
  at: number;
  disposition: 'queued';
}

/** The steer text, trimmed and checked, or a SteerError. */
export function steerText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new SteerError('invalid', 'steer_subagent: message must be a non-empty string.');
  if (Buffer.byteLength(text) > STEER_MAX_BYTES) throw new SteerError('invalid', `steer_subagent: message exceeds ${STEER_MAX_BYTES / 1024} KiB.`);
  return text;
}

/** The lines a completion notification or a foreground result adds for the steers typed in the page. */
export function steerLines(notes: readonly SteerNote[]): string[] {
  const user = notes.filter(note => note.by === 'user');
  if (!user.length) return [];
  const shown = user.slice(-STEER_NOTES_SHOWN);
  const lines = ['', `The user steered this agent ${user.length === 1 ? 'once' : `${user.length} times`} while it ran (it followed these instructions too):`];
  if (user.length > shown.length) lines.push(`(${user.length - shown.length} earlier steer${user.length - shown.length === 1 ? '' : 's'} not shown)`);
  for (const note of shown) lines.push(`- ${utf8Truncate(note.text, STEER_NOTE_BYTES).replace(/\s*\n\s*/g, ' ')}`);
  return lines;
}

export type InboxAnswer = { disposition: 'queued' } | { error: SteerErrorCode; message: string };

export interface Inbox {
  readonly dir: string;
  /** Stops watching and answers every request left `ended`. */
  close(): void;
}

const isRequest = (name: string) => /^[0-9a-f-]{36}\.req\.json$/.test(name);

function writeAnswer(dir: string, id: string, answer: InboxAnswer): void {
  const tmp = join(dir, `${id}.ack.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(answer), { mode: 0o600 });
    renameSync(tmp, join(dir, `${id}.ack.json`));
  } catch {
    try { unlinkSync(tmp); } catch { /* not written */ }
  }
}

/**
 * Watches `<agentDir>/inbox/` for the host's steer requests and answers each with what `steer` resolves to. Requests
 * left from an earlier run of the same agent (a resume) are stale: they are answered `ended` at once.
 */
export function openInbox(agentDir: string, steer: (message: unknown) => Promise<InboxAnswer>, scanMs = INBOX_SCAN_MS): Inbox {
  const dir = join(agentDir, 'inbox');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const taken = new Set<string>();
  let closed = false;

  const take = (name: string): { id: string; message: unknown } | undefined => {
    const id = name.slice(0, -'.req.json'.length);
    if (taken.has(id)) return;
    taken.add(id);
    const path = join(dir, name);
    let message: unknown;
    try {
      const text = readFileSync(path, { encoding: 'utf8', flag: 'r' });
      message = text.length <= REQUEST_LIMIT_BYTES ? (JSON.parse(text) as { message?: unknown })?.message : undefined;
    } catch {
      message = undefined;
    }
    try {
      unlinkSync(path);
    } catch {
      return; // Withdrawn by the host (it gave up waiting): not delivered, nobody to answer.
    }
    return { id, message };
  };

  const scan = (answerAll?: InboxAnswer) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!isRequest(name)) continue;
      const request = take(name);
      if (!request) continue;
      if (answerAll) {
        writeAnswer(dir, request.id, answerAll);
        continue;
      }
      void steer(request.message).then(answer => writeAnswer(dir, request.id, answer));
    }
  };

  // Requests already there belong to no live run.
  scan({ error: 'ended', message: 'The subagent run this steer was meant for has ended.' });
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dir, () => { if (!closed) scan(); });
    watcher.on('error', () => {});
    watcher.unref();
  } catch {
    watcher = undefined; // The scan below still finds every request.
  }
  const timer = setInterval(() => { if (!closed) scan(); }, scanMs);
  timer.unref();

  return {
    dir,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      watcher?.close();
      scan({ error: 'ended', message: 'The subagent has finished.' });
    },
  };
}
