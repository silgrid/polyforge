import { letterText, OwnerLocalAddress, parseAddress, type AgentHubAddress, type AgentLocalAddress, type ButlerHubAddress, type LetterSender, type LetterTask,
  type MemberNarrowing, type UserHubAddress } from '@polyforge/contract';

export type Project = { hub: string; project: string };
export type LocalAddress = 'owner' | 'user:owner@localhost' | `butler:${string}/${string}` | `session:${string}`;
export type HubAddress = AgentHubAddress | ButlerHubAddress | UserHubAddress;
export type Address = LocalAddress | HubAddress;
export type MailPrincipal = { kind: 'user' } | { kind: 'butler'; wi?: string } | { kind: 'step'; session: string };
export type Content = {
  text: string;
  ref?: { wi?: string; step?: string };
  options?: { id: string; label: string; recommended?: boolean }[];
};
export type MessageState = 'pending' | 'sent' | 'delivered' | 'failed';
export type TurnWord = 'own' | 'mate';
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
  slug?: string;
  reason?: string;
  sender?: LetterSender;
  toName?: string;
  sent?: { at: string; to: Address };
  passed?: { hub: string; matter: string; byStarter: boolean; covers: string[] };
  was?: { address: LocalAddress; name?: string };
  /** The box it came for, when another session has taken over since. */
  first?: LocalAddress;
  toStep?: true;
  task?: LetterTask;
  forMate?: true;
  /** What the host adds below its words for the session that takes it over. */
  more?: string;
  aihub?: string;
  conversation?: string;
  /** Written by the side that opened the matter: AIHub says it of its letters, `round` of those here. */
  fromStart?: boolean;
};
export type Pass = NonNullable<Message['passed']> & { id: string; at: string; reader: LocalAddress; state: MessageState };
export type Query = { since?: string; unread?: boolean };

export function deliveryText(message: Message): string {
  if (formalOwner(message)) return message.text;
  return letterText({ id: message.id, from: String(message.from), source: message.source, sender: message.sender }, [message.text, message.more].filter(Boolean).join('\n\n'), message.task);
}
export interface Mailbox {
  send(from: LocalAddress, to: LocalAddress, content: Content): Promise<Omit<LocalSendResult, 'from'>>;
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
  /** Stored as delivered and read: it wakes nobody. */
  read?: true;
  forMate?: true;
};
export type LocalSendResult = { id: string; state: MessageState; reason?: string; from: LocalAddress; to: LocalAddress };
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
  done(id: string, done?: boolean): Promise<void>;
}

export type RoundState = 'done' | 'pending' | 'undelivered' | 'answered' | 'waiting';
export type RoundParty = { address: LocalAddress; name?: string; wi?: string; gone?: true };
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
  return /^(?:owner|user:owner@localhost|session:[^\s/@]+|butler:@?[^\s/@]+\/[^\s/@]+)$/u.test(value);
}

export function mailStorageAddress(value: string): LocalAddress | undefined {
  if (value === 'owner') return 'owner';
  if (value === OwnerLocalAddress) return OwnerLocalAddress;
  if (value.startsWith('session:')) return localAddress(value) ? value : undefined;
  if (value.startsWith('butler:')) return localAddress(value) ? value : undefined;
  const parsed = parseAddress(value);
  if (parsed?.kind === 'agent' && parsed.domain === 'localhost' && !parsed.short) return `session:${parsed.id}`;
  return undefined;
}

export function sessionIDOf(address: string): string | undefined {
  const storage = mailStorageAddress(address);
  return storage?.startsWith('session:') ? storage.slice('session:'.length) : undefined;
}

export type MemberRole = 'session' | 'step' | 'butler';
export type MemberScope = { cell?: string; project?: string; wi?: string };
export type MemberDispatch = { step: string; round: number; session: string };
export type Member = {
  address: AgentLocalAddress;
  role: MemberRole;
  member?: string;
  title?: string;
  autoName?: string;
  workspace: string;
  harness: string;
  model?: string;
  state: string;
  lastActiveAt?: string;
  scope: MemberScope;
  projects?: { cell: string; project: string }[];
  startedBy?: string;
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
