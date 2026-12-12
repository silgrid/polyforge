// Go: internal/polyforge/stepcall/usage.go (polyforge#286 dev.29 D3a).
//
// The token usage a hand-off's header stamps: the session transcripts of
// one dispatch (claude's `assistant` records, deduplicated by message id,
// and pi's `message` records), summed, with the context peak.

import { open } from 'node:fs/promises';
import { decode, go, type GoType } from '../../../contract/index.ts';
import { type GoInt } from '../../../execution/src/capsule/index.ts';
import { compareGo, decodeGoString, parseRFC3339Nano } from '@polyforge/pf-core/gostd';
import { fixDecoded, goInt, int64, scanLines } from '../../../session/src/sessionjsonl/goio.ts';

/** The usage of one dispatch's transcripts. Counts are int64 (number when safe, else bigint). */
export interface UsageSummary {
  input: GoInt;
  cacheRead: GoInt;
  cacheWrite: GoInt;
  output: GoInt;
  contextPeak: GoInt;
  known: boolean;
  includesSubagents: boolean;
}

/** The record shape ReadUsage decodes (a type error anywhere in it skips the line, as json.Unmarshal fails). */
interface UsageRec {
  type?: string;
  timestamp?: string;
  message?: { id?: string; usage?: Record<string, GoInt> | null };
}
const usageT = go.struct('stepcall.usage', () => [
  go.field('input', go.int),
  go.field('output', go.int),
  go.field('cacheRead', go.int),
  go.field('cacheWrite', go.int),
  go.field('input_tokens', go.int),
  go.field('output_tokens', go.int),
  go.field('cache_read_input_tokens', go.int),
  go.field('cache_creation_input_tokens', go.int),
]);
const recT: GoType<UsageRec> = go.struct('stepcall.usageRec', () => [
  go.field('type', go.string),
  go.field('timestamp', go.string),
  go.field('message', go.struct('stepcall.usageMessage', () => [go.field('id', go.string), go.field('usage', go.ptr(usageT))])),
]);

/** bufio.Scanner's token bound in ReadUsage: a line of 16 MiB or more ends the read with nothing known. */
export const MaxUsageLineBytes = 16 << 20;

interface Sum {
  input: bigint;
  read: bigint;
  write: bigint;
  output: bigint;
  peak: bigint;
  known: boolean;
}

function add(s: Sum, input: bigint, read: bigint, write: bigint, output: bigint): void {
  if (input === 0n && read === 0n && write === 0n && output === 0n) return;
  s.known = true;
  s.input = int64(s.input + input);
  s.read = int64(s.read + read);
  s.write = int64(s.write + write);
  s.output = int64(s.output + output);
  const n = int64(int64(input + read) + write);
  if (n > s.peak) s.peak = n;
}

function zero(includesSubagents: boolean): UsageSummary {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, contextPeak: 0, known: false, includesSubagents };
}

/** Whether timestamp is before since: as instants when both parse as RFC 3339, else as strings (timestamp unparsable). */
function usageBefore(timestamp: string, since: string): boolean {
  const t = parseRFC3339Nano(timestamp);
  if (t === null) return compareGo(timestamp, since) < 0;
  const s = parseRFC3339Nano(since);
  return s !== null && t < s;
}

/**
 * Sums the usage of the session transcripts at paths: a claude `assistant`
 * record's usage once per message id, a pi `message` record's usage; a
 * record stamped before start (when given) is skipped. A file that cannot be
 * opened is skipped; a file that does not scan (a line of 16 MiB or more, a
 * read failure) makes the whole summary unknown. Every file opened is closed.
 */
export async function readUsage(paths: readonly string[] | null | undefined, includesSubagents: boolean, start?: string): Promise<UsageSummary> {
  const since = start ?? '';
  const s: Sum = { input: 0n, read: 0n, write: 0n, output: 0n, peak: 0n, known: false };
  const seen = new Set<string>();
  for (const path of paths ?? []) {
    let fh;
    try {
      fh = await open(path, 'r');
    } catch {
      continue;
    }
    try {
      await scanLines(fh, path, MaxUsageLineBytes, (line) => {
        let rec: UsageRec | undefined;
        try {
          rec = decode(recT, decodeGoString(line));
        } catch {
          return;
        }
        if (!rec) return;
        const type = fixDecoded(rec.type ?? '');
        const ts = fixDecoded(rec.timestamp ?? '');
        if (since !== '' && ts !== '' && usageBefore(ts, since)) return;
        const u = rec.message?.usage;
        if (u === undefined || u === null) return;
        const v = (k: string) => BigInt(u[k] ?? 0);
        if (type === 'assistant') {
          const id = fixDecoded(rec.message?.id ?? '');
          if (id !== '' && seen.has(id)) return;
          if (id !== '') seen.add(id);
          add(s, v('input_tokens'), v('cache_read_input_tokens'), v('cache_creation_input_tokens'), v('output_tokens'));
          return;
        }
        if (type === 'message') add(s, v('input'), v('cacheRead'), v('cacheWrite'), v('output'));
      });
    } catch {
      // a file that does not scan (ScanTooLongError, a read failure) proves nothing about its usage
      return zero(includesSubagents);
    } finally {
      await fh.close().catch(() => {});
    }
  }
  return {
    input: goInt(s.input),
    cacheRead: goInt(s.read),
    cacheWrite: goInt(s.write),
    output: goInt(s.output),
    contextPeak: goInt(s.peak),
    known: s.known,
    includesSubagents,
  };
}
