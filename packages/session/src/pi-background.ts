import { constants } from 'node:fs';
import { open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { object as record } from '@polyforge/contract';
import type { HarnessPicks } from '@polyforge/contract';
import { errorText, failure } from '@polyforge/kernel';
import { refused } from './errors.ts';
import type { Data } from './errors.ts';
import { isPathSegment, polyforgeDataRoot, procStartTime, sameProcess, wholeCharacters } from './pi-extensions/common.ts';
import { killGroup } from './runtime/proc/cleanup.ts';
import { modelLabel, projectMessage } from './store.ts';
import { toolArgs } from './tool-projection.ts';

export const piOutputLimit = 8 * 1024;
const recordLimit = 64 * 1024;
const transcriptLimit = 16 * 1024 * 1024;
export const piTranscriptRows = 200;

const notFound = () => failure(404, '找不到这个后台任务。');

async function workDir(kind: 'bg-tasks' | 'subagents', sessionId: string, taskId: string): Promise<string> {
  if (!isPathSegment(sessionId) || !isPathSegment(taskId)) throw notFound();
  const dir = join(polyforgeDataRoot(), kind, sessionId, taskId);
  await readdir(dir).catch(() => { throw notFound(); });
  return dir;
}

async function openFile(path: string) {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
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

export { openFile as openRecordFile, readRecord as readPiRecord, workDir as piWorkDir };

export async function piBackgroundOutput(sessionId: string, taskId: string, maxBytes = piOutputLimit, before?: number) {
  const dir = await workDir('bg-tasks', sessionId, taskId);
  const file = await openFile(join(dir, 'log'));
  if (!file) return { text: '', startByte: 0, endByte: 0, totalBytes: 0 };
  try {
    const end = Math.min(before ?? file.size, file.size);
    const start = Math.max(0, end - Math.min(maxBytes, piOutputLimit));
    const bytes = Buffer.alloc(end - start);
    const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, start);
    return { ...wholeCharacters(bytes.subarray(0, bytesRead), start), totalBytes: file.size };
  } finally { await file.handle.close(); }
}

export async function stopPiBackground(sessionId: string, taskId: string, kind: 'bash' | 'agent'): Promise<void> {
  const dir = await workDir(kind === 'bash' ? 'bg-tasks' : 'subagents', sessionId, taskId);
  const data = await readRecord(join(dir, kind === 'bash' ? 'task.json' : 'agent.json'));
  const pid = kind === 'bash' ? data?.wrapperPid : data?.childPid;
  const start = kind === 'bash' ? data?.wrapperStart : data?.childStart;
  if ((kind === 'bash' ? data?.id : data?.agentId) !== taskId || data?.sessionId !== sessionId || data.status !== 'running') {
    throw refused(409, '任务已经结束，无需停止。');
  }
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || typeof start !== 'number' ||
      procStartTime(pid) !== start) throw refused(409, '任务的进程已不在或无法核对，未发送停止信号。');
  try { process.kill(pid, 'SIGTERM'); }
  catch { throw refused(409, '任务的进程已不在，未发送停止信号。'); }
}

export async function stopAllPiBackground(
  sessionId: string,
  home?: string,
  stopGroup: (pgid: number, boundMs: number) => Promise<void> = killGroup,
): Promise<string[]> {
  if (!isPathSegment(sessionId)) return [];
  const root = polyforgeDataRoot(home);
  const failures: string[] = [];
  const kinds = [
    ['bg-tasks', 'task.json', 'wrapperPid', 'wrapperStart'],
    ['subagents', 'agent.json', 'childPid', 'childStart'],
  ] as const;
  for (const [kind, file, pidKey, startKey] of kinds) {
    const dir = join(root, kind, sessionId);
    const ids = await readdir(dir).catch(() => []);
    for (const id of ids) {
      if (!isPathSegment(id)) continue;
      const data = await readRecord(join(dir, id, file));
      if (!data || data.sessionId !== sessionId) continue;
      const pid = data[pidKey];
      const start = data[startKey];
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1) continue;
      if (typeof start !== 'number' || !sameProcess(pid, start)) continue;
      try {
        await stopGroup(pid, 2_000);
      } catch (err) {
        failures.push(`${kind}/${id} (pid ${pid}): ${errorText(err)}`);
      }
    }
  }
  return failures;
}

/** Only once the session's Pi has exited: its session_shutdown may still write. */
export async function removePiBackground(sessionId: string, home?: string): Promise<void> {
  if (!isPathSegment(sessionId)) return;
  const root = polyforgeDataRoot(home);
  await Promise.all((['bg-tasks', 'subagents'] as const).map(kind =>
    rm(join(root, kind, sessionId), { recursive: true, force: true }).catch(() => {})));
}

type TranscriptLine = {
  picks?: HarnessPicks;
  message?: Data;
  timestamp?: unknown;
  calls?: { id: unknown; name: unknown; input: unknown }[];
  ended?: { id: unknown; isError?: boolean }[];
};

export async function transcriptContext(path: string | undefined, tail: number, readLine: (entry: Data) => TranscriptLine | undefined) {
  const file = path === undefined ? undefined : await openFile(path);
  if (!file) return { messages: [], hasMore: false };
  let text: string;
  const clipped = file.size > transcriptLimit;
  try {
    const bytes = Buffer.alloc(Math.min(file.size, transcriptLimit));
    const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, file.size - bytes.length);
    text = bytes.subarray(0, bytesRead).toString('utf8');
  } finally { await file.handle.close(); }
  const lines = text.split('\n');
  if (clipped) lines.shift();
  const picks: HarnessPicks = {};
  const rows: Data[] = [];
  const calls = new Map<unknown, Data>();
  for (const line of lines) {
    let entry: Data | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    const read = entry && readLine(entry);
    if (!read) continue;
    Object.assign(picks, read.picks);
    for (const { id, ...result } of read.ended ?? []) {
      const call = calls.get(id);
      if (call) Object.assign(call, { ended: true, ...result });
    }
    const projected = read.message && projectMessage(read.message);
    if (projected) rows.push({ ...projected, ...(Number.isSafeInteger(read.timestamp) ? { timestamp: read.timestamp } : {}) });
    for (const { id, name, input } of read.calls ?? []) {
      if (typeof id !== 'string' || typeof name !== 'string') continue;
      const args = toolArgs(input);
      const call: Data = { type: 'tool', toolName: name.slice(0, 128), ...(args ? { args } : {}) };
      calls.set(id, call);
      rows.push(call);
    }
  }
  const count = Math.max(1, Math.min(tail, piTranscriptRows));
  const { model, effort } = picks;
  return {
    ...(model && { lastReply: { model, ...(effort && { effort }) } }),
    messages: rows.slice(-count), hasMore: clipped || rows.length > count,
  };
}

function piLine(entry: Data): TranscriptLine | undefined {
  if (entry.type === 'thinking_level_change' && typeof entry.thinkingLevel === 'string') return { picks: { effort: entry.thinkingLevel } };
  const message = entry.type === 'message' ? record(entry.message) : undefined;
  if (message?.role === 'toolResult') {
    return { ended: [{ id: message.toolCallId, ...(typeof message.isError === 'boolean' ? { isError: message.isError } : {}) }] };
  }
  const blocks = message?.role === 'assistant' && Array.isArray(message.content) ? message.content.map(record) : [];
  if (!message) return;
  const { model, provider } = message;
  return { message, timestamp: message.timestamp,
    ...(message.role === 'assistant' && modelLabel(model) && modelLabel(provider) && { picks: { model: { id: model, provider } } }),
    calls: blocks.flatMap(block => block?.type === 'toolCall' ? [{ id: block.id, name: block.name, input: block.arguments }] : []) };
}

export async function piBackgroundTranscript(sessionId: string, agentId: string, tail = piTranscriptRows) {
  const dir = await workDir('subagents', sessionId, agentId);
  const agent = await readRecord(join(dir, 'agent.json'));
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith(`_${agentId}.jsonl`)).map(entry => entry.name);
  return {
    agentId, ...(typeof agent?.subagentType === 'string' ? { subagentType: agent.subagentType } : {}),
    context: await transcriptContext(names.length === 1 ? join(dir, names[0]) : undefined, tail, piLine),
  };
}
