import { letterText, OwnerLocalAddress, parseAddress, type AgentHubAddress, type AgentLocalAddress, type ButlerHubAddress, type LetterSender,
  type MemberNarrowing, type UserHubAddress } from '@polyforge/contract';

export type Project = { hub: string; project: string };
export type LocalAddress = 'owner' | 'user:owner@localhost' | `butler:${string}/${string}` | `session:${string}`;
/** Someone reached through AIHub: a letter names them, no mailbox here is theirs. */
export type HubAddress = AgentHubAddress | ButlerHubAddress | UserHubAddress;
export type Address = LocalAddress | HubAddress;
export type MailPrincipal = { kind: 'user' } | { kind: 'butler'; wi?: string } | { kind: 'step'; session: string };
export type Content = {
  text: string;
  ref?: { wi?: string; step?: string };
  options?: { id: string; label: string; recommended?: boolean }[];
};
/** `sent`: AIHub took a letter for another host; whether it arrived shows in its round there. */
export type MessageState = 'pending' | 'sent' | 'delivered' | 'failed';
export type MailSource = 'user' | 'agent' | 'step' | 'butler' | 'system';
export type MailDispatch = { step?: string; round?: number; session?: string; generation?: number };
export const formalOwner = (m: Message) => m.from === 'owner' && (m.source === undefined || m.source === 'user') && !m.notice;
export const sameDispatch = (a: MailDispatch, b: MailDispatch) =>
  a.session === b.session && (b.step === undefined || a.step === b.step) &&
  (b.round === undefined || a.round === b.round) && (b.generation === undefined || a.generation === b.generation);
export type Message = Content & {
  id: string;
  from: Address;
  by?: string;
  to: LocalAddress;
  at: string;
  read: boolean;
  hub?: string;
  project?: string;
  scope?: Project;
  status?: MessageState;
  replyTo?: string;
  source?: MailSource;
  dispatch?: MailDispatch;
  toDispatch?: MailDispatch;
  toGeneration?: number;
  workItem?: string;
  step?: string;
  generation?: number;
  notice?: boolean;
  /** How the ticket of a letter to the owner is called, where this host knows it. */
  slug?: string;
  /** Of a reminder that a ticket has not started: why it waits. */
  reason?: string;
  /** Who stands behind the session or the other host's ticket butler that wrote it. */
  sender?: LetterSender;
  /** How the ordinary session it was written to is called, '' for one without a name; absent for any other reader. */
  toName?: string;
  /** Of a letter in the owner's box: the session it was written to, which is gone. */
  was?: { address: LocalAddress; name?: string };
  /** Written to a step: it belongs to the step's ticket, not to a round between agents. */
  toStep?: true;
  /** The AIHub connection it came over, and its round there. */
  aihub?: string;
  conversation?: string;
};
export type Query = { since?: string; unread?: boolean };

/** The prompt/history text of a delivered local message: formal owner words stay verbatim; ordinary mail names its id and sender. */
export function deliveryText(message: Message): string {
  if (formalOwner(message)) return message.text;
  return letterText({ id: message.id, from: String(message.from), source: message.source, sender: message.sender }, message.text);
}
export interface Mailbox {
  /** `to`: who really got it; a butler that is not up passes its mail on to the owner. */
  send(from: LocalAddress, to: LocalAddress, content: Content): Promise<{ id: string; to: LocalAddress }>;
  inbox(address: LocalAddress, query?: Query): Promise<Message[]>;
  ack(address: LocalAddress, id: string, reply?: string): Promise<void>;
}

export type LocalActor = {
  kind: 'user' | 'agent' | 'step' | 'butler';
  address?: string;
  dispatch?: MailDispatch;
  generation?: number;
};
export type LocalSendInput = Content & {
  to?: string;
  scope?: Project;
  workItem?: string;
  step?: string;
  dispatch?: MailDispatch;
  toDispatch?: MailDispatch;
  generation?: number;
  replyTo?: string;
  inputId?: string;
  by?: string;
  at?: string;
};
export type LocalSendResult = { id: string; state: MessageState; from: LocalAddress; to: LocalAddress };
export type LocalMessageStatus = {
  id: string;
  state: MessageState;
  reason?: string;
  at?: string;
  read: boolean;
  from: Address;
  to: LocalAddress;
  replyTo?: string;
};
export interface LocalMailbox {
  send(input: LocalSendInput): Promise<LocalSendResult>;
  reply(id: string, input: LocalSendInput): Promise<LocalSendResult>;
  inbox(query?: Query): Promise<Message[]>;
  read(id: string): Promise<void>;
  status(id: string): Promise<LocalMessageStatus>;
  /** Marks the round of a letter done, or takes that back: the owner, or the agent acting for the side that started it. */
  done(id: string, done?: boolean): Promise<void>;
}

/**
 * How a round stands, by the first that holds: marked done with no letter since; the last letter waits for the owner to
 * pick a session (an answer that reached the session that asked, gone since, does not); it was not delivered; the side
 * that did not start it wrote last; the starter did.
 */
export type RoundState = 'done' | 'pending' | 'undelivered' | 'answered' | 'waiting';
/** One side of a round: the session or ticket butler acting for it, or `user:owner@localhost` while no session does. */
export type RoundParty = { address: LocalAddress; name?: string; wi?: string; gone?: true };
/** One matter this host's agents wrote each other, or their owner, about: `id` is its first letter's, `from` started it, `writer` wrote last. */
export type LocalRound = {
  id: string; title: string; from: RoundParty; to: RoundParty; state: RoundState; at: string; lastId: string; lastAt: string; writer: 'from' | 'to';
};

export function butlerAddress({ hub, project }: Project): `butler:${string}/${string}` {
  return `butler:${hub}/${project}`;
}

export function sameProject(a: { hub?: string; project?: string }, b: { hub?: string; project?: string }): boolean {
  return a.hub !== undefined && a.project !== undefined && a.hub === b.hub && a.project === b.project;
}

export function localAddress(value: string): value is LocalAddress {
  return /^(?:owner|user:owner@localhost|session:[^\s/@]+|butler:[^\s/@]+\/[^\s/@]+)$/u.test(value);
}

/** Convert an external or short local address to its concrete mailbox key; undefined refuses it. */
export function mailStorageAddress(value: string): LocalAddress | undefined {
  if (value === 'owner') return 'owner';
  if (value === OwnerLocalAddress) return OwnerLocalAddress;
  if (value.startsWith('session:')) return localAddress(value) ? value : undefined;
  if (value.startsWith('butler:')) return localAddress(value) ? value : undefined;
  const parsed = parseAddress(value);
  if (parsed?.kind === 'agent' && parsed.domain === 'localhost' && !parsed.short) return `session:${parsed.id}`;
  return undefined;
}

/** Whether an address refers to a session mailbox (external local agent or session key). */
export function sessionIDOf(address: string): string | undefined {
  const storage = mailStorageAddress(address);
  return storage?.startsWith('session:') ? storage.slice('session:'.length) : undefined;
}

export type MemberRole = 'session' | 'step' | 'butler';
export type MemberScope = { cell?: string; project?: string; wi?: string };
export type MemberDispatch = { step: string; round: number; session: string };
/** One addressable local agent instance in the directory. */
export type Member = {
  address: AgentLocalAddress;
  role: MemberRole;
  member?: string;
  title?: string;
  workspace: string;
  harness: string;
  model?: string;
  state: string;
  /** The time of its session's last message, UTC. */
  lastActiveAt?: string;
  scope: MemberScope;
  dispatch?: MemberDispatch;
  generation?: number;
};
export type MemberFilter = {
  role?: MemberRole;
  member?: string;
  name?: string;
  workspace?: string;
  project?: string;
  cell?: string;
  wi?: string;
  harness?: string;
  model?: string;
  state?: string;
  includeArchived?: boolean;
};
export type DirectoryActor =
  | { kind: 'user' }
  | { kind: 'session'; id: string }
  | { kind: 'step'; id: string; cell?: string; project: string; wi: string }
  | { kind: 'butler'; cell: string; project: string; wi?: string; generation?: number };
export type MemberSelector =
  | { kind: 'address'; address: string }
  | { kind: 'member'; member: string } & MemberNarrowing;
export type MemberResolution =
  | { kind: 'unique'; member: Member }
  | { kind: 'ambiguous'; candidates: Member[] }
  | { kind: 'unavailable'; reason: string };
