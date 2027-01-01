import { useCallback } from 'react';
import { errorText, onlineMark } from '@polyforge/contract';
import type {
  ShareAction,
  ShareContentReply,
  ShareHubStatus,
  ShareKind,
  ShareMark,
  ShareOrigin,
  ShareRow,
  SharesReply,
  ShareWriteReplyFor,
} from '@polyforge/contract';
import { useScopedRead } from '../after-outage.ts';
import { HostError, hostJson } from '../host-login.ts';

export const shareKindLabels: Record<ShareKind, string> = {
  agent: '智能体',
  skill: '技能',
  workflow: '工作流',
  automation: '自动化任务',
};

export const shareUsesSlug = (kind: ShareKind): boolean => kind === 'skill' || kind === 'automation';

export const shareHistoryNote = '自己的版本能公开到 AIHub；公开过的不能覆盖保存。';

export const shareRowKey = (row: Pick<ShareRow, 'hub' | 'user_id' | 'item'>) =>
  `${row.hub}\0${row.user_id}\0${row.item}`;

export const isTakenError = (error: unknown): boolean =>
  error instanceof HostError && error.status === 409 && error.body.reason === 'taken';

export function readShares(kind: ShareKind, signal?: AbortSignal): Promise<SharesReply> {
  return hostJson(`/api/shares?kind=${encodeURIComponent(kind)}`, { signal }) as Promise<SharesReply>;
}

export function readShareContent<K extends ShareKind>(
  input: {
    kind: K;
    hub: string;
    user: string;
    item: string;
    as?: string;
  },
  signal?: AbortSignal,
): Promise<ShareContentReply<K>> {
  const query = new URLSearchParams({
    kind: input.kind,
    hub: input.hub,
    user: input.user,
    item: input.item,
    ...(input.as ? { as: input.as } : {}),
  });
  return hostJson(`/api/shares/content?${query}`, { signal }) as Promise<ShareContentReply<K>>;
}

export function sendShareAction<A extends ShareAction>(action: A): Promise<ShareWriteReplyFor<A>> {
  return hostJson('/api/shares', { method: 'POST', body: action }) as Promise<ShareWriteReplyFor<A>>;
}

export function shareAuthor(origin: ShareOrigin, shares?: Pick<SharesState, 'kind' | 'rows'>): string {
  if (!shares) return origin.by;
  const live = shares.rows.find(
    row => row.kind === shares.kind && row.hub === origin.hub && row.user_id === origin.user && row.item === origin.item,
  );
  return live?.user_name || origin.by;
}

export function shareOverwriteNote(options: {
  builtin?: boolean;
  origin?: ShareOrigin;
  hasCurrent: boolean;
  currentShared: boolean;
}): string | undefined {
  if (options.builtin && !options.hasCurrent) return '保留官方原版，不能覆盖';
  if (options.origin && !options.hasCurrent) return '装来的版本不能覆盖，改动会存成你的新版本。';
  if (options.hasCurrent && options.currentShared) return '公开过的版本不能覆盖，改动会存成新版本。';
  return undefined;
}

export function publishableHubs(
  readyHubs: readonly ShareHubStatus[],
  marks: readonly ShareMark[] | undefined,
  id: string,
  rows: readonly ShareRow[],
  kind: ShareKind,
): { online: ShareRow[]; available: ShareHubStatus[] } {
  const online = onlineMark(kind, marks, id, rows);
  const available = readyHubs.filter(hub => !online.some(row => row.hub === hub.hub));
  return { online, available };
}

export function hasOnlineShare(
  kind: ShareKind,
  id: string,
  marks: readonly ShareMark[] | undefined,
  rows: readonly ShareRow[],
  failed?: string,
): boolean {
  if (onlineMark(kind, marks, id, rows).length > 0) return true;
  return Boolean(failed && marks?.length);
}

export type SharesState = ReturnType<typeof useShares>;

export function useShares(kind: ShareKind, active = true) {
  const read = useCallback((signal: AbortSignal) => readShares(kind, signal), [kind]);
  const { current, loading, refresh } = useScopedRead(kind, active, read, errorText);
  const reply = current?.data;
  const hubs = reply?.hubs ?? [];
  const readyHubs = hubs.filter(hub => !hub.old && !hub.error);
  const rows = reply?.rows ?? [];

  const act = useCallback(async <A extends ShareAction>(action: A): Promise<ShareWriteReplyFor<A>> => {
    const result = await sendShareAction(action);
    refresh();
    return result;
  }, [refresh]);

  return { kind, reply, hubs, readyHubs, rows, loading, error: current?.failure, reload: refresh, act };
}
