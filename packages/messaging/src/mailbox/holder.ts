import { OwnerLocalAddress } from '@polyforge/contract';
import type { LocalAddress, LocalSendResult, Message, Pass } from './model.ts';
import type { MailboxAddress } from './address.ts';
import type { MailboxPorts } from './index.ts';
import type { mailboxStore } from './store.ts';

type HolderPorts = Pick<MailboxPorts, 'agent'> & {
  store: ReturnType<typeof mailboxStore>;
  addresses: MailboxAddress;
  save(message: Message): boolean;
  movedOn(address: LocalAddress, id: string): void;
};

export function createHolder({ store, addresses, agent, save, movedOn }: HolderPorts) {
  const { canonical, memberOf, butlerTicketOf } = addresses;

  function forOwner(message: Message, gone: LocalAddress): Message {
    const { toDispatch: _dispatch, toGeneration: _generation, toName, ...rest } = message;
    const name = agent?.(gone.slice('session:'.length))?.name ?? toName;
    return { ...rest, to: OwnerLocalAddress, read: false, status: 'delivered', was: { address: gone, ...(name && { name }) } };
  }

  function backToOwner(address: LocalAddress, message: Message, reason: string): boolean {
    if (!/^session-(?:not-found|archived)$/.test(reason) || message.toName === undefined ||
        (message.source !== 'agent' && message.source !== 'butler')) return false;
    if (message.aihub) return true;
    const done = store.done(address, message.id);
    if (done !== undefined) store.setDone(OwnerLocalAddress, message.id, done);
    save(forOwner(message, address));
    movedOn(address, message.id);
    return true;
  }

  function standing(address: LocalAddress, id: string): Pick<LocalSendResult, 'state' | 'reason'> {
    const { state = 'pending', reason } = store.status(address, id) ?? {};
    return { state, ...(state === 'failed' && { reason }) };
  }

  function passes(hub: string, matter: string | undefined, byStarter: boolean): Pass[] {
    return store.all().filter(({ address, message: { id, passed } }) =>
      passed?.hub === hub && passed.matter === matter && passed.byStarter === byStarter && !store.movedOn(address, id))
      .sort((a, b) => a.message.at < b.message.at ? 1 : -1)
      .map(({ address, message: { id, at, passed } }) => ({
        ...passed!, id, at, reader: canonical(address), state: standing(address, id).state,
      }));
  }
  const has = (reader: LocalAddress, hub: string, id: string) =>
    store.all(address => canonical(address) === canonical(reader)).some(({ address, message }) =>
      message.status !== 'failed'
      && !store.movedOn(address, message.id)
      && (message.passed
        ? message.passed.hub === hub && message.passed.covers.includes(id)
        : message.id === id && (message.aihub ?? '') === hub));

  function isGone(given: LocalAddress, had = store.hadSession(given)): boolean {
    const address = canonical(given);
    if (!agent || !address.startsWith('session:') || memberOf(address) || butlerTicketOf(address)) return false;
    const known = agent(address.slice('session:'.length));
    return known ? known.gone === true : had;
  }

  /** With those that came to the sessions it took over from. */
  const reached = (to: LocalAddress) => store.all(address => canonical(address) === canonical(to)).map(({ message }) => message);
  const repliedBy = (from: LocalAddress, id: string) => store.all().some(({ message }) => message.replyTo === id && message.from === from);
  const here = (address: LocalAddress) =>
    memberOf(address) !== undefined
    || agent?.(address.slice('session:'.length)) !== undefined
    || store.hadSession(address);

  return { forOwner, backToOwner, standing, passes, has, isGone, reached, repliedBy, here };
}

export type MailboxHolder = ReturnType<typeof createHolder>;
