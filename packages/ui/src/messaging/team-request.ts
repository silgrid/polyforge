// What the team chat reads and writes: its wire shapes and its requests to the host.
import { hostJson } from '../kit/host-login.ts';

export const groupsEndpoint = '/api/team-groups';
export const groupMemberLimit = 63; // AIHub's 64 members per group, the creator included.

export type Contact = { id: string; name: string };
export type Preview = { text: string; createdAt: string; mine: boolean };
/** A direct conversation names its peer; a group its members, their names and its creator. */
export type Conversation = Contact & {
  kind: 'direct' | 'group'; peer?: string; unread: number; last?: Preview;
  members?: string[]; memberNames?: Record<string, string>; createdBy?: string;
};
export type Params = Readonly<Record<string, string>>;

export const at = (path: string, params: Params) => `${path}?${new URLSearchParams(params)}`;
export const groupAt = (id: string, params: Params, below = '') => at(`${groupsEndpoint}/${encodeURIComponent(id)}${below}`, params);

/**
 * A GET, or a write. A write the workstation marks `outcome: 'unknown'` (or that got no readable answer) may have taken
 * effect (outcomeUnknown); any other refusal wrote nothing. A refusal's `status` tells a deleted or forbidden group.
 */
export const request = (url: string, signal: AbortSignal, write?: { method: 'POST' | 'DELETE'; body?: unknown; requestId?: string }) =>
  hostJson(url, { signal, timeoutMs: 30_000, ...(write && { method: write.method, body: write.body, requestId: write.requestId }) });
