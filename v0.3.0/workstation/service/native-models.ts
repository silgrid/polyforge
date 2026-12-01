import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { record } from './http.ts';
import { modelLabel } from './store.ts';
import type { Harness, MessageProjection } from './store.ts';

/**
 * The model of each reply in a session's native transcript, for history rows recorded before the projection kept it:
 * Pi's session JSONL (in the session's runtime directory) gives each assistant message `model` and `provider`, Claude's
 * `~/.claude/projects/<project>/<id>.jsonl` gives each assistant frame `message.model`. Read only; a transcript that
 * cannot be read gives nothing, and such a row shows its harness alone.
 */
export type NativeReply = { text: string; model: string; provider?: string };
/** `runtimeDir` is read only for a Pi session. */
type Source = { id: string; harness: Harness; runtimeDir: () => string; claudeConfig: string };

const maxTranscriptBytes = 64 * 1024 * 1024;
const cache = new Map<string, { stamp: string; replies: NativeReply[] }>();

async function readFileOnce(path: string): Promise<{ stamp: string; text: string } | undefined> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxTranscriptBytes) return;
    const stamp = `${path}:${info.size}:${info.mtimeMs}`;
    const cached = cache.get(path);
    if (cached?.stamp === stamp) return { stamp, text: '' };
    return { stamp, text: await file.readFile('utf8') };
  } finally { await file.close(); }
}

const textOf = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content)
  ? content.flatMap(block => record(block)?.type === 'text' && typeof record(block)!.text === 'string' ? [record(block)!.text as string] : []).join('\n')
  : '';

function parse(text: string, harness: Harness): NativeReply[] {
  const replies: NativeReply[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let frame;
    try { frame = record(JSON.parse(line)); } catch { continue; }
    // Pi: { type: 'message', message: { role, content, model, provider } }; Claude: { type: 'assistant', message: { model, content } }.
    const message = record(harness === 'pi' ? frame?.type === 'message' && frame.message : frame?.type === 'assistant' && frame.message);
    if (!message || (harness === 'pi' && message.role !== 'assistant') || !modelLabel(message.model)) continue;
    const reply = textOf(message.content).trim();
    if (!reply) continue;
    replies.push({ text: reply, model: message.model, ...(modelLabel(message.provider) ? { provider: message.provider } : {}) });
  }
  return replies;
}

async function transcriptPath({ id, harness, runtimeDir, claudeConfig }: Source): Promise<string | undefined> {
  try {
    if (harness === 'pi') {
      const dir = runtimeDir();
      const files = (await readdir(dir, { withFileTypes: true })).filter(file => file.isFile() && file.name.endsWith('.jsonl'));
      return files.length === 1 ? join(dir, files[0].name) : undefined;
    }
    const projects = join(claudeConfig, 'projects');
    for (const dir of await readdir(projects, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const candidate = join(projects, dir.name, `${id}.jsonl`);
      const found = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).then(file => file.close().then(() => true), () => false);
      if (found) return candidate;
    }
  } catch { /* No transcript to read. */ }
}

export async function nativeReplies(source: Source): Promise<NativeReply[]> {
  const path = await transcriptPath(source);
  if (!path) return [];
  const read = await readFileOnce(path);
  if (!read) return [];
  const cached = cache.get(path);
  if (cached?.stamp === read.stamp) return cached.replies;
  const replies = parse(read.text, source.harness);
  cache.set(path, { stamp: read.stamp, replies });
  return replies;
}

/**
 * Gives each assistant row without a model the model of the native reply it shows, matched in order by text (a row can
 * hold one of several native text blocks, or join them). Rows that match nothing stay as they are.
 */
export function fillModels<T extends object>(rows: T[], replies: readonly NativeReply[]): T[] {
  let cursor = 0;
  return rows.map(row => {
    const message = row as Partial<MessageProjection>;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return row;
    const text = textOf(message.content).trim();
    if (!text) return row;
    for (let at = cursor; at < replies.length; at++) {
      const reply = replies[at];
      if (reply.text !== text && !text.includes(reply.text) && !reply.text.includes(text)) continue;
      cursor = at + 1;
      if (message.model) return row;
      return { ...row, model: reply.model, ...(reply.provider ? { provider: reply.provider } : {}) };
    }
    return row;
  });
}

/** The history page with models filled in from the native transcript, when some assistant row has none. */
export async function withNativeModels<T extends object>(source: Source, rows: T[]): Promise<T[]> {
  if (!rows.some(row => (row as Partial<MessageProjection>).role === 'assistant' && !(row as Partial<MessageProjection>).model)) return rows;
  return fillModels(rows, await nativeReplies(source).catch(() => []));
}
