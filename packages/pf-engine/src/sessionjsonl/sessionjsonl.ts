// Go: internal/polyforge/sessionjsonl/sessionjsonl.go (polyforge#286 dev.29 D3a).
//
// THE single copier and reader of the harness session-jsonl storage format
// (the live transcript shape: one JSON record per line, appended to
// concurrently by the harness process): copyReadonly is the one
// live-transcript copier, consumed by observe (the commit-boundary sync) and
// by the runtime's transcript sync face; tail is the one bounded-tail
// reader, consumed by the summarize lane's prompt (polyforge#224);
// ContextReader is the one context-usage reader (per harness, incremental),
// consumed by observe for a running step's context meter; timeline is the
// one conversation reader (per harness), consumed by the station's transcript
// read face (polyforge#287) — and the module stays a leaf (pf-core only) so
// every consumer can import it without cycles.
//
// The observe stdout-wire parser is a DIFFERENT vocabulary (the
// station↔agent RPC record stream) and deliberately does not use this
// module: the two formats must never merge.
//
// Deliberate posture: parsing NEVER fails per record. A live transcript is
// appended to concurrently, so its last line may be torn mid-write, and a
// malformed line is data the consumers may still want to see. Every line —
// JSON object, JSON scalar, garbage, empty — becomes a Record carrying the
// raw bytes verbatim plus a best-effort classification. Only I/O fails. The
// copy is byte-verbatim (a torn last line is preserved exactly).
//
// TS shape: a Record's raw is a lossless Go string (an invalid UTF-8 byte b
// is the lone surrogate U+DC00+b; pf-core gostd.encodeGoString gives
// the bytes back); an I/O failure rejects with Go's *PathError text and the
// Node errno in `code` (ENOENT = os.ErrNotExist).

import { readFile } from 'node:fs/promises';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { unmarshalAny } from './goio.ts';
import { pathError, decodeGoString, trimSpace } from '@polyforge/pf-core/gostd';

/** Reads a file whole as os.ReadFile does (a directory fails at its read). */
async function readAll(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (e) {
    throw pathError((e as NodeJS.ErrnoException).code === 'EISDIR' ? 'read' : 'open', path, e);
  }
}

/**
 * Copies the session-jsonl file src onto dst without ever opening the source
 * for writing (the source is the harness's own session store). The bytes
 * are copied verbatim; the destination is written tmp+rename, 0644.
 */
export async function copyReadonly(src: string, dst: string): Promise<void> {
  const raw = await readAll(src);
  await writeAsync(dst, raw, 0o644);
}

/** One line of a session-jsonl file, raw bytes preserved. */
export interface Record {
  /** the 1-based ordinal of the record in the file */
  line: number;
  /** the line verbatim, WITHOUT its trailing newline (a lossless Go string) */
  raw: string;
  /** the final line of a file that does not end with a newline (the last write may still be in flight); still data */
  torn: boolean;
  /**
   * the minimal classification: a JSON object's string-typed, non-empty
   * "type", "kind" or "t" field; "object" for another object, "json" for any
   * other JSON value, "blank" for an empty line, "raw" for an unparsable one
   */
  type: string;
  /** the first string-typed value among "timestamp", "ts", "at", "time"; "" when none. Never parsed */
  at: string;
}

/**
 * The last n records of the session-jsonl file at path (n <= 0: the whole
 * file). Torn trailing lines and malformed lines are records, never errors.
 * Only a read failure rejects.
 */
export async function tail(path: string, n: number): Promise<Record[]> {
  let all = split(await readAll(path));
  if (n > 0 && all.length > n) all = all.slice(all.length - n);
  return all;
}

/** The file's records: one per line, the torn flag on a final unterminated line, each line classified. */
function split(data: Uint8Array): Record[] {
  const text = decodeGoString(data);
  if (text === '') return [];
  const torn = !text.endsWith('\n');
  const lines = text.split('\n');
  const recs: Record[] = [];
  for (const [i, raw] of lines.entries()) {
    const last = i === lines.length - 1;
    if (last && raw === '') break; // the newline after the final complete line; not a record
    recs.push({ line: i + 1, raw, torn: torn && last, type: classify(raw), at: timestampOf(raw) });
  }
  return recs;
}

function isObject(v: unknown): v is { [k: string]: unknown } {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Best-efforts one line; never fails. */
function classify(raw: string): string {
  if (trimSpace(raw) === '') return 'blank';
  let v: unknown;
  try {
    v = unmarshalAny(raw);
  } catch {
    return 'raw';
  }
  if (!isObject(v)) return 'json';
  for (const key of ['type', 'kind', 't']) {
    const s = Object.hasOwn(v, key) ? v[key] : undefined;
    if (typeof s === 'string' && s !== '') return s;
  }
  return 'object';
}

/** The first string-typed timestamp field of a JSON object line; "" otherwise. */
function timestampOf(raw: string): string {
  let v: unknown;
  try {
    v = unmarshalAny(raw);
  } catch {
    return '';
  }
  if (!isObject(v)) return '';
  for (const key of ['timestamp', 'ts', 'at', 'time']) {
    const s = Object.hasOwn(v, key) ? v[key] : undefined;
    if (typeof s === 'string') return s;
  }
  return '';
}
