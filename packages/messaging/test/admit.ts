import type { MailboxPorts } from '@polyforge/messaging';

/** An `admitMail` that hands each letter to `take`, which says 'queued' for one its session has yet to echo. */
export const admitTo = (take: (letter: { id: string; text: string; sendId: string }) => 'queued' | void): MailboxPorts['admitMail'] =>
  ({ address, message }) => ({ outcome: 'accepted',
    queued: take({ id: address.slice('session:'.length), text: message.text, sendId: message.id }) === 'queued' });
