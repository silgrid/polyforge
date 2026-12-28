import type { RefObject } from 'react';
import { AnswerLost, CommandOutcomeUnknown, errorText, HostUnavailable, TurnRefused } from '@polyforge/contract';
import type { DeliveryMode, History, ImageAttachment, Lease, Message } from '@polyforge/contract';
import { connectionSnapshot } from '../../kit/connection-status.ts';
import { call } from '../../kit/transport.ts';
import type { ComposerState } from '../composer-state.ts';
import { deliveryFor, fromQueued, nextToSend } from '../pending-send.ts';
import type { PendingSend } from '../pending-send.ts';
import { sendQueue } from '../send-queue.ts';
import type { QueuedMessage } from '../send-queue.ts';
import { reportSaysNone } from '../session-report.ts';
import type { TurnActivity } from '../TurnActivity.tsx';
import type { Scope } from './view.ts';

/**
 * The request IDs whose echo this page saw: a lost answer for one of them does not queue it again. Page-wide, as the send
 * queue is: a send outlives its view (a tab switch).
 */
const echoed = new Set<string>();
/** A feedback summary waiting on the session's turn. `started`: the send began. */
type SummaryAsked = { requestId: string; armed: boolean; started: boolean; answer: string; resolve: (value: string | undefined) => void };
/** The session's state changed between the read a send was based on and the send. */
class StateChanged extends Error {}

/** The session's messages on their way out, one at a time, until the host shows them. */
export function createSending(scope: Scope, { pendingNow, composerUpdate, activity, unavailable, session, watch, history, readStatus }: {
  pendingNow: RefObject<PendingSend | undefined>;
  composerUpdate: RefObject<(update: (current: ComposerState) => ComposerState) => void>;
  activity: TurnActivity;
  /** The session's harness cannot run. */
  unavailable: boolean;
  /** `known`: a status read or a watch reported it. Until then a message queued for a turn's end waits. */
  session: { readonly lease: Lease; readonly known: boolean };
  watch: { open: () => Promise<unknown>; readonly token?: string; readonly down: boolean; readonly recovering: boolean };
  /** `editFrom` shows the session as an edit continues it, and answers with what puts it back. */
  history: { read: () => Promise<boolean>; editFrom: (entryId: string) => () => void; readonly opening: boolean };
  readStatus: () => void;
}) {
  const { transport, address, view } = scope;
  const { id } = address;
  let flushing = false;
  // The sent message whose turn ended (or a status read found idle) before its echo was seen: the next history read
  // says whether the runtime took it in, and `lastNotice`, the turn's run error, why not.
  let settledFor: string | undefined;
  let settledAborted = false;
  // The last turn this view saw end was stopped: what it had not taken in never will be.
  let lastStopped = false;
  // This view saw the turn end (its `settled` event), with no run error: a message it ran without an echo went.
  let settledSeen = false;
  let lastNotice = '';
  // The host refused the last one into a turn that is ending: the next try waits a second.
  let waiting = false;
  let waitUntil = 0;
  // The model has answered the latest prompt with a frame of its own (or the turn ended), so a late answer from the
  // host starts no wait.
  let heardModel = true;
  let summaryAsked: SummaryAsked | undefined;
  const outbox = sendQueue();

  /** The host showed the message: it leaves the end of the conversation, and the send queue if it waited there. */
  function shown(requestId: string) {
    echoed.add(requestId);
    outbox.remove(id, requestId);
    composerUpdate.current(current => current.pending?.requestId === requestId ? { ...current, pending: undefined } : current);
  }

  /**
   * The host names the send a user message echoes by its request ID (host.ts stamp), also after a resend with that
   * ID, or after a reload. A read after its turn ended without that echo fails it.
   */
  function heard(value?: History, echo?: Message) {
    // The turns name every user message of the session: one the reply since has pushed off the page read is heard too.
    const users = echo ? [echo] : [...value?.messages ?? [], ...value?.turns ?? []];
    if (summaryAsked && users.some(message => message.requestId === summaryAsked?.requestId)) summaryAsked.started = true;
    const named = new Set(users.flatMap(message => message.requestId ?? []));
    for (const entry of outbox.list(id)) {
      if (!named.has(entry.requestId)) continue;
      echoed.add(entry.requestId);
      outbox.remove(id, entry.requestId);
    }
    if (value) orphaned(named);
    const sent = pendingNow.current;
    if (!sent) return;
    const requestId = sent.requestId;
    if (named.has(requestId)) {
      settledFor = undefined;
      shown(requestId);
      return;
    }
    if (!value || settledFor !== requestId || sent.phase !== 'sent') return;
    settledFor = undefined;
    // A turn that ended cleanly ran it without an echo of its own (Pi's /compact, adapters/pi.ts); one that reported
    // a run error or was stopped first never took it in. A turn that ended while no view watched it (a tab switch)
    // told this one neither: whether it went is checked against the history.
    const reason = lastNotice || (settledAborted ? '回合已停止，这条消息没有送达。' : '');
    if (!reason && settledSeen) return shown(requestId);
    if (!reason) {
      composerUpdate.current(current => current.pending?.requestId === requestId && current.pending.phase === 'sent'
        ? { ...current, pending: { ...current.pending, phase: 'unknown' } } : current);
      return;
    }
    // The run error says it under the message: the notice above the composer goes.
    view.setError(current => current === lastNotice ? '' : current);
    composerUpdate.current(current => current.pending?.requestId === requestId && current.pending.phase === 'sent'
      ? { ...current, pending: { ...current.pending, phase: 'failed', error: reason } } : current);
  }

  /** The turn ended, or the session reads idle, while the sent message waits for its echo: the history says if it went. */
  function settledBeforeEcho() {
    const sent = pendingNow.current;
    if (!sent || (sent.phase !== 'sent' && sent.phase !== 'sending')) return false;
    settledFor = sent.requestId;
    return true;
  }

  /**
   * A stopped turn never took it in; a turn that ended unseen (a tab switch) may have: whether it went is checked
   * against the history.
   */
  function orphaned(named: ReadonlySet<string>) {
    if (session.lease.running || session.lease.awaiting || !session.known) return;
    for (const entry of outbox.list(id)) {
      if (entry.state !== 'delivered' || named.has(entry.requestId)) continue;
      outbox.update(id, entry.requestId, lastStopped ? { state: 'failed', error: '回合已停止，这条消息没有送达。' } : { state: 'unknown' });
    }
  }

  /** `change` undefined: gone. */
  function mark(requestId: string, change: Partial<PendingSend> | undefined) {
    composerUpdate.current(current => current.pending?.requestId === requestId
      ? { ...current, pending: change && { ...current.pending, ...change } } : current);
  }

  /**
   * One message at a time, in the order the user sent them: the first not yet sent, once every one before it reached
   * the host and the message at the end of the conversation is taken. It runs again whenever what the session takes
   * may have changed: a status read, a turn's end, the connection back, an echo. A prompt stands at the end of the
   * conversation while it goes; a steer or follow-up stays in the queue until its echo.
   */
  async function flush() {
    if (scope.closed || flushing || watch.down || watch.recovering || unavailable) return;
    const entry = nextToSend(outbox.list(id));
    const direct = entry !== undefined && outbox.direct(entry.requestId);
    // A direct one never went before and takes the session for idle: it waits for no read. The rest run again once the
    // connection is back.
    if (!direct && (history.opening || !session.known || connectionSnapshot().sources.includes('request'))) return;
    if (waiting && Date.now() < waitUntil) return;
    waiting = false;
    if (!entry) return;
    const requestId = entry.requestId;
    if (echoed.has(requestId)) {
      outbox.remove(id, requestId);
      return void flush();
    }
    const mode = deliveryFor(entry, session.lease);
    // A prompt takes the end of the conversation: the message still there leaves it first.
    const end = pendingNow.current;
    if (mode === 'wait' || (end && (mode === 'prompt' || end.phase !== 'sent'))) return;
    const delivery = mode === 'prompt' ? undefined : mode;
    flushing = true;
    outbox.update(id, requestId, { state: 'sending', went: mode });
    const sent: PendingSend = { ...fromQueued(entry, outbox.draft(requestId)), ...(direct && { direct }) };
    if (!delivery) composerUpdate.current(now => now.pending ? now : { ...now, pending: sent });
    const requeue = (change: Partial<QueuedMessage>) => {
      outbox.update(id, requestId, { state: 'held', went: entry.went, ...change });
      if (!delivery) mark(requestId, undefined);
    };
    let next = true;
    try {
      await send(entry.text, entry.images, delivery, delivery ? undefined : entry.editOf,
        { id: requestId, ...(entry.went && { retry: true as const }) });
      if (echoed.has(requestId) || !delivery) outbox.remove(id, requestId);
      else outbox.update(id, requestId, { state: 'delivered', went: undefined });
      if (!delivery) took(requestId);
    } catch (failure) {
      if (echoed.has(requestId)) outbox.remove(id, requestId);
      else if (failure instanceof AnswerLost) requeue({ went: mode });
      else if (failure instanceof HostUnavailable) requeue({});
      // Refused into the running turn: it goes once the session is idle. Nothing ran under its request ID.
      else if (failure instanceof TurnRefused) {
        requeue({ afterTurn: true, went: undefined });
        if (failure.waitAvailability) {
          waiting = true;
          waitUntil = Date.now() + 1_000;
          next = false;
        }
      }
      // The session moved on since it was read: it goes as the session takes it now.
      else if (failure instanceof StateChanged) requeue({ went: undefined });
      // An unknown outcome is the user's to check, also once the view or its stream went.
      else if ((watch.down || scope.closed) && !(failure instanceof CommandOutcomeUnknown)) requeue({});
      else {
        next = false;
        const unknown = failure instanceof CommandOutcomeUnknown;
        if (delivery) outbox.update(id, requestId, { went: entry.went, ...unknown ? { state: 'unknown' } : { state: 'failed', error: errorText(failure) } });
        else {
          outbox.remove(id, requestId);
          mark(requestId, unknown ? { phase: 'unknown' } : { phase: 'failed', error: errorText(failure) });
        }
      }
    } finally { flushing = false; }
    if (next) void flush();
  }

  function took(requestId: string) {
    waitForModel();
    if (echoed.has(requestId)) return;
    mark(requestId, { phase: 'sent' });
    if (settledFor === requestId) void history.read();
  }

  function waitForModel() {
    if (!heardModel) view.setWaitingSince(since => since ?? Date.now());
  }

  function modelHeard() {
    heardModel = true;
    view.setWaitingSince(undefined);
    activity.retrying(undefined);
  }

  /** `retry`: it went before and its outcome is unknown (the host answers a request ID once). */
  async function send(text: string, images: ImageAttachment[], delivery: DeliveryMode | undefined, editOf: string | undefined,
    request: { id: string; retry?: true }) {
    lastNotice = '';
    if (!delivery) heardModel = false;
    // The watch has taken the session's link down: the message waits for the connection.
    try { await watch.open(); } catch (failure) { throw new HostUnavailable(errorText(failure), { cause: failure }); }
    if (scope.closed || !watch.token) throw new Error('会话已切换或断开。');
    // A resend of an unknown outcome is not checked: if it ran, the session moved on.
    if (!request.retry && (session.lease.awaiting || session.lease.running !== Boolean(delivery))) throw new StateChanged('会话状态已变化，请核对后重试。');
    const putBack = editOf === undefined ? undefined : history.editFrom(editOf);
    if (request.id === summaryAsked?.requestId) summaryAsked.armed = true;
    try {
      await call(transport, 'send', { ...address, watch: watch.token, text, images, delivery, editOf,
        requestId: request.id, ...(request.retry && { retry: true as const }) });
    } catch (failure) {
      if (!scope.closed && !(failure instanceof CommandOutcomeUnknown)) putBack?.();
      throw failure;
    } finally { if (!scope.closed) readStatus(); }
  }

  /** '' when no problem was found, undefined when no answer came. */
  function settleSummary(value: string | undefined) {
    const asked = summaryAsked;
    summaryAsked = undefined;
    asked?.resolve(value);
  }

  return {
    flush, heard, modelHeard,
    /** A message came over the stream. */
    message(message: Message) {
      if (message.role === 'user') heard(undefined, message);
      else if (summaryAsked?.started && message.text.trim()) summaryAsked.answer = message.text;
    },
    started() {
      waitForModel();
      lastStopped = false;
    },
    /** The turn ended. */
    settled(aborted: boolean) {
      modelHeard();
      if (summaryAsked) settleSummary(aborted || lastNotice.trim() !== '' || !summaryAsked.answer.trim() ? undefined
        : reportSaysNone(summaryAsked.answer) ? '' : summaryAsked.answer);
      lastStopped = aborted;
      if (settledBeforeEcho()) {
        settledAborted = aborted;
        settledSeen = true;
      }
    },
    /** The turn's run error. */
    notice(text: string) { lastNotice = text; },
    /** A new watch did not catch up: the summary's answer may have come meanwhile. */
    missed() { if (summaryAsked?.armed) settleSummary(undefined); },
    status({ running, awaiting }: Lease) {
      // The host took the message and runs no turn: the turn ended unseen, or a resend got the first one's answer.
      if (running || awaiting || pendingNow.current?.phase !== 'sent' || settledFor !== undefined || !settledBeforeEcho()) return;
      settledAborted = false;
      settledSeen = false;
      void history.read();
    },
    /** The host would not say how the session stands. What waited to go fails, with 重试, rather than wait on. */
    refused(text: string) {
      const next = nextToSend(outbox.list(id));
      if (next) outbox.update(id, next.requestId, next.went ? { state: 'unknown' } : { state: 'failed', error: text });
    },
    /** For the answer to the message about to go as `requestId`: '' when no problem was found, undefined when none came. */
    summary(requestId: string) {
      settleSummary(undefined);
      const { promise, resolve } = Promise.withResolvers<string | undefined>();
      summaryAsked = { requestId, armed: false, started: false, answer: '', resolve };
      return promise;
    },
    /** What stands at the end of the conversation changed. */
    placed(pending: PendingSend | undefined) {
      if (!summaryAsked) return;
      if (pending?.requestId === summaryAsked.requestId) {
        if (pending.phase === 'failed' || pending.phase === 'unknown') settleSummary(undefined);
      } else if (!summaryAsked.started) settleSummary(undefined);
    },
    dispose() { settleSummary(undefined); },
    get queued() { return nextToSend(outbox.list(id)) !== undefined; },
    /** The second after a refusal into a turn that is ending, and whether it is over. */
    get waiting() { return waiting; },
    get due() { return Date.now() >= waitUntil; },
  };
}
