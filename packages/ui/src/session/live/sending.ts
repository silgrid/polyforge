import type { RefObject } from 'react';
import { AnswerLost, CommandOutcomeUnknown, errorText, HostUnavailable, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { DeliveryMode, History, ImageAttachment, Lease, Message } from '@polyforge/contract';
import { connectionSnapshot } from '../../kit/connection-status.ts';
import { call } from '../../kit/transport.ts';
import type { ComposerState } from '../composer-state.ts';
import { deliveryFor, draftOf, fromQueued, lastTold, nextToSend, restoreDraft, tellsOf } from '../pending-send.ts';
import type { PendingSend } from '../pending-send.ts';
import { sendQueue } from '../send-queue.ts';
import type { QueuedMessage } from '../send-queue.ts';
import { reportSaysNone } from '../session-report.ts';
import type { TurnActivity } from '../TurnActivity.tsx';
import type { Scope } from './view.ts';

const echoed = new Set<string>();
type SummaryAsked = { requestId: string; armed: boolean; started: boolean; answer: string; resolve: (value: string | undefined) => void };
class StateChanged extends Error {}

export function createSending(scope: Scope, { pendingNow, composerUpdate, notify, activity, unavailable, returns, session, watch, history, readStatus }: {
  pendingNow: RefObject<PendingSend | undefined>;
  composerUpdate: RefObject<(update: (current: ComposerState) => ComposerState) => void>;
  notify: RefObject<{ onActivity?: () => void; onSwitched?: (to: string) => void }>;
  activity: TurnActivity;
  unavailable: boolean;
  returns: boolean;
  session: { readonly lease: Lease; readonly known: boolean };
  watch: { open: () => Promise<unknown>; readonly token?: string; readonly down: boolean; readonly recovering: boolean };
  history: { read: () => Promise<boolean>; editFrom: (entryId: string) => () => void; readonly opening: boolean };
  readStatus: () => void;
}) {
  const { transport, address, view } = scope;
  const { id } = address;
  let flushing = false;
  let settledFor: string | undefined;
  let settledAborted = false;
  let lastStopped = false;
  let settledSeen = false;
  let lastNotice = '';
  let waiting = false;
  let waitUntil = 0;
  let heardModel = true;
  let summaryAsked: SummaryAsked | undefined;
  const outbox = sendQueue();

  function shown(requestId: string) {
    echoed.add(requestId);
    outbox.remove(id, requestId);
    composerUpdate.current(current => current.pending?.requestId === requestId ? { ...current, pending: undefined } : current);
  }

  function heard(value?: History, echo?: Message) {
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
    const word = sent.asked && lastTold(echo ? [echo] : value?.messages ?? []);
    if (named.has(requestId) || (word && !(word.entryId && word.entryId === sent.asked!.after) && tellsOf(word, sent.text))) {
      settledFor = undefined;
      shown(requestId);
      return;
    }
    if (sent.asked && sent.asked.in !== id && users.length) {
      composerUpdate.current(current => current.pending?.requestId === requestId
        ? { ...restoreDraft(current, { ...sent.restore, editing: undefined }), pending: undefined } : current);
      return;
    }
    if (!value || settledFor !== requestId || sent.phase !== 'sent') return;
    settledFor = undefined;
    // Pi's /compact runs without an echo of its own (adapters/pi.ts).
    const reason = lastNotice || (settledAborted ? '回合已停止，这条消息没有送达。' : '');
    if (!reason && settledSeen) return shown(requestId);
    if (!reason) {
      composerUpdate.current(current => current.pending?.requestId === requestId && current.pending.phase === 'sent'
        ? { ...current, pending: { ...current.pending, phase: 'unknown' } } : current);
      return;
    }
    view.setError(current => current === lastNotice ? '' : current);
    composerUpdate.current(current => current.pending?.requestId === requestId && current.pending.phase === 'sent'
      ? { ...current, pending: { ...current.pending, phase: 'failed', error: reason } } : current);
  }

  function settledBeforeEcho() {
    const sent = pendingNow.current;
    if (!sent || (sent.phase !== 'sent' && sent.phase !== 'sending')) return false;
    settledFor = sent.requestId;
    return true;
  }

  function orphaned(named: ReadonlySet<string>) {
    if (session.lease.running || session.lease.awaiting || !session.known) return;
    for (const entry of outbox.list(id)) {
      if (entry.state !== 'delivered' || named.has(entry.requestId)) continue;
      outbox.update(id, entry.requestId, lastStopped ? { state: 'failed', error: '回合已停止，这条消息没有送达。' } : { state: 'unknown' });
    }
  }

  function mark(requestId: string, change: Partial<PendingSend> | undefined) {
    composerUpdate.current(current => current.pending?.requestId === requestId
      ? { ...current, pending: change && { ...current.pending, ...change } } : current);
  }

  async function flush() {
    if (scope.closed || flushing || watch.down || watch.recovering || unavailable) return;
    const entry = nextToSend(outbox.list(id));
    const direct = entry !== undefined && outbox.direct(entry.requestId);
    if (!direct && (history.opening || !session.known || connectionSnapshot().sources.includes('request'))) return;
    if (waiting && Date.now() < waitUntil) return;
    waiting = false;
    if (!entry) return;
    const requestId = entry.requestId;
    const isSummary = requestId === summaryAsked?.requestId;
    if (echoed.has(requestId)) {
      outbox.remove(id, requestId);
      return void flush();
    }
    const mode = deliveryFor(entry, session.lease);
    const end = pendingNow.current;
    if (mode === 'wait' || (end && (mode === 'prompt' || end.phase !== 'sent'))) return;
    const delivery = mode === 'prompt' ? undefined : mode;
    flushing = true;
    outbox.update(id, requestId, { state: 'sending', went: entry.harness ? entry.went : mode });
    const sent: PendingSend = { ...fromQueued(entry, outbox.draft(requestId)), ...(direct && { direct }) };
    if (!delivery) composerUpdate.current(now => now.pending ? now : { ...now, pending: sent });
    const requeue = (change: Partial<QueuedMessage>) => {
      if (isSummary) {
        outbox.remove(id, requestId);
        if (!delivery) mark(requestId, undefined);
        if (summaryAsked?.requestId === requestId) settleSummary(undefined);
        return;
      }
      outbox.update(id, requestId, { state: 'held', went: entry.went, ...change });
      if (!delivery) mark(requestId, undefined);
    };
    let next = true;
    try {
      const now = await send(entry.text, entry.images, delivery, delivery ? undefined : entry.editOf,
        { id: requestId, ...(entry.went && { retry: true as const }), ...(entry.asked !== undefined && { asked: entry.asked }), ...(entry.harness && { harness: entry.harness }), ...(entry.stops && { stops: entry.stops }) });
      if (now?.taken) shown(requestId);
      else if (echoed.has(requestId) || !delivery) outbox.remove(id, requestId);
      else outbox.update(id, requestId, { state: 'delivered', went: undefined });
      if (entry.harness) {
        if (now?.sessionId === id) shown(requestId);
        else if (now?.sessionId) notify.current.onSwitched?.(now.sessionId);
        notify.current.onActivity?.();
        void history.read();
      } else if (!delivery && !now?.taken) took(requestId);
    } catch (failure) {
      const seenOrStopped = !outbox.list(id).some(item => item.requestId === requestId && item.state === 'sending');
      if (seenOrStopped) {}
      else if (failure instanceof AnswerLost) requeue({ went: mode });
      else if (failure instanceof HostUnavailable) requeue({});
      else if (failure instanceof TurnRefused) {
        requeue({ afterTurn: true, went: undefined });
        if (failure.waitAvailability) {
          waiting = true;
          waitUntil = Date.now() + 1_000;
          next = false;
        }
      }
      else if (failure instanceof StateChanged) requeue({ went: undefined });
      else if (returns && failure instanceof WriteRefused) {
        if (entry.transferred || outbox.handedOver(requestId)) {
          mark(requestId, undefined);
          outbox.update(id, requestId, { state: 'failed', went: undefined, error: errorText(failure) });
          return;
        }
        const restore = outbox.draft(requestId) ?? draftOf(entry);
        outbox.remove(id, requestId);
        mark(requestId, undefined);
        composerUpdate.current(current => ({ ...restoreDraft(current, restore), refused: errorText(failure) }));
      }
      else if ((watch.down || scope.closed) && !(failure instanceof CommandOutcomeUnknown) && !(entry.harness && failure instanceof WriteRefused)) requeue({});
      else {
        next = false;
        const unknown = failure instanceof CommandOutcomeUnknown;
        if (returns && unknown && !delivery) {
          mark(requestId, undefined);
          outbox.update(id, requestId, { state: 'unknown' });
        } else if (delivery) outbox.update(id, requestId, { went: entry.went, ...unknown ? { state: 'unknown' } : { state: 'failed', error: errorText(failure) } });
        else {
          if (entry.harness) outbox.update(id, requestId, { state: unknown ? 'unknown' : 'failed', error: unknown ? undefined : errorText(failure), went: undefined, stops: undefined });
          else outbox.remove(id, requestId);
          mark(requestId, unknown ? { phase: 'unknown' } : { phase: 'failed', error: errorText(failure), tasks: (failure as Pick<PendingSend, 'tasks'>).tasks });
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

  async function send(text: string, images: ImageAttachment[], delivery: DeliveryMode | undefined, editOf: string | undefined,
    request: { id: string; retry?: true; asked?: number } & Pick<QueuedMessage, 'harness' | 'stops'>) {
    lastNotice = '';
    if (!delivery) heardModel = false;
    try { await watch.open(); } catch (failure) { throw new HostUnavailable(errorText(failure), { cause: failure }); }
    if (scope.closed || !watch.token) throw new Error('会话已切换或断开。');
    if (!request.retry && (session.lease.awaiting || session.lease.running !== Boolean(delivery))) throw new StateChanged('会话状态已变化，请核对后重试。');
    const { id: requestId, ...how } = request;
    const putBack = editOf === undefined ? undefined : history.editFrom(editOf);
    if (request.id === summaryAsked?.requestId) summaryAsked.armed = true;
    try {
      return await call(transport, 'send', { ...address, watch: watch.token, text, images, delivery, editOf,
        requestId, ...how });
    } catch (failure) {
      if (!scope.closed && !(failure instanceof CommandOutcomeUnknown)) putBack?.();
      throw failure;
    } finally { if (!scope.closed) readStatus(); }
  }

  function settleSummary(value: string | undefined) {
    const asked = summaryAsked;
    summaryAsked = undefined;
    if (value === undefined && asked && !asked.started) {
      outbox.remove(id, asked.requestId);
      mark(asked.requestId, undefined);
    }
    asked?.resolve(value);
  }

  return {
    flush, heard, modelHeard,
    message(message: Message) {
      if (message.role === 'user') heard(undefined, message);
      else if (summaryAsked?.started && message.text.trim()) summaryAsked.answer = message.text;
    },
    started() {
      waitForModel();
      lastStopped = false;
    },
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
    notice(text: string) { lastNotice = text; },
    takeBackUnsentSwitch() {
      const entry = outbox.list(id).find(item => item.harness && item.state === 'sending' && !item.went), error = '已停止，没有发出。';
      if (!entry) return false;
      outbox.update(id, entry.requestId, { state: 'failed', error, stops: undefined });
      mark(entry.requestId, { phase: 'failed', error });
      return true;
    },
    missed() { if (summaryAsked?.armed) settleSummary(undefined); },
    status({ running, awaiting }: Lease) {
      if (running || awaiting || pendingNow.current?.phase !== 'sent' || settledFor !== undefined || !settledBeforeEcho()) return;
      settledAborted = false;
      settledSeen = false;
      void history.read();
    },
    refused(text: string) {
      const next = nextToSend(outbox.list(id));
      if (next) outbox.update(id, next.requestId, next.went ? { state: 'unknown' } : { state: 'failed', error: text });
    },
    summary(requestId: string) {
      settleSummary(undefined);
      const { promise, resolve } = Promise.withResolvers<string | undefined>();
      summaryAsked = { requestId, armed: false, started: false, answer: '', resolve };
      return promise;
    },
    placed(pending: PendingSend | undefined) {
      if (!summaryAsked) return;
      if (pending?.requestId === summaryAsked.requestId) {
        if (pending.phase === 'failed' || pending.phase === 'unknown') settleSummary(undefined);
      } else if (!summaryAsked.started) settleSummary(undefined);
    },
    dispose() { settleSummary(undefined); },
    get queued() { return nextToSend(outbox.list(id)) !== undefined; },
    get waiting() { return waiting; },
    get due() { return Date.now() >= waitUntil; },
  };
}
