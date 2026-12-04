// context.ts — Go: internal/polyforge/task/context.go (polyforge#286 dev.29 HX1, F12; cut-list M1).
//
// A one-shot task writes no transcript, so its context fill is counted from the records its stdout carries, through
// the same fold the step lane reads a session transcript with (Go sessionjsonl.ContextReader, D3a's port): a pi
// `message_end` is wrapped into the transcript's `message` entry, a claude `assistant` / `system` record is
// transcript-shaped already and only lacks a timestamp; both take the receive time. Everything else (turn markers,
// tool events, pi's in-flight message_update) is not part of the conversation's fill.
//
// The fold itself is the caller's (E8 passes D3a's ContextReader): this module owns the stream → transcript-entry
// mapping only, so it does not depend on the step ledger package.

import { goShapeFits, goTrimSpace, rawMember } from './gojson.ts';

/** The fold a ContextTracker feeds (Go *sessionjsonl.ContextReader: Feed, Context). */
export interface ContextFold<C> {
  /** Folds one transcript-shaped line and answers the context so far. */
  feed(line: string): C;
  /** The context so far. */
  context(): C;
}

/** The sessionjsonl harness name the fold is built for: "claude" for claude, "pi" for anything else (Go newContextTracker). */
export function contextFoldHarness(harness: string): 'claude' | 'pi' {
  return harness === 'claude' ? 'claude' : 'pi';
}

/** Go `t.UTC().Format(time.RFC3339Nano)`: the fraction without trailing zeros, none when it is zero. */
function rfc3339Nano(t: Date): string {
  const iso = t.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ
  const fraction = iso.slice(20, 23).replace(/0+$/, '');
  return `${iso.slice(0, 19)}${fraction ? `.${fraction}` : ''}Z`;
}

/**
 * The transcript-shaped line one stdout line stands for, stamped with now() where it carries no timestamp; null when
 * the line is not a record the fold consumes.
 */
export function contextEntry(harness: string, line: string, now: () => Date): string | null {
  const text = goTrimSpace(line);
  if (text === '' || text[0] !== '{') return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!goShapeFits(value, { type: 'string', message: 'raw', timestamp: 'string' })) return null;
  const rec = (value ?? {}) as Record<string, unknown>;
  if (harness === 'claude') {
    if (rec.type !== 'assistant' && rec.type !== 'system') return null;
    if (typeof rec.timestamp === 'string' && rec.timestamp !== '') return text;
    // a stream-json record has no timestamp; the receive time is the transcript entry's equivalent (Go re-marshals
    // the record as a map: its keys sorted)
    const fields: Record<string, unknown> = { ...rec, timestamp: rfc3339Nano(now()) };
    return JSON.stringify(Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]])));
  }
  if (rec.type !== 'message_end') return null;
  const message = rawMember(text, 'message');
  if (message === undefined || message === 'null') return null;
  return `{"type":"message","timestamp":${JSON.stringify(rfc3339Nano(now()))},"message":${message}}`;
}

/** Go contextTracker: folds one task attempt's stdout records into its context. One runner owns one tracker. */
export class ContextTracker<C> {
  readonly #harness: string;
  readonly #fold: ContextFold<C>;
  // now answers the receive time stamped on a record the stream carries none for.
  readonly #now: () => Date;

  constructor(harness: string, fold: ContextFold<C>, now: () => Date = () => new Date()) {
    this.#harness = harness;
    this.#fold = fold;
    this.#now = now;
  }

  /** Go feed: folds one stdout line; the context the folded records show, or null when the line was not consumed. */
  feed(line: string): { context: C } | null {
    const entry = contextEntry(this.#harness, line, this.#now);
    return entry === null ? null : { context: this.#fold.feed(entry) };
  }

  /** Go usage (without the window mapping, which is the fold's Context.Usage): the context so far. */
  context(): C {
    return this.#fold.context();
  }
}

/** Go newContextTracker; `now` defaults to the wall clock. */
export function newContextTracker<C>(harness: string, fold: ContextFold<C>, now?: () => Date): ContextTracker<C> {
  return new ContextTracker(harness, fold, now);
}
