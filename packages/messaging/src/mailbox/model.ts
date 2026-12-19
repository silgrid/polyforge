import type { AgentLocalAddress } from '@polyforge/contract';

export type Project = { hub: string; project: string };
export type LocalAddress = 'owner' | `butler:${string}/${string}` | `session:${string}`;
export type Address = LocalAddress | `${LocalAddress}@${string}`;
export type MailPrincipal = { kind: 'user' | 'butler' } | { kind: 'step'; session: string };
export type Content = {
  text: string;
  ref?: { wi?: string; step?: string };
  options?: { id: string; label: string; recommended?: boolean }[];
};
export type Message = Project & Content & {
  id: string;
  from: Address;
  by?: string;
  to: LocalAddress;
  at: string;
  read: boolean;
};
export type Query = { since?: string; unread?: boolean };
export interface Mailbox {
  send(from: LocalAddress, to: Address, content: Content): Promise<{ id: string }>;
  inbox(address: LocalAddress, query?: Query): Promise<Message[]>;
  ack(address: LocalAddress, id: string, reply?: string): Promise<void>;
}

export function butlerAddress({ hub, project }: Project): `butler:${string}/${string}` {
  return `butler:${hub}/${project}`;
}

export function sameProject(a: Project, b: Project): boolean {
  return a.hub === b.hub && a.project === b.project;
}

export function localAddress(value: string): value is LocalAddress {
  return /^(?:owner|session:[^\s/@]+|butler:[^\s/@]+\/[^\s/@]+)$/u.test(value);
}


export type MemberRole = 'session' | 'step' | 'butler';
export type MemberScope = { cell?: string; project?: string; wi?: string; anchor?: number };
export type MemberDispatch = { step: string; round: number; session: string };
/** One addressable local agent instance in a directory channel. */
export type Member = {
  address: AgentLocalAddress;
  role: MemberRole;
  channel: string;
  member?: string;
  title?: string;
  workspace: string;
  harness: string;
  model?: string;
  state: string;
  scope: MemberScope;
  dispatch?: MemberDispatch;
  generation?: number;
};
export type MemberFilter = {
  channel?: string;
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
  | { kind: 'step'; id: string; cell?: string; project: string; wi?: string; channel?: string }
  | { kind: 'butler'; cell: string; project: string; generation?: number; channel?: string };
export type MemberSelector =
  | { kind: 'address'; address: string }
  | { kind: 'member'; member: string; channel?: string };
export type MemberResolution =
  | { kind: 'unique'; member: Member }
  | { kind: 'ambiguous'; candidates: Member[] }
  | { kind: 'unavailable'; reason: string };
