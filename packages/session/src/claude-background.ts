import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { backgroundId } from '../../contract/src/index.ts';
import { claudeTranscript } from './adapters/claude-fork.ts';
import { HttpError, record } from '../../../apps/workstation/service/http.ts';
import type { Data } from '../../../apps/workstation/service/http.ts';
import { piTranscriptRows } from './pi-background.ts';
import { projectMessage } from './store.ts';
import { toolArgs } from './tool-projection.ts';

// A Claude sub-agent's own session, read from the sidecar Claude writes beside the session's transcript:
// `<config>/projects/<project>/<session>/subagents/agent-<agentId>.jsonl` and its `.meta.json` (the agent's type). The
// agent id is Claude's task id (task_started / background_tasks_changed), which the adapter reports as the background
// task's id and the card's `agent.agentId`. Read only; the path is rebuilt from the session and the id and must resolve
// to itself, so nothing outside the session's `subagents/` directory is read.

const transcriptLimit = 16 * 1024 * 1024;
const metaLimit = 64 * 1024;

const notFound = () => new HttpError(404, '找不到这个子 Agent 的记录。');

async function openFile(path: string) {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  const info = await handle.stat();
  if (info.isFile()) return { handle, size: info.size };
  await handle.close();
}

/** The session's `subagents/` directory, when it is a directory reached with no link on the way. */
async function sidecarDir(sessionId: string, config: string): Promise<string> {
  const transcript = await claudeTranscript(sessionId, config).catch(() => undefined);
  if (!transcript) throw notFound();
  const dir = join(dirname(transcript.path), sessionId, 'subagents');
  try {
    if (await realpath(dir) === join(await realpath(dirname(transcript.path)), sessionId, 'subagents')) return dir;
  } catch { /* missing */ }
  throw notFound();
}

const text = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(record).flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n')
    : '';

/**
 * The latest `tail` rows of Claude sub-agent `agentId`'s own session in the history's projection — its prompt, its words
 * and its tool calls (ended with their result) — with its type from the sidecar's meta file: the shape of the Pi route
 * (pi-background.ts piBackgroundTranscript). A sidecar not written yet reads as an empty session.
 */
export async function claudeBackgroundTranscript(sessionId: string, agentId: string, tail = piTranscriptRows,
  config = join(homedir(), '.claude')) {
  if (!backgroundId(agentId)) throw notFound();
  const dir = await sidecarDir(sessionId, config);
  const meta = await openFile(join(dir, `agent-${agentId}.meta.json`));
  let subagentType: string | undefined;
  if (meta) {
    try {
      if (meta.size <= metaLimit) {
        const value = record(JSON.parse((await meta.handle.readFile()).toString('utf8')));
        if (typeof value?.agentType === 'string') subagentType = value.agentType;
      }
    } catch { /* unreadable: no type */ } finally { await meta.handle.close(); }
  }
  const typed = subagentType ? { subagentType } : {};
  const file = await openFile(join(dir, `agent-${agentId}.jsonl`));
  if (!file) return { agentId, ...typed, context: { messages: [], hasMore: false } };
  let content: string;
  const clipped = file.size > transcriptLimit;
  try {
    const bytes = Buffer.alloc(Math.min(file.size, transcriptLimit));
    const { bytesRead } = await file.handle.read(bytes, 0, bytes.length, file.size - bytes.length);
    content = bytes.subarray(0, bytesRead).toString('utf8');
  } finally { await file.handle.close(); }
  const lines = content.split('\n');
  // A clipped read starts inside a line.
  if (clipped) lines.shift();
  const rows: Data[] = [];
  const calls = new Map<string, Data>();
  for (const line of lines) {
    let entry: Data | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    const message = (entry?.type === 'user' || entry?.type === 'assistant') ? record(entry.message) : undefined;
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const blocks = Array.isArray(message.content) ? message.content.map(record) : [];
    for (const block of blocks) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const call = calls.get(block.tool_use_id);
      if (call) Object.assign(call, { ended: true, isError: block.is_error === true });
    }
    const words = text(message.content).trim();
    const projected = words ? projectMessage({ role: message.role, content: words }) : undefined;
    const timestamp = typeof entry!.timestamp === 'string' ? Date.parse(entry!.timestamp) : NaN;
    if (projected) rows.push({ ...projected, ...(Number.isSafeInteger(timestamp) ? { timestamp } : {}) });
    if (message.role !== 'assistant') continue;
    for (const block of blocks) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue;
      const args = toolArgs(block.input);
      const call: Data = { type: 'tool', toolName: block.name.slice(0, 128), ...(args ? { args } : {}) };
      calls.set(block.id, call);
      rows.push(call);
    }
  }
  const count = Math.max(1, Math.min(tail, piTranscriptRows));
  return { agentId, ...typed, context: { messages: rows.slice(-count), hasMore: clipped || rows.length > count } };
}
