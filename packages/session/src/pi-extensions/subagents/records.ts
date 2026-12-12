import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isPathSegment, pathUnder, sameProcess } from '../common.ts';
import type { SubagentRecord } from './runtime.ts';

/**
 * Reading what an ended subagent left on disk, for `Agent{resume}` (./resume.ts) and `get_subagent_result`
 * (./result.ts): its `agent.json` record and its session file (PROTOCOL.md §3, §9). Every run, foreground or
 * background, writes `agent.json` from dev.26 on; a v1 foreground run has a session file and no record.
 */

/** Why an agent id cannot be used from this session; the message is for the model. */
export class AgentLookupError extends Error {
  readonly code: 'unknown' | 'foreign' | 'running' | 'unrecorded' | 'invalid';
  constructor(code: AgentLookupError['code'], message: string) {
    super(message);
    this.name = 'AgentLookupError';
    this.code = code;
  }
}

/** The record of agent `agentId` of session `sessionId`, if it has a readable one. */
export function readAgentRecord(agentsDir: string, sessionId: string, agentId: string): SubagentRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(join(pathUnder(agentsDir, sessionId, agentId), 'agent.json'), 'utf8')) as SubagentRecord;
    return value?.agentId === agentId && value.sessionId === sessionId && typeof value.status === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A `running` record whose guard is gone (its Pi exited) reads as `interrupted`, as session_start writes it. */
export function effectiveStatus(value: SubagentRecord): SubagentRecord['status'] {
  return value.status === 'running' && !sameProcess(value.childPid, value.childStart) ? 'interrupted' : value.status;
}

/**
 * The record of an agent this session started, or an AgentLookupError: `invalid` id, `foreign` (another session's),
 * `unknown`, `unrecorded` (a directory without a record: a v1 foreground run).
 */
export function lookupAgent(agentsDir: string, sessionId: string, agentId: unknown, tool: string): SubagentRecord {
  if (!isPathSegment(agentId)) throw new AgentLookupError('invalid', `${tool}: ${JSON.stringify(agentId)} is not an agent id.`);
  const value = readAgentRecord(agentsDir, sessionId, agentId);
  if (value) return value;
  let own = false;
  try { own = existsSync(pathUnder(agentsDir, sessionId, agentId)); } catch { own = false; }
  if (own) {
    throw new AgentLookupError('unrecorded', `${tool}: agent ${agentId} has no record (it ran before this version kept one for every agent) and cannot be used here.`);
  }
  if (ownedElsewhere(agentsDir, sessionId, agentId)) {
    throw new AgentLookupError('foreign', `${tool}: agent ${agentId} belongs to another session; only the session that started an agent can use it.`);
  }
  throw new AgentLookupError('unknown', `${tool}: no agent ${agentId} was started in this session.`);
}

function ownedElsewhere(agentsDir: string, sessionId: string, agentId: string): boolean {
  let sessions: string[];
  try { sessions = readdirSync(agentsDir); } catch { return false; }
  return sessions.some(other => other !== sessionId && isPathSegment(other) && existsSync(join(agentsDir, other, agentId, 'agent.json')));
}

/** What a session file says, in short: for a result read back from disk. */
export interface TranscriptSummary {
  /** Messages by role (user prompts and steers, assistant replies, tool results). */
  user: number;
  assistant: number;
  toolCalls: number;
  /** The last tool names called, oldest first (at most 8). */
  recentTools: string[];
  /** The text of the last assistant reply that had any. */
  lastText: string;
  /** Set when the file was larger than read: the counts cover its end only. */
  partial: boolean;
  bytes: number;
}

/** Session files are read up to this; past it, only their last bytes (the counts then cover the end). */
export const TRANSCRIPT_READ_MAX_BYTES = 8 * 1024 * 1024;

function readTail(path: string, maxBytes: number): { text: string; bytes: number; partial: boolean } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const count = readSync(fd, buffer, offset, length - offset, size - length + offset);
      if (!count) break;
      offset += count;
    }
    let text = buffer.subarray(0, offset).toString('utf8');
    // A cut file starts mid-line: drop that line.
    if (size > length) text = text.slice(text.indexOf('\n') + 1);
    return { text, bytes: size, partial: size > length };
  } finally {
    closeSync(fd);
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text').map(part => String(part.text ?? '')).join('\n').trim();
}

/** Counts a Pi session file (version 3, one JSON record per line) leniently: unreadable lines are skipped. */
export function summarizeTranscript(path: string, maxBytes = TRANSCRIPT_READ_MAX_BYTES): TranscriptSummary | undefined {
  let file: { text: string; bytes: number; partial: boolean };
  try { file = readTail(path, maxBytes); } catch { return undefined; }
  const summary: TranscriptSummary = { user: 0, assistant: 0, toolCalls: 0, recentTools: [], lastText: '', partial: file.partial, bytes: file.bytes };
  for (const line of file.text.split('\n')) {
    if (!line.trim()) continue;
    let entry: { type?: unknown; message?: { role?: unknown; content?: unknown } };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'message' || !entry.message) continue;
    const { role, content } = entry.message;
    if (role === 'user') summary.user += 1;
    else if (role === 'assistant') {
      summary.assistant += 1;
      const text = textOf(content);
      if (text) summary.lastText = text;
      for (const part of Array.isArray(content) ? content : []) {
        if (part?.type !== 'toolCall' || typeof part.name !== 'string') continue;
        summary.toolCalls += 1;
        summary.recentTools.push(part.name.slice(0, 64));
        if (summary.recentTools.length > 8) summary.recentTools.shift();
      }
    }
  }
  return summary;
}
