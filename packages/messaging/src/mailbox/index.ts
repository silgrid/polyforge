import { PfError } from '@polyforge/kernel';
import { parseAddress } from '@polyforge/contract';
import type { protocol } from '@polyforge/contract/host';
import { butlerAddress, isRemoteAgentAddress, localAddress, mailStorageAddress, sameProject, sessionIDOf } from './model.ts';
import type {
  Address, Content, LocalActor, LocalAddress, LocalMailbox, LocalMessageStatus, LocalSendInput, LocalSendResult,
  MailDispatch, MailSource, Mailbox, MailPrincipal, Message, MessageState, Project,
} from './model.ts';
import { mailboxStore } from './store.ts';
import { split, transport, type MailNetwork } from './network.ts';

export type { MailNetwork } from './network.ts';
export * from './model.ts';

type AnswerTarget = {
  wi: string; lane: { project: string }; status: string; step: string; round: number; session?: string;
};

export type MailAdmitResult = { outcome: 'accepted' | 'deferred' | 'failed'; reason?: string; queued?: boolean; wait?: boolean };

export interface MailboxPorts {
  state: string;
  bus: {
    publish(topic: string, kind: string, data: unknown): void;
    snapshotOf(prefix: string, read: (topic: string) => Promise<unknown>): void;
  };
  network?(scope: Project): MailNetwork | undefined;
  projectOf(session: string, machine?: string): Project | undefined;
  deliver(input: { id: string; text: string; sendId: string }): Promise<'queued' | void>;
  admitMail?(input: { address: LocalAddress; message: Message }): Promise<MailAdmitResult> | MailAdmitResult;
  echoed?(input: { address: LocalAddress; message: Message }): Promise<boolean> | boolean;
  validateReply?(input: { actor: LocalAddress; original: Message; target: LocalAddress }): Promise<void> | void;
  notifyFailure?(input: { message: Message; notice: Message }): Promise<void> | void;
  available?(input: { id: string; source: 'user' | 'agent'; retry(): void }): () => void;
  dispatchOf?(session: string): MailDispatch | undefined;
  resolveButler?(scope: Project): LocalAddress | undefined;
  formal?(input: { scope: Project; message: Message }): Promise<{ address: LocalAddress; message: Partial<Message> } | undefined>
    | { address: LocalAddress; message: Partial<Message> } | undefined;
}

function deny(): never { throw new PfError('AUTH-403', 'Mailbox out of scope.'); }
function check(address: string): asserts address is LocalAddress {
  if (!localAddress(address)) throw new PfError('CORE-400', 'Invalid mailbox address.');
}
const invalidText = (text: unknown) => typeof text !== 'string' || !text.trim() || text.includes('\0');
const validInputId = (id: unknown): id is string => typeof id === 'string' && /^[^\s\0]{1,200}$/u.test(id);
const formalOwner = (m: Message) => m.from === 'owner' && (m.source === undefined || m.source === 'user') && !m.notice;
function inferredSource(m: Message): MailSource {
  if (m.source) return m.source;
  const from = String(m.from);
  if (from === 'owner' || from === 'user:owner@localhost') return 'user';
  if (from.startsWith('butler:')) return 'butler';
  if (from.startsWith('session:')) return 'agent';
  return 'system';
}
const sameDispatch = (a: MailDispatch, b: MailDispatch) =>
  a.session === b.session && (b.step === undefined || a.step === b.step) &&
  (b.round === undefined || a.round === b.round) && (b.generation === undefined || a.generation === b.generation);

function normalizeActor(actor: LocalActor) {
  if (actor.kind === 'user') {
    if (actor.address !== undefined && actor.address !== 'user:owner@localhost') {
      throw new PfError('CORE-400', 'Invalid local user address.');
    }
    return { address: 'user:owner@localhost' as LocalAddress, source: 'user' as MailSource };
  }
  if (!actor.address) throw new PfError('CORE-400', 'An agent address is required.');
  if (isRemoteAgentAddress(actor.address)) throw new PfError('CORE-409', 'Remote agent addresses are not supported for local mail.');
  const storage = mailStorageAddress(actor.address);
  if (!storage?.startsWith('session:')) throw new PfError('CORE-400', 'Invalid agent address.');
  return {
    address: storage, source: actor.kind as MailSource,
    ...(actor.dispatch && { dispatch: actor.dispatch }),
    ...(actor.generation !== undefined && { generation: actor.generation }),
  };
}

function targetAddress(value: string): LocalAddress {
  if (value === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
  if (isRemoteAgentAddress(value)) throw new PfError('CORE-409', 'Remote agent addresses are not supported for local mail.');
  const parsed = parseAddress(value);
  if (parsed?.kind === 'user' && parsed.domain === 'aihub') throw new PfError('CORE-409', 'AIHub user addresses are not local mailboxes.');
  if (parsed?.kind === 'user' && parsed.domain === 'localhost') return 'user:owner@localhost';
  const storage = mailStorageAddress(value);
  if (!storage) throw new PfError('CORE-400', 'Invalid mailbox address.');
  return storage;
}

export function createMailbox({ state, bus, projectOf, deliver, network, admitMail, echoed, validateReply, notifyFailure,
  available, dispatchOf, resolveButler, formal }: MailboxPorts) {
  const remote = transport(network ?? (() => undefined));
  const store = mailboxStore(state);
  bus.snapshotOf('mailbox', async topic => {
    const address = topic.slice('mailbox/'.length);
    check(address);
    return store.inbox(address, { unread: true });
  });

  function publishStatus(address: LocalAddress, id: string, state: MessageState, reason?: string) {
    bus.publish(`mailbox/${address}`, 'msg.status', { id, state, ...(reason && { reason }) });
  }

  function save(message: Message) {
    if (!store.put(message)) return false;
    bus.publish(`mailbox/${message.to}`, 'msg.received', message);
    return true;
  }
  function mark(address: LocalAddress, id: string) {
    if (store.ack(address, id)) bus.publish(`mailbox/${address}`, 'msg.ack', { id });
  }

  function sessionRow(id: string, event: Record<string, unknown>) {
    const message = event.message as { role?: string; requestId?: string } | undefined;
    if (event.type !== 'message_end' || message?.role !== 'user' || !message.requestId) return;
    const address = `session:${id}` as const;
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
  const claimed = new Set<string>();
  const waiting = new Map<string, () => void>();

  function waitingKey(address: LocalAddress, id: string) { return `${address}\0${id}`; }
  function clearWaiting(address: LocalAddress, id: string) {
    const key = waitingKey(address, id);
    waiting.get(key)?.();
    waiting.delete(key);
  }
  function waitAvailable(address: LocalAddress, message: Message) {
    const id = sessionIDOf(address);
    if (!id || !available) return;
    const key = waitingKey(address, message.id);
    if (waiting.has(key)) return;
    const stop = available({ id, source: message.source === 'user' ? 'user' : 'agent', retry: () => {
      clearWaiting(address, message.id);
      void flush(address).catch(() => {});
    } });
    waiting.set(key, stop);
  }

  async function noticeFailure(address: LocalAddress, message: Message, reason: string) {
    if (!store.claimFailureNotice(address, message.id)) return;
    const sender = mailStorageAddress(String(message.from));
    if (!sender) return;
    const project = message.hub !== undefined && message.project !== undefined ? { hub: message.hub, project: message.project } : undefined;
    const notice: Message = {
      id: `failure:${message.id}`, from: address, to: sender, text: `Delivery failed for ${message.id}: ${reason}`,
      at: new Date().toISOString(), read: false, status: 'delivered', source: 'system', notice: true,
      ...(project && { hub: project.hub, project: project.project, scope: project }),
    };
    if (store.put(notice)) {
      bus.publish(`mailbox/${notice.to}`, 'msg.received', notice);
      publishStatus(notice.to, notice.id, 'delivered');
    }
    try { await notifyFailure?.({ message, notice }); } catch { /* the durable notice is already kept */ }
  }
  async function attemptDelivery(address: LocalAddress, message: Message): Promise<MailAdmitResult> {
    const current = store.status(address, message.id);
    if (current && current.state !== 'pending') return { outcome: current.state === 'delivered' ? 'accepted' : 'failed', reason: current.reason };
    if (message.notice || message.source === 'system') return { outcome: 'accepted' };
    if (!store.tracked(address, message.id) && !store.setStatus(address, message.id, 'pending')) {
      return { outcome: 'failed', reason: 'not-tracked' };
    }
    const session = sessionIDOf(address);
    if (session && held.has(session) && !formalOwner(message)) {
      return { outcome: 'deferred', reason: 'dispatch-startup', wait: false };
    }
    if (await echoed?.({ address, message })) {
      if (store.setStatus(address, message.id, 'delivered')) publishStatus(address, message.id, 'delivered');
      clearWaiting(address, message.id);
      return { outcome: 'accepted' };
    }
    let result: MailAdmitResult;
    try {
      if (admitMail) result = await admitMail({ address, message });
      else {
        const id = sessionIDOf(address);
        if (!id) result = { outcome: 'failed', reason: 'not-a-session' };
        else {
          const out = await deliver({ id, text: message.text, sendId: message.id });
          result = out === 'queued' ? { outcome: 'accepted', queued: true } : { outcome: 'accepted' };
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      result = /not running|session-busy|lifecycle|换代/i.test(detail)
        ? { outcome: 'deferred', reason: detail } : { outcome: 'failed', reason: detail };
    }
    if (result.outcome === 'failed') {
      const reason = result.reason ?? 'delivery-failed';
      clearWaiting(address, message.id);
      if (store.setStatus(address, message.id, 'failed', reason)) {
        publishStatus(address, message.id, 'failed', reason);
        await noticeFailure(address, message, reason);
      }
    } else if (result.outcome === 'accepted') {
      clearWaiting(address, message.id);
    } else if (result.wait !== false) {
      waitAvailable(address, message);
    }
    return result;
  }
  function flush(address: LocalAddress, opts: { formal?: boolean; legacy?: boolean } = {}) {
    return serialized(address, async () => {
      const id = sessionIDOf(address);
      for (const message of store.inbox(address)) {
        if (claimed.has(message.id) || message.notice || message.source === 'system') continue;
        if (opts.formal && !formalOwner(message)) continue;
        if (id && held.has(id) && !message.notice && !(opts.formal && formalOwner(message))) continue;
        const state = store.status(address, message.id)?.state ?? message.status;
        if (state !== undefined && state !== 'pending') continue;
        if (state === undefined) {
          if (!opts.legacy || message.read) continue;
        }
        await attemptDelivery(address, message);
      }
    });
  }
  async function hold(id: string) { held.add(id); }
  async function resume(id: string, kind: 'formal' | 'ordinary' = 'ordinary') {
    const address = `session:${id}` as const;
    if (kind === 'ordinary') {
      held.delete(id);
      await flush(address, { legacy: true });
    } else {
      await flush(address, { formal: true, legacy: true });
    }
  }
  async function takeForDispatch(id: string, dispatch: MailDispatch): Promise<Message | undefined> {
    const address = `session:${id}` as const;
    return serialized(address, async () => {
      const candidates = store.inbox(address).filter(m => !m.notice && m.source !== 'system' && !m.read &&
        !claimed.has(m.id) && store.status(address, m.id)?.state === 'pending' &&
        m.toDispatch !== undefined && sameDispatch(m.toDispatch, dispatch))
        .sort((a, b) => Number(formalOwner(b)) - Number(formalOwner(a)));
      const pick = candidates[0];
      if (!pick) return undefined;
      claimed.add(pick.id);
      return structuredClone(pick);
    });
  }
  async function expireDispatch(id: string, reason = 'dispatch-ended', dispatch?: MailDispatch) {
    const address = `session:${id}` as const;
    await serialized(address, async () => {
      for (const message of store.inbox(address)) {
        if (message.toDispatch?.session !== id || message.notice) continue;
        if (dispatch && !sameDispatch(message.toDispatch, dispatch)) continue;
        if (store.status(address, message.id)?.state !== 'pending') continue;
        claimed.delete(message.id);
        clearWaiting(address, message.id);
        if (store.setStatus(address, message.id, 'failed', reason)) {
          publishStatus(address, message.id, 'failed', reason);
          await noticeFailure(address, message, reason);
        }
      }
    });
  }
  async function migrate(scope: Project, target?: { session: string; generation?: number }) {
    const from = butlerAddress(scope);
    for (const message of store.inbox(from, { unread: true })) {
      if (message.notice || message.source === 'system') continue;
      if (formalOwner(message)) {
        const routed = await formal?.({ scope, message });
        if (!routed) continue;
        const moved: Message = { ...message, ...routed.message, id: message.id, to: routed.address, read: false, status: 'pending' };
        store.put(moved);
        await mark(from, message.id);
        if (routed.address.startsWith('session:')) await flush(routed.address);
        continue;
      }
      if (!target) continue;
      if (message.generation !== undefined && target.generation !== undefined && message.generation !== target.generation) {
        const reason = 'stale-generation';
        if (store.setStatus(from, message.id, 'failed', reason)) publishStatus(from, message.id, 'failed', reason);
        await noticeFailure(from, message, reason);
        await mark(from, message.id);
        continue;
      }
      const address = `session:${target.session}` as const;
      const moved: Message = { ...message, id: message.id, to: address, read: false, status: 'pending',
        source: inferredSource(message), hub: scope.hub, project: scope.project, scope,
        ...(target.generation !== undefined && { generation: target.generation }) };
      store.put(moved);
      await mark(from, message.id);
      await flush(address);
    }
  }

  async function receive(msg: Message) {
    const { to, text } = msg;
    const normalized: Message = { ...msg, status: msg.status ?? 'pending', source: inferredSource(msg) };
    if (!to.startsWith('session:')) {
      if (save(normalized) && store.setStatus(normalized.to, normalized.id, 'delivered')) publishStatus(normalized.to, normalized.id, 'delivered');
      return;
    }
    const session = to.slice('session:'.length);
    const target = projectOf(session);
    if (target && !sameProject(target, msg)) return;
    if (!save(normalized)) return;
    await flush(normalized.to, { legacy: true });
    const state = store.status(normalized.to, normalized.id)?.state;
    return state === 'delivered' ? 'delivered' : state === 'failed' ? undefined : 'resume';
  }

  async function send(scope: Project, from: LocalAddress, address: Address, body: Content,
    id: string = crypto.randomUUID(), by?: string, at = new Date().toISOString(), route?: Project) {
    const { dest, machine } = split(address);
    const { text, ref, options } = body;
    if (invalidText(text)) throw new PfError('CORE-400', 'Invalid message text.');
    let { hub, project } = scope;
    let to = dest;
    if (dest.startsWith('session:')) {
      ({ hub, project } = route ?? projectOf(dest.slice('session:'.length), machine) ?? scope);
    } else if (dest.startsWith('butler:')) {
      const slash = dest.indexOf('/');
      hub = dest.slice('butler:'.length, slash);
      project = dest.slice(slash + 1);
      to = resolveButler?.({ hub, project }) ?? dest;
    }
    const base = { hub, project, from, to, text, id, at, read: false, status: 'pending' as const,
      ...(by && { by }), ...(ref && { ref }), ...(options && { options }) };
    const source = inferredSource(base as Message);
    const toDispatch = to.startsWith('session:') ? dispatchOf?.(to.slice('session:'.length)) : undefined;
    const msg: Message = { ...base, source, ...(toDispatch && { toDispatch }) };
    if (machine && await remote.post({ hub, project }, from, to, machine, msg)) return { id };
    return { id, admission: await receive(msg) };
  }

  async function acknowledge(msg: Message, reply?: string, by?: string, at?: string) {
    // Retries after a disconnect must address the very same reply.
    const id = `reply:${msg.id}`;
    const existing = store.locate(id)?.message;
    if (msg.read) {
      if (reply !== undefined && !(existing && existing.text === reply)) {
        throw new PfError('CORE-409', 'Message was already acknowledged.');
      }
      return id;
    }
    if (reply !== undefined) await send({ hub: msg.hub ?? '', project: msg.project ?? '' }, msg.to, msg.from, { text: reply, ref: msg.ref }, id, by, at);
    mark(msg.to, msg.id);
    return id;
  }

  function bind(principal: MailPrincipal, scope: Project): Mailbox {
    const own = butlerAddress(scope);
    function readable(address: LocalAddress) {
      check(address);
      if (principal.kind !== 'user' && !(principal.kind === 'butler' && address === own)) deny();
    }
    return {
      async send(from, to, content) {
        check(from);
        if (principal.kind === 'step') {
          if (from !== `session:${principal.session}` || to !== own) deny();
        } else if (principal.kind === 'butler') {
          if (from !== own) deny();
          if (to.startsWith('session:')) {
            const { dest, machine } = split(to);
            const target = projectOf(dest.slice('session:'.length), machine);
            if (!target || !sameProject(target, scope)) deny();
          }
        } else if (principal.kind !== 'user' || from !== 'owner') deny();
        const { id } = await send(scope, from, to, content);
        return { id };
      },
      async inbox(address, query) {
        readable(address);
        return store.inbox(address, query);
      },
      async ack(address, id, reply) {
        readable(address);
        const msg = store.get(address, id);
        if (!msg) throw new PfError('CORE-404', 'Message not found.');
        await acknowledge(msg, reply);
      },
    };
  }

  function messageState(address: LocalAddress, id: string): MessageState {
    return store.status(address, id)?.state ?? 'pending';
  }

  async function prepareReply(actorAddress: LocalAddress, originalId: string) {
    const located = store.locate(originalId);
    if (!located) throw new PfError('CORE-404', 'Message not found.');
    const original = located.message;
    if (original.notice || original.source === 'system') throw new PfError('CORE-409', 'Cannot reply to a delivery notice.');
    const fromMatch = original.from === actorAddress;
    const toMatch = original.to === actorAddress;
    if (!fromMatch && !toMatch) deny();
    const target = toMatch ? original.from : original.to;
    const targetStorage = mailStorageAddress(String(target));
    if (!targetStorage) throw new PfError('CORE-409', 'Reply target is not a local mailbox.');
    await validateReply?.({ actor: actorAddress, original, target: targetStorage });
    return { original, target: targetStorage };
  }

  async function sendLocal(actor: { address: LocalAddress; source: MailSource; dispatch?: MailDispatch; generation?: number },
    input: LocalSendInput): Promise<LocalSendResult> {
    if (invalidText(input.text)) throw new PfError('CORE-400', 'Invalid message text.');
    const at = input.at ?? new Date().toISOString();
    const id = input.inputId ?? crypto.randomUUID();
    if (!validInputId(id)) throw new PfError('CORE-400', 'Invalid input id.');
    const existing = store.locate(id);
    if (existing) {
      if (existing.message.from !== actor.address) deny();
      if (existing.status?.state === 'pending' && existing.address.startsWith('session:')) await flush(existing.address);
      return { id, state: messageState(existing.address, id), from: actor.address, to: existing.message.to };
    }
    let target: LocalAddress;
    let original: Message | undefined;
    if (input.replyTo !== undefined) {
      const reply = await prepareReply(actor.address, input.replyTo);
      original = reply.original;
      target = reply.target;
      if (input.to !== undefined && targetAddress(input.to) !== target) {
        throw new PfError('CORE-409', 'Reply target must be the original sender.');
      }
    } else {
      if (input.to === undefined) throw new PfError('CORE-400', 'A recipient is required.');
      target = targetAddress(input.to);
    }
    if (target.startsWith('butler:')) {
      const slash = target.indexOf('/');
      target = resolveButler?.({ hub: target.slice('butler:'.length, slash), project: target.slice(slash + 1) }) ?? target;
    }
    const scope = input.scope ?? (original?.hub !== undefined && original.project !== undefined
      ? { hub: original.hub, project: original.project }
      : original?.scope);
    const dispatch = input.dispatch ?? actor.dispatch;
    const generation = input.generation ?? actor.generation;
    const workItem = input.workItem ?? input.ref?.wi ?? original?.workItem;
    const step = input.step ?? input.ref?.step ?? original?.step;
    const toDispatch = input.toDispatch ?? (target.startsWith('session:') ? dispatchOf?.(target.slice('session:'.length)) : undefined);
    const msg: Message = {
      id, from: actor.address, to: target, text: input.text, at, read: false, status: 'pending',
      ...(input.by && { by: input.by }), ...(input.ref && { ref: input.ref }), ...(input.options && { options: input.options }),
      ...(scope && { hub: scope.hub, project: scope.project, scope }),
      ...(input.replyTo !== undefined && { replyTo: input.replyTo }),
      source: actor.source,
      ...(dispatch && { dispatch }),
      ...(generation !== undefined && { generation }),
      ...(workItem !== undefined && { workItem }),
      ...(step !== undefined && { step }),
      ...(toDispatch && { toDispatch }),
    };
    if (!save(msg)) {
      const state = messageState(target, id);
      return { id, state, from: actor.address, to: target };
    }
    if (target.startsWith('session:')) {
      await flush(target);
    } else if (store.setStatus(target, id, 'delivered')) {
      publishStatus(target, id, 'delivered');
    }
    return { id, state: messageState(target, id), from: actor.address, to: target };
  }

  function statusFor(actor: { address: LocalAddress }, id: string): LocalMessageStatus {
    const located = store.locate(id);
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
    const normalized = normalizeActor(actor);
    return {
      send: input => sendLocal(normalized, input),
      reply: (id, input) => sendLocal(normalized, { ...input, replyTo: id, ...(input.to === undefined ? {} : { to: input.to }) }),
      async inbox(query) { return store.inbox(normalized.address, query); },
      async read(id) {
        if (!store.get(normalized.address, id)) throw new PfError('CORE-404', 'Message not found.');
        mark(normalized.address, id);
      },
      async status(id) { return statusFor(normalized, id); },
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

  async function answer(scope: Project, run: AnswerTarget, text: string, by?: string): Promise<protocol.OwnerMessageAck & { id: string }> {
    if (run.lane.project !== scope.project) deny();
    if (run.status === 'done' || run.status === 'fail') throw new PfError('CORE-409', 'Run has ended.');
    if (invalidText(text)) throw new PfError('CORE-400', 'Invalid message text.');
    const at = new Date().toISOString();
    const ref = { wi: run.wi, step: run.step };
    let id: string;
    let disposition = 'wake';
    if (run.session) {
      const target = projectOf(run.session);
      if (target && !sameProject(scope, target)) deny();
      const address = `session:${run.session}` as const;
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
    } else {
      const question = (await questions(scope, run.wi)).at(-1);
      if (question) id = await acknowledge(question, text, by, at);
      else ({ id } = await send(scope, 'owner', butlerAddress(scope), { text, ref }, undefined, by, at));
    }
    return { id, status: 'recorded', at, kind: 'message', step: run.step, spawn_n: run.round,
      delivered: disposition === 'delivered', disposition };
  }

  return { for: bind, resume, hold, flush, sessionRow, message, ownerMessage, questions, answer, local,
    takeForDispatch, expireDispatch, migrate,
    status: (actor: LocalActor, id: string) => Promise.resolve(statusFor(normalizeActor(actor), id)),
    poll: (scope: Project) => remote.poll(scope, async msg => { await receive(msg); }) };
}
