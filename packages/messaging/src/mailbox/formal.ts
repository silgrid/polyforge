import { GoRawJSON, PfError } from '@polyforge/kernel';
import type { protocol } from '@polyforge/contract/host';
import { butlerAddress, formalOwner, localAddress, sameProject } from './model.ts';
import type { Content, LocalAddress, Mailbox, MailDispatch, MailPrincipal, MailSource, Message, Project, Query } from './model.ts';
import { butlerScope, check, deny, invalidText, ticketOf, type MailboxAddress } from './address.ts';
import { inferredSource, type MailboxDelivery } from './delivery.ts';
import type { MailboxPorts } from './index.ts';
import type { mailboxStore } from './store.ts';

export type AnswerTarget = {
  wi: string; lane: { project: string }; status: string; step: string; round: number; session?: string;
};

type FormalPorts = Pick<
  MailboxPorts,
  'bus' | 'projectOf' | 'inProject' | 'dispatchOf' | 'formalRoute' | 'recordFormal' | 'formalState'
> & {
  store: ReturnType<typeof mailboxStore>;
  addresses: MailboxAddress;
  delivery: MailboxDelivery;
  ticketClaimed: NonNullable<MailboxPorts['ticketClaimed']>;
  ownerInbox(query?: Query): Message[];
};

export function createFormal({
  store, bus, addresses, delivery, projectOf, inProject, dispatchOf, ticketClaimed, formalRoute, recordFormal, formalState, ownerInbox,
}: FormalPorts) {
  const { memberOf, canonical, targetKey, butlerTicketOf, stepTicketOf, butlerRoute, concreteId, dispatchId, isStepAddress } = addresses;
  const { publishStatus, save, mark, movedOn, serialized, fail, attemptDelivery, flush, toButler } = delivery;

  /** Only to a run this host has claimed: a released run would use the owner's words up. */
  async function handOver(scope: Project, wi: string) {
    if (!ticketClaimed(scope, wi)) return;
    const from = butlerAddress(scope);
    for (const message of store.inbox(from, { unread: true })) {
      if (!formalOwner(message) || ticketOf(message) !== wi) continue;
      if (!formalState?.({ scope, message })) {
        if (!recordFormal) continue;
        await recordFormal({ scope, message });
      }
      movedOn(from, message.id);
    }
  }

  async function receive(input: Message, senderTicket = butlerTicketOf(input.from)) {
    let msg = input;
    if (input.to.startsWith('butler:') && input.from !== 'owner') {
      // A replay must find the letter where it first went, whatever its ticket became since.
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
    await flush(normalized.to);
    const state = store.status(normalized.to, normalized.id)?.state;
    return state === 'delivered' ? 'delivered' : state === 'failed' ? undefined : 'resume';
  }

  async function send(scope: Project, from: LocalAddress, dest: LocalAddress, body: Content,
    id: string = crypto.randomUUID(), by?: string, at = new Date().toISOString(), senderTicket?: string, writer?: MailSource) {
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
    const source = writer ?? inferredSource(base as Message);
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
        throw new PfError('CORE-409', '已经答过了，这句没有发出', new GoRawJSON('{"reason":"answered"}'));
      }
      return id;
    }
    if (reply !== undefined) {
      if (!localAddress(msg.from)) throw new PfError('CORE-409', 'Answer a letter that came over AIHub with pf msg reply.');
      await send(
        { hub: msg.hub ?? '', project: msg.project ?? '' },
        msg.to,
        msg.from,
        { text: reply, ref: msg.ref },
        id,
        by,
        at,
        senderTicket,
      );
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
            const id = to.slice('session:'.length), target = projectOf(id);
            if (target ? !sameProject(target, scope) : !inProject?.(id, scope)) deny();
          }
        } else if (principal.kind !== 'user' || from !== 'owner') deny();
        const { id } = await send(scope, from, to, content, undefined, undefined, undefined, ticket, principal.kind);
        const { address, status } = store.locate(id)!;
        return { id, to: address, state: status!.state, ...(status!.reason && { reason: status!.reason }) };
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

  async function message(scope: Project, id: string) {
    return store.find(id, scope.hub, scope.project);
  }
  async function ownerMessage(scope: Project, id: string) {
    const found = await message(scope, id);
    return found && formalOwner(found) ? found : undefined;
  }

  async function questions(scope: Project, wi: string) {
    return ownerInbox({ unread: true }).filter(m => sameProject(scope, m) && m.ref?.wi === wi);
  }

  async function answer(
    scope: Project,
    run: AnswerTarget,
    text: string,
    by?: string,
    released = false,
  ): Promise<protocol.OwnerMessageAck & { id: string }> {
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

  async function expireTicket(scope: Project, wi: string, reason = 'ticket-ended') {
    const box = butlerAddress(scope);
    for (const address of new Set(store.pending().map(letter => letter.address))) {
      await serialized(address, async () => {
        for (const message of store.inbox(address)) {
          if (message.notice) continue;
          if (store.status(address, message.id)?.state !== 'pending') continue;
          if (
            message.hub !== undefined && message.project !== undefined
            && !sameProject({ hub: message.hub, project: message.project }, scope)
          ) continue;
          const wrongTicket = address === box
            ? message.read || ticketOf(message) !== wi
            : (memberOf(address)?.wi ?? butlerTicketOf(address)) !== wi;
          if (wrongTicket) continue;
          await fail(address, message, reason);
        }
      });
    }
    for (const question of await questions(scope, wi)) mark('owner', question.id);
  }

  return { handOver, receive, send, acknowledge, bind, message, ownerMessage, questions, answer, expireTicket };
}
