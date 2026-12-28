import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { backgroundId } from '@polyforge/contract';
import { claudeTranscript } from './adapters/claude-fork.ts';
import { object as record } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Data } from './errors.ts';
import { piTranscriptRows, readPiRecord, transcriptContext } from './pi-background.ts';

// A Claude sub-agent's own session: Claude writes `<config>/projects/<project>/<session>/subagents/agent-<agentId>.jsonl`
// and its `.meta.json` (the agent's type) beside the session's transcript. The agent id is Claude's task id, which the
// adapter reports as the background task's id and the card's `agent.agentId`.

const notFound = () => failure(404, '找不到这个子 Agent 的记录。');

async function sidecarDir(sessionId: string, config: string): Promise<string> {
  const transcript = await claudeTranscript(sessionId, config).catch(() => undefined);
  if (!transcript) throw notFound();
  const dir = join(dirname(transcript.path), sessionId, 'subagents');
  await readdir(dir).catch(() => { throw notFound(); });
  return dir;
}

const text = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(record).flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n')
    : '';

function claudeLine(entry: Data) {
  const message = entry.type === 'user' || entry.type === 'assistant' ? record(entry.message) : undefined;
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return;
  const blocks = Array.isArray(message.content) ? message.content.map(record) : [];
  const words = text(message.content).trim();
  return {
    ...(words ? { message: { role: message.role, content: words } } : {}),
    timestamp: typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : undefined,
    calls: message.role === 'assistant'
      ? blocks.flatMap(block => block?.type === 'tool_use' ? [{ id: block.id, name: block.name, input: block.input }] : []) : [],
    ended: blocks.flatMap(block => block?.type === 'tool_result' ? [{ id: block.tool_use_id, isError: block.is_error === true }] : []),
  };
}

/** The shape of the Pi route (pi-background.ts piBackgroundTranscript). A sidecar not written yet reads as an empty session. */
export async function claudeBackgroundTranscript(sessionId: string, agentId: string, tail = piTranscriptRows,
  config = join(homedir(), '.claude')) {
  if (!backgroundId(agentId)) throw notFound();
  const dir = await sidecarDir(sessionId, config);
  const meta = await readPiRecord(join(dir, `agent-${agentId}.meta.json`));
  return {
    agentId, ...(typeof meta?.agentType === 'string' ? { subagentType: meta.agentType } : {}),
    context: await transcriptContext(join(dir, `agent-${agentId}.jsonl`), tail, claudeLine),
  };
}
