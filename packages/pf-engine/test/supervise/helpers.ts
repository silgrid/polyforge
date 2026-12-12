// Shared fixtures of the supervise tests (polyforge#286 dev.29 D3c) — the TS counterparts of the Go test
// helpers in internal/polyforge/supervise/*_test.go: the fixed clock, newTrackerAt, recSink (the R11 signal
// vocabulary), the signal replayer that feeds a parsed.json signal list into a Sink, and the D15 replay's
// replaySignal (session-storage records to signals, a test-side mapping in Go too, not a translator).

import { readFileSync } from 'node:fs';
import type { TranslatorExit as ExitInfo, OutputKind, Sink } from '../../../harness/src/index.ts';
import { type Thresholds, Tracker, judge, type StepDead } from '../../src/supervise/index.ts';

export const SEC = 1_000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;

/** dev.28's Go supervise testdata (the R11 assets), kept under conformance/corpus/dev28/go-testdata. */
export const testdata = new URL('../../../../conformance/corpus/dev28/go-testdata/supervise/testdata/', import.meta.url);

export function unix(s: number): Date {
  return new Date(s * 1000);
}

/** Go: fixClock. */
export class FixClock {
  now: Date;
  constructor(now: Date) {
    this.now = now;
  }
  advance(ms: number): void {
    this.now = new Date(this.now.getTime() + ms);
  }
  add(ms: number): Date {
    return new Date(this.now.getTime() + ms);
  }
  get = (): Date => this.now;
}

/** Go: newTrackerAt — a begun tracker of spawn 1 on the fixed clock. */
export function newTrackerAt(c: FixClock, th: Thresholds): Tracker {
  const tr = new Tracker(1, c.get);
  tr.begin({ kind: 'step_started', step: 's', spawnN: 1, harness: '', startedAt: c.now, thresholds: th });
  return tr;
}

/** Go: judge(c, tr) — Judge at the clock's instant with a 1m grace. */
export function judgeNow(c: FixClock, tr: Tracker): StepDead | null {
  return judge(tr.snapshot(c.now), c.now, MIN);
}

export function judgeAt(tr: Tracker, at: Date): StepDead | null {
  return judge(tr.snapshot(at), at, MIN);
}

/** Go: recSink — records the standard signals in the R11 vocabulary. */
export class RecSink implements Sink {
  log: string[] = [];
  alive(): void {
    this.log.push('alive');
  }
  noise(): void {
    this.log.push('noise');
  }
  waitingModel(): void {
    this.log.push('waiting');
  }
  modelOutput(k: OutputKind): void {
    this.log.push('output:' + k);
  }
  toolStart(_id: string, n: string, a: string): void {
    this.log.push('tool_start:' + n + ':' + a);
  }
  toolEnd(_id: string, n: string): void {
    this.log.push('tool_end:' + n);
  }
  toolActive(id: string): void {
    this.log.push('tool_active:' + id);
  }
  turnEnded(ok: boolean, e: string): void {
    this.log.push(`turn_end:${ok}:${e}`);
  }
  errorSeen(t: string): void {
    this.log.push('error:' + t);
  }
  processExit(i: ExitInfo): void {
    this.log.push(`exit:${i.code}`);
  }
  contextWindow(model: string, window: number): void {
    this.log.push(`context_window:${model}:${window}`);
  }
}

/** Go: fanSink — hands every signal to each of its sinks. */
export function fan(...sinks: Sink[]): Sink {
  return {
    alive: () => sinks.forEach((s) => s.alive()),
    noise: () => sinks.forEach((s) => s.noise()),
    waitingModel: () => sinks.forEach((s) => s.waitingModel()),
    modelOutput: (k) => sinks.forEach((s) => s.modelOutput(k)),
    toolStart: (id, n, a) => sinks.forEach((s) => s.toolStart(id, n, a)),
    toolEnd: (id, n) => sinks.forEach((s) => s.toolEnd(id, n)),
    toolActive: (id) => sinks.forEach((s) => s.toolActive(id)),
    turnEnded: (ok, e) => sinks.forEach((s) => s.turnEnded(ok, e)),
    errorSeen: (t) => sinks.forEach((s) => s.errorSeen(t)),
    processExit: (i) => sinks.forEach((s) => s.processExit(i)),
    contextWindow: (m, w) => sinks.forEach((s) => s.contextWindow(m, w)),
  };
}

/** Go: splitJSONLines — a JSONL fixture's non-empty lines (space, tab and CR trimmed). */
export function readFixtureLines(name: string): string[] {
  const raw = readFileSync(new URL(name, testdata), 'utf8');
  return raw
    .split('\n')
    .map((l) => l.replace(/^[ \t\r]+|[ \t\r]+$/g, ''))
    .filter((l) => l !== '');
}

export function readParsed(name: string): any {
  return JSON.parse(readFileSync(new URL(name.replace(/\.jsonl$/, '.parsed.json'), testdata), 'utf8'));
}

// --- the parsed.json signal replayer -------------------------------------------------------------------

/**
 * The tool call ids of one native record. The R11 vocabulary records tool_start/tool_end without the id
 * (recSink drops it), so the replayer recovers it from the same line: a Claude tool_use block's id or
 * tool_result block's tool_use_id, a pi record's toolCallId. A lookup of two keys, not a translation: the
 * signals themselves come from parsed.json.
 */
function lineToolIds(line: string): { starts: { name: string; id: string }[]; ends: { name: string; id: string }[] } {
  const starts: { name: string; id: string }[] = [];
  const ends: { name: string; id: string }[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    if (v === null || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (o.type === 'tool_use' && typeof o.id === 'string') starts.push({ name: String(o.name ?? ''), id: o.id });
    if (o.type === 'tool_result' && typeof o.tool_use_id === 'string') ends.push({ name: '', id: o.tool_use_id });
    if (typeof o.toolCallId === 'string') {
      const e = { name: String(o.toolName ?? ''), id: o.toolCallId };
      starts.push(e);
      ends.push(e);
    }
    Object.values(o).forEach(walk);
  };
  try {
    walk(JSON.parse(line));
  } catch {
    // an unparseable line carries no tool signal
  }
  return { starts, ends };
}

/** Feeds one parsed.json signal list (one native line's signals) into sink; line recovers the tool ids. */
export function feedSignals(sink: Sink, signals: readonly string[], line = ''): void {
  const ids = lineToolIds(line);
  const take = (list: { name: string; id: string }[], name: string, what: string): string => {
    const i = list.findIndex((e) => name === '' || e.name === name);
    if (i < 0) throw new Error(`${what} ${name}: no tool id on the line ${line.slice(0, 120)}`);
    return list.splice(i, 1)[0]!.id;
  };
  for (const sig of signals) {
    const colon = sig.indexOf(':');
    const head = colon < 0 ? sig : sig.slice(0, colon);
    const rest = colon < 0 ? '' : sig.slice(colon + 1);
    switch (head) {
      case 'alive':
        sink.alive();
        break;
      case 'noise':
        sink.noise();
        break;
      case 'waiting':
        sink.waitingModel();
        break;
      case 'output':
        sink.modelOutput(rest as OutputKind);
        break;
      case 'tool_start': {
        const c = rest.indexOf(':');
        const name = rest.slice(0, c);
        sink.toolStart(take(ids.starts, name, 'tool_start'), name, rest.slice(c + 1));
        break;
      }
      case 'tool_end':
        sink.toolEnd(take(ids.ends, rest, 'tool_end'), rest);
        break;
      case 'tool_active':
        sink.toolActive(rest);
        break;
      case 'turn_end': {
        const c = rest.indexOf(':');
        sink.turnEnded(rest.slice(0, c) === 'true', rest.slice(c + 1));
        break;
      }
      case 'error':
        sink.errorSeen(rest);
        break;
      case 'exit':
        sink.processExit({ code: Number(rest) });
        break;
      case 'context_window': {
        const c = rest.lastIndexOf(':');
        sink.contextWindow(rest.slice(0, c), Number(rest.slice(c + 1)));
        break;
      }
      default:
        throw new Error(`unknown signal ${sig}`);
    }
  }
}

/** One recorded stream: each native line with the signals the Go translator produced for it. */
export interface RecordedLine {
  raw: string;
  signals: string[];
}

/** The recorded RPC/stream-json stream of parsed.json, line by line, beside its native lines. */
export function recordedStream(name: string): { lines: RecordedLine[]; exitSignals: string[]; parsed: any } {
  const raw = readFixtureLines(name);
  const parsed = readParsed(name);
  const lines = (parsed.lines as { line: number; signals: string[] }[]).map((l) => ({ raw: raw[l.line - 1]!, signals: l.signals }));
  return { lines, exitSignals: parsed.exit_signals, parsed };
}

// --- the D15 replay (Go replay_test.go) ------------------------------------------------------------------

/** Go: recordTime — one session record's RFC3339 timestamp. */
export function recordTime(line: string): Date {
  const ts = (JSON.parse(line) as { timestamp?: string }).timestamp;
  if (!ts) throw new Error(`replay record carries no RFC3339 timestamp: ${line}`);
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) throw new Error(`replay record timestamp ${ts} unparsable`);
  return d;
}

/**
 * Go: replaySignal — the standard Sink signals of one REAL session-storage record: model replies produce
 * output, toolUse replies start their tool calls, toolResult records end them, a normally ended turn closes
 * the turn, user prompts open the next model wait; session metadata and non-work records are noise.
 */
export function replaySignal(s: Sink, raw: string): void {
  const rec = JSON.parse(raw) as { type?: string; message?: any };
  switch (rec.type) {
    case 'session':
    case 'model_change':
    case 'thinking_level_change':
    case 'custom_message':
      s.noise();
      return;
    case 'message': {
      const msg = rec.message ?? {};
      switch (msg.role) {
        case 'system':
          s.noise();
          return;
        case 'user':
          s.alive();
          s.waitingModel();
          return;
        case 'assistant':
          s.modelOutput('text');
          if (msg.stopReason === 'toolUse') {
            const blocks = Array.isArray(msg.content) ? msg.content : [];
            for (const b of blocks) {
              if (b?.type === 'toolCall') {
                s.toolStart(String(b.id ?? ''), String(b.name ?? ''), b.arguments === undefined ? '' : JSON.stringify(b.arguments));
              }
            }
          } else if (msg.stopReason === 'stop') {
            s.turnEnded(true, '');
          }
          return;
        case 'toolResult':
          s.toolEnd(String(msg.toolCallId ?? ''), '');
          return;
        default:
          s.noise();
          return;
      }
    }
    default:
      s.noise();
  }
}

/** Go's time.Time JSON (RFC3339Nano, UTC): no fraction when it is zero. */
export function goTimeJSON(d: Date): string {
  return d.toISOString().replace(/\.000Z$/, 'Z').replace(/(\.\d*?)0+Z$/, '$1Z');
}
