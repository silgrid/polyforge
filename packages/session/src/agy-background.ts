import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { object as record } from '@polyforge/contract';
import type { Data } from './errors.ts';
import { piTranscriptRows, transcriptContext } from './pi-background.ts';

export type AgyLetter = { name: string; sender: string; at: number; content: string; call?: { id: string; role: string } };
type Row = { step_index: number; type: string; status: string; created_at: string; content?: string; exit_code?: number; tool_calls?: { name: string; args: Record<string, string> }[] };

const filesOf = (id: string, ...at: string[]) => join(homedir(), '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...at);

function namesIn(dir: string): string[] {
  try { return readdirSync(dir).filter(name => name.endsWith('.json') && name !== 'read.json').map(name => name.slice(0, -5)); } catch { return []; }
}

export const agyChildren = (id: string): string[] => namesIn(filesOf(id, 'subagents'));

export function agyRole(args: unknown): string {
  const role = record(args)?.Role;
  return typeof role === 'string' && role ? role : '子 Agent';
}

export function agyLetters(id: string, read = new Set<string>()): AgyLetter[] {
  const dir = filesOf(id, 'messages');
  return namesIn(dir).filter(name => !read.has(name)).flatMap(name => {
    // agy may still be writing it; the next look reads it.
    try {
      const { sender, timestamp, content, sourceMetadata } = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')), at = Date.parse(timestamp);
      if (typeof sender !== 'string' || typeof content !== 'string' || Number.isNaN(at)) return [];
      const call = sourceMetadata?.tool?.toolCall;
      return [{ name, sender, at, content, ...(call?.name === 'invoke_subagent' && { call: { id: call.id as string, role: agyRole(JSON.parse(call.argumentsJson)) } }) }];
    } catch { return []; }
  }).sort((a, b) => a.at - b.at);
}

const letterRow = /sender=(\S+) priority=\S+ content=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>)?$/;

function argsOf(args: Record<string, string> = {}): Data {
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
    return { ended: [{ id: `${step}`, isError: later ? /^Task id "[^"]*" was canceled|^Command exited with code [1-9]/m.test(later.split('\nCommand output:')[0]!) : status !== 'DONE' || exit_code !== 0 }] };
  };
  return { agentId, context: await transcriptContext(filesOf(agentId, 'logs', 'transcript.jsonl'), tail, readRow) };
}
