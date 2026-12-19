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

export type MailAdmitResult = { outcome: 'accepted' | 'deferred' | 'failed'; reason?: string };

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
}

function deny(): never { throw new PfError('AUTH-403', 'Mailbox out of scope.'); }
function check(address: string): asserts address is LocalAddress {
  if (!localAddress(address)) throw new PfError('CORE-400', 'Invalid mailbox address.');
}
const invalidText = (text: unknown) => typeof text !== 'string' || !text.trim() || text.includes('\0');
const validInputId = (id: unknown): id is string => typeof id === 'string' && /^[^\s\0]{1,200}$/u.test(id);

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

export function createMailbox({ state, bus, projectOf, deliver, network, admitMail, echoed, validateReply, notifyFailure }: MailboxPorts) {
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
    const kind = message.to.startsWith('butler:') ? 'msg.to.butler' : 'msg.received';
    bus.publish(`mailbox/${message.to}`, kind, message);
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
      if (store.setStatus(address, message.requestId, 'delivered')) publishStatus(address, message.requestId, 'delivered');
      return;
    }
    mark(address, message.requestId);
  }

  // Admission is not a receipt. Only a new session generation replays unconfirmed mail.
  const active = new Map<string, Promise<unknown>>();
  function forward(id: string, incoming?: Message) {
    const address = `session:${id}` as const;
    const turn = Promise.resolve(active.get(id)).catch(() => {}).then(async () => {
      const messages = incoming ? [incoming]
        : store.inbox(address, { unread: true }).filter(m => !store.tracked(address, m.id));
      for (const m of messages) {
        const admitted = await deliver({ id, text: m.text, sendId: m.id });
        if (incoming) return admitted;
      }
    }).finally(() => { if (active.get(id) === turn) active.delete(id); });
    active.set(id, turn);
    return turn;
  }
  const queues = new Map<string, Promise<void>>();
  function serialized(address: LocalAddress, task: () => Promise<void>): Promise<void> {
    const previous = queues.get(address) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task).finally(() => {
      if (queues.get(address) === next) queues.delete(address);
    });
    queues.set(address, next);
    return next;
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
  async function attemptDelivery(address: LocalAddress, message: Message) {
    const current = store.status(address, message.id);
    if (current?.state !== 'pending') return;
    if (message.notice || message.source === 'system') return;
    if (await echoed?.({ address, message })) {
      if (store.setStatus(address, message.id, 'delivered')) publishStatus(address, message.id, 'delivered');
      return;
    }
    let result: MailAdmitResult;
    try {
      if (admitMail) result = await admitMail({ address, message });
      else {
        const session = sessionIDOf(address);
        if (!session) result = { outcome: 'failed', reason: 'not-a-session' };
        else { await deliver({ id: session, text: message.text, sendId: message.id }); result = { outcome: 'accepted' }; }
      }
    } catch (error) {
      result = { outcome: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
    if (result.outcome === 'failed') {
      const reason = result.reason ?? 'delivery-failed';
      if (store.setStatus(address, message.id, 'failed', reason)) {
        publishStatus(address, message.id, 'failed', reason);
        await noticeFailure(address, message, reason);
      }
    }
  }
  function flush(address: LocalAddress) {
    return serialized(address, async () => {
      for (const message of store.inbox(address)) {
        if (!store.tracked(address, message.id)) continue;
        if (store.status(address, message.id)?.state !== 'pending') continue;
        await attemptDelivery(address, message);
      }
    });
  }
  async function resume(id: string) {
    await forward(id);
    await flush(`session:${id}` as const);
  }

  async function receive(msg: Message) {
    const { to, text } = msg;
    if (!to.startsWith('session:')) { save(msg); return; }
    const session = to.slice('session:'.length);
    const target = projectOf(session);
    if (target && !sameProject(target, msg)) return;
    if (!save(msg)) return;
    try { return await forward(session, msg); }
    catch {
      // The offline notice is not the owner's original statement.
      save({ ...msg, by: undefined, id: crypto.randomUUID(), from: to, to: butlerAddress({ hub: msg.hub ?? '', project: msg.project ?? '' }), text: `${to} offline (${msg.id}): ${text}` });
      return 'resume' as const;
    }
  }

  async function send(scope: Project, from: LocalAddress, address: Address, body: Content,
    id: string = crypto.randomUUID(), by?: string, at = new Date().toISOString(), route?: Project) {
    const { dest: to, machine } = split(address);
    const { text, ref, options } = body;
    if (invalidText(text)) throw new PfError('CORE-400', 'Invalid message text.');
    let { hub, project } = scope;
    if (to.startsWith('session:')) {
      ({ hub, project } = route ?? projectOf(to.slice('session:'.length), machine) ?? scope);
    } else if (to.startsWith('butler:')) {
      const slash = to.indexOf('/');
      hub = to.slice('butler:'.length, slash);
      project = to.slice(slash + 1);
    }
    const msg: Message = { hub, project, from, to, text, id, at, read: false,
      ...(by && { by }), ...(ref && { ref }), ...(options && { options }) };
    if (machine && await remote.post({ hub, project }, from, to, machine, msg)) return { id };
    return { id, admission: await receive(msg) };
  }

  async function acknowledge(msg: Message, reply?: string, by?: string, at?: string) {
    // Retries after a disconnect must address the very same reply.
    const id = `reply:${msg.id}`;
    if (!msg.read) {
      if (reply !== undefined) await send({ hub: msg.hub ?? '', project: msg.project ?? '' }, msg.to, msg.from, { text: reply, ref: msg.ref }, id, by, at);
      mark(msg.to, msg.id);
    }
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
    const scope = input.scope ?? (original?.hub !== undefined && original.project !== undefined
      ? { hub: original.hub, project: original.project }
      : original?.scope);
    const dispatch = input.dispatch ?? actor.dispatch;
    const generation = input.generation ?? actor.generation;
    const workItem = input.workItem ?? input.ref?.wi ?? original?.workItem;
    const step = input.step ?? input.ref?.step ?? original?.step;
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

  async function questions(scope: Project, wi: string) {
    return store.inbox('owner', { unread: true }).filter(m => sameProject(scope, m) && m.ref?.wi === wi);
  }

  async function answer(scope: Project, run: AnswerTarget, text: string, by?: string): Promise<protocol.OwnerMessageAck & { id: string }> {
    if (run.lane.project !== scope.project) deny();
    if (run.status === 'done' || run.status === 'fail') throw new PfError('CORE-409', 'Run has ended.');
    const at = new Date().toISOString();
    const ref = { wi: run.wi, step: run.step };
    let id: string;
    let disposition = 'wake';
    if (run.session) {
      const target = projectOf(run.session);
      if (target && !sameProject(scope, target)) deny();
      const address = `session:${run.session}` as const;
      const sent = await send(scope, 'owner', address, { text, ref }, undefined, by, at, target);
      id = sent.id;
      disposition = sent.admission || (store.get(address, id)?.read ? 'delivered' : 'pending');
    } else {
      const question = (await questions(scope, run.wi)).at(-1);
      if (question) id = await acknowledge(question, text, by, at);
      else ({ id } = await send(scope, 'owner', butlerAddress(scope), { text, ref }, undefined, by, at));
    }
    return { id, status: 'recorded', at, kind: 'message', step: run.step, spawn_n: run.round,
      delivered: disposition === 'delivered', disposition };
  }

  return { for: bind, resume, sessionRow, message, questions, answer, local,
    status: (actor: LocalActor, id: string) => Promise.resolve(statusFor(normalizeActor(actor), id)),
    poll: (scope: Project) => remote.poll(scope, async msg => { await receive(msg); }) };
}
