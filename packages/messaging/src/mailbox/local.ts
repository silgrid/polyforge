import { PfError } from '@polyforge/kernel';
import { OwnerLocalAddress, stoppedLetterPrefix, type TurnWord } from '@polyforge/contract';
import { butlerAddress, mailStorageAddress, sameDispatch, sessionIDOf } from './model.ts';
import type {
  LocalActor, LocalAddress, LocalMailbox, LocalMessageStatus, LocalSendInput, LocalSendResult,
  MailDispatch, MailSource, Message,
} from './model.ts';
import { deny, invalidText, normalizeActor, targetAddress, type MailboxAddress } from './address.ts';
import type { MailboxDelivery } from './delivery.ts';
import type { MailboxHolder } from './holder.ts';
import type { MailboxPorts } from './index.ts';
import { localRounds, notStarter } from './rounds.ts';
import type { mailboxStore } from './store.ts';

const validInputId = (id: unknown): id is string => typeof id === 'string' && /^[^\s\0]{1,200}$/u.test(id);

type Reply = { original: Message; target: LocalAddress; ticket?: string; targetDispatch?: MailDispatch; targetGeneration?: number;
  fresh?: boolean; gone?: LocalAddress; goneName?: string };

type LocalPorts = Pick<
  MailboxPorts,
  'bus' | 'turnWord' | 'agent' | 'validateReply' | 'dispatchOf' | 'resolveButler' | 'inTurn'
> & {
  store: ReturnType<typeof mailboxStore>;
  addresses: MailboxAddress;
  delivery: MailboxDelivery;
  holder: MailboxHolder;
  ticketOpen: NonNullable<MailboxPorts['ticketOpen']>;
};

export function createLocal({
  store, bus, addresses, delivery, holder, turnWord, agent, validateReply, dispatchOf, resolveButler, ticketOpen, inTurn,
}: LocalPorts) {
  const { memberOf, canonical, targetKey, butlerTicketOf, stepTicketOf, butlerRoute, refuseEnded, dispatchId, isStepAddress } = addresses;
  const { publishStatus, save, mark, flush, flushSending } = delivery;
  const { standing, passes, isGone } = holder;

  async function prepareReply(actorAddress: LocalAddress, originalId: string, source: MailSource): Promise<Reply> {
    const located = store.locate(originalId, actorAddress);
    if (!located) throw new PfError('CORE-404', 'Message not found.');
    const original = located.message;
    if (original.notice || original.source === 'system') throw new PfError('CORE-409', 'Cannot reply to a delivery notice.');
    const own = (address: string) => canonical(address as LocalAddress) === actorAddress, fromMatch = own(original.from);
    const found = rounds.find(original.id);
    const byStarter = found?.messages.find(({ id }) => id === original.id)!.fromStart === true;
    const passed = passes('', found?.round.id, byStarter);
    const [last] = passed;
    const takes = !fromMatch && source === 'agent' && (
      original.to === OwnerLocalAddress
      || passed.some(({ reader }) => reader === actorAddress)
      || isGone(original.to, original.toName !== undefined)
    );
    const toMatch = own(original.to) || takes;
    if (!fromMatch && !toMatch) deny();
    if (fromMatch && source === 'agent' && last && last.state !== 'failed' && !isGone(last.reader)) {
      return { original, target: last.reader, fresh: true };
    }
    const rawTarget = toMatch ? original.from : original.to;
    const rawStorage = mailStorageAddress(String(rawTarget));
    if (!rawStorage) throw new PfError('CORE-409', 'Reply target is not a local mailbox.');
    const targetStorage = targetKey(rawStorage);
    if (source !== 'user' && (targetStorage === OwnerLocalAddress ? fromMatch
      : isGone(targetStorage, toMatch ? original.source === 'agent' : original.toName !== undefined))) {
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

  function saidByHost(letter: Message): boolean {
    const saysNoReply = letter.id.startsWith(stoppedLetterPrefix);
    return letter.source === 'system' && !letter.sender && !letter.passed && !saysNoReply;
  }

  function wordOf(session: string, id: string): TurnWord | 'none' | undefined {
    const letter = store.get(`session:${session}`, id);
    if (!letter) return undefined;
    if (letter.forMate) return 'mate';
    if (letter.source === 'user') return 'own';
    if (saidByHost(letter)) return undefined;
    const asked = letter.replyTo ? store.locate(letter.replyTo)?.message : undefined;
    if (asked?.task !== undefined) return asked.task === 'own' ? 'own' : asked.forMate ? 'mate' : 'none';
    if (letter.sender?.own === false) return 'mate';
    return sessionIDOf(String(letter.from)) !== undefined ? 'own' : 'none';
  }

  async function sendLocal(
    actor: {
      address: LocalAddress;
      source: MailSource;
      dispatch?: MailDispatch;
      generation?: number;
      concrete?: string;
    },
    input: LocalSendInput,
  ): Promise<LocalSendResult> {
    if (invalidText(input.text)) throw new PfError('CORE-400', 'Invalid message text.');
    const at = input.at ?? new Date().toISOString();
    const asked = input.replyTo === undefined ? undefined : store.locate(input.replyTo, actor.address)?.message;
    const replyingToTask = actor.source === 'agent' && asked?.task !== undefined && canonical(asked.to) === actor.address;
    const id = input.inputId ?? (replyingToTask ? `result:${crypto.randomUUID()}` : crypto.randomUUID());
    if (!validInputId(id)) throw new PfError('CORE-400', 'Invalid input id.');
    const existing = store.locate(id, actor.address);
    if (existing) {
      if (existing.message.from !== actor.address) deny();
      if (existing.status?.state === 'pending' && existing.address.startsWith('session:')) await flush(existing.address);
      return { id, ...standing(existing.address, id), from: actor.address, to: existing.message.to };
    }
    const actorSession = actor.concrete ?? dispatchId(actor.address);
    const child = asked ? canonical(asked.from as LocalAddress) === actor.address ? asked.to : asked.from : input.to;
    const box = child === undefined ? undefined : mailStorageAddress(child);
    const inSession = actorSession !== undefined && box?.startsWith('session:') === true;
    const starts = inSession && agent?.(sessionIDOf(canonical(box))!)?.startedBy === actorSession;
    async function resolveRecipient() {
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
        if (actor.source !== 'user' && isGone(target)) {
          gone = target;
          target = OwnerLocalAddress;
        }
      }
      const toButlerBox = target.startsWith('butler:');
      const workItem = moved !== undefined ? moved : targetFixed?.kind === 'butler' ? targetFixed.wi
        : toButlerBox ? (original ? undefined : stepTicketOf(actor.address)) ?? input.ref?.wi ?? input.workItem ?? original?.workItem
        : input.workItem ?? input.ref?.wi ?? original?.workItem;
      if (toButlerBox) {
        target = butlerRoute(target, workItem, butlerTicketOf(actor.address));
        if (target === OwnerLocalAddress && actor.source === 'user') {
          const reason = workItem === undefined ? '没写是哪张票，请在会话里问' : '这张票没在跑，请用「开聊」';
          throw new PfError('CORE-409', reason);
        }
      }
      return { target, original, targetDispatch, targetGeneration, moved, fresh, gone, goneName, toButlerBox, workItem };
    }
    const {
      target, original, targetDispatch, targetGeneration, moved, fresh, gone, goneName, toButlerBox, workItem,
    } = await resolveRecipient();
    const scope = input.scope ?? (original?.hub !== undefined && original.project !== undefined
      ? { hub: original.hub, project: original.project }
      : original?.scope);
    const dispatch = input.dispatch ?? actor.dispatch ?? (actorSession ? dispatchOf?.(actorSession) : undefined);
    const generation = input.generation ?? actor.generation;
    const step = input.step ?? input.ref?.step ?? original?.step;
    const targetSession = dispatchId(target);
    const freshDispatch = input.toDispatch ?? (targetSession ? dispatchOf?.(targetSession) : undefined);
    const stepSender = isStepAddress(target);
    const bound = !fresh && !toButlerBox && !moved;
    const toDispatch = bound ? targetDispatch : stepSender ? undefined : freshDispatch;
    const toGeneration = bound ? targetGeneration : stepSender ? undefined : freshDispatch?.generation;
    const byStep = actor.source === 'step';
    const writer = actor.source === 'agent' && actorSession ? agent?.(actorSession) : undefined;
    const reader = target.startsWith('session:') && !stepSender ? agent?.(target.slice('session:'.length)) : undefined;
    const task = starts && reader !== undefined;
    const called = gone && (agent?.(gone.slice('session:'.length))?.name ?? goneName);
    const turn = writer ? turnWord?.(actorSession!) : undefined;
    const word = writer && task ? turn ?? (writer.public ? 'shared' : 'own') : undefined;
    const forMate = input.forMate || turn === 'mate' ? true as const : undefined;
    const msg: Message = {
      id, from: actor.address, to: target, text: input.text, at, read: input.read === true, status: input.read ? 'delivered' : 'pending',
      ...(writer && { sender: { own: true, ...(writer.name && { name: writer.name }) } }),
      ...(word && { task: word === 'own' ? 'own' as const : 'shared' as const }),
      ...(forMate && { forMate }),
      ...(byStep && task && { task: 'own' as const, sender: { own: true, ...(dispatch?.step && { name: dispatch.step }) } }),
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
    const inChildTurn = starts || (inSession && store.inbox(box).some(row => row.task && row.from === actor.address));
    const saved = byStep && inTurn && inChildTurn ? await inTurn(actorSession, () => save(msg)) : save(msg);
    if (!saved) {
      return { id, ...standing(target, id), from: actor.address, to: target };
    }
    if (target.startsWith('session:')) {
      await flushSending(target, id);
    } else if (!target.startsWith('butler:') && store.setStatus(target, id, 'delivered')) {
      publishStatus(target, id, 'delivered');
    }
    return { id, ...standing(target, id), from: actor.address, to: target };
  }

  const rounds = localRounds({
    letters: () => store.all(), state: (address, id) => store.status(address, id)?.state, done: store.done, since: store.since,
    step: message => message.source === 'step' || message.toStep === true || message.toDispatch?.step !== undefined ||
      isStepAddress(message.from) || isStepAddress(message.to),
    ticket: butlerTicketOf,
    agent: address => ({ ...agent?.(address.slice('session:'.length)), gone: isGone(address, true) }), now: canonical,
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
    const now = canonical(located.address), message = store.get(now, id) ?? located.message;
    if (![message.from, message.to].some(address => canonical(address as LocalAddress) === actor.address)) deny();
    const state = store.status(now, id) ?? store.status(located.address, id) ?? { state: message.status ?? 'pending' };
    return {
      id, state: state.state, ...(state.reason && { reason: state.reason }), ...(state.at && { at: state.at }),
      read: message.read, from: message.from, to: message.to,
      ...(message.replyTo !== undefined && { replyTo: message.replyTo }),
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

  return {
    wordOf, local,
    rounds: rounds.list,
    round: rounds.find,
    status: (actor: LocalActor, id: string) => Promise.resolve(statusFor(normalizeActor(actor, canonical, memberOf), id)),
  };
}
