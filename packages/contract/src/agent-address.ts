// Agent and user addresses shared by the station, the CLI and the page. Pure data: no Node or browser globals.

/** The domain of this host's own mailboxes; anything reached through AIHub is `@aihub`. */
export const LocalDomain = 'localhost';
export const HubDomain = 'aihub';
export const OwnerLocalAddress = 'user:owner@localhost' as const;

export type OwnerLocalAddress = typeof OwnerLocalAddress;
export type AgentLocalAddress = `agent:${string}@localhost`;
export type AgentHubAddress = `agent:${string}@aihub`;
/** The butler of a ticket, by the ticket's id: AIHub knows which host it runs on. */
export type ButlerHubAddress = `butler:${string}@aihub`;
export type UserHubAddress = `user:${string}@aihub`;

export type ParsedAddress =
  | { kind: 'agent'; id: string; domain: 'localhost'; canonical: AgentLocalAddress; short: boolean }
  | { kind: 'agent'; id: string; domain: 'aihub'; canonical: AgentHubAddress; short: false }
  | { kind: 'butler'; id: string; domain: 'aihub'; canonical: ButlerHubAddress }
  | { kind: 'user'; id: string; domain: 'aihub'; canonical: UserHubAddress }
  | { kind: 'user'; id: 'owner'; domain: 'localhost'; canonical: OwnerLocalAddress };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const shortId = /^[0-9a-f]{4,32}$/u;
const userId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const workItemId = /^wi_[A-Za-z0-9]{1,64}$/u;

/** Values shaped like dispatch tokens or claim credentials are never addresses. */
export function looksLikeCredential(value: string): boolean {
  if (/^(?:pfst_|pftk_|pfbt_)/iu.test(value)) return true;
  if (/^Bearer\s/iu.test(value)) return true;
  if (/^(?:token|secret|credential|claim)[:=]/iu.test(value)) return true;
  if (/^[A-Za-z0-9_-]{43,}$/u.test(value)) return true;
  return /^[0-9a-f]{64}$/iu.test(value);
}

/** Parse a full address, a local agent's short prefix or the reserved local owner box; undefined refuses it. */
export function parseAddress(value: unknown): ParsedAddress | undefined {
  if (typeof value !== 'string' || value === '' || value.trim() !== value) return undefined;
  if (looksLikeCredential(value)) return undefined;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return undefined;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.startsWith('agent:')) {
    const id = local.slice('agent:'.length);
    if (!id || looksLikeCredential(id)) return undefined;
    const full = uuid.test(id);
    if (!full && !shortId.test(id)) return undefined;
    if (domain === LocalDomain) return { kind: 'agent', id, domain, canonical: `agent:${id}@localhost`, short: !full };
    if (domain !== HubDomain || !full) return undefined;
    return { kind: 'agent', id, domain, canonical: `agent:${id}@aihub`, short: false };
  }
  if (local.startsWith('butler:')) {
    const id = local.slice('butler:'.length);
    if (domain !== HubDomain || !workItemId.test(id)) return undefined;
    return { kind: 'butler', id, domain, canonical: `butler:${id}@aihub` };
  }
  if (local.startsWith('user:')) {
    const id = local.slice('user:'.length);
    if (!id || looksLikeCredential(id)) return undefined;
    if (domain === LocalDomain) {
      if (id !== 'owner') return undefined;
      return { kind: 'user', id: 'owner', domain: LocalDomain, canonical: OwnerLocalAddress };
    }
    if (domain !== HubDomain) return undefined;
    if (id === 'owner' || !userId.test(id)) return undefined;
    return { kind: 'user', id, domain: HubDomain, canonical: `user:${id}@aihub` };
  }
  return undefined;
}

/** Parse only an agent address (local full/short, or one reached through AIHub). */
export function parseAgentAddress(value: unknown): Extract<ParsedAddress, { kind: 'agent' }> | undefined {
  const parsed = parseAddress(value);
  return parsed?.kind === 'agent' ? parsed : undefined;
}

export function canonicalAgentAddress(id: string): AgentLocalAddress {
  if (!uuid.test(id) || looksLikeCredential(id)) throw new TypeError('Invalid agent UUID.');
  return `agent:${id}@localhost`;
}

export function isLocalAgentAddress(value: unknown): value is AgentLocalAddress {
  const parsed = parseAgentAddress(value);
  return parsed?.domain === LocalDomain && !parsed.short;
}

export function isAgentAddress(value: unknown): value is AgentLocalAddress | AgentHubAddress {
  return parseAgentAddress(value) !== undefined;
}

export function isOwnerLocalAddress(value: unknown): value is OwnerLocalAddress {
  return value === OwnerLocalAddress;
}

export function isUserHubAddress(value: unknown): value is UserHubAddress {
  const parsed = parseAddress(value);
  return parsed?.kind === 'user' && parsed.domain === HubDomain;
}

/** Whether an id or short prefix matches an agent's canonical UUID, ignoring dashes on the prefix side. */
export function agentIdMatches(candidate: string, id: string): boolean {
  if (!/^[0-9a-f]{4,36}$/u.test(candidate) || !uuid.test(id)) return false;
  if (candidate.length === 36) return candidate === id;
  return id.replaceAll('-', '').startsWith(candidate);
}

/** What narrows --member to one of several members of its name. */
export type MemberNarrowing = { wi?: string; project?: string; workspace?: string };

export type SendTarget =
  | { kind: 'to'; address: string }
  | { kind: 'member'; member: string } & MemberNarrowing;

export type SendTargetInput = { to?: string; member?: string } & MemberNarrowing;

export type SendTargetRefusal = 'missing-target' | 'exclusive-targets';

export type SendTargetResult =
  | { ok: true; target: SendTarget }
  | { ok: false; reason: SendTargetRefusal; message: string };

/** One-shot entry parsing for --to and --member: exactly one may be set. */
export function parseSendTarget(input: SendTargetInput): SendTargetResult {
  const to = typeof input.to === 'string' ? input.to.trim() : '';
  const member = typeof input.member === 'string' ? input.member.trim() : '';
  const narrowing: MemberNarrowing = {};
  for (const key of ['wi', 'project', 'workspace'] as const) {
    const value = typeof input[key] === 'string' ? input[key].trim() : '';
    if (value !== '') narrowing[key] = value;
  }
  if (to !== '' && member !== '') {
    return { ok: false, reason: 'exclusive-targets', message: '--to and --member cannot be used together.' };
  }
  if (to !== '') return { ok: true, target: { kind: 'to', address: to } };
  if (member !== '') return { ok: true, target: { kind: 'member', member, ...narrowing } };
  return { ok: false, reason: 'missing-target', message: 'One of --to or --member is required.' };
}
