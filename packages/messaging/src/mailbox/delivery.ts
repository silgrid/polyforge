import { setTimeout as wait } from 'node:timers/promises';
import { errorText } from '@polyforge/kernel';
import { mailWait, OwnerLocalAddress, parseAddress, reasonCode } from '@polyforge/contract';
import { butlerAddress, formalOwner, mailStorageAddress, sameDispatch, sessionIDOf } from './model.ts';
import type { Address, LocalAddress, MailDispatch, MailSource, Message, MessageState, Project } from './model.ts';
import { ticketOf, type MailboxAddress } from './address.ts';
import type { MailboxHolder } from './holder.ts';
import type { MailAdmitResult, MailboxPorts } from './index.ts';
import type { mailboxStore } from './store.ts';

export function inferredSource(m: Message): MailSource {
  if (m.source) return m.source;
  const from = String(m.from);
  if (from === 'owner' || from.startsWith('user:')) return 'user';
  if (from.startsWith('butler:')) return 'butler';
  if (from.startsWith('session:')) return 'agent';
  return 'system';
}

type DeliveryPorts = Pick<
  MailboxPorts,
  | 'bus' | 'projectOf' | 'agent' | 'admitMail' | 'echoed' | 'notifyFailure'
  | 'available' | 'dispatchOf' | 'resolveButler' | 'ticketSlug' | 'formalState'
  | 'formalUndelivered' | 'saved' | 'taskFailed'
> & {
  store: ReturnType<typeof mailboxStore>;
  addresses: MailboxAddress;
  holder: Pick<MailboxHolder, 'isGone' | 'backToOwner'>;
  heir: NonNullable<MailboxPorts['heir']>;
  handOver(scope: Project, wi: string): Promise<void>;
};

export function createDelivery({
  store, bus, addresses, holder, projectOf, agent, admitMail, echoed, notifyFailure,
  available, dispatchOf, resolveButler, ticketSlug, formalState, formalUndelivered, saved, taskFailed, heir, handOver,
}: DeliveryPorts) {
  const { fixedStep, memberOf, targetKey, butlerTicketOf, deliveryKey, concreteId, keyFor } = addresses;
  const { isGone, backToOwner } = holder;

  function publishStatus(address: LocalAddress, id: string, state: MessageState, reason?: string) {
    bus.publish(`mailbox/${address}`, 'msg.status', { id, state, ...(reason && { reason }) });
  }

  function save(input: Message) {
    const { hub, project } = input, wi = ticketOf(input);
    const slug = input.to === OwnerLocalAddress && !input.slug && wi && hub && project && ticketSlug?.({ hub, project }, wi);
    const message = slug ? { ...input, slug } : input;
    if (!store.put(message)) return false;
    letGo(message.to as LocalAddress);
    bus.publish(`mailbox/${message.to}`, 'msg.received', message);
    saved?.(message);
    return true;
  }
  function mark(address: LocalAddress, id: string) {
    if (store.ack(address, id)) bus.publish(`mailbox/${address}`, 'msg.ack', { id });
  }
  function movedOn(address: LocalAddress, id: string) {
    mark(address, id);
    if (store.setStatus(address, id, 'delivered')) publishStatus(address, id, 'delivered');
  }

  function sessionRow(id: string, event: Record<string, unknown>) {
    const message = event.message as { role?: string; requestId?: string } | undefined;
    if (event.type !== 'message_end' || message?.role !== 'user' || !message.requestId) return;
    const address = fixedStep(id) ?? `session:${id}` as const;
    claimed.delete(message.requestId);
    if (store.setStatus(address, message.requestId, 'delivered')) publishStatus(address, message.requestId, 'delivered');
  }

  const queues = new Map<string, Promise<unknown>>();
  function serialized<T>(address: LocalAddress, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(address) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task).finally(() => {
      if (queues.get(address) === next) queues.delete(address);
    });
    queues.set(address, next);
    return next as Promise<T>;
  }
  let closing = false;
  async function close(ms = 5_000) {
    closing = true;
    await Promise.race([Promise.allSettled(queues.values()), wait(ms, undefined, { ref: false })]);
  }
  const held = new Set<string>();
  const isHeld = (address: LocalAddress) => held.has(address) || held.has(deliveryKey(address) ?? address);
  const claimed = new Set<string>();
  const waiting = new Map<string, () => void>();
  const sending = new Set<string>();

  async function flushSending(address: LocalAddress, id: string) {
    sending.add(id);
    try { await flush(address); } finally { sending.delete(id); }
  }

  function waitingKey(address: LocalAddress, id: string) { return `${address}\0${id}`; }
  function clearWaiting(address: LocalAddress, id: string) {
    const key = waitingKey(address, id);
    waiting.get(key)?.();
    waiting.delete(key);
  }
  function waitAvailable(address: LocalAddress, message: Message) {
    const id = concreteId(address);
    if (!id || !available) return;
    const key = waitingKey(address, message.id);
    if (waiting.has(key)) return;
    const stop = available({ id, source: message.source === 'user' ? 'user' : 'agent',
      steer: message.toDispatch?.step !== undefined, retry: () => {
      clearWaiting(address, message.id);
      void flush(address).catch(() => {});
    } });
    waiting.set(key, stop);
  }

  function unsent(
    { id, from, to, at, text, toName }: Pick<Message, 'id' | 'at' | 'text' | 'toName'> & { from: LocalAddress; to: Address },
    reason: string,
  ) {
    save({ id: `unsent:${id}`, from, to: OwnerLocalAddress, text, reason, sent: { at, to }, ...(toName && { toName }),
      at: new Date().toISOString(), read: false, status: 'delivered', source: 'system', notice: true });
  }
  async function noticeFailure(address: LocalAddress, message: Message, reason: string) {
    if (message.source === 'system') return;
    const elsewhere = parseAddress(message.from)?.domain === 'aihub';
    const rawSenderBox = elsewhere ? OwnerLocalAddress : mailStorageAddress(message.from);
    const sender = rawSenderBox ? targetKey(rawSenderBox) : undefined;
    if (!sender) return;
    const noticeID = `failure:${message.id}`;
    if (store.locate(noticeID)) {
      store.claimFailureNotice(address, message.id);
      return;
    }
    if (message.source === 'agent' && !elsewhere && !sending.has(message.id)) unsent({ ...message, from: rawSenderBox! }, reason);
    const project = message.hub !== undefined && message.project !== undefined ? { hub: message.hub, project: message.project } : undefined;
    const notice: Message = {
      id: noticeID, from: address, to: sender,
      text: elsewhere
        ? `别处的来信没能送进会话${message.toName ? `「${message.toName}」` : ''}：${reason}`
        : `Delivery failed for ${message.id}: ${reason}`,
      reason, at: new Date().toISOString(), read: false, status: 'delivered', source: 'system', notice: true,
      ...(project && { hub: project.hub, project: project.project, scope: project }),
      ...(ticketOf(message) && { workItem: ticketOf(message) }),
    };
    if (store.put(notice)) {
      bus.publish(`mailbox/${notice.to}`, 'msg.received', notice);
      publishStatus(notice.to, notice.id, 'delivered');
    }
    store.claimFailureNotice(address, message.id);
    try { await notifyFailure?.({ message, notice }); } catch {}
  }
  async function fail(address: LocalAddress, message: Message, reason: string, recorded = false): Promise<MailAdmitResult> {
    claimed.delete(message.id);
    stayed.delete(message.id);
    clearWaiting(address, message.id);
    if (backToOwner(address, message, reason)) return { outcome: 'accepted' };
    if (formalOwner(message) && !recorded && await formalUndelivered?.({ message, reason }) === false) {
      return { outcome: 'deferred', reason: 'execution-cell-not-ready', wait: false };
    }
    if (message.task && message.source === 'step' && !sending.has(message.id)) await taskFailed?.({ address, message, reason });
    if (store.setStatus(address, message.id, 'failed', reason)) {
      publishStatus(address, message.id, 'failed', reason);
      if (!formalOwner(message)) await noticeFailure(address, message, reason);
    }
    return { outcome: 'failed', reason };
  }
  async function attemptDelivery(address: LocalAddress, message: Message, onBoundary?: () => void): Promise<MailAdmitResult> {
    const current = store.status(address, message.id);
    if (current && current.state !== 'pending') {
      return { outcome: current.state === 'delivered' ? 'accepted' : 'failed', reason: current.reason };
    }
    if (message.notice) return { outcome: 'accepted' };
    if (closing) return hostStopping;
    if (claimed.has(message.id)) return { outcome: 'deferred', reason: 'in-flight', wait: false };
    if (isHeld(address) && !formalOwner(message)) {
      return { outcome: 'deferred', reason: 'dispatch-startup', wait: false };
    }
    const stopped = () => halting.has(address) || (stayed.has(message.id) && !isGone(address));
    if (stopped()) return stoppedFirst;
    if (await echoed?.({ address, message })) {
      if (store.setStatus(address, message.id, 'delivered')) publishStatus(address, message.id, 'delivered');
      clearWaiting(address, message.id);
      return { outcome: 'accepted' };
    }
    if (formalOwner(message)) {
      const { hub, project } = message;
      const scope = hub && project ? { hub, project } : message.scope;
      if (scope && formalState?.({ scope, message })) return fail(address, message, 'dispatch-ended', true);
    }
    claimed.add(message.id);
    let result: MailAdmitResult;
    try {
      result = await admitMail({ address, message, stopped, onBoundary });
    } catch (error) {
      result = { outcome: mailWait(reasonCode(error)) ? 'deferred' : 'failed', reason: errorText(error) };
    }
    if (result.outcome === 'failed') result = closing ? hostStopping : stopped() ? stoppedFirst : result;
    if (result.outcome === 'failed') return fail(address, message, result.reason ?? 'delivery-failed');
    if (result.outcome === 'accepted') {
      clearWaiting(address, message.id);
      if (store.status(address, message.id)?.state !== 'pending') claimed.delete(message.id);
    } else {
      claimed.delete(message.id);
      if (result.wait !== false) waitAvailable(address, message);
    }
    return result;
  }
  /** The word to go on after an update comes first: the rest waited behind the turn it takes up again. */
  const undelivered = (address: LocalAddress) => store.inbox(address)
    .filter(({ id, notice }) => !notice && store.status(address, id)?.state === 'pending')
    .sort((a, b) => Number(b.id.startsWith('go-on:')) - Number(a.id.startsWith('go-on:')));
  /** What waited for a session when it was stopped: it stays there until the session goes on. */
  const stayed = new Set<string>(), halting = new Set<LocalAddress>();
  const hostStopping: MailAdmitResult = { outcome: 'deferred', reason: 'host-stopping', wait: false };
  const stoppedFirst: MailAdmitResult = { outcome: 'deferred', reason: 'session-stopped', wait: false };
  const staying = (address: LocalAddress) => stayed.size ? undelivered(address).filter(({ id }) => stayed.has(id)) : [];
  const letGo = (address: LocalAddress) => staying(address).filter(({ id }) => stayed.delete(id)).length > 0;
  /** Its user spoke in it. */
  async function goOn(id: string) {
    const address = keyFor(id);
    if (letGo(address)) await flush(address);
  }
  /** Stops a session and says how many letters wait for it to go on. */
  async function halt(id: string, stop: () => Promise<unknown>): Promise<number> {
    const address: LocalAddress = `session:${id}`;
    for (const message of undelivered(address)) stayed.add(message.id);
    halting.add(address);
    try { await stop(); } finally { halting.delete(address); }
    return staying(address).length;
  }
  function flush(given: LocalAddress, opts: { formal?: boolean; onBoundary?: () => void } = {}) {
    const address = present(given);
    return serialized(address, async () => {
      for (const message of undelivered(address)) {
        if (claimed.has(message.id)) continue;
        if (opts.formal && !formalOwner(message)) continue;
        if (isHeld(address) && !(opts.formal && formalOwner(message))) continue;
        await attemptDelivery(address, message, opts.onBoundary);
      }
    });
  }
  async function hold(id: string) { held.add(keyFor(id)); }
  async function resume(id: string, kind: 'formal' | 'ordinary' = 'ordinary', onBoundary?: () => void) {
    const address = keyFor(id);
    if (kind === 'ordinary') {
      held.delete(address);
      held.delete(`session:${sessionIDOf(id) ?? id}`);
      await flush(address);
    } else {
      await flush(address, { formal: true, onBoundary });
    }
  }
  async function takeForDispatch(id: string, dispatch: MailDispatch): Promise<Message | undefined> {
    if (closing) return undefined;
    const address = keyFor(id);
    return serialized(address, async () => {
      const candidates = store.inbox(address).filter(m => !m.notice && m.source !== 'system' && !m.read &&
        !claimed.has(m.id) && store.status(address, m.id)?.state === 'pending' &&
        (m.toDispatch === undefined ? !formalOwner(m) : sameDispatch(m.toDispatch, dispatch)))
        .sort((a, b) => Number(formalOwner(b)) - Number(formalOwner(a)));
      const pick = candidates[0];
      if (!pick) return undefined;
      claimed.add(pick.id);
      return structuredClone(pick);
    });
  }
  async function expireDispatch(id: string, reason = 'dispatch-ended', dispatch?: MailDispatch, opts?: { retainFormal?: boolean }) {
    const address = keyFor(id);
    held.delete(address);
    held.delete(`session:${sessionIDOf(id) ?? id}`);
    const inputSession = mailStorageAddress(id)?.startsWith('session:') ? sessionIDOf(id) : id;
    const session = inputSession ?? concreteId(address);
    await serialized(address, async () => {
      for (const message of store.inbox(address)) {
        if (message.notice) continue;
        if (
          !message.toDispatch && !formalOwner(message) && memberOf(address)?.kind === 'step'
          && store.status(address, message.id)?.state === 'pending'
        ) {
          claimed.delete(message.id);
          clearWaiting(address, message.id);
          continue;
        }
        const mismatched = dispatch
          ? !message.toDispatch || !sameDispatch(message.toDispatch, dispatch)
          : message.toDispatch?.session !== id
            && message.toDispatch?.session !== session
            && message.toDispatch?.session !== sessionIDOf(address);
        if (mismatched) continue;
        if (store.status(address, message.id)?.state !== 'pending') continue;
        if (opts?.retainFormal && formalOwner(message)) continue;
        if (formalOwner(message) && await echoed?.({ address, message })) {
          claimed.delete(message.id);
          clearWaiting(address, message.id);
          if (store.setStatus(address, message.id, 'delivered')) publishStatus(address, message.id, 'delivered');
        } else await fail(address, message, reason);
      }
    });
  }
  /** Leaves nothing behind, so the same letter is taken when it comes again. */
  function giveUp(address: LocalAddress, id: string) {
    store.giveBack(address, id);
    publishStatus(address, id, 'delivered');
  }
  function takeBack(address: LocalAddress, id: string) {
    claimed.delete(id);
    stayed.delete(id);
    clearWaiting(address, id);
    giveUp(address, id);
  }
  function relay(from: LocalAddress, make: (message: Message) => Message | undefined, leave = movedOn): boolean {
    let any = false;
    for (const message of store.inbox(from, { unread: true })) {
      if (message.notice || store.status(from, message.id)?.state !== 'pending') continue;
      const next = make(message);
      if (!next || next.to === from) continue;
      store.put(next);
      const done = store.done(from, message.id);
      if (done !== undefined) store.setDone(next.to, message.id, done);
      clearWaiting(from, message.id);
      leave(from, message.id);
      any = true;
    }
    return any;
  }
  /** Where the letters of a box go now, taking along what still waits in it. */
  function present(address: LocalAddress): LocalAddress {
    const id = sessionIDOf(address), next = id ? heir(id) : undefined;
    if (!next || next === id) return address;
    const to = `session:${next}` as const;
    relay(address, message => {
      if (message.task) store.retract(address, message.id);
      return { ...message, to, first: message.first ?? address };
    }, giveUp);
    return to;
  }
  /** The same letter for the session that takes over; the one it came to keeps its own. */
  function passOn(message: Message, to: LocalAddress, more: string) {
    store.put({
      ...message,
      to,
      first: message.first ?? message.to as LocalAddress,
      read: false,
      status: 'pending',
      more: [message.more, more].filter(Boolean).join('\n'),
    });
    store.retract(message.to as LocalAddress, message.id);
  }
  async function migrateSession(scope: Project, session: string, wi: string) {
    const target = resolveButler?.(scope, wi) ?? butlerAddress(scope);
    const any = relay(`session:${session}`, message => toButler({
      ...message, workItem: wi, source: inferredSource(message), hub: scope.hub, project: scope.project, scope,
    }, target));
    if (any && target.startsWith('session:')) await flush(target);
  }
  async function migrate(scope: Project, target: { session: string; generation?: number }, wi: string) {
    const from = butlerAddress(scope);
    const address = `session:${target.session}` as const;
    await handOver(scope, wi);
    const any = relay(from, message => (formalOwner(message) || ticketOf(message) !== wi ? undefined : {
      ...message,
      to: address,
      read: false,
      status: 'pending',
      source: inferredSource(message),
      hub: scope.hub,
      project: scope.project,
      scope,
      ...(target.generation !== undefined && { toGeneration: target.generation }),
    }));
    if (any) await flush(address);
  }

  function toButler(message: Message, to: LocalAddress): Message {
    const { toDispatch: _dispatch, toGeneration: _generation, ...rest } = message;
    const session = sessionIDOf(to);
    const dispatch = session ? dispatchOf?.(session) : undefined;
    return { ...rest, to, read: false, status: 'pending', ...(dispatch && { toDispatch: dispatch }),
      ...(dispatch?.generation !== undefined && { toGeneration: dispatch.generation }) };
  }

  async function recover() {
    for (const address of new Set(store.pending().map(row => row.address))) present(address);
    const addresses = new Set(store.pending().map(({ address }) => address).filter(address => address.startsWith('session:')));
    await Promise.all([...addresses].map(address => serialized(address, async () => {
      for (const message of undelivered(address)) await attemptDelivery(address, message);
    })));
    for (const { address, id } of store.failed()) {
      await serialized(address, async () => {
        const message = store.get(address, id);
        if (!message || message.notice || formalOwner(message)) return;
        const failed = store.status(address, id);
        if ((failed?.state ?? message.status) !== 'failed') return;
        await noticeFailure(address, message, failed?.reason ?? 'delivery-failed');
      });
    }
  }

  function pending(addresses?: readonly LocalAddress[]): { address: LocalAddress; message: Message }[] {
    const wanted = addresses ? new Set(addresses) : undefined;
    const out: { address: LocalAddress; message: Message }[] = [];
    for (const { address, id } of store.pending()) {
      if (wanted && !wanted.has(address) && !wanted.has(targetKey(address))) continue;
      const message = store.get(address, id);
      if (message) out.push({ address, message: structuredClone(message) });
    }
    return out;
  }

  const awaits = (address: LocalAddress) => store.pendingIn(address).length > 0;

  async function failPending(address: LocalAddress, reason: string, only: (message: Message) => boolean) {
    const key = keyFor(address);
    await serialized(key, async () => {
      for (const message of store.inbox(key)) {
        if (message.notice) continue;
        if (store.status(key, message.id)?.state !== 'pending' || !only(message)) continue;
        await fail(key, message, reason);
      }
    });
  }

  function accept(letter: Omit<Message, 'read' | 'status'>): boolean {
    const to = targetKey(letter.to);
    const target = projectOf(concreteId(to) ?? '');
    const reader = to.startsWith('session:') ? agent?.(to.slice('session:'.length)) : undefined;
    const stored = save({
      ...letter,
      to,
      ...(letter.aihub && to !== letter.to && { first: letter.to }),
      read: false,
      status: to === OwnerLocalAddress ? 'delivered' : 'pending',
      ...(reader && { toName: reader.name ?? '' }),
      ...(target && { hub: target.hub, project: target.project, scope: target }),
    });
    if (!stored) return false;
    if (to.startsWith('session:')) void flush(to).catch(() => {});
    return true;
  }
  async function unread(aihub: string): Promise<{ address: LocalAddress; id: string; first: LocalAddress; conversation: string }[]> {
    const out: { address: LocalAddress; id: string; first: LocalAddress; conversation: string }[] = [];
    for (const { address, message } of pending()) {
      const { id } = message;
      if (
        message.aihub !== aihub || !address.startsWith('session:')
        || memberOf(address) || butlerTicketOf(address) || claimed.has(id)
      ) continue;
      if (!isGone(address)) {
        if (!waiting.has(waitingKey(address, id))) void flush(address).catch(() => {});
      } else if (await echoed?.({ address, message })) {
        if (store.setStatus(address, id, 'delivered')) publishStatus(address, id, 'delivered');
      } else out.push({ address, id, first: message.first ?? address, conversation: message.conversation! });
    }
    return out;
  }
  function givenBack({ address, id }: { address: LocalAddress; id: string }) {
    return serialized(address, async () => {
      if (claimed.has(id) || store.status(address, id)?.state !== 'pending') return;
      giveUp(address, id);
    });
  }
  function tell(address: LocalAddress, notice: Pick<Message, 'id' | 'from' | 'text' | 'workItem' | 'forMate'>) {
    if (!store.locate(notice.id) && !isGone(address, true)) {
      accept({ ...notice, to: address, at: new Date().toISOString(), source: 'system' });
    }
  }
  function failure(address: LocalAddress, id: string): string | undefined {
    const { state, reason } = store.status(targetKey(address), id) ?? {};
    return state === 'failed' ? reason : undefined;
  }
  function acceptAgain(letter: Omit<Message, 'read' | 'status'>): void {
    if (failure(letter.to, letter.id)) store.giveBack(targetKey(letter.to), letter.id);
    accept(letter);
  }

  return {
    publishStatus, save, mark, movedOn, sessionRow, serialized, close,
    unsent, fail, attemptDelivery, flushSending, goOn, halt, flush, hold, resume,
    takeForDispatch, expireDispatch, takeBack, passOn, migrateSession, migrate, toButler,
    recover, pending, awaits, failPending, accept, unread, givenBack, tell, failure, acceptAgain,
  };
}

export type MailboxDelivery = ReturnType<typeof createDelivery>;
