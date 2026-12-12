// Go: internal/polyforge/stepcall/ledger.go (polyforge#286 dev.29 D3a).
//
// The record of a step's one entry point, `pf step` (workflow contract 4,
// = its first stage C1): the call ledger runtime-state/step-calls.jsonl,
// the hand-off document artifacts/handoff.md and the shapes the step's calls
// carry.
//
// The ledger is the daemon's truth about a step's calls. The daemon appends
// every call it receives from a step BEFORE it runs it (a `call` line: the
// dispatch and the request as it arrived), then what the call came to (a
// `result` line naming the call by its seq: ok, refused or failed — an
// accepted hand-off's facts, or the hub writes recorded pending), and later
// each pending write's execution (an `exec` line naming the write by its op
// id). The file is append-only and crash-safe: one JSON object per line,
// fsynced per append, never rewritten; a torn trailing line is skipped by
// the reader. Nothing reads handoff.md for a state: a step that edits the
// document changes no recorded status.
//
// Reachability: the station writes both files (its /step/call route and the
// pending-writes executor); a step reaches them only through `pf step`.
//
// TS shape: a Line is a plain object keyed by its JSON names (A0's gojson
// rules: an absent field is Go's zero value, an int is number | bigint);
// Read and Append are async; Read's error after a partial read rejects with
// LedgerReadError, which carries the lines read before it.

import { mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { decode, go, marshal, type GoType } from '../../../contract/index.ts';
import { StepCallsJSONL, type GoInt } from '../../../execution/src/capsule/index.ts';
import { decodeGoString, encodeGoString, formatRFC3339NanoUTC, writeAllAsync, isNotExist, trimSpace, pathError } from '@polyforge/pf-core/gostd';
import { WrappedError } from '@polyforge/kernel';
import { KeyedLock, big, checkAny, goInt, int64, normalizeDecoded, scanLines } from '../../../session/src/sessionjsonl/goio.ts';
import { Op } from './ops.ts';
import { VerbHandoff } from './handoff.ts';

// The line kinds.
/** A call as it arrived, appended before it runs. */
export const KindCall = 'call';
/** What one call came to (`call` names it). */
export const KindResult = 'result';
/** One pending write's execution (`op` names it). */
export const KindExec = 'exec';

// The outcomes of a result line.
/** The call was carried out (a hand-off accepted, a write recorded pending, a read answered). */
export const OutcomeOK = 'ok';
/** The call's checks refused it; nothing was done. */
export const OutcomeRefused = 'refused';
/** The call could not be carried out (aihub or the disk). */
export const OutcomeFailed = 'failed';

// The outcomes of an exec line: a write made (done), a write that failed
// (failed: the replay makes it again), and a write the step round's hand-off
// discarded (dropped: a fail, blocked, cancel, waive or rewind — it is never
// made; workflow contract 4 §5.2).
export const ExecDone = 'done';
export const ExecFailed = 'failed';
export const ExecDropped = 'dropped';

/** An accepted hand-off as the ledger records it: the facts the daemon stamped on the section's header. */
export interface Handoff {
  status: string;
  to?: string;
  per_owner?: string;
  reason?: string;
  /** the capsule-relative evidence paths */
  evidence?: string[] | null;
  /** the task repos' HEADs when the hand-off was accepted: the next hand-off's start commits */
  heads?: Record<string, string> | null;
  candidate?: string;
  started_at?: string;
  /** a blocked hand-off's park kind (absent: the default, env) */
  park?: string;
  /** the capsule-relative result files whose reds the owner message released */
  accepts?: string[] | null;
  /** the step whose release this hand-off cites, when the owner message was another step's */
  accepted_from?: string;
}
export const Handoff: GoType<Handoff> = go.struct('stepcall.Handoff', () => [
  go.field('status', go.string),
  go.field('to', go.string, 'omitempty'),
  go.field('per_owner', go.string, 'omitempty'),
  go.field('reason', go.string, 'omitempty'),
  go.field('evidence', go.slice(go.string), 'omitempty'),
  go.field('heads', go.map(go.string), 'omitempty'),
  go.field('candidate', go.string, 'omitempty'),
  go.field('started_at', go.string, 'omitempty'),
  go.field('park', go.string, 'omitempty'),
  go.field('accepts', go.slice(go.string), 'omitempty'),
  go.field('accepted_from', go.string, 'omitempty'),
]);

/** One line of the ledger. */
export interface Line {
  /** the line's ordinal in the ledger (1-based, assigned by append) */
  seq: GoInt;
  at: string;
  kind: string;
  /** step, round and spawn name the dispatch the line belongs to, as the daemon resolved the caller */
  step?: string;
  round?: GoInt;
  spawn?: GoInt;
  /** the call's verb (on a call and its result line) */
  verb?: string;
  /** the call's request as it arrived (a call line); json.RawMessage */
  args?: GoRawJSON;
  /** the seq of the call a result line settles */
  call?: GoInt;
  /** a result's (OutcomeOK/Refused/Failed) or an exec's (ExecDone/Failed/Dropped) */
  outcome?: string;
  /** a refusal's or failure's typed code and detail */
  code?: string;
  error?: string;
  /** an accepted hand-off's record (a result line of verb handoff, outcome ok) */
  handoff?: Handoff | null;
  /** the hub writes a result line recorded pending, in declaration order */
  pending?: Op[] | null;
  /** the id of the pending write an exec line executed; ref the reference it produced */
  op?: string;
  ref?: string;
}
export const Line: GoType<Line> = go.struct('stepcall.Line', () => [
  go.field('seq', go.int),
  go.field('at', go.string),
  go.field('kind', go.string),
  go.field('step', go.string, 'omitempty'),
  go.field('round', go.int, 'omitempty'),
  go.field('spawn', go.int, 'omitempty'),
  go.field('verb', go.string, 'omitempty'),
  go.field('args', go.raw, 'omitempty'),
  go.field('call', go.int, 'omitempty'),
  go.field('outcome', go.string, 'omitempty'),
  go.field('code', go.string, 'omitempty'),
  go.field('error', go.string, 'omitempty'),
  go.field('handoff', go.ptr(Handoff), 'omitempty'),
  go.field('pending', go.slice(Op), 'omitempty'),
  go.field('op', go.string, 'omitempty'),
  go.field('ref', go.string, 'omitempty'),
]);

/** The ledger line a caller hands append: every field optional but kind (seq and at are stamped). */
export type LineInit = Partial<Line> & { kind: string };

/** A capsule's ledger path. */
export function path(capsuleDir: string): string {
  return join(capsuleDir, StepCallsJSONL);
}

/** bufio.Scanner's token bound in Read: a line of 8 MiB or more stops the read. */
export const MaxLineBytes = 8 * 1024 * 1024;

/**
 * A read that stopped before the ledger's end (a line over MaxLineBytes, a
 * read failure): `lines` are the lines before it (Go answers both).
 */
export class LedgerReadError extends WrappedError {
  readonly lines: Line[];
  constructor(cause: unknown, lines: Line[]) {
    super('stepcall: ', cause);
    this.name = 'LedgerReadError';
    this.lines = lines;
  }
}

/** appendLocks: the appends to one ledger run one at a time within the process (the station is its one writer). */
const appendLocks = new KeyedLock();

/** Options of the writers: the clock that stamps a line's `at` when it carries none. */
export interface AppendOptions {
  now?: () => Date;
}

/** time.Now().UTC().Format(time.RFC3339Nano) of a Date. */
export function stampOf(d: Date): string {
  return formatRFC3339NanoUTC(BigInt(d.getTime()) * 1_000_000n);
}

/**
 * Stamps l with the ledger's next seq (the largest seq on the ledger or l's
 * own, plus one, int64-wrapped) and its `at` when unset, appends it to the
 * capsule's ledger (created on the first append, 0644, runtime-state/ 0755)
 * and fsyncs it. A torn trailing line never swallows the new one. Answers
 * the line as written.
 */
export async function append(capsuleDir: string, l: LineInit, opts: AppendOptions = {}): Promise<Line> {
  if (!l.kind) throw new Error('stepcall: a ledger line needs its kind');
  const p = path(capsuleDir);
  return appendLocks.run(p, async () => {
    const lines = await read(capsuleDir);
    let seq = big(l.seq);
    for (const x of lines) if (big(x.seq) > seq) seq = big(x.seq);
    const out: Line = { ...l, seq: goInt(int64(seq + 1n)), at: l.at ? l.at : stampOf((opts.now ?? (() => new Date()))()) };
    let raw: Buffer;
    try {
      raw = encodeGoString(marshal(Line, out));
    } catch (e) {
      throw new WrappedError('stepcall: ', e);
    }
    try {
      await mkdir(dirname(p), { recursive: true, mode: 0o755 });
    } catch (e) {
      throw new WrappedError('stepcall: ', pathError('mkdir', dirname(p), e));
    }
    let fh;
    try {
      fh = await open(p, 'a+', 0o644);
    } catch (e) {
      throw new WrappedError('stepcall: ', pathError('open', p, e));
    }
    try {
      // a torn trailing line (a crash mid-append) must not swallow this one
      const st = await fh.stat().catch(() => null);
      if (st && st.size > 0) {
        const last = Buffer.alloc(1);
        const r = await fh.read(last, 0, 1, st.size - 1).catch(() => null);
        if (r && r.bytesRead === 1 && last[0] !== 0x0a) raw = Buffer.concat([Buffer.from('\n'), raw]);
      }
      try {
        await writeAllAsync(fh, p, Buffer.concat([raw, Buffer.from('\n')]));
      } catch (e) {
        throw new WrappedError('stepcall: ', e);
      }
      try {
        await fh.sync();
      } catch (e) {
        throw new WrappedError('stepcall: ', pathError('sync', p, e));
      }
    } finally {
      await fh.close().catch(() => {});
    }
    return out;
  });
}

/** One ledger line's bytes as Read takes them: trimmed, decoded, kept only with a seq and a kind. */
function parseLine(b: Buffer): Line | null {
  const text = trimSpace(decodeGoString(b));
  if (text === '') return null;
  let l: Line | undefined;
  try {
    l = decode(Line, text);
    for (const op of l?.pending ?? []) checkAny(op?.if);
  } catch {
    return null; // torn or foreign: not a line of the ledger
  }
  if (!l) return null;
  l = zeroFill(normalizeDecoded(l));
  if (big(l.seq) === 0n || !l.kind) return null;
  return l;
}

/**
 * The decoded line with Go's zero values where A0's decoder leaves a slot
 * undefined (a null element of a slice, a null required field): an Op `{verb:
 * ""}`, a string "", so a reader sees what Go's struct holds.
 */
function zeroFill(l: Line): Line {
  l.at ??= '';
  if (l.handoff) {
    l.handoff.status ??= '';
    if (l.handoff.evidence) l.handoff.evidence = l.handoff.evidence.map((e) => e ?? '');
  }
  if (l.pending) {
    l.pending = l.pending.map((op) => {
      const o: Op = op ?? { verb: '' };
      o.verb ??= '';
      if (o.labels) o.labels = o.labels.map((x) => x ?? '');
      if (o.owner_message) {
        o.owner_message.words ??= '';
        o.owner_message.by ??= '';
        o.owner_message.at ??= '';
      }
      return o;
    });
  }
  return l;
}

/**
 * Reads the capsule's ledger in order. A missing file is an empty ledger; a
 * torn or malformed line (or one without a seq or a kind) is skipped; any
 * other read failure rejects with LedgerReadError (a ledger that cannot be
 * read is never taken for an empty one).
 */
export async function read(capsuleDir: string): Promise<Line[]> {
  const p = path(capsuleDir);
  let fh;
  try {
    fh = await open(p, 'r');
  } catch (e) {
    if (isNotExist(e)) return [];
    throw new LedgerReadError(pathError('open', p, e), []);
  }
  const out: Line[] = [];
  try {
    await scanLines(fh, p, MaxLineBytes, (b) => {
      const l = parseLine(b);
      if (l) out.push(l);
    });
  } catch (e) {
    throw new LedgerReadError(e, out);
  } finally {
    await fh.close().catch(() => {});
  }
  return out;
}

/** Whether l is an accepted call of verb (an ok result). */
function accepted(l: Line, verb: string): boolean {
  return l.kind === KindResult && l.verb === verb && l.outcome === OutcomeOK;
}

/** The accepted hand-off of one dispatch (its result line, a copy), null when it has not handed off. */
export function handoffOf(lines: readonly Line[], step: string, spawn: GoInt): Line | null {
  const n = BigInt(spawn);
  for (const l of lines) {
    if (accepted(l, VerbHandoff) && (l.step ?? '') === step && big(l.spawn) === n && l.handoff) return { ...l };
  }
  return null;
}

/** Every accepted hand-off of step, in order. */
export function stepHandoffs(lines: readonly Line[], step: string): Line[] {
  return lines.filter((l) => accepted(l, VerbHandoff) && (l.step ?? '') === step && !!l.handoff).map((l) => ({ ...l }));
}

/**
 * The hub writes the dispatches of one step round recorded pending, in
 * declaration order, except the ones a hand-off of that round dropped. A
 * write belongs to its step round, not to the dispatch that recorded it
 * (owner ruling R8): a dispatch that died before its hand-off leaves its
 * writes to the next dispatch of the round.
 */
export function pendingOps(lines: readonly Line[], step: string, round: GoInt): Op[] {
  const dropped = new Set<string>();
  for (const l of lines) if (l.kind === KindExec && l.outcome === ExecDropped) dropped.add(l.op ?? '');
  const r = BigInt(round);
  const out: Op[] = [];
  for (const l of lines) {
    if (l.kind === KindResult && l.outcome === OutcomeOK && (l.step ?? '') === step && big(l.round) === r) {
      for (const op of l.pending ?? []) if (!dropped.has(op.id ?? '')) out.push({ ...op });
    }
  }
  return out;
}

/** The newest exec line of every op id. */
export function executions(lines: readonly Line[]): Map<string, Line> {
  const out = new Map<string, Line>();
  for (const l of lines) if (l.kind === KindExec && l.op) out.set(l.op, l);
  return out;
}
