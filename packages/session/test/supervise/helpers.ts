import { readFileSync } from 'node:fs';
import type { OutputKind, Sink } from '../../src/parse/index.ts';
import { type Thresholds, Tracker, judge, type StepDead } from '../../src/supervise/index.ts';

export const SEC = 1_000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;

/** The recorded streams and their parsed.json. */
export const testdata = new URL('../../../../conformance/corpus/dev28/go-testdata/supervise/testdata/', import.meta.url);

export function unix(s: number): Date {
  return new Date(s * 1000);
}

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

/** Begun, spawn 1. */
export function newTrackerAt(c: FixClock, th: Thresholds): Tracker {
  const tr = new Tracker(1, c.get);
  tr.begin({ kind: 'step_started', step: 's', spawnN: 1, harness: '', startedAt: c.now, thresholds: th });
  return tr;
}

/** With a 1m grace. */
export function judgeNow(c: FixClock, tr: Tracker): StepDead | null {
  return judge(tr.snapshot(c.now), c.now, MIN);
}

export function judgeAt(tr: Tracker, at: Date): StepDead | null {
  return judge(tr.snapshot(at), at, MIN);
}

/** The non-empty lines, trimmed. */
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

/** parsed.json records tool_start and tool_end without the call's id: it is recovered from the native line. */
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

/** `line` recovers the tool ids. */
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

/** `signals` are the recorded ones. */
export interface RecordedLine {
  raw: string;
  signals: string[];
}

export function recordedStream(name: string): { lines: RecordedLine[]; exitSignals: string[]; parsed: any } {
  const raw = readFixtureLines(name);
  const parsed = readParsed(name);
  const lines = (parsed.lines as { line: number; signals: string[] }[]).map((l) => ({ raw: raw[l.line - 1]!, signals: l.signals }));
  return { lines, exitSignals: parsed.exit_signals, parsed };
}

export function recordTime(line: string): Date {
  const ts = (JSON.parse(line) as { timestamp?: string }).timestamp;
  if (!ts) throw new Error(`replay record carries no RFC3339 timestamp: ${line}`);
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) throw new Error(`replay record timestamp ${ts} unparsable`);
  return d;
}

/**
 * One session-storage record as signals: a model reply is output, a toolUse reply starts its tool calls, a toolResult ends
 * them, a normally ended turn closes the turn, a user prompt opens the next model wait, all else is noise.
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
