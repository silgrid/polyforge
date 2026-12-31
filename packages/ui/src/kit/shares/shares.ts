import { useCallback, useEffect, useRef, useState } from 'react';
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
  ShareWriteReply,
} from '@polyforge/contract';
import { HostError, hostJson } from '../host-login.ts';

export const shareKindLabels: Record<ShareKind, string> = {
  agent: '智能体',
  skill: '技能',
  workflow: '工作流',
};

export const shareRowKey = (row: Pick<ShareRow, 'hub' | 'user_id' | 'item'>) =>
  `${row.hub}\0${row.user_id}\0${row.item}`;

export const isTakenError = (error: unknown): boolean =>
  error instanceof HostError && error.status === 409 && error.body.reason === 'taken';

export function readShares(kind: ShareKind, signal?: AbortSignal): Promise<SharesReply> {
  return hostJson(`/api/shares?kind=${encodeURIComponent(kind)}`, { signal }) as Promise<SharesReply>;
}

export function readShareContent<K extends ShareKind>(
  input: { kind: K; hub: string; user: string; item: string; as?: string },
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

export function sendShareAction(action: ShareAction): Promise<ShareWriteReply> {
  return hostJson('/api/shares', { method: 'POST', body: action }) as Promise<ShareWriteReply>;
}

export function shareAuthor(origin: ShareOrigin, rows: readonly ShareRow[], kind: ShareKind): string {
  const live = rows.find(
    row => row.kind === kind && row.hub === origin.hub && row.user_id === origin.user && row.item === origin.item,
  );
  return live?.user_name || origin.by;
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
  const [reply, setReply] = useState<SharesReply>();
  const [loading, setLoading] = useState(active);
  const [error, setError] = useState<string>();
  const [tick, setTick] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);
    readShares(kind, controller.signal).then(
      next => {
        if (!alive.current || controller.signal.aborted) return;
        setReply(next);
        setLoading(false);
      },
      caught => {
        if (!alive.current || controller.signal.aborted) return;
        setError(errorText(caught));
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [kind, active, tick]);

  const reload = useCallback(() => setTick(value => value + 1), []);
  const hubs = reply?.hubs ?? [];
  const readyHubs = hubs.filter(hub => !hub.old && !hub.error);
  const rows = reply?.rows ?? [];

  const act = useCallback(async (action: ShareAction) => {
    const result = await sendShareAction(action);
    reload();
    return result;
  }, [reload]);

  return { kind, reply, hubs, readyHubs, rows, loading, error, reload, act };
}
