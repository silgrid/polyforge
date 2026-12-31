import { PfError } from '@polyforge/kernel';
import { isRunID, OwnerLocalAddress, parseAddress } from '@polyforge/contract';
import { localAddress, mailStorageAddress, sessionIDOf } from './model.ts';
import type { LocalActor, LocalAddress, MailSource, Message, Project } from './model.ts';
import type { MailboxPorts, MemberMailboxPort } from './index.ts';

export function deny(): never { throw new PfError('AUTH-403', 'Mailbox out of scope.'); }
export function check(address: string): asserts address is LocalAddress {
  if (!localAddress(address)) throw new PfError('CORE-400', 'Invalid mailbox address.');
}
export const invalidText = (text: unknown) => typeof text !== 'string' || !text.trim() || text.includes('\0');

export function normalizeActor(actor: LocalActor, canonical: (address: LocalAddress) => LocalAddress,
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

export const ticketOf = (message: Message) => message.workItem ?? message.ref?.wi;
export function butlerScope(box: string): Project {
  const slash = box.indexOf('/');
  return { hub: box.slice('butler:'.length, slash), project: box.slice(slash + 1) };
}

export function targetAddress(value: string): LocalAddress {
  if (value === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
  if (parseAddress(value)?.domain === 'aihub') throw new PfError('CORE-409', 'AIHub addresses are not local mailboxes.');
  const storage = mailStorageAddress(value);
  if (!storage) throw new PfError('CORE-400', 'Invalid mailbox address.');
  return storage;
}

type AddressPorts = Pick<MailboxPorts, 'members' | 'heir' | 'resolveButler' | 'butlerTicket'> & {
  ticketOpen: NonNullable<MailboxPorts['ticketOpen']>;
};

export function createAddress({ members, heir = id => id, resolveButler, butlerTicket, ticketOpen }: AddressPorts) {
  const fixedStep = (session: string) => members?.fixedStep?.(session);
  const memberOf = (address: LocalAddress) => members?.resolve?.(address);
  const canonical = (address: LocalAddress): LocalAddress => {
    if (!address.startsWith('session:')) return address;
    const id = address.slice('session:'.length);
    return fixedStep(id) ?? `session:${heir(id)}`;
  };
  const targetKey = (address: LocalAddress): LocalAddress => {
    const member = memberOf(address);
    if (member?.kind === 'butler') return member.target ?? address;
    return canonical(address);
  };
  const butlerTicketOf = (address: string): string | undefined => {
    const storage = mailStorageAddress(address);
    const member = storage && memberOf(storage);
    if (member) return member.kind === 'butler' ? member.wi : undefined;
    return storage?.startsWith('session:') ? butlerTicket?.(storage.slice('session:'.length)) : undefined;
  };
  const stepTicketOf = (address: LocalAddress): string | undefined => {
    const member = memberOf(canonical(address));
    return member?.kind === 'step' ? member.wi : undefined;
  };
  function butlerRoute(box: LocalAddress, wi: string | undefined, senderTicket: string | undefined): LocalAddress {
    const scope = butlerScope(box);
    if (wi === undefined || wi === senderTicket || !ticketOpen(scope, wi)) return OwnerLocalAddress;
    return resolveButler?.(scope, wi) ?? box;
  }
  function refuseEnded(address: string) {
    const storage = mailStorageAddress(address);
    const member = storage && memberOf(storage);
    if (member && member.kind === 'butler' && !member.target) {
      throw new PfError('CORE-409', isRunID(member.wi) ? '这次运行已经结束' : '工单已结束');
    }
  }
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
  return {
    fixedStep, memberOf, canonical, targetKey, butlerTicketOf, stepTicketOf,
    butlerRoute, refuseEnded, deliveryKey, concreteId, dispatchId, isStepAddress, keyFor,
    actor: (actor: LocalActor) => normalizeActor(actor, canonical, memberOf),
  };
}

export type MailboxAddress = ReturnType<typeof createAddress>;
