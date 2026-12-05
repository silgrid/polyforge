// helpers.ts — the parse tests' recording sink and fixture readers (polyforge#286 dev.29 HX1).
//
// RecSink is Go's supervise recSink (supervise_test.go:31-53): its signal vocabulary is the one the R11 parsed.json
// files pin — alive, noise, waiting, output:<kind>, tool_start:<name>:<args>, tool_end:<name>, tool_active:<id>,
// turn_end:<ok>:<error>, error:<text>, exit:<code>, context_window:<model>:<window>.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ExitInfo, OutputKind, Sink } from '@polyforge/pf-engine/supervise';

/** The repository root (packages/harness/test/parse → four levels up). */
export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

/** dev.28's Go supervise testdata (conformance/corpus/dev28/go-testdata): the R11 streams and their parsed.json. */
export const superviseTestdata = `${repoRoot}conformance/corpus/dev28/go-testdata/supervise/testdata/`;

/** Go recSink: every signal as one string. `ids` keeps the tool ids recSink drops (tool_start/tool_end). */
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

// Go unicode.IsSpace over the Latin-1 and the White_Space set (bytes.TrimSpace).
const goSpace = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

/** Go splitJSONLines (replay_test.go:320): the non-empty lines of a JSONL text, each trimmed. */
export function splitJSONLines(raw: string): string[] {
  return raw.split('\n').map(line => line.replace(goSpace, '')).filter(line => line.length > 0);
}

/** Go readFixtureLines: a supervise testdata stream's non-empty lines. */
export function readFixtureLines(name: string): string[] {
  return splitJSONLines(readFileSync(`${superviseTestdata}${name}`, 'utf8'));
}

/** One parsed.json line entry. */
export interface ParsedLine {
  line: number;
  signals: string[];
}

/** A parsed.json document (the fields the parse half reads; `tracker` is D3c's). */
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
