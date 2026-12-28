import { hostJson } from '../kit/host-login.ts';

export const groupsEndpoint = '/api/team-groups';
export const groupMemberLimit = 63; // AIHub's 64 members per group, the creator included.

export type Contact = { id: string; name: string };
export type Preview = { text: string; createdAt: string; mine: boolean };
/** `peer` is a direct conversation's; `members`, `memberNames` and `createdBy` a group's. */
export type Conversation = Contact & {
  kind: 'direct' | 'group'; peer?: string; unread: number; last?: Preview;
  members?: string[]; memberNames?: Record<string, string>; createdBy?: string;
};
export type MessageImage = { id: string; mime: string; size: number; deleted?: true };
/** `sender` is the user ID, `senderName` the name the workstation resolved for it. */
export type Message = {
  id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; replyTo?: string; aiDrafted?: true; images?: MessageImage[];
  sender?: string; senderName?: string;
};
/** What the workstation puts for a message of images alone (packages/messaging/src/team-messages.ts). */
export const imagesOnlyText = '[图片]';
export type Params = Readonly<Record<string, string>>;

export const at = (path: string, params: Params) => `${path}?${new URLSearchParams(params)}`;
export const groupAt = (id: string, params: Params, below = '') => at(`${groupsEndpoint}/${encodeURIComponent(id)}${below}`, params);

/**
 * A write the workstation marks `outcome: 'unknown'` (or that got no readable answer) may have taken effect
 * (outcomeUnknown); any other refusal wrote nothing. A refusal's `status` tells a deleted or forbidden group.
 */
export const request = (url: string, signal: AbortSignal, write?: { method: 'POST' | 'DELETE'; body?: unknown; requestId?: string; timeoutMs?: number }) =>
  hostJson(url, { signal, timeoutMs: write?.timeoutMs ?? 30_000, ...(write && { method: write.method, body: write.body, requestId: write.requestId }) });
