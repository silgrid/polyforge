import { OwnerLocalAddress, type TurnWord } from '@polyforge/contract';
import type { LocalAddress, MailDispatch, Message, Project, Query } from './model.ts';
import { check, createAddress } from './address.ts';
import { createDelivery } from './delivery.ts';
import { createFormal, type AnswerTarget } from './formal.ts';
import { createHolder } from './holder.ts';
import { createLocal } from './local.ts';
import { mailboxStore } from './store.ts';

export * from './model.ts';

export type MailAdmitResult = { outcome: 'accepted' | 'deferred' | 'failed'; reason?: string; queued?: boolean; wait?: boolean };

export type MemberMailboxPort = {
  fixedStep?(session: string): LocalAddress | undefined;
  resolve?(address: LocalAddress):
    | { kind: 'step'; wi: string; session?: LocalAddress }
    | { kind: 'butler'; wi: string; target?: LocalAddress }
    | undefined;
};

export interface MailboxPorts {
  state: string;
  bus: {
    publish(topic: string, kind: string, data: unknown): void;
    snapshotOf(prefix: string, read: (topic: string) => Promise<unknown>): void;
  };
  /** Of a step or a ticket butler; an ordinary session belongs to every project of its workspace. */
  projectOf(session: string): Project | undefined;
  inProject?(session: string, scope: Project): boolean;
  turnWord?(session: string): TurnWord | undefined;
  agent?(session: string): { name?: string; gone?: boolean; startedBy?: string; public?: boolean } | undefined;
  admitMail(input: {
    address: LocalAddress;
    message: Message;
    stopped(): boolean;
    onBoundary?: () => void;
  }): Promise<MailAdmitResult> | MailAdmitResult;
  echoed?(input: { address: LocalAddress; message: Message }): Promise<boolean> | boolean;
  validateReply?(input: { actor: LocalAddress; original: Message; target: LocalAddress }): Promise<void> | void;
  notifyFailure?(input: { message: Message; notice: Message }): Promise<void> | void;
  available?(input: { id: string; source: 'user' | 'agent'; retry(): void; steer?: boolean }): () => void;
  dispatchOf?(session: string): MailDispatch | undefined;
  resolveButler?(scope: Project, wi: string): LocalAddress | undefined;
  butlerTicket?(session: string): string | undefined;
  ticketOpen?(scope: Project, wi: string): boolean;
  ticketClaimed?(scope: Project, wi: string): boolean;
  ticketSlug?(scope: Project, wi: string): string | undefined;
  formalRoute?(input: { scope: Project; run: AnswerTarget }): 'direct' | 'execution' | undefined;
  recordFormal?(input: { scope: Project; message: Message; run?: AnswerTarget; reason?: string }): Promise<void> | void;
  formalState?(input: { scope: Project; message: Message }): 'pending' | 'consumed' | undefined;
  formalUndelivered?(input: { message: Message; reason: string }): Promise<boolean | void> | boolean | void;
  members?: MemberMailboxPort;
  heir?(session: string): string;
  saved?(message: Message): void;
  inTurn?(session: string, save: () => boolean): Promise<boolean>;
  taskFailed?(input: { address: LocalAddress; message: Message; reason: string }): Promise<unknown>;
}

export function createMailbox({
  state, bus, projectOf, inProject, turnWord, agent, admitMail, echoed, validateReply, notifyFailure,
  available, dispatchOf, resolveButler, butlerTicket, ticketOpen = () => true, ticketClaimed = () => true,
  ticketSlug, formalRoute, recordFormal, formalState, formalUndelivered, members, heir = id => id,
  saved, inTurn, taskFailed,
}: MailboxPorts) {
  const store = mailboxStore(state);
  bus.snapshotOf('mailbox', async topic => {
    const address = topic.slice('mailbox/'.length);
    check(address);
    return store.inbox(address, { unread: true });
  });

  const ownerInbox = (query?: Query) => store.inbox('owner', query);
  const notices = (prefix: string) => store.inbox(OwnerLocalAddress).filter(m => m.notice && m.id.startsWith(prefix));
  const retract = (id: string) => store.retract(OwnerLocalAddress, id);
  const lettersIn = (address: LocalAddress) => store.inbox(address);
  const letter = (id: string, prefer?: LocalAddress) => store.locate(id, prefer)?.message;

  const addresses = createAddress({ members, heir, resolveButler, butlerTicket, ticketOpen });
  const holder = createHolder({
    store, addresses, agent,
    save: message => delivery.save(message),
    movedOn: (address, id) => delivery.movedOn(address, id),
  });
  const delivery = createDelivery({
    store, bus, addresses, holder, projectOf, agent, admitMail, echoed, notifyFailure, available, dispatchOf,
    resolveButler, ticketSlug, formalState, formalUndelivered, saved, taskFailed, heir,
    handOver: (scope, wi) => formal.handOver(scope, wi),
  });
  const formal = createFormal({
    store, bus, addresses, delivery, projectOf, inProject, dispatchOf,
    ticketClaimed, formalRoute, recordFormal, formalState, ownerInbox,
  });
  const local = createLocal({
    store, bus, addresses, delivery, holder, turnWord, agent, validateReply, dispatchOf, resolveButler, ticketOpen, inTurn,
  });

  return {
    for: formal.bind,
    all: () => store.all(),
    ownerInbox,
    notices,
    retract,
    unsent: delivery.unsent,
    accept: delivery.accept,
    acceptAgain: delivery.acceptAgain,
    failure: delivery.failure,
    tell: delivery.tell,
    wordOf: local.wordOf,
    letter,
    lettersIn,
    reached: holder.reached,
    repliedBy: holder.repliedBy,
    passes: holder.passes,
    has: holder.has,
    passOn: delivery.passOn,
    taken: delivery.movedOn,
    now: addresses.canonical,
    here: holder.here,
    gone: (address: LocalAddress) => holder.isGone(address),
    rounds: local.rounds,
    round: local.round,
    stepAddress: addresses.isStepAddress,
    ticketOf: addresses.butlerTicketOf,
    actor: addresses.actor,
    resume: delivery.resume,
    hold: delivery.hold,
    halt: delivery.halt,
    goOn: delivery.goOn,
    flush: delivery.flush,
    sessionRow: delivery.sessionRow,
    message: formal.message,
    ownerMessage: formal.ownerMessage,
    questions: formal.questions,
    answer: formal.answer,
    local: local.local,
    refuseEnded: addresses.refuseEnded,
    takeForDispatch: delivery.takeForDispatch,
    expireDispatch: delivery.expireDispatch,
    expireTicket: formal.expireTicket,
    pending: delivery.pending,
    awaits: delivery.awaits,
    failPending: delivery.failPending,
    handOver: formal.handOver,
    migrate: delivery.migrate,
    migrateSession: delivery.migrateSession,
    ingest: formal.receive,
    recover: delivery.recover,
    takeBack: delivery.takeBack,
    status: local.status,
    unread: delivery.unread,
    givenBack: delivery.givenBack,
    close: delivery.close,
  };
}
