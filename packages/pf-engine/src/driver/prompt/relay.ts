// relay.ts — Go: internal/polyforge/driver/relay.go, the parts lane D2b took over (polyforge#286 dev.29 D2b): the
// owner-message framing (ownerMessageText :316-330, renderOwnerMessages :335-345) the prompt's continuation and the
// live relay share; the delivery watch (:575-691) the spawn adapter feeds from the step's stdout and the relay
// reads; the relayRun face (:306-314) the adapter's run implements; the two delivery-proof names (:84-85). The
// relay state machine itself (relayRequest, relayState, awaitDispatch's relay arm) is D2d's.

import type { AskLine } from '../../../../execution/src/capsule/index.ts';
import { type GoRawJSON } from '../../../../kernel/src/index.ts';
import { decode, go, type GoType } from '../../../../contract/index.ts';
import { Claude } from '../../../../session/src/harness/index.ts';
import { DispositionStarted, type Delivery } from '../../../../session/src/index.ts';
import { messageText, type Message } from '../../../../session/src/spawn/index.ts';
import { WakeUp } from '../../../../session/src/supervise/index.ts';

/** The proof a claude message reached the model: its command's `started` lifecycle record. */
export const confirmedLifecycle = 'lifecycle_started';
/** The proof a pi message reached the model: its marker in a user message_start record. */
export const confirmedUser = 'user_message';

/**
 * Go: ownerMessageText — one recorded owner message framed for delivery: a neutral first line naming who speaks
 * then the owner's words verbatim; key = the line's `at`.
 */
export function ownerMessageText(l: AskLine): Message {
  let head = 'Owner message';
  if (l.by) head += ' from ' + l.by;
  return { key: l.at ?? '', text: head + ':\n' + (l.text ?? '') };
}

/**
 * Go: renderOwnerMessages — the undelivered owner messages a resumed session's first message carries: exactly what
 * a live delivery would have sent (messageText of each framed message), one after another, blank-line separated.
 */
export function renderOwnerMessages(lines: readonly AskLine[] | null | undefined): string {
  return (lines ?? []).map((l) => messageText(ownerMessageText(l))).join('\n\n');
}

/** The part of a stdout record the watch reads (Go: feed's anonymous struct). */
interface WatchRecord {
  type?: string;
  subtype?: string;
  command_uuid?: string;
  state?: string;
  message?: { role?: string; content?: GoRawJSON };
}
const WatchRecord: GoType<WatchRecord> = go.struct('driver.deliveryWatchRecord', () => [
  go.field('type', go.string),
  go.field('subtype', go.string),
  go.field('command_uuid', go.string),
  go.field('state', go.string),
  go.field(
    'message',
    go.struct('driver.deliveryWatchMessage', () => [go.field('role', go.string), go.field('content', go.raw)]),
  ),
]);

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
  #turn = false;
  /** claude: command uuids handed to the model */
  readonly #started = new Set<string>();
  /** pi: delivery keys seen in a user message */
  readonly #markers = new Set<string>();

  constructor(harness: string) {
    this.harness = harness;
    this.notify = new WakeUp();
  }

  /** Reads one stdout line (the adapter's record tap). */
  feed(line: string): void {
    let rec: WatchRecord | undefined;
    try {
      rec = decode(WatchRecord, line);
    } catch {
      return;
    }
    if (!rec || !rec.type) return;
    let changed = false;
    switch (rec.type) {
      case 'command_lifecycle': {
        const id = rec.command_uuid ?? '';
        if (rec.state === DispositionStarted && id !== '' && !this.#started.has(id)) {
          this.#started.add(id);
          changed = true;
        }
        break;
      }
      case 'system':
        if (rec.subtype === 'init' && !this.#turn) this.#turn = changed = true;
        break;
      case 'agent_start':
        if (!this.#turn) this.#turn = changed = true;
        break;
      case 'message_start':
        if (rec.message?.role === 'user') {
          for (const k of markerKeys(rec.message.content?.text ?? '')) {
            if (!this.#markers.has(k)) {
              this.#markers.add(k);
              changed = true;
            }
          }
        }
        break;
    }
    if (changed) this.notify.notify();
  }

  /**
   * Go: confirmed — whether the message keyed by key, sent as harness command commandID, was observed: the proof's
   * name (confirmedUser, confirmedLifecycle), or null.
   */
  confirmed(key: string, commandID: string): string | null {
    if (this.#markers.has(key)) return confirmedUser;
    if (this.harness === Claude && commandID !== '' && this.#started.has(commandID)) return confirmedLifecycle;
    return null;
  }

  /** Go: turnStarted — the dispatch's first turn began. */
  turnStarted(): boolean {
    return this.#turn;
  }
}

/** Go: newDeliveryWatch. */
export function newDeliveryWatch(harness: string): DeliveryWatch {
  return new DeliveryWatch(harness);
}

/** Go: markerKeys — every delivery key whose marker `[pf-msg:<key>]` appears in text, in order. */
export function markerKeys(text: string): string[] {
  const open = '[pf-msg:';
  const keys: string[] = [];
  for (;;) {
    const i = text.indexOf(open);
    if (i < 0) return keys;
    const rest = text.slice(i + open.length);
    const j = rest.indexOf(']');
    if (j < 0) return keys;
    const k = rest.slice(0, j);
    if (k !== '') keys.push(k);
    text = rest.slice(j + 1);
  }
}

/**
 * RelayRun is the face of a StepRun whose process takes owner messages (Go relayRun, the production stepRun): the
 * harness's message channel (a rejection when the harness process takes no later message), the dispatch's delivery
 * watch, and the owner messages the dispatch's first prompt carried.
 */
export interface RelayRun {
  sendMessage(signal: AbortSignal, m: Message): Promise<Delivery>;
  deliveryWatch(): DeliveryWatch | null;
  carriedMessages(): AskLine[] | null;
}
