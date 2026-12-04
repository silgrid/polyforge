// Go: internal/polyforge/driver/ask.go — the step's explicit "I need the owner" signal (`pf ask`) and the
// AWAITING-OWNER state it parks the step in (workflow contract v2, design §2.2 and §5.2, owner ruling Q9;
// polyforge#286 dev.29 D2d).
//
// An ask of the CURRENT dispatch that no reply closes parks the step: the running slot is released
// (cfg.ownerWait), supervision stops counting (StepOwnerWait), the awaiting_owner event carries the question
// verbatim, the process stays resident for the warm window, and the plan pass parks on the open ask (no dispatch,
// no stall clock) until a reply line closes it. parkedAskLocked is D2a's (driver/state).

import { capsule } from '@polyforge/pf-core';
import { fact } from '../loop/index.ts';
import { emit, limits, type DriverCore } from '../state/index.ts';
import { autoAnswer, recordAwaitingStart } from './autoanswer.ts';
import { sleepFor } from './internal.ts';

/**
 * EvAwaitingOwner is the driver event of a step parked on an open ask: `{step, spawn_n, ask_at, question_id,
 * question, resumed?}` — the question verbatim, question_id = ask_at, resumed: true when a restarted driver found
 * the ask still open.
 */
export const EvAwaitingOwner = 'awaiting_owner';

/** DefaultAskPoll is how often a running dispatch's asks.jsonl is re-read, in ms (Go: time.Second). */
export const DefaultAskPoll = 1000;

/**
 * Go: awaitingOwnerEnd — the dispatch wait's answer when the dispatch ended in the awaiting-owner state: its process
 * is gone with the ask still open. No failure: the loop books the wall up to `since`, runs the step-end hook and
 * parks on the ask (`instanceof AwaitingOwnerEnd`).
 */
export class AwaitingOwnerEnd extends Error {
  readonly ask: capsule.AskLine;
  /** when the dispatch was marked awaiting */
  readonly since: Date;

  constructor(ask: capsule.AskLine, since: Date) {
    super(`driver: step ${ask.step ?? ''} spawn ${String(ask.spawn ?? 0)} awaits the owner (ask ${ask.at ?? ''})`);
    this.name = 'AwaitingOwnerEnd';
    this.ask = ask;
    this.since = since;
  }
}

/** Go: askPoll — the dispatch poll interval of asks.jsonl in ms (cfg.askPollMs, else DefaultAskPoll). */
export function askPollMs(d: DriverCore): number {
  const ms = d.cfg.askPollMs ?? 0;
  return ms > 0 ? ms : DefaultAskPoll;
}

/** Go: askWarmWindow — the warm window a waiting process is kept for, in ms (limits().askWarmWindowMs). */
export function askWarmWindowMs(d: DriverCore): number {
  return limits(d).askWarmWindowMs;
}

/** Go: openAsk — the open ask of dispatch (stepID, n) in the capsule's record; null when none or unreadable. */
export async function openAsk(d: DriverCore, stepID: string, n: number): Promise<capsule.AskLine | null> {
  if (d.wi.capsuleDir === '') return null;
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(d.wi.capsuleDir);
  } catch {
    return null;
  }
  return capsule.openAsk(lines, stepID, n);
}

/** Go: parkedAsk — the open ask of the CURRENT dispatch (capsule.currentDispatch of d.exec), or null. */
export async function parkedAsk(d: DriverCore): Promise<capsule.AskLine | null> {
  const cur = await d.mu.run(() => capsule.currentDispatch(d.exec));
  if (cur === null) return null;
  return openAsk(d, cur.step, Number(cur.spawn));
}

/** Go: refreshParkedAsk — reads the current dispatch's open ask into d.parked. */
export async function refreshParkedAsk(d: DriverCore): Promise<void> {
  const ask = await parkedAsk(d);
  d.parked = ask;
}

/** Go: ownerWait — tells the runtime whether this work item's step waits on the owner (cfg.ownerWait). */
export function ownerWait(d: DriverCore, waiting: boolean): void {
  if (d.cfg.ownerWait) d.cfg.ownerWait(waiting);
}

/**
 * Go: markAwaitingOwner — the running dispatch (stepID, n) asked the owner: its T0 awaiting line, d.parked and
 * d.inputEventFor, the slot release, StepOwnerWait{waiting: true} and the awaiting_owner event, in that order.
 */
export async function markAwaitingOwner(d: DriverCore, stepID: string, n: number, ask: capsule.AskLine): Promise<void> {
  await recordAwaitingStart(d, stepID, n, ask);
  d.parked = ask;
  d.inputEventFor = ask.at ?? '';
  ownerWait(d, true);
  fact(d, { kind: 'step_owner_wait', step: stepID, spawnN: n, waiting: true, askAt: ask.at ?? '' });
  await emit(d, EvAwaitingOwner, {
    step: stepID,
    spawn_n: n,
    ask_at: ask.at ?? '',
    question_id: ask.at ?? '',
    question: ask.text ?? '',
  });
}

/**
 * Go: announceParkedAsk — the plan pass's announcement of a park on an open ask: the slot stays released, the
 * event re-announced once per life with resumed: true, StepWaitingHuman once per ask.
 */
export async function announceParkedAsk(d: DriverCore, ask: capsule.AskLine): Promise<void> {
  const at = ask.at ?? '';
  const step = d.exec.current_step ?? '';
  const n = d.spawnN;
  const announced = d.waitingAnnounced === at;
  d.waitingAnnounced = at;
  const reannounce = d.inputEventFor !== at;
  d.inputEventFor = at;
  d.parked = ask;
  ownerWait(d, true);
  if (reannounce) {
    await emit(d, EvAwaitingOwner, {
      step,
      spawn_n: n,
      ask_at: at,
      question_id: at,
      question: ask.text ?? '',
      resumed: true,
    });
  }
  if (announced || !d.cfg.link) return;
  d.cfg.link.fact({ kind: 'step_waiting_human', step, spawnN: n, questionId: at });
}

/**
 * Go: awaitParkedAsk — parks the loop while the current dispatch's ask stays open: re-reads the record every poll,
 * tries the automatic reply, and resolves when the ask closed, the state moved on, the driver failed or the
 * automatic reply answered it. Rejects with the signal's reason when the signal aborts (Go: ctx.Err()).
 */
export async function awaitParkedAsk(d: DriverCore, signal: AbortSignal, ask: capsule.AskLine): Promise<void> {
  for (;;) {
    const failed = d.failed !== null;
    const cur = await parkedAsk(d);
    if (failed || cur === null || cur.at !== ask.at) {
      d.parked = cur;
      return; // plan re-reads the state
    }
    if (await autoAnswer(d, cur)) return; // the ask is answered: plan re-reads and resumes the step
    if (signal.aborted) throw signal.reason;
    // Go: select { <-ctx.Done(), <-d.wake, <-timer } — the first of the three ends the wait
    const round = new AbortController();
    const onAbort = (): void => round.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([d.wake.wait(round.signal), sleepFor(askPollMs(d), round.signal)]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      round.abort();
    }
    if (signal.aborted) throw signal.reason;
  }
}
