import { hostJson } from '../kit/host-login.ts';

export const groupsEndpoint = '/api/team-groups';
export const groupMemberLimit = 63;

export type Contact = { id: string; name: string };
export type Preview = { text: string; createdAt: string; mine: boolean };
export type Conversation = Contact & {
  kind: 'direct' | 'group'; peer?: string; unread: number; last?: Preview;
  members?: string[]; memberNames?: Record<string, string>; createdBy?: string; slack?: string;
};
export type MessageImage = { id: string; mime: string; size: number; deleted?: true };
export type Message = {
  id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; replyTo?: string; aiDrafted?: true; images?: MessageImage[];
  sender?: string; senderName?: string;
};
export const imagesOnlyText = '[图片]';
export type Params = Readonly<Record<string, string>>;

export const at = (path: string, params: Params) => `${path}?${new URLSearchParams(params)}`;
export const groupAt = (id: string, params: Params, below = '') => at(`${groupsEndpoint}/${encodeURIComponent(id)}${below}`, params);

export const request = (url: string, signal: AbortSignal, write?: { method: 'POST' | 'DELETE'; body?: unknown; requestId?: string; timeoutMs?: number }) =>
  hostJson(url, { signal, timeoutMs: write?.timeoutMs ?? 30_000, ...(write && { method: write.method, body: write.body, requestId: write.requestId }) });
