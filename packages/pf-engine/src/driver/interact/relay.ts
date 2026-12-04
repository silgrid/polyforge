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

import type { capsule } from '@polyforge/pf-core';
import type { protocol } from '@polyforge/pf-core/contract';
import type { driver } from '../../seams/index.ts';
import type { Delivery } from '../../spawn/index.ts';
import type { WakeUp } from '../../supervise/index.ts';
import type { RelayRun } from '../prompt/index.ts';
import type { DriverCore, RelayRequest } from '../state/index.ts';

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
  void err;
  throw new Error('unimplemented: isInvalidOwnerMessage');
}

/** Go: errors.Is(err, ErrParked). */
export function isParked(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: isParked');
}

/**
 * OwnerMessageError is every rejection of ownerMessage: Go's (ack, err) pair — `ack` is what Go returned beside the
 * error (the zero ack before the record, `ack.at` set once the line was recorded; the station answers the latter
 * "accepted" with the refusal as its note). `message` is Go's err.Error(); `cause` the wrapped error.
 */
export class OwnerMessageError extends Error {
  readonly ack: protocol.OwnerMessageAck;

  constructor(message: string, ack: protocol.OwnerMessageAck, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OwnerMessageError';
    this.ack = ack;
  }
}

/**
 * Go: ValidateOwnerMessage — throws (an error whose cause is ErrInvalidOwnerMessage, Go's text) for empty words or
 * more than capsule.MaxOwnerMessageBytes UTF-8 bytes.
 */
export function validateOwnerMessage(text: string): void {
  void text;
  throw new Error('unimplemented: validateOwnerMessage');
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
  void capsuleDir, step, n, text, by, at;
  throw new Error('unimplemented: ownerMessageLine');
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
  void capsuleDir, step, n, text, by, at;
  throw new Error('unimplemented: recordOwnerMessage');
}

/** Go: OwnerMessageEvent — the owner_message event body of a recorded line (the words verbatim). */
export function ownerMessageEvent(line: capsule.AskLine): Record<string, unknown> {
  void line;
  throw new Error('unimplemented: ownerMessageEvent');
}

/**
 * Go: (*Driver).OwnerMessage — relays one owner message to the current step's agent: the record line (under
 * d.askWriteMu) and the event first, crash point `driver.owner_message:<step>`, then the delivery. Every rejection
 * is an OwnerMessageError (see there); refusals with nothing written: invalid shape (ErrInvalidOwnerMessage), no
 * capsule, a failed driver, a blocked workflow (ErrParked), a terminal one, no step in progress under a dispatch.
 */
export async function ownerMessage(d: DriverCore, signal: AbortSignal, text: string, by: string): Promise<protocol.OwnerMessageAck> {
  void d, signal, text, by;
  throw new Error('unimplemented: ownerMessage');
}

/** newRelayRequest is one owner message handed to the live dispatch's wait loop (taken/confirmed unsettled). */
export function newRelayRequest(line: capsule.AskLine): RelayRequest {
  void line;
  throw new Error('unimplemented: newRelayRequest');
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
    throw new Error('unimplemented: RelayState.notify');
  }

  /** Go: carries — whether the dispatch's prompt carried the message stamped msgAt. */
  carries(msgAt: string): boolean {
    void msgAt;
    throw new Error('unimplemented: RelayState.carries');
  }
}

/** Go: undeliveredMessages — the step's owner messages no delivered line names; null for no capsule or an unreadable record. */
export async function undeliveredMessages(d: DriverCore, stepID: string): Promise<capsule.AskLine[] | null> {
  void d, stepID;
  throw new Error('unimplemented: undeliveredMessages');
}

/** Go: deliveredMessage — whether a delivered line names the message stamped msgAt (false when unreadable). */
export async function deliveredMessage(d: DriverCore, msgAt: string): Promise<boolean> {
  void d, msgAt;
  throw new Error('unimplemented: deliveredMessage');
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
  void d, line, n, disposition, confirmedBy, commandID;
  throw new Error('unimplemented: markDelivered');
}

/** Go: noteMessageResume — the step's next dispatch resumes its conversation with the owner messages alone. */
export function noteMessageResume(d: DriverCore, stepID: string): void {
  void d, stepID;
  throw new Error('unimplemented: noteMessageResume');
}

/**
 * Go: takeMessageResume — answers and clears the note for the step about to dispatch, or (no note) derives the same
 * fact from the capsule's records (endedAwaitingOwner reads the spawn journal, the call ledger and asks.jsonl).
 * Async: D2c/interface.md §4 expected a boolean; the record fallback is file I/O.
 */
export async function takeMessageResume(d: DriverCore, stepID: string): Promise<boolean> {
  void d, stepID;
  throw new Error('unimplemented: takeMessageResume');
}

/** Go: setLive — records (or clears, n = 0) the dispatch whose wait loop takes relay requests. */
export function setLive(d: DriverCore, stepID: string, n: number): void {
  void d, stepID, n;
  throw new Error('unimplemented: setLive');
}

/**
 * Go: newRelayState — opens the dispatch's relay over run (a run without the RelayRun face confirms nothing here)
 * and sets the dispatch live.
 */
export function newRelayState(d: DriverCore, run: driver.StepRun, stepID: string, n: number): RelayState {
  void d, run, stepID, n;
  throw new Error('unimplemented: newRelayState');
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
  void d, signal, rl, req, awaiting, leaveAwaiting;
  throw new Error('unimplemented: relayTake');
}

/**
 * Go: relayConfirm — marks every pending delivery whose marker the watch observed, and the prompt-carried messages
 * once the dispatch's first turn started.
 */
export async function relayConfirm(d: DriverCore, rl: RelayState): Promise<void> {
  void d, rl;
  throw new Error('unimplemented: relayConfirm');
}
