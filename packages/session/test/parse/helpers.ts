// RecSink's words are the ones the corpus's parsed.json files pin.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ExitInfo, OutputKind, Sink } from '../../src/parse/index.ts';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

/** The recorded streams and their parsed.json. */
export const superviseTestdata = `${repoRoot}conformance/corpus/dev28/go-testdata/supervise/testdata/`;

/** `ids` keeps the tool ids the log drops. */
export class RecSink implements Sink {
  log: string[] = [];
  ids: string[] = [];
  alive(): void { this.log.push('alive'); }
  noise(): void { this.log.push('noise'); }
  waitingModel(): void { this.log.push('waiting'); }
  modelOutput(kind: OutputKind): void { this.log.push(`output:${kind}`); }
  toolStart(id: string, name: string, args: string): void { this.ids.push(id); this.log.push(`tool_start:${name}:${args}`); }
  toolEnd(id: string, name: string): void { this.ids.push(id); this.log.push(`tool_end:${name}`); }
  toolActive(id: string): void { this.log.push(`tool_active:${id}`); }
  turnEnded(ok: boolean, errText: string): void { this.log.push(`turn_end:${ok}:${errText}`); }
  errorSeen(text: string): void { this.log.push(`error:${text}`); }
  processExit(info: ExitInfo): void { this.log.push(`exit:${info.code}`); }
  contextWindow(model: string, window: number): void { this.log.push(`context_window:${model}:${window}`); }
}

// The space set the recorded lines were trimmed with: Latin-1 and Unicode's White_Space.
const goSpace = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

export function splitJSONLines(raw: string): string[] {
  return raw.split('\n').map(line => line.replace(goSpace, '')).filter(line => line.length > 0);
}

export function readFixtureLines(name: string): string[] {
  return splitJSONLines(readFileSync(`${superviseTestdata}${name}`, 'utf8'));
}

export interface ParsedLine {
  line: number;
  signals: string[];
}

/** Only the fields the parse half reads. */
export interface ParsedDoc {
  stream: string;
  translator?: string;
  granularity?: string;
  mapping?: string;
  lines: ParsedLine[];
  exit_signals?: string[];
}

export function readParsed(stream: string): ParsedDoc {
  return JSON.parse(readFileSync(`${superviseTestdata}${stream.replace(/\.jsonl$/, '')}.parsed.json`, 'utf8')) as ParsedDoc;
}
