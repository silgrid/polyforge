// Go: internal/polyforge/pendingwrites/pendingwrites.go (polyforge#286 dev.29 D3a).
//
// The executor of the hub writes a step records pending with `pf step hub`
// (workflow contract 4 §5.2): once a step round hands off done, its pending
// writes are made in declaration order through the station's own aihub
// binding (Sink), and each one's execution — done with the reference it
// produced, or failed with why — is appended to the capsule's call ledger
// right after the write; any other hand-off drops them (drop: an exec line of
// outcome dropped each).
//
// Replay. The ledger is the executor's state: execute skips every write the
// ledger records done and makes the rest, so a pass that stopped at a
// failure (or a crash) is finished by running it again — the writes made
// before are never made twice. The crash window between a write and its exec
// line is closed on the hub's side: a file looks its key up before filing
// (Sink.file), and an attrs write tolerates its own fence once the key
// already holds the value it writes (Sink.attrs).
//
// References. A write may name a work item a file of the same step round
// files as `key:<K>` (its target, or any string inside an attrs write's
// value); the reference resolves, when the write is made, to the id that
// file produced — so a file is declared before the writes naming it.
//
// wrap-attrs. A wrap attr is merged into the work item by its wrap, not
// written now: its execution marks it done (no hub call), and wrapAttrs
// answers the done ones for the wrap.
//
// Reachability: station code only (the driver runs it when a step round
// hands off done, and drops the round's writes on any other status); no step
// reaches it — a step only records writes, through the station.

import { join } from 'node:path';
import type { AihubClient } from '../aihub/index.ts';
import type { GoRawJSON } from '../../../kernel/src/index.ts';
import type { GoInt } from '../../../execution/src/capsule/index.ts';
import {
  ExecDone, ExecDropped, ExecFailed, HubAttrs, HubFile, HubWrapAttrs, KindExec, KindResult, OutcomeOK, VerbHubPrefix,
  append, executions, pendingOps, read, resolveRefs, type AppendOptions, type Line, type Op,
} from '../../../pf-engine/src/stepcall/index.ts';
import { diagnosticString } from '@polyforge/kernel';
import { errorText } from '@polyforge/kernel';

/** Makes the writes: the station's aihub binding. Each write is idempotent on the hub's side, as the replay relies on. */
export interface Sink {
  /**
   * Files op's work item (not submitted) and answers its reference; a work
   * item of the project on op's lane whose body carries op's key marker is
   * answered instead of filing another. step is the step whose round
   * recorded the write (its lane declaration may set the filing's source).
   */
  file(signal: AbortSignal | null, op: Op, step: string): Promise<string>;
  /**
   * Writes op's top-level attrs key (op.name) of the work item op.target
   * whole, fenced by op.if and carrying op.owner_message; a fence refusal
   * whose key already holds the value written is no failure.
   */
  attrs(signal: AbortSignal | null, op: Op): Promise<void>;
}

/** One write as a pass found or left it. */
export interface Outcome {
  op: string;
  verb: string;
  key: string;
  /** the reference the write produced (a filed work item's) */
  ref: string;
  /** a write the ledger already recorded done: the pass did not make it again */
  replayed: boolean;
}

/** A pass that ended on a failure: `outcomes` are the writes made (or replayed) before it. */
export class ExecuteError extends Error {
  readonly outcomes: Outcome[];
  constructor(message: string, outcomes: Outcome[], cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ExecuteError';
    this.outcomes = outcomes;
  }
}

/** A drop that ended on a ledger failure: `dropped` are the ids dropped before it. */
export class DropError extends Error {
  readonly dropped: string[];
  constructor(cause: Error, dropped: string[]) {
    super(cause.message, { cause });
    this.name = 'DropError';
    this.dropped = dropped;
  }
}

/**
 * Makes the pending writes of the step round (step, round) recorded on the
 * capsule's ledger, in declaration order, appending each one's execution
 * right after it; the writes the ledger records done are not made again, and
 * the ones a hand-off dropped are not made at all. The first failure ends
 * the pass: it is recorded and rejects naming the write (ExecuteError; the
 * ones after it stay pending for the replay). A round with no pending write
 * needs no sink.
 */
export async function execute(
  signal: AbortSignal | null,
  capsuleDir: string,
  step: string,
  round: GoInt,
  sink: Sink | null,
  opts: AppendOptions = {},
): Promise<Outcome[]> {
  const lines = await read(capsuleDir);
  return pass(capsuleDir, step, round, lines, pendingOps(lines, step, round), opts,
    sink && ((op, refs) => write(signal, sink, op, refs, step)));
}

async function pass(
  capsuleDir: string, step: string, round: GoInt, lines: Line[], ops: Op[], opts: AppendOptions,
  sink: ((op: Op, refs: Map<string, string>) => Promise<string>) | null,
): Promise<Outcome[]> {
  const execs = executions(lines);
  const done = (op: Op) => execs.get(op.id ?? '')?.outcome === ExecDone;
  if (!sink) {
    for (const op of ops) {
      if (!done(op)) throw new ExecuteError(`pendingwrites: no sink is bound to make write ${op.id ?? ''} (${op.verb})`, []);
    }
  }
  const refs = new Map<string, string>(); // a file's key → the reference it produced
  const out: Outcome[] = [];
  for (const op of ops) {
    const id = op.id ?? '';
    const e = execs.get(id);
    if (e && e.outcome === ExecDone) {
      if (op.verb === HubFile) refs.set(op.key ?? '', e.ref ?? '');
      out.push({ op: id, verb: op.verb, key: op.key ?? '', ref: e.ref ?? '', replayed: true });
      continue;
    }
    let ref = '';
    let werr: unknown;
    let failed = false;
    try {
      ref = await sink!(op, refs);
    } catch (err) {
      werr = err;
      failed = true;
    }
    const line: Partial<Line> & { kind: string } = {
      kind: KindExec, step, round, verb: VerbHubPrefix + op.verb, op: id, ref, outcome: ExecDone,
    };
    if (failed) {
      line.outcome = ExecFailed;
      line.ref = '';
      line.error = errorText(werr);
    }
    try {
      await append(capsuleDir, line, opts);
    } catch (aerr) {
      if (failed) {
        throw new ExecuteError(`write ${id} (${op.verb}): ${errorText(werr)} (and its failure is not recorded: ${errorText(aerr)})`, out, werr);
      }
      throw new ExecuteError(`write ${id} (${op.verb}) was made but its execution is not recorded: ${errorText(aerr)}`, out, aerr);
    }
    if (failed) throw new ExecuteError(`write ${id} (${op.verb}): ${errorText(werr)}`, out, werr);
    if (op.verb === HubFile) refs.set(op.key ?? '', ref);
    out.push({ op: id, verb: op.verb, key: op.key ?? '', ref, replayed: false });
  }
  return out;
}

interface CommentWrite {
  wi: string; ledgerSeq: number; step: string; round: number;
  decision: { action: string; target?: string; why: string; evidence?: string[]; perOwner?: string };
}

/** Station only. The guard ledger is the pending list; no step can declare a decision. */
export function decisionWrites(root: string, client: Pick<AihubClient, 'getWorkItemRaw' | 'addComment'>) {
  const tails = new Map<string, Promise<void>>();
  async function submit({ wi, ledgerSeq, step, round, decision }: CommentWrite) {
    const dir = join(root, wi);
    const key = `ledgerSeq=${ledgerSeq}`;
    const op = { id: `decision:${ledgerSeq}`, verb: 'comment', key, target: wi };
    await pass(dir, step, round, await read(dir), [op], {}, async () => {
      // A lost POST response leaves no local exec line. Comments are append-only.
      const raw = await client.getWorkItemRaw(wi);
      if (!raw) throw new Error('Missing work item');
      const { comments }: { comments: { body: string }[] } = JSON.parse(raw.toString());
      const marker = `[${key}] `;
      if (!comments.some(c => c.body.startsWith(marker))) {
        const { action, target, why, evidence, perOwner } = decision;
        const body = [
          `${marker}${step}@${round} → ${action}${target ? ` ${target}` : ''}`, why,
          evidence?.length && `证据：${evidence.join(', ')}`, perOwner && `用户消息：${perOwner}`,
        ].filter(Boolean).join('\n\n');
        await client.addComment(wi, { body });
      }
      return key;
    });
  }
  return {
    async enqueue(input: CommentWrite) {
      const next = (tails.get(input.wi) ?? Promise.resolve()).catch(() => {}).then(() => submit(input));
      tails.set(input.wi, next);
      try { await next; }
      finally { if (tails.get(input.wi) === next) tails.delete(input.wi); }
    },
  };
}

/**
 * Discards the pending writes of the step round (step, round) that are not
 * made yet: each gets an exec line of outcome dropped, so no later pass
 * makes it (a hand-off of fail, blocked, cancel, waive or rewind ends the
 * round's writes; workflow contract 4 §5.2). Answers the ids it dropped.
 */
export async function drop(capsuleDir: string, step: string, round: GoInt, why: string, opts: AppendOptions = {}): Promise<string[]> {
  const lines = await read(capsuleDir);
  const execs = executions(lines);
  const out: string[] = [];
  for (const op of pendingOps(lines, step, round)) {
    const id = op.id ?? '';
    if (execs.get(id)?.outcome === ExecDone) continue;
    try {
      await append(capsuleDir, { kind: KindExec, step, round, verb: VerbHubPrefix + op.verb, op: id, outcome: ExecDropped, error: why }, opts);
    } catch (e) {
      throw new DropError(e as Error, out);
    }
    out.push(id);
  }
  return out;
}

/** Makes one write through the sink, its key references resolved; step is the step whose round recorded it. */
async function write(signal: AbortSignal | null, sink: Sink, op: Op, refs: ReadonlyMap<string, string>, step: string): Promise<string> {
  const resolved = resolveRefs(op, refs);
  switch (resolved.verb) {
    case HubFile:
      return sink.file(signal, resolved, step);
    case HubAttrs:
      await sink.attrs(signal, resolved);
      return '';
    case HubWrapAttrs:
      return ''; // merged by the wrap (wrapAttrs), not written now
  }
  throw new Error(`no hub write ${diagnosticString(resolved.verb)}`);
}

/** The wrap attrs the capsule's executed writes carry, by name; a later write of a name replaces an earlier one. */
export function wrapAttrs(lines: readonly Line[]): Map<string, GoRawJSON | undefined> {
  const execs = executions(lines);
  const out = new Map<string, GoRawJSON | undefined>();
  for (const l of lines) {
    if (l.kind !== KindResult || l.outcome !== OutcomeOK) continue;
    for (const op of l.pending ?? []) {
      if (op.verb === HubWrapAttrs && execs.get(op.id ?? '')?.outcome === ExecDone) out.set(op.name ?? '', op.value);
    }
  }
  return out;
}
