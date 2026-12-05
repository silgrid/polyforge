// asks.ts — runtime-state/asks.jsonl, the record of "who said what" between
// a step's agent and the owner (polyforge#286 dev.29 B3; Go:
// internal/common/capsule/asks.go). Append-only and crash-safe: one JSON
// object per line, fsynced per append, never rewritten; a torn line is
// skipped by the reader. Every line is keyed by its own `at` (RFC3339Nano,
// UTC): a reply names its ask by `ask_at`, a delivered line its message by
// `msg_at`. The words are relayed verbatim and never interpreted here.

import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { decode, go, marshal, type GoType } from '../contract/index.ts';
import { WrappedError } from '../errors/index.ts';
import { goDecodeUTF8, trimSpace } from '../gostd/text.ts';
import { parseRFC3339Nano } from '../gostd/time.ts';
import { StepInProgress, WorkflowStatusRunning, type Execution, type GoInt } from './layout.ts';

/** The capsule-relative path of the ask record. */
export const AsksJSONL = 'runtime-state/asks.jsonl';

// The line kinds.
/** The agent's question (`pf ask`). */
export const AskKindAsk = 'ask';
/** The owner's reply to one ask (`ask_at` names it). */
export const AskKindReply = 'reply';
/** An owner message sent while no ask is open; it closes nothing. */
export const AskKindMessage = 'message';
/** The daemon-only wait start of one open ask (polyforge#239). */
export const AskKindAwaiting = 'awaiting';
/** One owner message (`msg_at`) reached the step's conversation. */
export const AskKindDelivered = 'delivered';

/** The reserved author of the automatic reply to a low-star question card. */
export const AutoAnswerBy = 'daemon:auto-recommendation';
/** One ask's text bound (`pf ask` refuses a longer one). */
export const MaxAskBytes = 8 * 1024;
/** One owner message's text bound (`pf answer` refuses a longer one). */
export const MaxOwnerMessageBytes = 64 * 1024;

/** One line of asks.jsonl. */
export interface AskLine {
  at?: string;
  step?: string;
  spawn?: GoInt;
  kind?: string;
  text?: string;
  ask_at?: string;
  msg_at?: string;
  by?: string;
}
export const AskLine: GoType<AskLine> = go.struct('capsule.AskLine', () => [
  go.field('at', go.string),
  go.field('step', go.string, 'omitempty'),
  go.field('spawn', go.int, 'omitempty'),
  go.field('kind', go.string),
  go.field('text', go.string, 'omitempty'),
  go.field('ask_at', go.string, 'omitempty'),
  go.field('msg_at', go.string, 'omitempty'),
  go.field('by', go.string, 'omitempty'),
]);

/** int64 equality of two int fields (absent = 0). */
function sameInt(a: GoInt | undefined, b: GoInt | undefined): boolean {
  return BigInt(a ?? 0) === BigInt(b ?? 0);
}

/**
 * Appends one line to the capsule's asks.jsonl (created on the first
 * append, runtime-state/ with it, 0644 / 0755) and fsyncs it. The line must
 * carry its stamp and a kind. A torn trailing line never swallows the new
 * one: the new line starts on its own line.
 */
export async function appendAsk(capsuleDir: string, l: AskLine): Promise<void> {
  if (!l.at || !l.kind) throw new Error('asks: a line needs its at and kind');
  let raw = Buffer.from(marshal(AskLine, l));
  const path = join(capsuleDir, AsksJSONL);
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const f = await open(path, 'a+', 0o644);
  try {
    const st = await f.stat();
    if (st.size > 0) {
      const last = Buffer.alloc(1);
      const { bytesRead } = await f.read(last, 0, 1, st.size - 1);
      if (bytesRead === 1 && last[0] !== 0x0a) raw = Buffer.concat([Buffer.from('\n'), raw]);
    }
    await f.write(Buffer.concat([raw, Buffer.from('\n')]));
    await f.sync();
  } finally {
    await f.close();
  }
}

/** bufio.Scanner's token bound in ReadAsks: a line of 1 MiB or more stops the read. */
const MAX_LINE = 1024 * 1024;

/** A read that stopped at an over-long line: `lines` are the lines before it (Go answers both). */
export class AsksReadError extends Error {
  readonly lines: AskLine[];
  constructor(message: string, lines: AskLine[]) {
    super(message);
    this.name = 'AsksReadError';
    this.lines = lines;
  }
}

/**
 * Reads the capsule's asks.jsonl in order. A missing file is an empty
 * record; a torn or foreign line (no `at` or `kind`, not an object) is
 * skipped, never an error. A line of 1 MiB or more ends the read with an
 * AsksReadError carrying the lines before it.
 */
export async function readAsks(capsuleDir: string): Promise<AskLine[]> {
  let raw: Buffer;
  try {
    raw = await readFile(join(capsuleDir, AsksJSONL));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new WrappedError('asks: ', e);
  }
  const out: AskLine[] = [];
  let start = 0;
  while (start < raw.length) {
    let end = raw.indexOf(0x0a, start);
    const next = end < 0 ? raw.length : end + 1;
    if (end < 0) end = raw.length;
    if (end - start >= MAX_LINE) throw new AsksReadError('asks: bufio.Scanner: token too long', out);
    let lineEnd = end;
    if (lineEnd > start && raw[lineEnd - 1] === 0x0d) lineEnd--;
    const line = trimSpace(goDecodeUTF8(raw.subarray(start, lineEnd)));
    start = next;
    if (line === '') continue;
    let l: AskLine | undefined;
    try {
      l = decode(AskLine, line);
    } catch {
      continue;
    }
    if (!l || !l.at || !l.kind) continue;
    out.push(l);
  }
  return out;
}

/**
 * The open ask of one dispatch: the newest ask line of (step, spawn) no
 * reply names by its stamp, or null. An ask of another dispatch is never
 * this dispatch's.
 */
export function openAsk(lines: readonly AskLine[], step: string, spawn: GoInt): AskLine | null {
  const replied = new Set<string>();
  for (const l of lines) if (l.kind === AskKindReply && l.ask_at) replied.add(l.ask_at);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (l.kind !== AskKindAsk || (l.step ?? '') !== step || !sameInt(l.spawn, spawn)) continue;
    if (replied.has(l.at ?? '')) return null;
    return { ...l };
  }
  return null;
}

/**
 * The owner messages of one step — reply and message lines naming it —
 * that no delivered line names, in order: what the step's next dispatch
 * carries. A line naming no step is never one of them.
 */
export function undelivered(lines: readonly AskLine[], step: string): AskLine[] {
  const delivered = new Set<string>();
  for (const l of lines) if (l.kind === AskKindDelivered && l.msg_at) delivered.add(l.msg_at);
  return lines.filter(
    (l) => (l.kind === AskKindReply || l.kind === AskKindMessage) && !!l.step && l.step === step && !delivered.has(l.at ?? ''),
  );
}

/**
 * The execution's current step and dispatch ordinal when a step process
 * may be asking (the workflow runs, the current step is in_progress under
 * an ordinal), else null.
 */
export function currentDispatch(ex: Execution | null | undefined): { step: string; spawn: GoInt } | null {
  if (!ex || ex.workflow_status !== WorkflowStatusRunning || !ex.current_step) return null;
  const st = ex.steps?.[ex.current_step];
  if (!st || st.status !== StepInProgress || !st.dispatch || BigInt(st.dispatch) === 0n) return null;
  return { step: ex.current_step, spawn: st.dispatch };
}

/** The open ask of the execution's current dispatch; null otherwise and on any read error. */
export async function openAskOf(capsuleDir: string, ex: Execution | null | undefined): Promise<AskLine | null> {
  const cur = currentDispatch(ex);
  if (!cur) return null;
  let lines: AskLine[];
  try {
    lines = await readAsks(capsuleDir);
  } catch {
    return null;
  }
  return openAsk(lines, cur.step, cur.spawn);
}

/** time.Time's zero instant (0001-01-01T00:00:00Z) in nanoseconds since the epoch. */
const GO_ZERO_NS = -62_135_596_800n * 1_000_000_000n;

/**
 * The recorded wait start (T0, nanoseconds since the epoch) of (step,
 * spawn)'s open ask askAt: the earliest awaiting line bound to it whose
 * stamp time.Parse(RFC3339Nano) takes and that is not after now. null when
 * there is none — no automatic reply, the question keeps waiting.
 */
export function awaitingSince(lines: readonly AskLine[], step: string, spawn: GoInt, askAt: string, nowNs: bigint): bigint | null {
  let earliest: bigint | null = null;
  for (const l of lines) {
    if (l.kind !== AskKindAwaiting || (l.step ?? '') !== step || !sameInt(l.spawn, spawn) || (l.ask_at ?? '') !== askAt) continue;
    const t = parseRFC3339Nano(l.at ?? '');
    if (t === null || t > nowNs) continue;
    // Go keeps the earliest in a time.Time and reads its zero instant as
    // "none yet": a stamp at that instant is never an answer
    if (earliest === null || t < earliest) earliest = t === GO_ZERO_NS ? null : t;
  }
  return earliest;
}
