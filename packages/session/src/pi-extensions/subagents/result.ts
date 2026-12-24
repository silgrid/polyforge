import { isPathSegment, utf8Truncate } from '../common.ts';
import type { ToolResult } from '../common.ts';
import type { SubagentStatus, SubagentToolCall } from './runtime.ts';
import type { TranscriptSummary } from './records.ts';

/**
 * `get_subagent_result{agent_id}`: the status, result and a transcript summary of an agent this session started
 * (PROTOCOL.md §9).
 *
 * - It answers at once and never waits, which would hold the session's turn: a running agent reports its progress so
 *   far, and its completion notification opens a turn when it ends.
 * - An ended result the model received here is not announced again: the completion notification is dropped.
 */

export const RESULT_TOOL_NAME = 'get_subagent_result';
export const RESULT_DETAILS_KIND = 'polyforge-subagent-result';
/** The excerpt of a running agent's latest reply. */
const PROGRESS_TEXT_MAX_BYTES = 4 * 1024;

export interface ResultParams {
  agentId: string;
}

export function parseResultParams(params: Record<string, unknown>): ResultParams {
  const agentId = params.agent_id;
  if (typeof agentId !== 'string' || !isPathSegment(agentId)) {
    throw new Error(`${RESULT_TOOL_NAME}: agent_id must be the id an Agent call returned`);
  }
  return { agentId };
}

/** What is known of one agent, from this process (`live`) or from its record and session file. */
export interface ResultSnapshot {
  agentId: string;
  subagentType: string;
  description: string;
  background: boolean;
  status: SubagentStatus;
  startedAt: number;
  endedAt?: number | null;
  /** Live runs only: tool calls of the current run. */
  toolCount?: number;
  tools?: SubagentToolCall[];
  /** The final reply (ended) or the latest so far (running). */
  lastText: string;
  error?: string | null;
  sessionFile?: string | null;
  /** Run by this Pi process; false for a record read from disk. */
  live: boolean;
  /** Set when the agent runs in another Pi process on this session. */
  elsewhere?: boolean;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** The tool result: text for the model, small details for the host. */
export function resultOutput(snapshot: ResultSnapshot, input: {
  now: number; maxResultBytes: number; summary?: TranscriptSummary;
}): ToolResult {
  const { agentId, status } = snapshot;
  const running = status === 'running';
  const lines = [`Agent ${agentId} (${snapshot.subagentType}, ${snapshot.background ? 'background' : 'foreground'}) ${status}: ${snapshot.description}`];
  const end = snapshot.endedAt ?? (running ? input.now : undefined);
  lines.push([
    `started ${new Date(snapshot.startedAt).toISOString()}`,
    end !== undefined ? `${running ? 'running for' : 'duration'} ${seconds(end - snapshot.startedAt)}` : '',
    snapshot.toolCount !== undefined ? `${snapshot.toolCount} tool calls in this run` : '',
  ].filter(Boolean).join(' · '));
  if (snapshot.tools?.length) {
    lines.push(`recent tools: ${snapshot.tools.slice(-8).map(tool => `${tool.name} (${tool.status})`).join(', ')}`);
  }
  const summary = input.summary;
  if (snapshot.sessionFile) {
    const counts = summary
      ? ` — ${summary.partial ? 'its last part: ' : ''}${summary.user} user / ${summary.assistant} assistant messages, ${summary.toolCalls} tool calls` +
        (summary.recentTools.length && !snapshot.tools?.length ? `; recent tools: ${summary.recentTools.join(', ')}` : '')
      : '';
    lines.push(`transcript: ${snapshot.sessionFile}${counts}`);
  }
  if (snapshot.elsewhere) lines.push('It runs in another Pi process on this session: only its record is visible here.');
  if (running && snapshot.live && snapshot.background) lines.push('This session is notified with its result when it ends; do not wait or poll for it.');
  if (status === 'interrupted') lines.push('', 'It was interrupted: the Pi process that ran it exited. Agent{resume} continues it.');
  if ((status === 'failed' || status === 'stopped') && snapshot.error) lines.push('', `Error: ${snapshot.error}`);
  const text = snapshot.lastText || (!running ? summary?.lastText ?? '' : '');
  if (running) {
    if (text) lines.push('', 'Latest reply so far:', utf8Truncate(text, PROGRESS_TEXT_MAX_BYTES));
  } else if (text) {
    const cut = utf8Truncate(text, input.maxResultBytes);
    lines.push('', 'Result:', cut === text ? text
      : `${cut}\n\n[Result truncated at ${input.maxResultBytes / 1024} KiB${snapshot.sessionFile ? `; the full transcript is ${snapshot.sessionFile}` : ''}]`);
  } else if (status === 'completed') {
    lines.push('', 'Result: (no output)');
  }
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    details: { kind: RESULT_DETAILS_KIND, agentId, status },
  };
}
