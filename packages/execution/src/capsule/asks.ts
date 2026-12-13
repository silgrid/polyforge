// asks.ts — runtime-state/asks.jsonl, the record of what the owner said to
// a step (Go: internal/common/capsule/asks.go). Append-only and crash-safe:
// one JSON object per line, fsynced per append, never rewritten; a torn line
// is skipped by the reader. Every line is keyed by its own `at` (RFC3339Nano,
// UTC): a delivered line names its message by `msg_at`, a hand-off's
// --per-owner by `at`. The words are relayed verbatim and never interpreted.

import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { encodeDocument, OrderedObject, parseOrdered, trimSpace } from '@polyforge/contract/host';
import { byteText, WrappedError } from '@polyforge/kernel';
import { rawMembers } from '../request.ts';
import type { GoInt } from './layout.ts';

/** The capsule-relative path of the ask record. */
export const AsksJSONL = 'runtime-state/asks.jsonl';

// The line kinds.
/** One owner message to a step (`pf answer`). */
export const AskKindMessage = 'message';
/** One owner message (`msg_at`) reached the step's conversation. */
export const AskKindDelivered = 'delivered';

/** One owner message's text bound (`pf answer` refuses a longer one). */
export const MaxOwnerMessageBytes = 64 * 1024;

/** One line of asks.jsonl. */
export interface AskLine {
  at?: string;
  step?: string;
  spawn?: GoInt;
  kind?: string;
  text?: string;
  msg_at?: string;
  by?: string;
}

export function encodeAsk(line: AskLine): string {
  return encodeDocument(new OrderedObject([
    ['at', line.at ?? ''], ['step', line.step || undefined], ['spawn', line.spawn || undefined],
    ['kind', line.kind ?? ''], ['text', line.text || undefined], ['msg_at', line.msg_at || undefined],
    ['by', line.by || undefined],
  ]));
}

export function parseAsk(text: string): AskLine {
  const doc = parseOrdered(text);
  const line: AskLine = {};
  if (doc === null) return line;
  if (!(doc instanceof OrderedObject)) throw new Error('asks: expected an object');
  for (const [key, value] of doc.entries) {
    const name = key.toUpperCase().toLowerCase();
    if (value === null) continue;
    if (name === 'spawn') {
      if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('asks: invalid spawn');
      line.spawn = value;
    } else if (name === 'at' || name === 'kind' || name === 'step' || name === 'text' || name === 'msg_at' || name === 'by') {
      if (typeof value !== 'string') throw new Error(`asks: invalid ${name}`);
      line[name] = value;
    }
  }
  // An integer-valued float is not a valid dispatch ordinal on disk.
  if (line.spawn !== undefined) {
    for (const [key, literal] of rawMembers(text)) {
      if (key.toUpperCase() !== 'SPAWN' || literal === 'null') continue;
      if (!/^-?\d+$/.test(literal) || BigInt.asIntN(64, BigInt(literal)) !== BigInt(literal)) throw new Error('asks: invalid spawn');
    }
  }
  return line;
}

/**
 * Appends one line to the capsule's asks.jsonl (created on the first
 * append, runtime-state/ with it, 0644 / 0755) and fsyncs it. The line must
 * carry its stamp and a kind. A torn trailing line never swallows the new
 * one: the new line starts on its own line.
 */
export async function appendAsk(capsuleDir: string, l: AskLine): Promise<void> {
  if (!l.at || !l.kind) throw new Error('asks: a line needs its at and kind');
  let raw = Buffer.from(encodeAsk(l));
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
    const line = trimSpace(byteText(raw.subarray(start, lineEnd)).toWellFormed());
    start = next;
    if (line === '') continue;
    let l: AskLine | undefined;
    try {
      l = parseAsk(line);
    } catch {
      continue;
    }
    if (!l || !l.at || !l.kind) continue;
    out.push(l);
  }
  return out;
}

/**
 * The owner messages of one step — message lines naming it — that no
 * delivered line names, in order: what the step's next dispatch
 * carries. A line naming no step is never one of them.
 */
export function undelivered(lines: readonly AskLine[], step: string): AskLine[] {
  const delivered = new Set<string>();
  for (const l of lines) if (l.kind === AskKindDelivered && l.msg_at) delivered.add(l.msg_at);
  return lines.filter(
    (l) => l.kind === AskKindMessage && !!l.step && l.step === step && !delivered.has(l.at ?? ''),
  );
}
