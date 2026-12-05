import { constants } from 'node:fs';
import { open, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { isPathSegment, polyforgeDataRoot, procStartTime } from './pi-extensions/common.ts';
import { projectMessage } from './store.ts';
import { toolArgs } from './tool-projection.ts';

// The details of a Pi session's background work, read from what the Bundle's Pi extensions keep under the station's
// HOME (pi-extensions/PROTOCOL.md §3, §7): a command's log, a background sub-agent's own session, and the record of
// the process to stop. The routes name the work by the session and the extension's id; every path is rebuilt from
// them and must resolve to itself, so nothing outside `~/.pi/agent/polyforge/<kind>/<session>/<id>/` is read.

export const piOutputLimit = 8 * 1024;
const recordLimit = 64 * 1024;
const transcriptLimit = 16 * 1024 * 1024;
export const piTranscriptRows = 200;

const notFound = () => new HttpError(404, '找不到这个后台任务。');
const refused = (message: string) => new HttpError(409, message, { ok: false, outcome: 'refused' });

async function workDir(kind: 'bg-tasks' | 'subagents', sessionId: string, taskId: string): Promise<string> {
  if (!isPathSegment(sessionId) || !isPathSegment(taskId)) throw notFound();
  const root = polyforgeDataRoot();
  try {
    const base = await realpath(root);
    const dir = join(base, kind, sessionId, taskId);
    if (await realpath(join(root, kind, sessionId, taskId)) === dir) return dir;
  } catch { /* missing */ }
  throw notFound();
}

/** A regular file opened without following a link, or undefined when there is none. */
async function openFile(path: string) {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  const info = await handle.stat();
  if (info.isFile()) return { handle, size: info.size };
  await handle.close();
}

async function readRecord(path: string): Promise<Data | undefined> {
  const file = await openFile(path);
  if (!file) return;
  try {
    if (file.size > recordLimit) return;
    return record(JSON.parse((await file.handle.readFile()).toString('utf8')));
  } catch { return; } finally { await file.handle.close(); }
}

// The same checks for the sub-agent steer route (pi-steer.ts).
export { openFile as openRecordFile, readRecord as readPiRecord, workDir as piWorkDir };

/**
 * At most `maxBytes` (≤ 8 KiB) of a background command's log ending at byte `before` (its end by default), cut to
 * whole UTF-8 characters: pi-web's `BgTaskOutput` as `{ text, startByte, endByte, totalBytes }`.
 */
export async function piBackgroundOutput(sessionId: string, taskId: string, maxBytes = piOutputLimit, before?: number) {
  const dir = await workDir('bg-tasks', sessionId, taskId);
  const file = await openFile(join(dir, 'log'));
  if (!file) return { text: '', startByte: 0, endByte: 0, totalBytes: 0 };
  try {
    const end = Math.min(before ?? file.size, file.size);
    const start = Math.max(0, end - Math.min(maxBytes, piOutputLimit));
    const bytes = Buffer.alloc(end - start);
    const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, start);
    let from = 0;
    let to = bytesRead;
    // A window that starts inside a character skips its continuation bytes; one that ends inside drops its start.
    if (start > 0) while (from < Math.min(to, 3) && (bytes[from] & 0xc0) === 0x80) from++;
    for (let back = 1; back <= Math.min(4, to - from); back++) {
      const byte = bytes[to - back];
      if ((byte & 0xc0) === 0x80) continue;
      const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      if (length > back) to -= back;
      break;
    }
    return { text: bytes.subarray(from, to).toString('utf8'), startByte: start + from, endByte: start + to, totalBytes: file.size };
  } finally { await file.handle.close(); }
}

/**
 * Sends SIGTERM to the process behind a running command (its wrapper) or background sub-agent (its guard), once its
 * record names this session and the process still has the recorded start time. The extension then records the stop
 * and wakes the model, as when the model stops the work itself.
 */
export async function stopPiBackground(sessionId: string, taskId: string, kind: 'bash' | 'agent'): Promise<void> {
  const dir = await workDir(kind === 'bash' ? 'bg-tasks' : 'subagents', sessionId, taskId);
  const data = await readRecord(join(dir, kind === 'bash' ? 'task.json' : 'agent.json'));
  const pid = kind === 'bash' ? data?.wrapperPid : data?.childPid;
  const start = kind === 'bash' ? data?.wrapperStart : data?.childStart;
  if ((kind === 'bash' ? data?.id : data?.agentId) !== taskId || data?.sessionId !== sessionId || data.status !== 'running') {
    throw refused('任务已经结束，无需停止。');
  }
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || typeof start !== 'number' ||
      procStartTime(pid) !== start) throw refused('任务的进程已不在或无法核对，未发送停止信号。');
  try { process.kill(pid, 'SIGTERM'); }
  catch { throw refused('任务的进程已不在，未发送停止信号。'); }
}

/**
 * Removes what the extensions keep for a deleted session: its commands' logs and records (`bg-tasks/<session>/`) and
 * its background sub-agents' sessions (`subagents/<session>/`). Call it once the session's Pi has exited, since its
 * session_shutdown may still write. Missing directories are fine; an id that is no path segment names nothing the
 * extensions wrote, so nothing is removed. A directory that does not resolve to itself under the data root (a link
 * on the way) is left alone; links inside are removed, not followed. Rejects only when a removal itself fails.
 */
export async function removePiBackground(sessionId: string): Promise<void> {
  if (!isPathSegment(sessionId)) return;
  let base: string;
  try { base = await realpath(polyforgeDataRoot()); } catch { return; }
  await Promise.all((['bg-tasks', 'subagents'] as const).map(async kind => {
    const dir = join(base, kind, sessionId);
    try { if (await realpath(dir) !== dir) return; } catch { return; }
    await rm(dir, { recursive: true, force: true });
  }));
}

/**
 * The latest `tail` rows of a background sub-agent's own Pi session in the history's projection — prompts, replies
 * and its tool calls (ended with their result) — with its profile from `agent.json`. Read only.
 */
export async function piBackgroundTranscript(sessionId: string, agentId: string, tail = piTranscriptRows) {
  const dir = await workDir('subagents', sessionId, agentId);
  const agent = await readRecord(join(dir, 'agent.json'));
  const subagentType = typeof agent?.subagentType === 'string' ? { subagentType: agent.subagentType } : {};
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith(`_${agentId}.jsonl`)).map(entry => entry.name);
  const file = names.length === 1 ? await openFile(join(dir, names[0])) : undefined;
  // The child writes its session once it has started; until then there is nothing to show.
  if (!file) return { agentId, ...subagentType, context: { messages: [], hasMore: false } };
  let text: string;
  const clipped = file.size > transcriptLimit;
  try {
    const bytes = Buffer.alloc(Math.min(file.size, transcriptLimit));
    const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, file.size - bytes.length);
    text = bytes.subarray(0, bytesRead).toString('utf8');
  } finally { await file.handle.close(); }
  const lines = text.split('\n');
  // A clipped read starts inside a line.
  if (clipped) lines.shift();
  const rows: Data[] = [];
  const calls = new Map<string, Data>();
  for (const line of lines) {
    let entry: Data | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    const message = entry?.type === 'message' ? record(entry.message) : undefined;
    if (!message) continue;
    if (message.role === 'toolResult') {
      const call = typeof message.toolCallId === 'string' ? calls.get(message.toolCallId) : undefined;
      if (call) Object.assign(call, { ended: true, ...(typeof message.isError === 'boolean' ? { isError: message.isError } : {}) });
      continue;
    }
    const projected = projectMessage(message);
    const timestamp = message.timestamp;
    if (projected) rows.push({ ...projected, ...(Number.isSafeInteger(timestamp) ? { timestamp } : {}) });
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content.map(record)) {
      if (block?.type !== 'toolCall' || typeof block.id !== 'string' || typeof block.name !== 'string') continue;
      const args = toolArgs(block.arguments);
      const call: Data = { type: 'tool', toolName: block.name.slice(0, 128), ...(args ? { args } : {}) };
      calls.set(block.id, call);
      rows.push(call);
    }
  }
  const count = Math.max(1, Math.min(tail, piTranscriptRows));
  return { agentId, ...subagentType, context: { messages: rows.slice(-count), hasMore: clipped || rows.length > count } };
}
