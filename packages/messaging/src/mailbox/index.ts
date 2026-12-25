import { PfError } from '@polyforge/kernel';
import { OwnerLocalAddress, parseAddress } from '@polyforge/contract';
import type { protocol } from '@polyforge/contract/host';
import { butlerAddress, formalOwner, localAddress, mailStorageAddress, sameDispatch, sameProject, sessionIDOf } from './model.ts';
import type {
  Content, LocalActor, LocalAddress, LocalMailbox, LocalMessageStatus, LocalSendInput, LocalSendResult,
  MailDispatch, MailSource, Mailbox, MailPrincipal, Message, MessageState, Project,
} from './model.ts';
import { mailboxStore } from './store.ts';
import { localRounds, notStarter } from './rounds.ts';

export * from './model.ts';

type AnswerTarget = {
  wi: string; lane: { project: string }; status: string; step: string; round: number; session?: string;
};

export type MailAdmitResult = { outcome: 'accepted' | 'deferred' | 'failed'; reason?: string; queued?: boolean; wait?: boolean };

/** Fixed ticket member addresses: steps keep their fixed mailbox; ticket butlers route to their current session or logical box. */
export type MemberMailboxPort = {
  fixedStep?(session: string): LocalAddress | undefined;
  resolve?(address: LocalAddress):
    | { kind: 'step'; wi: string; session?: LocalAddress }
    /** No target: the ticket has ended. */
    | { kind: 'butler'; wi: string; target?: LocalAddress }
    | undefined;
};

export interface MailboxPorts {
  state: string;
  bus: {
    publish(topic: string, kind: string, data: unknown): void;
    snapshotOf(prefix: string, read: (topic: string) => Promise<unknown>): void;
  };
  projectOf(session: string): Project | undefined;
  /** An ordinary session's name and whether it is archived; undefined for one this host does not have (any more). */
  agent?(session: string): { name?: string; gone?: boolean } | undefined;
  deliver(input: { id: string; text: string; sendId: string }): Promise<'queued' | void>;
  admitMail?(input: { address: LocalAddress; message: Message; onBoundary?: () => void }): Promise<MailAdmitResult> | MailAdmitResult;
  echoed?(input: { address: LocalAddress; message: Message }): Promise<boolean> | boolean;
  validateReply?(input: { actor: LocalAddress; original: Message; target: LocalAddress }): Promise<void> | void;
  notifyFailure?(input: { message: Message; notice: Message }): Promise<void> | void;
  available?(input: { id: string; source: 'user' | 'agent'; retry(): void; steer?: boolean }): () => void;
  dispatchOf?(session: string): MailDispatch | undefined;
  /** The session box of a running ticket's butler; undefined while that butler is not up. */
  resolveButler?(scope: Project, wi: string): LocalAddress | undefined;
  /** The ticket whose butler a session is. */
  butlerTicket?(session: string): string | undefined;
  /** Whether a ticket has an open run, so a ticket butler owns it; an assembly without runs treats every ticket as open. */
  ticketOpen?(scope: Project, wi: string): boolean;
  /** Whether this host holds the ticket's claim, so its run may take the owner's kept words; an assembly without runs treats every ticket as held. */
  ticketClaimed?(scope: Project, wi: string): boolean;
  /** The slug of a ticket that has a run here. */
  ticketSlug?(scope: Project, wi: string): string | undefined;
  formal?(input: { scope: Project; message: Message }): Promise<{ address: LocalAddress; message: Partial<Message> } | undefined>
    | { address: LocalAddress; message: Partial<Message> } | undefined;
  formalRoute?(input: { scope: Project; run: AnswerTarget }): 'direct' | 'execution' | undefined;
  recordFormal?(input: { scope: Project; message: Message; run?: AnswerTarget; reason?: string }): Promise<void> | void;
  formalState?(input: { scope: Project; message: Message }): 'pending' | 'consumed' | undefined;
  formalUndelivered?(input: { message: Message; reason: string }): Promise<boolean | void> | boolean | void;
  members?: MemberMailboxPort;
}

function deny(): never { throw new PfError('AUTH-403', 'Mailbox out of scope.'); }
function check(address: string): asserts address is LocalAddress {
  if (!localAddress(address)) throw new PfError('CORE-400', 'Invalid mailbox address.');
}
const invalidText = (text: unknown) => typeof text !== 'string' || !text.trim() || text.includes('\0');
const validInputId = (id: unknown): id is string => typeof id === 'string' && /^[^\s\0]{1,200}$/u.test(id);
function inferredSource(m: Message): MailSource {
  if (m.source) return m.source;
  const from = String(m.from);
  if (from === 'owner' || from.startsWith('user:')) return 'user';
  if (from.startsWith('butler:')) return 'butler';
  if (from.startsWith('session:')) return 'agent';
  return 'system';
}
function normalizeActor(actor: LocalActor, canonical: (address: LocalAddress) => LocalAddress,
  resolve: (address: LocalAddress) => ReturnType<NonNullable<MemberMailboxPort['resolve']>>) {
  if (actor.kind === 'user') {
    if (actor.address !== undefined && actor.address !== 'user:owner@localhost') {
      throw new PfError('CORE-400', 'Invalid local user address.');
    }
    return { address: 'user:owner@localhost' as LocalAddress, source: 'user' as MailSource };
  }
  if (!actor.address) throw new PfError('CORE-400', 'An agent address is required.');
  const storage = mailStorageAddress(actor.address);
  if (!storage?.startsWith('session:')) throw new PfError('CORE-400', 'Invalid agent address.');
  const address = canonical(storage);
  const member = resolve(address);
  const concrete = member?.kind === 'step' ? sessionIDOf(member.session ?? '')
    : member?.kind === 'butler' ? sessionIDOf(member.target ?? '') : sessionIDOf(storage);
  return {
    address, source: actor.kind as MailSource, ...(concrete && { concrete }),
    ...(actor.dispatch && { dispatch: actor.dispatch }),
    ...(actor.generation !== undefined && { generation: actor.generation }),
  };
}

const ticketOf = (message: Message) => message.workItem ?? message.ref?.wi;
function butlerScope(box: string): Project {
  const slash = box.indexOf('/');
  return { hub: box.slice('butler:'.length, slash), project: box.slice(slash + 1) };
}

function targetAddress(value: string): LocalAddress {
  if (value === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
  if (parseAddress(value)?.domain === 'aihub') throw new PfError('CORE-409', 'AIHub addresses are not local mailboxes.');
  const storage = mailStorageAddress(value);
  if (!storage) throw new PfError('CORE-400', 'Invalid mailbox address.');
  return storage;
}

export function createMailbox({ state, bus, projectOf, deliver, agent, admitMail, echoed, validateReply, notifyFailure,
  available, dispatchOf, resolveButler, butlerTicket, ticketOpen = () => true, ticketClaimed = () => true, ticketSlug, formal, formalRoute, recordFormal, formalState, formalUndelivered, members }: MailboxPorts) {
  const fixedStep = (session: string) => members?.fixedStep?.(session);
  const memberOf = (address: LocalAddress) => members?.resolve?.(address);
  const canonical = (address: LocalAddress): LocalAddress => {
    if (!address.startsWith('session:')) return address;
    return fixedStep(address.slice('session:'.length)) ?? address;
  };
  /** Where a target mailbox is stored: fixed step stays fixed; fixed ticket butler routes to its current session/logical box. */
  const targetKey = (address: LocalAddress): LocalAddress => {
    const member = memberOf(address);
    if (member?.kind === 'butler') return member.target ?? address;
    return canonical(address);
  };
  /** The ticket whose butler writes from an address. */
  const butlerTicketOf = (address: string): string | undefined => {
    const storage = mailStorageAddress(address);
    const member = storage && memberOf(storage);
    if (member) return member.kind === 'butler' ? member.wi : undefined;
    return storage?.startsWith('session:') ? butlerTicket?.(storage.slice('session:'.length)) : undefined;
  };
  /** The ticket whose step writes from an address: its letters to `butler` go to that ticket's butler, whatever ticket they are about. */
  const stepTicketOf = (address: LocalAddress): string | undefined => {
    const member = memberOf(canonical(address));
    return member?.kind === 'step' ? member.wi : undefined;
  };
  /** Where an ordinary letter to `butler` goes: to the butler of the running ticket it names, staying in the logical box until that butler is up; any other, to the owner's local messages. */
  function butlerRoute(box: LocalAddress, wi: string | undefined, senderTicket: string | undefined): LocalAddress {
    const scope = butlerScope(box);
    if (wi === undefined || wi === senderTicket || !ticketOpen(scope, wi)) return OwnerLocalAddress;
    return resolveButler?.(scope, wi) ?? box;
  }
  function refuseEnded(address: string) {
    const storage = mailStorageAddress(address);
    const member = storage && memberOf(storage);
    if (member && member.kind === 'butler' && !member.target) throw new PfError('CORE-409', '票已结束');
  }
  /** Concrete mailbox key that serves delivery for an address; undefined when a fixed step has no current session. */
  const deliveryKey = (address: LocalAddress): LocalAddress | undefined => {
    const member = memberOf(address);
    if (member?.kind === 'step') return member.session;
    if (member?.kind === 'butler') return member.target;
    return address;
  };
  const concreteId = (address: LocalAddress): string | undefined => {
    const key = deliveryKey(address);
    return key?.startsWith('session:') ? sessionIDOf(key) : undefined;
  };
  const dispatchId = (address: LocalAddress): string | undefined => {
    const member = memberOf(address);
    if (member?.kind === 'step') return sessionIDOf(member.session ?? '');
    if (member?.kind === 'butler') return sessionIDOf(member.target ?? '');
    return address.startsWith('session:') ? sessionIDOf(address) : undefined;
  };
  const isStepAddress = (address: LocalAddress | string): boolean => {
    const storage = mailStorageAddress(String(address));
    return storage !== undefined && memberOf(canonical(storage))?.kind === 'step';
  };
  const keyFor = (value: string): LocalAddress => {
    const storage = mailStorageAddress(value) ?? (localAddress(`session:${value}`) ? `session:${value}` as LocalAddress : undefined);
    if (!storage) throw new PfError('CORE-400', 'Invalid mailbox address.');
    return targetKey(storage);
  };
  const store = mailboxStore(state);
  bus.snapshotOf('mailbox', async topic => {
    const address = topic.slice('mailbox/'.length);
    check(address);
    return store.inbox(address, { unread: true });
  });

  function publishStatus(address: LocalAddress, id: string, state: MessageState, reason?: string) {
    bus.publish(`mailbox/${address}`, 'msg.status', { id, state, ...(reason && { reason }) });
  }

  function save(input: Message) {
    const { hub, project } = input, wi = ticketOf(input);
    const slug = input.to === OwnerLocalAddress && !input.slug && wi && hub && project && ticketSlug?.({ hub, project }, wi);
    const message = slug ? { ...input, slug } : input;
    if (!store.put(message)) return false;
    bus.publish(`mailbox/${message.to}`, 'msg.received', message);
    return true;
  }
  function mark(address: LocalAddress, id: string) {
    if (store.ack(address, id)) bus.publish(`mailbox/${address}`, 'msg.ack', { id });
  }
  /** A letter readdressed to its owner, naming the session it was for. */
  function forOwner(message: Message, gone: LocalAddress): Message {
    const { toDispatch: _dispatch, toGeneration: _generation, toName, ...rest } = message;
    const name = agent?.(gone.slice('session:'.length))?.name ?? toName;
    return { ...rest, to: OwnerLocalAddress, read: false, status: 'delivered', was: { address: gone, ...(name && { name }) } };
  }
  /** Closes the copy left behind once a letter is kept elsewhere: nothing may still count it as undelivered. */
  function movedOn(address: LocalAddress, id: string) {
    mark(address, id);
    if (store.setStatus(address, id, 'delivered')) publishStatus(address, id, 'delivered');
  }

  function sessionRow(id: string, event: Record<string, unknown>) {
    const message = event.message as { role?: string; requestId?: string } | undefined;
    if (event.type !== 'message_end' || message?.role !== 'user' || !message.requestId) return;
    const address = fixedStep(id) ?? `session:${id}` as const;
    if (store.tracked(address, message.requestId)) {
      claimed.delete(message.requestId);
      if (store.setStatus(address, message.requestId, 'delivered')) publishStatus(address, message.requestId, 'delivered');
      return;
    }
    if (store.get(address, message.requestId)) mark(address, message.requestId);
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
  const held = new Set<string>();
  const isHeld = (address: LocalAddress) => held.has(address) || held.has(deliveryKey(address) ?? address);
  const claimed = new Set<string>();
  const waiting = new Map<string, () => void>();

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

  async function noticeFailure(address: LocalAddress, message: Message, reason: string) {
    // The host's own notices have no writer to tell; another host's letter that got no further than here is the owner's to see.
    if (message.source === 'system') return;
    const elsewhere = parseAddress(message.from)?.domain === 'aihub';
    const rawSenderBox = elsewhere ? OwnerLocalAddress : mailStorageAddress(message.from);
    const sender = rawSenderBox ? targetKey(rawSenderBox) : undefined;
    if (!sender) return;
    const noticeID = `failure:${message.id}`;
    if (store.get(sender, noticeID)) {
      store.claimFailureNotice(address, message.id);
      return;
    }
    const project = message.hub !== undefined && message.project !== undefined ? { hub: message.hub, project: message.project } : undefined;
    const notice: Message = {
      id: noticeID, from: address, to: sender,
      text: elsewhere ? `别处的来信没能送进会话${message.toName ? `「${message.toName}」` : ''}：${reason}` : `Delivery failed for ${message.id}: ${reason}`,
      at: new Date().toISOString(), read: false, status: 'delivered', source: 'system', notice: true,
      ...(project && { hub: project.hub, project: project.project, scope: project }),
      ...(ticketOf(message) && { workItem: ticketOf(message) }),
    };
    if (store.put(notice)) {
      bus.publish(`mailbox/${notice.to}`, 'msg.received', notice);
      publishStatus(notice.to, notice.id, 'delivered');
    }
    store.claimFailureNotice(address, message.id);
    try { await notifyFailure?.({ message, notice }); } catch { /* the durable notice is already kept */ }
  }
  /** A letter from an agent whose session is gone goes to the owner, who picks another; one that came over AIHub stays until it is given back there (`unread`). */
  function backToOwner(address: LocalAddress, message: Message, reason: string): boolean {
    if (!/^session-(?:not-found|archived)$/.test(reason) || message.toName === undefined ||
        (message.source !== 'agent' && message.source !== 'butler')) return false;
    if (message.aihub) return true;
    save(forOwner(message, address));
    movedOn(address, message.id);
    return true;
  }
  async function fail(address: LocalAddress, message: Message, reason: string, recorded = false): Promise<MailAdmitResult> {
    claimed.delete(message.id);
    clearWaiting(address, message.id);
    if (backToOwner(address, message, reason)) return { outcome: 'accepted' };
    if (formalOwner(message) && !recorded && await formalUndelivered?.({ message, reason }) === false) {
      return { outcome: 'deferred', reason: 'execution-cell-not-ready', wait: false };
    }
    if (store.setStatus(address, message.id, 'failed', reason)) {
      publishStatus(address, message.id, 'failed', reason);
      if (!formalOwner(message)) await noticeFailure(address, message, reason);
    }
    return { outcome: 'failed', reason };
  }
  async function attemptDelivery(address: LocalAddress, message: Message, onBoundary?: () => void): Promise<MailAdmitResult> {
    const current = store.status(address, message.id);
    if (current && current.state !== 'pending') return { outcome: current.state === 'delivered' ? 'accepted' : 'failed', reason: current.reason };
    if (message.notice) return { outcome: 'accepted' };
    if (!store.tracked(address, message.id) && !store.setStatus(address, message.id, 'pending')) {
      return { outcome: 'failed', reason: 'not-tracked' };
    }
    if (claimed.has(message.id)) return { outcome: 'deferred', reason: 'in-flight', wait: false };
    if (isHeld(address) && !formalOwner(message)) {
      return { outcome: 'deferred', reason: 'dispatch-startup', wait: false };
    }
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
      if (admitMail) result = await admitMail({ address, message, onBoundary });
      else {
        const id = concreteId(address);
        if (!id && memberOf(address)) result = { outcome: 'deferred', reason: 'member-not-started', wait: false };
        else if (!id) result = { outcome: 'failed', reason: 'not-a-session' };
        else {
          const out = await deliver({ id, text: message.text, sendId: message.id });
          result = out === 'queued' ? { outcome: 'accepted', queued: true } : { outcome: 'accepted' };
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const extra = error instanceof PfError ? error.extra?.text ?? '' : '';
      result = /not running|session-busy|lifecycle|换代|steer-not-ready|self-started|turn-|compacting/i.test(`${detail} ${extra}`)
        ? { outcome: 'deferred', reason: detail } : { outcome: 'failed', reason: detail };
    }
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
  function flush(address: LocalAddress, opts: { formal?: boolean; legacy?: boolean; onBoundary?: () => void } = {}) {
    return serialized(address, async () => {
      for (const message of store.inbox(address)) {
        if (claimed.has(message.id) || message.notice) continue;
        if (opts.formal && !formalOwner(message)) continue;
        if (isHeld(address) && !message.notice && !(opts.formal && formalOwner(message))) continue;
        const state = store.status(address, message.id)?.state ?? message.status;
        if (state !== undefined && state !== 'pending') continue;
        if (state === undefined) {
          if (!opts.legacy || message.read) continue;
        }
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
      await flush(address, { legacy: true });
    } else {
      await flush(address, { formal: true, legacy: true, onBoundary });
    }
  }
  async function takeForDispatch(id: string, dispatch: MailDispatch): Promise<Message | undefined> {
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
        if (!message.toDispatch && !formalOwner(message) && memberOf(address)?.kind === 'step' && store.status(address, message.id)?.state === 'pending') {
          claimed.delete(message.id);
          clearWaiting(address, message.id);
          continue;
        }
        if (dispatch ? (!message.toDispatch || !sameDispatch(message.toDispatch, dispatch))
          : (message.toDispatch?.session !== id && message.toDispatch?.session !== session && message.toDispatch?.session !== sessionIDOf(address))) continue;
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
  /** Moves the undelivered mail of a ticket's replaced butler session to its present butler, or to the logical box while none is up. */
  async function migrateSession(scope: Project, session: string, wi: string) {
    const from = `session:${session}` as const;
    for (const message of store.inbox(from, { unread: true })) {
      if (message.notice) continue;
      const current = store.status(from, message.id)?.state ?? message.status;
      if (current !== undefined && current !== 'pending') continue;
      const target = resolveButler?.(scope, wi) ?? butlerAddress(scope);
      if (target === from) continue;
      store.put(toButler({ ...message, workItem: wi, source: inferredSource(message), hub: scope.hub, project: scope.project, scope }, target));
      movedOn(from, message.id);
      if (target.startsWith('session:')) await flush(target);
    }
  }

  /** Hands the owner's formal words that waited in the logical box for one ticket to its run, which this host must have claimed: a released run would use them up. */
  async function handOver(scope: Project, wi: string) {
    if (!ticketClaimed(scope, wi)) return;
    const from = butlerAddress(scope);
    for (const message of store.inbox(from, { unread: true })) {
      if (!formalOwner(message) || ticketOf(message) !== wi) continue;
      const known = formalState?.({ scope, message });
      const routed = known ? undefined : await formal?.({ scope, message });
      if (routed) store.put({ ...message, ...routed.message, id: message.id, to: routed.address, read: false, status: 'pending' });
      else if (!known) {
        if (!recordFormal) continue;
        await recordFormal({ scope, message });
      }
      movedOn(from, message.id);
      if (routed?.address.startsWith('session:')) await flush(routed.address);
    }
  }

  /** Hands the mail that waited in the logical box for one ticket to that ticket's butler, now up. */
  async function migrate(scope: Project, target: { session: string; generation?: number }, wi: string) {
    const from = butlerAddress(scope);
    const address = `session:${target.session}` as const;
    await handOver(scope, wi);
    for (const message of store.inbox(from, { unread: true })) {
      if (message.notice || formalOwner(message) || ticketOf(message) !== wi) continue;
      store.put({ ...message, to: address, read: false, status: 'pending', source: inferredSource(message),
        hub: scope.hub, project: scope.project, scope, ...(target.generation !== undefined && { toGeneration: target.generation }) });
      movedOn(from, message.id);
      await flush(address);
    }
  }

  /** A letter readdressed to where its ticket's butler reads, bound to that butler's present session. */
  function toButler(message: Message, to: LocalAddress): Message {
    const { toDispatch: _dispatch, toGeneration: _generation, ...rest } = message;
    const session = sessionIDOf(to);
    const dispatch = session ? dispatchOf?.(session) : undefined;
    return { ...rest, to, read: false, status: 'pending', ...(dispatch && { toDispatch: dispatch }),
      ...(dispatch?.generation !== undefined && { toGeneration: dispatch.generation }) };
  }

  async function receive(input: Message, senderTicket = butlerTicketOf(input.from)) {
    let msg = input;
    if (input.to.startsWith('butler:') && input.from !== 'owner') {
      // A replay finds the letter where it first went, whatever its ticket became since.
      const kept = store.locate(input.id);
      msg = kept ? { ...input, to: kept.address } : toButler(input, butlerRoute(input.to, ticketOf(input), senderTicket));
    }
    const to = msg.to.startsWith('session:') || msg.to.startsWith('butler:') ? targetKey(msg.to as LocalAddress) : msg.to;
    const normalized: Message = { ...msg, to, status: msg.status ?? 'pending', source: inferredSource(msg) };
    if (!to.startsWith('session:')) {
      if (!save(normalized)) {
        const existing = store.status(normalized.to, normalized.id)?.state;
        return existing === 'delivered' ? 'delivered' : existing === 'failed' ? undefined : 'resume';
      }
      if (!to.startsWith('butler:') && store.setStatus(normalized.to, normalized.id, 'delivered')) {
        publishStatus(normalized.to, normalized.id, 'delivered');
      }
      return to.startsWith('butler:') ? 'resume' : undefined;
    }
    const session = concreteId(normalized.to) ?? normalized.to.slice('session:'.length);
    const target = projectOf(session);
    if (target && !sameProject(target, msg)) return;
    if (!save(normalized)) {
      const existing = store.status(normalized.to, normalized.id)?.state;
      return existing === 'delivered' ? 'delivered' : existing === 'failed' ? undefined : 'resume';
    }
    await flush(normalized.to, { legacy: true });
    const state = store.status(normalized.to, normalized.id)?.state;
    return state === 'delivered' ? 'delivered' : state === 'failed' ? undefined : 'resume';
  }

  async function send(scope: Project, from: LocalAddress, dest: LocalAddress, body: Content,
    id: string = crypto.randomUUID(), by?: string, at = new Date().toISOString(), senderTicket?: string) {
    check(dest);
    const { text, ref, options } = body;
    if (invalidText(text)) throw new PfError('CORE-400', 'Invalid message text.');
    const fromKey = canonical(from);
    const destMember = dest.startsWith('session:') ? memberOf(dest) : undefined;
    const resolvedDest = dest.startsWith('session:') ? targetKey(dest) : dest;
    const workItem = destMember?.kind === 'butler' ? destMember.wi
      : (resolvedDest.startsWith('butler:') ? stepTicketOf(fromKey) : undefined) ?? ref?.wi;
    let { hub, project } = scope;
    if (resolvedDest.startsWith('session:')) {
      ({ hub, project } = projectOf(concreteId(resolvedDest) ?? resolvedDest.slice('session:'.length)) ?? scope);
    } else if (resolvedDest.startsWith('butler:')) {
      ({ hub, project } = butlerScope(resolvedDest));
    }
    const base = { hub, project, from: fromKey, to: resolvedDest, text, id, at, read: false, status: 'pending' as const,
      ...(by && { by }), ...(ref && { ref }), ...(options && { options }), ...(workItem && { workItem }) };
    const source = inferredSource(base as Message);
    const fromSession = dispatchId(fromKey);
    const fromDispatch = fromSession ? dispatchOf?.(fromSession) : undefined;
    const toSession = dispatchId(resolvedDest);
    const stampTarget = !isStepAddress(resolvedDest);
    const toDispatch = stampTarget && toSession ? dispatchOf?.(toSession) : undefined;
    const msg: Message = { ...base, source, ...(fromDispatch && { dispatch: fromDispatch }),
      ...(fromDispatch?.generation !== undefined && { generation: fromDispatch.generation }),
      ...(toDispatch && { toDispatch }), ...(toDispatch?.generation !== undefined && { toGeneration: toDispatch.generation }) };
    return { id, admission: await receive(msg, senderTicket) };
  }

  async function acknowledge(msg: Message, reply?: string, by?: string, at?: string, senderTicket?: string) {
    // Retries after a disconnect must address the very same reply.
    const id = `reply:${msg.id}`;
    const existing = store.locate(id, msg.to)?.message;
    if (msg.read) {
      if (reply !== undefined && !(existing && existing.text === reply)) {
        throw new PfError('CORE-409', 'Message was already acknowledged.');
      }
      return id;
    }
    if (reply !== undefined) {
      if (!localAddress(msg.from)) throw new PfError('CORE-409', 'Answer a letter that came over AIHub with pf msg reply.');
      await send({ hub: msg.hub ?? '', project: msg.project ?? '' }, msg.to, msg.from, { text: reply, ref: msg.ref }, id, by, at, senderTicket);
    }
    mark(msg.to, msg.id);
    return id;
  }

  function bind(principal: MailPrincipal, scope: Project): Mailbox {
    const own = butlerAddress(scope);
    const ticket = principal.kind === 'butler' ? principal.wi : undefined;
    function readable(address: LocalAddress) {
      check(address);
      if (principal.kind === 'user') return;
      if (principal.kind === 'butler' && address === own) return;
      deny();
    }
    return {
      async send(from, to, content) {
        check(from);
        if (principal.kind === 'step') {
          const fixed = canonical(`session:${principal.session}` as LocalAddress);
          if ((from !== `session:${principal.session}` && from !== fixed) || to !== own) deny();
        } else if (principal.kind === 'butler') {
          if (from !== own) deny();
          if (to.startsWith('session:')) {
            const target = projectOf(to.slice('session:'.length));
            if (!target || !sameProject(target, scope)) deny();
          }
        } else if (principal.kind !== 'user' || from !== 'owner') deny();
        const { id } = await send(scope, from, to, content, undefined, undefined, undefined, ticket);
        return { id, to: store.locate(id)?.address ?? to };
      },
      async inbox(address, query) {
        readable(address);
        const rows = store.inbox(address, query);
        return ticket === undefined ? rows : rows.filter(message => ticketOf(message) === ticket);
      },
      async ack(address, id, reply) {
        readable(address);
        const msg = store.get(address, id);
        if (!msg) throw new PfError('CORE-404', 'Message not found.');
        if (ticket !== undefined && ticketOf(msg) !== ticket) deny();
        await acknowledge(msg, reply, undefined, undefined, ticket);
      },
    };
  }

  function messageState(address: LocalAddress, id: string): MessageState {
    return store.status(address, id)?.state ?? 'pending';
  }

  type Reply = { original: Message; target: LocalAddress; ticket?: string; targetDispatch?: MailDispatch; targetGeneration?: number;
    /** The letter goes to who acts for that side now, not to the instance the original names. */
    fresh?: boolean; gone?: LocalAddress; goneName?: string };
  async function prepareReply(actorAddress: LocalAddress, originalId: string, source: MailSource): Promise<Reply> {
    const located = store.locate(originalId, actorAddress);
    if (!located) throw new PfError('CORE-404', 'Message not found.');
    const original = located.message;
    if (original.notice || original.source === 'system') throw new PfError('CORE-409', 'Cannot reply to a delivery notice.');
    const fromMatch = original.from === actorAddress;
    // Nobody acts for its reader: any of the owner's sessions may answer, and the next letter then comes to that one.
    const takes = !fromMatch && source === 'agent' && (original.to === OwnerLocalAddress || isGone(original.to, original.toName !== undefined));
    const toMatch = original.to === actorAddress || takes;
    if (!fromMatch && !toMatch) deny();
    const rawTarget = toMatch ? original.from : original.to;
    const rawStorage = mailStorageAddress(String(rawTarget));
    if (!rawStorage) throw new PfError('CORE-409', 'Reply target is not a local mailbox.');
    const targetStorage = targetKey(rawStorage);
    if (source !== 'user' && (targetStorage === OwnerLocalAddress ? fromMatch
      : isGone(targetStorage, toMatch ? original.source === 'agent' : original.toName !== undefined))) {
      // Its own side may have written it before it took over: then too the letter is for the other one.
      const writer = rounds.writer(original.id)?.address;
      const peer = fromMatch || writer === actorAddress ? rounds.peer(original.id)?.address : writer;
      const now = peer && peer !== targetStorage && peer !== OwnerLocalAddress && !isGone(peer, true) ? targetKey(peer) : undefined;
      if (now) return { original, target: now, fresh: true };
      return { original, target: OwnerLocalAddress, fresh: true,
        ...(targetStorage !== OwnerLocalAddress && { gone: targetStorage, goneName: toMatch ? original.sender?.name : original.toName }) };
    }
    await validateReply?.({ actor: actorAddress, original, target: targetStorage });
    const ticket = butlerTicketOf(targetStorage);
    if (ticket && original.hub !== undefined && original.project !== undefined) {
      const scope = { hub: original.hub, project: original.project };
      const present = resolveButler?.(scope, ticket) ?? butlerAddress(scope);
      // A replaced butler session: the reply goes to the ticket's butler as it is now.
      if (present !== targetStorage) return { original, target: present, ticket };
    }
    let targetDispatch: MailDispatch | undefined;
    let targetGeneration: number | undefined;
    const stepOrigin = isStepAddress(targetStorage);
    if (targetStorage.startsWith('session:') && !stepOrigin) {
      const targetId = dispatchId(targetStorage) ?? targetStorage.slice('session:'.length);
      const toSender = rawStorage === mailStorageAddress(String(original.from));
      targetDispatch = toSender ? original.dispatch : original.toDispatch;
      targetGeneration = toSender ? original.generation : original.toGeneration ?? original.toDispatch?.generation;
      const current = dispatchOf?.(targetId);
      if (targetDispatch?.step !== undefined) {
        if (!current || current.step === undefined || !sameDispatch(current, targetDispatch)) {
          throw new PfError('CORE-409', 'Reply target dispatch is stale.');
        }
      } else if (current?.step !== undefined) {
        throw new PfError('CORE-409', 'Reply target dispatch is stale.');
      }
      if (targetGeneration !== undefined || current?.generation !== undefined) {
        if (targetGeneration === undefined || current?.generation !== targetGeneration) {
          throw new PfError('CORE-409', 'Reply target generation is stale.');
        }
      }
    }
    return { original, target: targetStorage, targetDispatch, targetGeneration };
  }

  async function sendLocal(actor: { address: LocalAddress; source: MailSource; dispatch?: MailDispatch; generation?: number; concrete?: string },
    input: LocalSendInput): Promise<LocalSendResult> {
    if (invalidText(input.text)) throw new PfError('CORE-400', 'Invalid message text.');
    const at = input.at ?? new Date().toISOString();
    const id = input.inputId ?? crypto.randomUUID();
    if (!validInputId(id)) throw new PfError('CORE-400', 'Invalid input id.');
    const existing = store.locate(id, actor.address);
    if (existing) {
      if (existing.message.from !== actor.address) deny();
      if (existing.status?.state === 'pending' && existing.address.startsWith('session:')) await flush(existing.address);
      return { id, state: messageState(existing.address, id), from: actor.address, to: existing.message.to };
    }
    let target: LocalAddress;
    let original: Message | undefined;
    let targetDispatch: MailDispatch | undefined;
    let targetGeneration: number | undefined;
    let targetFixed: ReturnType<typeof memberOf>;
    let moved: string | undefined;
    let fresh = input.replyTo === undefined;
    let gone: LocalAddress | undefined;
    let goneName: string | undefined;
    if (input.replyTo !== undefined) {
      const reply = await prepareReply(actor.address, input.replyTo, actor.source);
      original = reply.original;
      target = reply.target;
      targetDispatch = reply.targetDispatch;
      targetGeneration = reply.targetGeneration;
      moved = reply.ticket;
      fresh = reply.fresh === true;
      ({ gone, goneName } = reply);
      if (input.to !== undefined && targetKey(targetAddress(input.to)) !== target) {
        throw new PfError('CORE-409', 'Reply target must be the original sender.');
      }
      targetFixed = [original.from, original.to].map(value => {
        const storage = mailStorageAddress(String(value));
        return storage ? memberOf(canonical(storage)) : undefined;
      }).find(member => member?.kind === 'butler');
    } else {
      if (input.to === undefined) throw new PfError('CORE-400', 'A recipient is required.');
      refuseEnded(input.to);
      const fixedStorage = targetAddress(input.to);
      targetFixed = memberOf(fixedStorage);
      target = targetKey(fixedStorage);
      if (actor.source !== 'user' && isGone(target)) { gone = target; target = OwnerLocalAddress; }
    }
    const toButlerBox = target.startsWith('butler:');
    const workItem = moved !== undefined ? moved : targetFixed?.kind === 'butler' ? targetFixed.wi
      : toButlerBox ? (original ? undefined : stepTicketOf(actor.address)) ?? input.ref?.wi ?? input.workItem ?? original?.workItem
      : input.workItem ?? input.ref?.wi ?? original?.workItem;
    if (toButlerBox) {
      target = butlerRoute(target, workItem, butlerTicketOf(actor.address));
      if (target === OwnerLocalAddress && actor.source === 'user') {
        throw new PfError('CORE-409', workItem === undefined ? '没写是哪张票，请在会话里问' : '这张票没在跑，请用「开聊」');
      }
    }
    const scope = input.scope ?? (original?.hub !== undefined && original.project !== undefined
      ? { hub: original.hub, project: original.project }
      : original?.scope);
    const actorSession = actor.concrete ?? dispatchId(actor.address);
    const dispatch = input.dispatch ?? actor.dispatch ?? (actorSession ? dispatchOf?.(actorSession) : undefined);
    const generation = input.generation ?? actor.generation;
    const step = input.step ?? input.ref?.step ?? original?.step;
    const targetSession = dispatchId(target);
    const freshDispatch = input.toDispatch ?? (targetSession ? dispatchOf?.(targetSession) : undefined);
    const stepSender = isStepAddress(target);
    const bound = !fresh && !toButlerBox && !moved;
    const toDispatch = bound ? targetDispatch : stepSender ? undefined : freshDispatch;
    const toGeneration = bound ? targetGeneration : stepSender ? undefined : freshDispatch?.generation;
    // Every session of this host is its owner's; a ticket's own members need no such word.
    const writer = actor.source === 'agent' && actorSession ? agent?.(actorSession) : undefined;
    const reader = target.startsWith('session:') && !stepSender ? agent?.(target.slice('session:'.length)) : undefined;
    const called = gone && (agent?.(gone.slice('session:'.length))?.name ?? goneName);
    const msg: Message = {
      id, from: actor.address, to: target, text: input.text, at, read: false, status: 'pending',
      ...(writer && { sender: { own: true, ...(writer.name && { name: writer.name }) } }),
      ...(reader && { toName: reader.name ?? '' }), ...(stepSender && { toStep: true as const }),
      ...(gone && { was: { address: gone, ...(called && { name: called }) } }),
      ...(input.by && { by: input.by }), ...(input.ref && { ref: input.ref }), ...(input.options && { options: input.options }),
      ...(scope && { hub: scope.hub, project: scope.project, scope }),
      ...(input.replyTo !== undefined && { replyTo: input.replyTo }),
      source: actor.source,
      ...(dispatch && { dispatch }),
      ...(generation !== undefined && { generation }),
      ...(workItem !== undefined && { workItem }),
      ...(step !== undefined && { step }),
      ...(toDispatch && { toDispatch }),
      ...(toGeneration !== undefined && { toGeneration }),
    };
    if (!save(msg)) {
      const state = messageState(target, id);
      return { id, state, from: actor.address, to: target };
    }
    if (target.startsWith('session:')) {
      await flush(target);
    } else if (!target.startsWith('butler:') && store.setStatus(target, id, 'delivered')) {
      publishStatus(target, id, 'delivered');
    }
    return { id, state: messageState(target, id), from: actor.address, to: target };
  }

  /** Whether a letter to a session needs another reader: archived, or one this host had (`had`, else by its mail) and has no more. */
  function isGone(address: LocalAddress, had = store.hadSession(address)): boolean {
    if (!agent || !address.startsWith('session:') || memberOf(address) || butlerTicketOf(address)) return false;
    const known = agent(address.slice('session:'.length));
    return known ? known.gone === true : had;
  }
  const rounds = localRounds({
    letters: () => store.all(), state: (address, id) => store.status(address, id)?.state, done: store.done, since: store.since,
    step: message => message.source === 'step' || message.toStep === true || message.toDispatch?.step !== undefined ||
      isStepAddress(message.from) || isStepAddress(message.to),
    ticket: butlerTicketOf,
    agent: address => ({ ...agent?.(address.slice('session:'.length)), gone: isGone(address, true) }),
    ended: ({ hub, project }, wi) => hub !== undefined && project !== undefined && !ticketOpen({ hub, project }, wi),
  });
  function markDone(actor: { address: LocalAddress; source: MailSource }, id: string, done: boolean) {
    const found = rounds.find(id);
    if (!found) throw new PfError('CORE-404', 'Message not found.');
    const { box, round } = found, starter = round.from.address;
    const same = starter === actor.address || (round.from.wi !== undefined && round.from.wi === butlerTicketOf(actor.address));
    if (actor.source !== 'user' && !same) throw notStarter();
    store.setDone(box, round.id, done ? round.lastId : null);
    bus.publish(`mailbox/${box}`, 'msg.done', { id: round.id, done });
  }

  function statusFor(actor: { address: LocalAddress }, id: string): LocalMessageStatus {
    const located = store.locate(id, actor.address);
    if (!located) throw new PfError('CORE-404', 'Message not found.');
    if (located.message.from !== actor.address && located.message.to !== actor.address) deny();
    const state = store.status(located.address, id) ?? { state: located.message.status ?? 'pending' };
    return {
      id, state: state.state, ...(state.reason && { reason: state.reason }), ...(state.at && { at: state.at }),
      read: located.message.read, from: located.message.from, to: located.message.to,
      ...(located.message.replyTo !== undefined && { replyTo: located.message.replyTo }),
    };
  }

  function local(actor: LocalActor): LocalMailbox {
    const normalized = normalizeActor(actor, canonical, memberOf);
    return {
      send: input => sendLocal(normalized, input),
      reply: (id, input) => sendLocal(normalized, { ...input, replyTo: id, ...(input.to === undefined ? {} : { to: input.to }) }),
      async inbox(query) { return store.inbox(normalized.address, query); },
      async read(id) {
        if (!store.get(normalized.address, id)) throw new PfError('CORE-404', 'Message not found.');
        mark(normalized.address, id);
      },
      async status(id) { return statusFor(normalized, id); },
      async done(id, done = true) { markDone(normalized, id, done); },
    };
  }

  async function message(scope: Project, id: string) {
    return store.find(id, scope.hub, scope.project);
  }
  async function ownerMessage(scope: Project, id: string) {
    const found = await message(scope, id);
    return found && formalOwner(found) ? found : undefined;
  }

  async function questions(scope: Project, wi: string) {
    return store.inbox('owner', { unread: true }).filter(m => sameProject(scope, m) && m.ref?.wi === wi);
  }

  /** `released`: the run's claim is gone. The words then wait in the logical butler box, on disk and outside the capsule, until the ticket's next run takes them (`handOver`). */
  async function answer(scope: Project, run: AnswerTarget, text: string, by?: string, released = false): Promise<protocol.OwnerMessageAck & { id: string }> {
    if (run.lane.project !== scope.project) deny();
    if (run.status === 'done' || run.status === 'fail') throw new PfError('CORE-409', 'Run has ended.');
    if (invalidText(text)) throw new PfError('CORE-400', 'Invalid message text.');
    const at = new Date().toISOString();
    const ref = { wi: run.wi, step: run.step };
    let id: string;
    let disposition = 'wake';
    const execution = !released && formalRoute?.({ scope, run }) === 'execution' && recordFormal !== undefined;
    if (run.session && !execution) {
      const target = projectOf(run.session);
      if (target && !sameProject(scope, target)) deny();
      const address = targetKey(`session:${run.session}` as LocalAddress);
      const dispatch: MailDispatch = { step: run.step, round: run.round, session: run.session };
      id = crypto.randomUUID();
      const msg: Message = {
        id, from: 'owner', to: address, text, at, read: false, status: 'pending', ref,
        ...(by && { by }), hub: scope.hub, project: scope.project, scope, source: 'user',
        workItem: run.wi, step: run.step, dispatch, toDispatch: dispatch,
      };
      save(msg);
      const result = await serialized(address, () => attemptDelivery(address, msg));
      const state = store.status(address, id);
      disposition = result.queued ? 'queued'
        : result.outcome === 'failed' ? 'failed'
        : result.outcome === 'deferred' ? 'resume'
        : state?.state === 'delivered' || store.get(address, id)?.read ? 'delivered' : 'pending';
    } else if (execution) {
      const question = (await questions(scope, run.wi)).at(-1);
      id = question ? `reply:${question.id}` : crypto.randomUUID();
      const dispatch: MailDispatch = { step: run.step, round: run.round, ...(run.session && { session: run.session }) };
      const msg: Message = {
        id, from: 'owner', to: butlerAddress(scope), text, at, read: false, status: 'pending', ref,
        ...(by && { by }), hub: scope.hub, project: scope.project, scope, source: 'user',
        workItem: run.wi, step: run.step, dispatch,
      };
      await recordFormal!({ scope, message: msg, run });
      if (store.put({ ...msg, read: true, status: 'delivered' })) {
        bus.publish(`mailbox/${msg.to}`, 'msg.status', { id: msg.id, state: 'delivered' });
      }
      if (question) mark('owner', question.id);
      disposition = 'resume';
    } else {
      const question = (await questions(scope, run.wi)).at(-1);
      if (question) id = await acknowledge(question, text, by, at);
      else ({ id } = await send(scope, 'owner', butlerAddress(scope), { text, ref }, undefined, by, at));
    }
    return { id, status: 'recorded', at, kind: 'message', step: run.step, spawn_n: run.round,
      delivered: disposition === 'delivered', disposition };
  }

  async function recover() {
    const byAddress = new Map<LocalAddress, string[]>();
    for (const { address, id } of store.pending()) {
      if (!address.startsWith('session:')) continue;
      const list = byAddress.get(address) ?? [];
      list.push(id);
      byAddress.set(address, list);
    }
    await Promise.all([...byAddress].map(([address, ids]) => serialized(address, async () => {
      for (const id of ids) {
        const message = store.get(address, id);
        if (message && (store.status(address, id)?.state ?? message.status) === 'pending') await attemptDelivery(address, message);
      }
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

  /** A ticket's end: letters its members never got go back to their senders as failed, and its open questions need no answer. */
  async function expireTicket(scope: Project, wi: string, reason = 'ticket-ended') {
    const box = butlerAddress(scope);
    for (const { address } of store.pending()) {
      await serialized(address, async () => {
        for (const message of store.inbox(address)) {
          if (message.notice) continue;
          if (store.status(address, message.id)?.state !== 'pending') continue;
          if (message.hub !== undefined && message.project !== undefined && !sameProject({ hub: message.hub, project: message.project }, scope)) continue;
          if (address === box ? message.read || ticketOf(message) !== wi : (memberOf(address)?.wi ?? butlerTicketOf(address)) !== wi) continue;
          await fail(address, message, reason);
        }
      });
    }
    for (const question of await questions(scope, wi)) mark('owner', question.id);
  }

  /** The system notices in the owner's local box whose id starts with `prefix`, oldest first. */
  const notices = (prefix: string) => store.inbox(OwnerLocalAddress).filter(m => m.notice && m.id.startsWith(prefix));
  const retract = (id: string) => store.retract(OwnerLocalAddress, id);
  /** The local boxes the owner has exchanged ordinary mail with, in either direction. */
  const mailed = () => store.correspondents(OwnerLocalAddress);

  /**
   * Keeps a letter that came over AIHub, under the receiving session's own project; its delivery goes on by itself. False:
   * it is here already.
   */
  function accept(letter: Omit<Message, 'read' | 'status'>): boolean {
    const to = targetKey(letter.to);
    const target = projectOf(concreteId(to) ?? '');
    const reader = to.startsWith('session:') ? agent?.(to.slice('session:'.length)) : undefined;
    if (!save({ ...letter, to, read: false, status: to === OwnerLocalAddress ? 'delivered' : 'pending', ...(reader && { toName: reader.name ?? '' }),
      ...(target && { hub: target.hub, project: target.project, scope: target }) })) return false;
    if (to.startsWith('session:')) void flush(to).catch(() => {});
    return true;
  }
  /** The letters of one AIHub whose session went away before reading them. One whose session is back is tried again. */
  async function unread(aihub: string): Promise<{ address: LocalAddress; id: string }[]> {
    const out: { address: LocalAddress; id: string }[] = [];
    for (const { address, message } of pending()) {
      const { id } = message;
      if (message.aihub !== aihub || !address.startsWith('session:') || memberOf(address) || butlerTicketOf(address) || claimed.has(id)) continue;
      if (!isGone(address)) {
        if (!waiting.has(waitingKey(address, id))) void flush(address).catch(() => {});
      } else if (await echoed?.({ address, message })) {
        if (store.setStatus(address, id, 'delivered')) publishStatus(address, id, 'delivered');
      } else out.push({ address, id });
    }
    return out;
  }
  /** AIHub has an unread letter again. A session that came back and took it meanwhile keeps it. */
  function givenBack({ address, id }: { address: LocalAddress; id: string }) {
    return serialized(address, async () => {
      if (claimed.has(id) || store.status(address, id)?.state !== 'pending') return;
      store.giveBack(address, id);
      publishStatus(address, id, 'delivered');
    });
  }
  /** Tells the session or ticket butler that sent a letter what became of it; a session that is gone is told nothing. */
  function tell(address: LocalAddress, notice: Pick<Message, 'id' | 'from' | 'text' | 'workItem'>) {
    if (!isGone(address, true)) accept({ ...notice, to: address, at: new Date().toISOString(), source: 'system' });
  }
  /** A stored letter by its id, wherever it is; the copy to or from `prefer` first. */
  const letter = (id: string, prefer?: LocalAddress) => store.locate(id, prefer)?.message;
  /** Whether this host has, or once had, the session or ticket member behind an address. */
  const here = (address: LocalAddress) => memberOf(address) !== undefined || agent?.(address.slice('session:'.length)) !== undefined || store.hadSession(address);

  return { for: bind, notices, retract, mailed, accept, tell, letter, here, gone: (address: LocalAddress) => isGone(address), rounds: rounds.list, round: rounds.find,
    stepAddress: isStepAddress, ticketOf: butlerTicketOf, actor: (actor: LocalActor) => normalizeActor(actor, canonical, memberOf), resume, hold, flush, sessionRow, message, ownerMessage, questions, answer, local, refuseEnded,
    takeForDispatch, expireDispatch, expireTicket, pending, failPending, handOver, migrate, migrateSession, ingest: receive, recover,
    status: (actor: LocalActor, id: string) => Promise.resolve(statusFor(normalizeActor(actor, canonical, memberOf), id)), unread, givenBack };
}
