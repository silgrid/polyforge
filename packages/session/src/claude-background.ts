import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { backgroundId } from '@polyforge/contract';
import { claudeTranscript } from './adapters/claude-fork.ts';
import { object as record } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Data } from './errors.ts';
import { piTranscriptRows, readPiRecord, transcriptContext } from './pi-background.ts';
import { modelLabel } from './store.ts';

const notFound = () => failure(404, '找不到这个子 agent 的记录。');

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
  const { model } = message;
  return {
    ...(words ? { message: { role: message.role, content: words } } : {}),
    ...(message.role === 'assistant' && modelLabel(model) && {
      picks: { model: { id: model }, effort: typeof entry.effort === 'string' ? entry.effort : undefined },
    }),
    timestamp: typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : undefined,
    calls: message.role === 'assistant'
      ? blocks.flatMap(block => block?.type === 'tool_use' ? [{ id: block.id, name: block.name, input: block.input }] : []) : [],
    ended: blocks.flatMap(block => block?.type === 'tool_result' ? [{ id: block.tool_use_id, isError: block.is_error === true }] : []),
  };
}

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
