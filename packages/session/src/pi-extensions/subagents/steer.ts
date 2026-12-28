import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { utf8Truncate } from '../common.ts';

export const STEER_TOOL_NAME = 'steer_subagent';
export const STEER_ENTRY_TYPE = 'polyforge.subagent-steer';
export const STEER_MAX_BYTES = 8 * 1024;
export const STEER_NOTE_BYTES = 1024;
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

export interface SteerNote {
  by: 'model' | 'user';
  text: string;
  at: number;
  disposition: 'queued';
}

export function steerText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new SteerError('invalid', 'steer_subagent: message must be a non-empty string.');
  if (Buffer.byteLength(text) > STEER_MAX_BYTES) throw new SteerError('invalid', `steer_subagent: message exceeds ${STEER_MAX_BYTES / 1024} KiB.`);
  return text;
}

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
  close(): void;
}

const isRequest = (name: string) => /^[0-9a-f-]{36}\.req\.json$/.test(name);

function writeAnswer(dir: string, id: string, answer: InboxAnswer): void {
  const tmp = join(dir, `${id}.ack.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(answer), { mode: 0o600 });
    renameSync(tmp, join(dir, `${id}.ack.json`));
  } catch {
    try { unlinkSync(tmp); } catch {}
  }
}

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
      return;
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

  scan({ error: 'ended', message: 'The subagent run this steer was meant for has ended.' });
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dir, () => { if (!closed) scan(); });
    watcher.on('error', () => {});
    watcher.unref();
  } catch {
    watcher = undefined;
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
