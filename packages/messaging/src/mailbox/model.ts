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
