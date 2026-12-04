// Go: internal/polyforge/driver/relay.go — the owner-message relay (workflow contract v2, design §2.2 and §5.2,
// orchestration O-9; polyforge#286 dev.29 D2d). The owner talks to the CURRENT step's agent at any time: the
// message is appended to runtime-state/asks.jsonl first (a reply while an ask of the current dispatch is open, a
// message otherwise) and the owner_message event emitted; then a live dispatch takes it through the harness's own
// message channel, or — no live process — the plan pass resumes the session with it in the first prompt. A message
// counts as DELIVERED only when its marker is observed in the harness's stream (the delivery watch).
//
// Not here (D2b, driver/prompt): ownerMessageText, renderOwnerMessages, the delivery watch, the RelayRun face and
// the two delivery-proof names; relayRequest/relayTaken's shapes are D2a's (driver/state RelayRequest,
// RelayTaken). Go's relay channel is unbuffered — a request the sender gave up on before the loop took it never
// happened; TS's d.relay queue holds it, so relayTake drops (silently, without an answer) a request whose sender
// already gave up.

import { capsule } from '@polyforge/pf-core';
import { gotext } from '@polyforge/pf-core/config';
import type { protocol } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import type { driver } from '../../seams/index.ts';
import type { Delivery } from '../../spawn/index.ts';
import type { WakeUp } from '../../supervise/index.ts';
import { fact } from '../loop/index.ts';
import { ownerMessageText, type RelayRun } from '../prompt/index.ts';
import {
  StatusBlocked,
  emit,
  isTerminalStatus,
  stamp,
  stepOf,
  wakeLoopLocked,
  type DriverCore,
  type RelayRequest,
  type RelayTaken,
} from '../state/index.ts';
import { ownerWait } from './ask.ts';
import { WrappedError } from '@polyforge/pf-core/errors';
import { errText, hasCause, wrapText } from './internal.ts';
import { endedAwaitingOwner } from './wake.ts';

/**
 * Go's unbuffered relay channel, on TS's queue: a request the loop has taken (relayTake started on it) is
 * `received`; one whose sender gave up before that is `abandoned` — Go's send never happened, so relayTake drops it
 * without an answer. The sender decides and the receiver checks on one event loop, so the two never both hold.
 */
const received = new WeakSet<RelayRequest>();
const abandoned = new WeakSet<RelayRequest>();

/** The zero OwnerMessageAck (Go's protocol.OwnerMessageAck{}): what a refusal before the record answers beside it. */
function zeroAck(): protocol.OwnerMessageAck {
  return { status: '', at: '', kind: '', step: '', spawn_n: 0, delivered: false };
}

/** A StepRun with the RelayRun face (Go: `run.(relayRun)`). */
function relayRunOf(run: driver.StepRun): RelayRun | null {
  const r = run as Partial<RelayRun>;
  return typeof r.sendMessage === 'function' && typeof r.deliveryWatch === 'function' && typeof r.carriedMessages === 'function'
    ? (run as unknown as RelayRun)
    : null;
}

/** Go: relayRequest.answer — the first answer wins (Go: a non-blocking send into a buffer of one). */
function answer(req: RelayRequest, t: Partial<RelayTaken>): void {
  req.taken.resolve({ delivery: t.delivery ?? { commandID: '', disposition: '' }, dropped: t.dropped ?? false, err: t.err ?? null });
}

/** The first of: the promise, ms elapsing, the signal aborting. */
async function firstOf<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<{ value: T } | 'timeout' | 'abort'> {
  if (signal.aborted) return 'abort';
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      p.then((value) => ({ value })),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), ms);
      }),
      new Promise<'abort'>((resolve) => {
        onAbort = () => resolve('abort');
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** EvOwnerMessage: an owner message was recorded for the current step — `{at, step, spawn_n, kind, ask_at?, by, text}`. */
export const EvOwnerMessage = 'owner_message';
/**
 * EvDelivered: an owner message reached the step's conversation — `{at, msg_at, step, spawn_n, kind, disposition,
 * confirmed_by, command_id?}`.
 */
export const EvDelivered = 'delivered';

/** The disposition of a message a resumed session's first prompt carried. */
export const dispositionPrompt = 'prompt';
/** The proof a prompt-carried message was taken: the dispatch's first turn started. */
export const confirmedTurn = 'turn_started';

/** How long the harness may take to acknowledge a message, in ms. */
export const relayAckBound = 15_000;
/** How long a caller waits for a live dispatch to take its request, in ms. */
export const relayTakeBound = 20_000;
/** How long a caller waits for the delivery confirmation before answering "accepted, confirmation pending", in ms. */
export const relayConfirmBound = 3_000;

/** The disposition of a message no live process took: the plan pass resumes the session with it. */
export const dispositionResume = 'resume';

/**
 * Go: ErrInvalidOwnerMessage — marks an owner message refused for its own shape (empty, over
 * capsule.MaxOwnerMessageBytes, the reserved automatic-reply identity): the station answers DAEMON-400. Compare with
 * isInvalidOwnerMessage (the wrapping errors carry it on their `cause` chain).
 */
export const ErrInvalidOwnerMessage: Error = new Error('invalid owner message');

/**
 * Go: ErrParked — marks an owner message the live driver refused because its workflow is parked blocked: nothing
 * was written; the station takes the message through the park's wake. Compare with isParked.
 */
export const ErrParked: Error = new Error('the workflow is parked');

/** Go: errors.Is(err, ErrInvalidOwnerMessage). */
export function isInvalidOwnerMessage(err: unknown): boolean {
  return hasCause(err, ErrInvalidOwnerMessage);
}

/** Go: errors.Is(err, ErrParked). */
export function isParked(err: unknown): boolean {
  return hasCause(err, ErrParked);
}

/**
 * OwnerMessageError is every rejection of ownerMessage: Go's (ack, err) pair — `ack` is what Go returned beside the
 * error (the zero ack before the record, `ack.at` set once the line was recorded; the station answers the latter
 * "accepted" with the refusal as its note). `message` is Go's err.Error(); `cause` the wrapped error.
 */
export class OwnerMessageError extends WrappedError {
  readonly ack: protocol.OwnerMessageAck;

  /** A WrappedError (K0's %w: asError and every isX helper reach options.cause) whose message is exactly message. */
  constructor(message: string, ack: protocol.OwnerMessageAck, options?: ErrorOptions) {
    super('', options?.cause);
    this.message = message;
    this.name = 'OwnerMessageError';
    this.ack = ack;
  }
}

/**
 * Go: ValidateOwnerMessage — throws (an error whose cause is ErrInvalidOwnerMessage, Go's text) for empty words or
 * more than capsule.MaxOwnerMessageBytes UTF-8 bytes.
 */
export function validateOwnerMessage(text: string): void {
  if (gotext.trimSpace(text) === '') {
    throw wrapText(`driver: ${ErrInvalidOwnerMessage.message}: an owner message needs text`, ErrInvalidOwnerMessage);
  }
  const n = gotext.goLen(text);
  if (n > capsule.MaxOwnerMessageBytes) {
    throw wrapText(`driver: ${ErrInvalidOwnerMessage.message}: an owner message is at most ${capsule.MaxOwnerMessageBytes} bytes (got ${n})`, ErrInvalidOwnerMessage);
  }
}

/** The refusal of the daemon's reserved automatic-reply identity as a normal answer's author. */
function reservedIdentity(by: string): Error {
  return wrapText(`driver: ${ErrInvalidOwnerMessage.message}: ${gotext.goQuote(by)} is the daemon's reserved automatic-reply identity; a normal answer may not record it`, ErrInvalidOwnerMessage);
}

/**
 * Go: OwnerMessageLine — the asks.jsonl line of one owner message to dispatch n of step stamped at, as the record
 * reads now (a reply naming the ask when one of that dispatch is open, else a message); by "" records "owner".
 * Nothing is written. Rejects for the reserved identity (ErrInvalidOwnerMessage) and an unreadable record.
 */
export async function ownerMessageLine(
  capsuleDir: string,
  step: string,
  n: number,
  text: string,
  by: string,
  at: string,
): Promise<capsule.AskLine> {
  if (by === '') by = 'owner';
  if (by === capsule.AutoAnswerBy) throw reservedIdentity(by);
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(capsuleDir);
  } catch (err) {
    throw new WrappedError(`driver: the ask record is unreadable: `, err);
  }
  const line: capsule.AskLine = { at, step, spawn: n, kind: capsule.AskKindMessage, text, by };
  const open = capsule.openAsk(lines, step, n);
  if (open !== null) {
    line.kind = capsule.AskKindReply;
    line.ask_at = open.at ?? '';
  }
  return line;
}

/** Go: RecordOwnerMessage — appends ownerMessageLine's line to the capsule's asks.jsonl and answers it. */
export async function recordOwnerMessage(
  capsuleDir: string,
  step: string,
  n: number,
  text: string,
  by: string,
  at: string,
): Promise<capsule.AskLine> {
  const line = await ownerMessageLine(capsuleDir, step, n, text, by, at);
  try {
    await capsule.appendAsk(capsuleDir, line);
  } catch (err) {
    throw new WrappedError(`driver: the owner message was not recorded (nothing delivered): `, err);
  }
  return line;
}

/** Go: OwnerMessageEvent — the owner_message event body of a recorded line (the words verbatim). */
export function ownerMessageEvent(line: capsule.AskLine): Record<string, unknown> {
  const body: Record<string, unknown> = {
    at: line.at ?? '',
    step: line.step ?? '',
    spawn_n: Number(line.spawn ?? 0),
    kind: line.kind ?? '',
    by: line.by ?? '',
    text: line.text ?? '',
  };
  if (line.ask_at) body.ask_at = line.ask_at;
  return body;
}

/**
 * Go: (*Driver).OwnerMessage — relays one owner message to the current step's agent: the record line (under
 * d.askWriteMu) and the event first, crash point `driver.owner_message:<step>`, then the delivery. Every rejection
 * is an OwnerMessageError (see there); refusals with nothing written: invalid shape (ErrInvalidOwnerMessage), no
 * capsule, a failed driver, a blocked workflow (ErrParked), a terminal one, no step in progress under a dispatch.
 */
export async function ownerMessage(d: DriverCore, signal: AbortSignal, text: string, by: string): Promise<protocol.OwnerMessageAck> {
  try {
    validateOwnerMessage(text);
  } catch (err) {
    throw new OwnerMessageError(errText(err), zeroAck(), { cause: err });
  }
  if (by === capsule.AutoAnswerBy) {
    const err = reservedIdentity(by);
    throw new OwnerMessageError(err.message, zeroAck(), { cause: err });
  }
  if (d.wi.capsuleDir === '') throw new OwnerMessageError('driver: no capsule to record the owner message in', zeroAck());
  const state = await d.mu.run(() => {
    const cur = d.exec.current_step ?? '';
    return { failed: d.failed, status: d.exec.workflow_status ?? '', cur, st: stepOf(d.exec, cur) };
  });
  if (state.failed !== null) {
    throw new OwnerMessageError(`driver: the driver failed; no step agent to talk to: ${errText(state.failed)}`, zeroAck(), {
      cause: state.failed,
    });
  }
  const { status, cur, st } = state;
  if (status === StatusBlocked) {
    throw new OwnerMessageError(
      `driver: ${ErrParked.message} (step ${gotext.goQuote(cur)}): the message wakes it through the park's door`,
      zeroAck(),
      { cause: ErrParked },
    );
  }
  if (isTerminalStatus(status)) {
    throw new OwnerMessageError(`driver: the workflow is ${status}; no step agent to talk to`, zeroAck());
  }
  if (cur === '' || st === null || st.status !== capsule.StepInProgress || Number(st.dispatch ?? 0) === 0) {
    throw new OwnerMessageError(`driver: no step agent is running or waiting for the owner (step ${gotext.goQuote(cur)})`, zeroAck());
  }
  const step = cur;
  const n = Number(st.dispatch);
  // The record's read-check-append is one serialized section with the daemon's automatic reply (polyforge#239):
  // whoever appends first wins, and the loser writes nothing extra.
  let line: capsule.AskLine;
  try {
    line = await d.askWriteMu.run(() => recordOwnerMessage(d.wi.capsuleDir, step, n, text, by, stamp(d)));
  } catch (err) {
    throw new OwnerMessageError(errText(err), zeroAck(), { cause: err });
  }
  await emit(d, EvOwnerMessage, ownerMessageEvent(line));
  crashAt('driver.owner_message:' + step);
  const res: protocol.OwnerMessageAck = {
    status: 'accepted',
    at: line.at ?? '',
    kind: line.kind ?? '',
    step,
    spawn_n: n,
    delivered: false,
  };
  if (line.ask_at) res.ask_at = line.ask_at;

  // the delivery: a live dispatch takes the request itself (its wait loop owns the process); none alive — the warm
  // window ran out, the driver is between dispatches — and the plan pass resumes the session with the message in
  // its first prompt
  const live = d.liveStep === step && d.liveSpawn > 0;
  if (!live) {
    res.disposition = dispositionResume;
    wakeLoopLocked(d);
    return res;
  }
  const req = newRelayRequest(line);
  d.relay.push(req);
  const took = await firstOf(req.taken.promise, relayTakeBound, signal);
  if (took === 'timeout' || took === 'abort') {
    if (!received.has(req)) abandoned.add(req); // Go: the send never happened
    if (took === 'abort') throw new OwnerMessageError(errText(signal.reason), res, { cause: signal.reason });
    res.disposition = dispositionResume; // the dispatch did not take it: the next pass carries it
    return res;
  }
  const t = took.value;
  if (t.err !== null) {
    // recorded, not delivered: the step's next dispatch carries it
    res.disposition = dispositionResume;
    throw new OwnerMessageError(
      `driver: the step process did not take the message (it is recorded; the next dispatch carries it): ${errText(t.err)}`,
      res,
      { cause: t.err },
    );
  }
  if (t.dropped) {
    res.disposition = dispositionResume;
    return res;
  }
  res.disposition = t.delivery.disposition;
  const confirmed = await firstOf(req.confirmed.promise, relayConfirmBound, signal);
  if (typeof confirmed === 'object') res.delivered = true;
  return res;
}

/** newRelayRequest is one owner message handed to the live dispatch's wait loop (taken/confirmed unsettled). */
export function newRelayRequest(line: capsule.AskLine): RelayRequest {
  return { line, taken: Promise.withResolvers<RelayTaken>(), confirmed: Promise.withResolvers<void>() };
}

/** Go: pendingDelivery — a message the harness accepted whose marker is not yet observed. */
export interface PendingDelivery {
  line: capsule.AskLine;
  delivery: Delivery;
  /** null for a prompt-carried message */
  req: RelayRequest | null;
}

/**
 * Go: relayState — one dispatch's relay bookkeeping (owned by the dispatch wait): the run's message channel and
 * watch (null when the run takes no messages), the messages its prompt carried, the live deliveries awaiting their
 * marker. Built by newRelayState.
 */
export class RelayState {
  run: RelayRun | null;
  stepID: string;
  n: number;
  carried: capsule.AskLine[] | null;
  pending: PendingDelivery[];

  constructor(run: RelayRun | null, stepID: string, n: number, carried: capsule.AskLine[] | null) {
    this.run = run;
    this.stepID = stepID;
    this.n = n;
    this.carried = carried;
    this.pending = [];
  }

  /** Go: notify — the delivery watch's change wake-up (null without a watch). */
  notify(): WakeUp | null {
    if (this.run === null) return null;
    const w = this.run.deliveryWatch();
    return w ? w.notify : null;
  }

  /** Go: carries — whether the dispatch's prompt carried the message stamped msgAt. */
  carries(msgAt: string): boolean {
    return (this.carried ?? []).some((l) => l.at === msgAt);
  }
}

/** Go: undeliveredMessages — the step's owner messages no delivered line names; null for no capsule or an unreadable record. */
export async function undeliveredMessages(d: DriverCore, stepID: string): Promise<capsule.AskLine[] | null> {
  if (d.wi.capsuleDir === '') return null;
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(d.wi.capsuleDir);
  } catch {
    return null;
  }
  return capsule.undelivered(lines, stepID);
}

/** Go: deliveredMessage — whether a delivered line names the message stamped msgAt (false when unreadable). */
export async function deliveredMessage(d: DriverCore, msgAt: string): Promise<boolean> {
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(d.wi.capsuleDir);
  } catch {
    return false;
  }
  return lines.some((l) => l.kind === capsule.AskKindDelivered && l.msg_at === msgAt);
}

/**
 * Go: markDelivered — the delivered line (the record first), then the delivered event. A failed append marks
 * nothing (reported on stderr) and resolves false.
 */
export async function markDelivered(
  d: DriverCore,
  line: capsule.AskLine,
  n: number,
  disposition: string,
  confirmedBy: string,
  commandID: string,
): Promise<boolean> {
  try {
    await capsule.appendAsk(d.wi.capsuleDir, {
      at: stamp(d),
      step: line.step ?? '',
      spawn: n,
      kind: capsule.AskKindDelivered,
      msg_at: line.at ?? '',
    });
  } catch (err) {
    process.stderr.write(`driver: ${d.wi.id}: delivered line not appended (the message is replayed by the next dispatch): ${errText(err)}\n`);
    return false;
  }
  const body: Record<string, unknown> = {
    at: line.at ?? '',
    msg_at: line.at ?? '',
    step: line.step ?? '',
    spawn_n: n,
    kind: line.kind ?? '',
    disposition,
    confirmed_by: confirmedBy,
  };
  if (commandID !== '') body.command_id = commandID;
  await emit(d, EvDelivered, body);
  return true;
}

/** Go: noteMessageResume — the step's next dispatch resumes its conversation with the owner messages alone. */
export function noteMessageResume(d: DriverCore, stepID: string): void {
  d.messageResume = stepID;
}

/**
 * Go: takeMessageResume — answers and clears the note for the step about to dispatch, or (no note) derives the same
 * fact from the capsule's records (endedAwaitingOwner reads the spawn journal, the call ledger and asks.jsonl).
 * Async: D2c/interface.md §4 expected a boolean; the record fallback is file I/O.
 */
export async function takeMessageResume(d: DriverCore, stepID: string): Promise<boolean> {
  const ok = d.messageResume === stepID;
  d.messageResume = '';
  if (ok) return true;
  return endedAwaitingOwner(d.wi.capsuleDir, stepID, await undeliveredMessages(d, stepID));
}

/** Go: setLive — records (or clears, n = 0) the dispatch whose wait loop takes relay requests. */
export function setLive(d: DriverCore, stepID: string, n: number): void {
  d.liveStep = stepID;
  d.liveSpawn = n;
}

/**
 * Go: newRelayState — opens the dispatch's relay over run (a run without the RelayRun face confirms nothing here)
 * and sets the dispatch live.
 */
export function newRelayState(d: DriverCore, run: driver.StepRun, stepID: string, n: number): RelayState {
  const rr = relayRunOf(run);
  const rl = new RelayState(rr, stepID, n, rr === null ? null : rr.carriedMessages());
  setLive(d, stepID, n);
  return rl;
}

/**
 * Go: relayTake — delivers one relay request into the live process. A request not this step's, carried by the
 * prompt, or already delivered is answered dropped (resolves true); one whose sender gave up before it was taken
 * is dropped silently (true: Go's send never happened). Resolves false when the live process did not take it (no
 * message channel, a refusal, no acknowledgement within relayAckBound).
 */
export async function relayTake(
  d: DriverCore,
  signal: AbortSignal,
  rl: RelayState,
  req: RelayRequest,
  awaiting: boolean,
  leaveAwaiting: () => void,
): Promise<boolean> {
  if (abandoned.has(req)) return true; // the sender gave up before the loop took it: Go's send never happened
  received.add(req);
  const line = req.line;
  if (line.step !== rl.stepID || rl.carries(line.at ?? '') || (await deliveredMessage(d, line.at ?? ''))) {
    answer(req, { dropped: true });
    return true;
  }
  if (rl.run === null) {
    answer(req, { err: new Error('the step process takes no later message') });
    return false;
  }
  let dl: Delivery;
  try {
    dl = await rl.run.sendMessage(AbortSignal.any([signal, AbortSignal.timeout(relayAckBound)]), ownerMessageText(line));
  } catch (err) {
    answer(req, { err: err instanceof Error ? err : new Error(String(err)) });
    return false;
  }
  if (awaiting) {
    leaveAwaiting();
    ownerWait(d, false);
    fact(d, { kind: 'step_owner_wait', step: rl.stepID, spawnN: rl.n, waiting: false });
    d.parked = null; // the ask is replied: the dispatch is unsettled again
  }
  rl.pending.push({ line, delivery: dl, req });
  answer(req, { delivery: dl });
  await relayConfirm(d, rl);
  return true;
}

/**
 * Go: relayConfirm — marks every pending delivery whose marker the watch observed, and the prompt-carried messages
 * once the dispatch's first turn started.
 */
export async function relayConfirm(d: DriverCore, rl: RelayState): Promise<void> {
  if (rl.run === null) return;
  const w = rl.run.deliveryWatch();
  if (!w) return;
  if (rl.carried !== null && rl.carried.length > 0 && w.turnStarted()) {
    const carried = rl.carried;
    rl.carried = null;
    for (const l of carried) await markDelivered(d, l, rl.n, dispositionPrompt, confirmedTurn, '');
  }
  const batch = rl.pending;
  rl.pending = [];
  const kept: PendingDelivery[] = [];
  for (const p of batch) {
    const how = w.confirmed(p.line.at ?? '', p.delivery.commandID);
    if (how === null) {
      kept.push(p);
      continue;
    }
    if ((await markDelivered(d, p.line, rl.n, p.delivery.disposition, how, p.delivery.commandID)) && p.req !== null) {
      p.req.confirmed.resolve();
    }
  }
  rl.pending = [...kept, ...rl.pending];
}
