// relay.ts — Go: internal/polyforge/driver/relay.go, the parts lane D2b took over (polyforge#286 dev.29 D2b): the
// owner-message framing (ownerMessageText :316-330, renderOwnerMessages :335-345) the prompt's continuation and the
// live relay share; the delivery watch (:575-691) the spawn adapter feeds from the step's stdout and the relay
// reads; the relayRun face (:306-314) the adapter's run implements; the two delivery-proof names (:84-85). The
// relay state machine itself (relayRequest, relayState, awaitDispatch's relay arm) is D2d's.

import type { capsule } from '@polyforge/pf-core';
import type { Delivery, Message } from '../../spawn/index.ts';
import { WakeUp } from '../../supervise/index.ts';

/** The proof a claude message reached the model: its command's `started` lifecycle record. */
export const confirmedLifecycle = 'lifecycle_started';
/** The proof a pi message reached the model: its marker in a user message_start record. */
export const confirmedUser = 'user_message';

/**
 * Go: ownerMessageText — one recorded owner message framed for delivery: a neutral first line naming who speaks
 * (and, for a reply, the ask it answers by its stamp), then the owner's words verbatim; key = the line's `at`.
 */
export function ownerMessageText(l: capsule.AskLine): Message {
  void l;
  throw new Error('unimplemented: ownerMessageText');
}

/**
 * Go: renderOwnerMessages — the undelivered owner messages a resumed session's first message carries: exactly what
 * a live delivery would have sent (messageText of each framed message), one after another, blank-line separated.
 */
export function renderOwnerMessages(lines: readonly capsule.AskLine[] | null | undefined): string {
  void lines;
  throw new Error('unimplemented: renderOwnerMessages');
}

/**
 * Go: deliveryWatch — follows one dispatch's stdout records for the delivery proofs: claude's command_lifecycle
 * `started` records (by command uuid), pi's user message_start records (the markers inside the raw content), and
 * the dispatch's first turn start (claude system/init, pi agent_start). feed is cheap and never blocks; `notify`
 * is woken (capacity one) on every change.
 */
export class DeliveryWatch {
  readonly harness: string;
  /** Go: the watch's `notify chan struct{}` (capacity 1). */
  readonly notify: WakeUp;

  constructor(harness: string) {
    this.harness = harness;
    this.notify = new WakeUp();
    throw new Error('unimplemented: DeliveryWatch');
  }

  /** Reads one stdout line (the adapter's record tap). */
  feed(line: string): void {
    void line;
    throw new Error('unimplemented: DeliveryWatch.feed');
  }

  /**
   * Go: confirmed — whether the message keyed by key, sent as harness command commandID, was observed: the proof's
   * name (confirmedUser, confirmedLifecycle), or null.
   */
  confirmed(key: string, commandID: string): string | null {
    void key, commandID;
    throw new Error('unimplemented: DeliveryWatch.confirmed');
  }

  /** Go: turnStarted — the dispatch's first turn began. */
  turnStarted(): boolean {
    throw new Error('unimplemented: DeliveryWatch.turnStarted');
  }
}

/** Go: newDeliveryWatch. */
export function newDeliveryWatch(harness: string): DeliveryWatch {
  return new DeliveryWatch(harness);
}

/** Go: markerKeys — every delivery key whose marker `[pf-msg:<key>]` appears in text, in order. */
export function markerKeys(text: string): string[] {
  void text;
  throw new Error('unimplemented: markerKeys');
}

/**
 * RelayRun is the face of a StepRun whose process takes owner messages (Go relayRun, the production stepRun): the
 * harness's message channel (a rejection when the harness process takes no later message), the dispatch's delivery
 * watch, and the owner messages the dispatch's first prompt carried.
 */
export interface RelayRun {
  sendMessage(signal: AbortSignal, m: Message): Promise<Delivery>;
  deliveryWatch(): DeliveryWatch | null;
  carriedMessages(): capsule.AskLine[] | null;
}
