import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Data } from './errors.ts';
import { piTranscriptRows, transcriptContext } from './pi-background.ts';

export type AgyLetter = { sender: string; timestamp: string; content: string;
  sourceMetadata?: { tool?: { toolCall: { id: string; name: string; argumentsJson: string } } } };
type Row = { step_index: number; type: string; status: string; created_at: string; content?: string; exit_code?: number; tool_calls?: { name: string; args: Record<string, string> }[] };

export const agyFiles = (id: string, ...at: string[]) => join(homedir(), '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...at);

export function agyFileNames(dir: string): string[] {
  try { return readdirSync(dir).filter(name => name.endsWith('.json') && name !== 'read.json'); } catch { return []; }
}

export function agyLetters(id: string, read = new Set<string>()): AgyLetter[] {
  const dir = agyFiles(id, 'messages');
  return agyFileNames(dir).filter(name => !read.has(name)).flatMap(name => {
    // agy may still be writing it; the next look reads it.
    try {
      const letter = JSON.parse(readFileSync(join(dir, name), 'utf8')) as AgyLetter;
      read.add(name);
      return [letter];
    } catch { return []; }
  }).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

const letterRow = /sender=(\S+) priority=\S+ content=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>)?$/;

function argsOf(args: Record<string, string>): Data {
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    try { return [key, JSON.parse(value)]; } catch { return [key, value]; }
  }));
}

export async function agyBackgroundTranscript(agentId: string, tail = piTranscriptRows) {
  const told = new Map(agyLetters(agentId).map(({ sender, content }) => [sender, content]));
  let parent: string | undefined;
  const readRow = (entry: Data) => {
    const { step_index: step, type, status, created_at, content, exit_code = 0, tool_calls = [] } = entry as Row, timestamp = Date.parse(created_at);
    if (type === 'SYSTEM_MESSAGE') {
      const [, sender, text] = letterRow.exec(content!) ?? [];
      parent ??= sender;
      return sender === parent ? { message: { role: 'user', content: text }, timestamp } : undefined;
    }
    if (type === 'PLANNER_RESPONSE') return {
      ...(content && { message: { role: 'assistant', content } }), timestamp,
      calls: tool_calls.map(({ name, args }, at) => {
        const input = argsOf(args);
        return { id: `${step + 1 + at}`, name: input.CommandLine ?? name, input };
      }),
    };
    const later = status === 'RUNNING' ? told.get(`${agentId}/task-${step}`) : undefined;
    if (status === 'RUNNING' && !later) return;
    return { ended: [{ id: `${step}`, isError: later ? /was canceled|exited with code [1-9]/.test(later) : status !== 'DONE' || exit_code !== 0 }] };
  };
  return { agentId, context: await transcriptContext(agyFiles(agentId, 'logs', 'transcript.jsonl'), tail, readRow) };
}
