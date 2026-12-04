// messenger.ts — Go: internal/common/spawn/messenger.go (polyforge#286 dev.29 K0 F3). The owner-message face of
// a resident step process (workflow contract v2, design §2.2 and §5.2). One harness process per step dispatch
// lives across many turns: the initial prompt opens the first turn, and every later owner message reaches the SAME
// process over the channel the prompt took.

/** Message is one owner message relayed into a resident step process. */
export interface Message {
  /**
   * The delivery key the station tracks the message by (§2.2: the owner message's `at`). It is embedded in the
   * delivered text as messageMarker(key), so a transcript reader confirms delivery by the marker's presence: two
   * messages with the same text never mix, and a harness's "queued" acknowledgement — which does not guarantee the
   * message stays queued — is never mistaken for delivery. "" embeds no marker.
   */
  key?: string;
  /** The owner's message, verbatim. */
  text?: string;
}

/** Delivery reports how the harness took a message it accepted. */
export interface Delivery {
  /** the harness command id the message rode (its response record repeated it) */
  commandID: string;
  /** The harness's own word for what it did with the message: DispositionStarted, DispositionQueued or DispositionHandled. */
  disposition: string;
}

/** The process was idle; the message opened a new turn. */
export const DispositionStarted = 'started';
/**
 * A turn was running; the message is queued and handed to the model after the current assistant turn finishes its
 * tool calls, before the next model call (a steer). The harness does not guarantee it stays queued — the
 * transcript marker is the proof of delivery, never this word.
 */
export const DispositionQueued = 'queued';
/** An input handler of the harness consumed the message; no turn ran for it. */
export const DispositionHandled = 'handled';

/** Messenger is the optional face of a Handle whose process stays resident across turns and takes later messages. */
export interface Messenger {
  /**
   * Writes m to the process and waits, bounded by signal, for the harness to accept or refuse it. A rejection
   * means the message did NOT reach the harness (command channel closed, process gone, the harness refused the
   * command, signal aborted); a resolved Delivery means the harness accepted it.
   */
  sendMessage(signal: AbortSignal, m: Message): Promise<Delivery>;
}

/** TurnReporter is the optional face of a Handle that follows the harness's turn boundaries from its own stdout stream. */
export interface TurnReporter {
  /**
   * Whether the harness is inside a run: a prompt was accepted and the harness has not settled since (pi: between
   * agent_start and agent_settled). A message sent while it is true is queued, not started.
   */
  turnRunning(): boolean;
}

/** MessageMarker is the marker messageText embeds for key: what a transcript reader greps for to confirm delivery. */
export function messageMarker(key: string): string {
  return '[pf-msg:' + key + ']';
}

/** MessageText renders the text delivered for m: its text, then the marker alone on a trailing line (no marker without a key). */
export function messageText(m: Message): string {
  const key = m.key ?? '';
  const text = m.text ?? '';
  if (key === '') return text;
  return text.replace(/\n+$/, '') + '\n\n' + messageMarker(key);
}
