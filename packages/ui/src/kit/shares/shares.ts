import { useCallback } from 'react';
import { errorText, onlineMark, skillSlugPattern } from '@polyforge/contract';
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

export const shareHistoryNote = '自定义版本可公开到 AIHub；曾公开的版本不能覆盖保存。';

export const shareRowKey = (row: Pick<ShareRow, 'hub' | 'user_id' | 'item'>) =>
  `${row.hub}\0${row.user_id}\0${row.item}`;

export const isTakenError = (error: unknown): boolean =>
  error instanceof HostError && error.status === 409 && error.body.reason === 'taken';

export const isChangedError = (error: unknown): boolean =>
  error instanceof HostError && error.status === 409 && error.body.reason === 'changed';

export function suggestShareAlias(kind: ShareKind, row: Pick<ShareRow, 'item' | 'name' | 'user_name'>, taken: ReadonlySet<string>): string {
  const bySlug = shareUsesSlug(kind);
  const base = bySlug ? row.item : row.name;
  const withAuthor = kind === 'agent' ? `${base}（${row.user_name}）` : '';
  if (withAuthor && !taken.has(withAuthor)) return withAuthor;
  for (let index = 2; ; index += 1) {
    const suffix = `-${index}`;
    const prefix = bySlug
      ? base.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/, '') || 'a'
      : base;
    const candidate = `${prefix}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function shareAliasProblem(kind: ShareKind, raw: string, taken: ReadonlySet<string>): string {
  const value = raw.trim();
  if (!value) return shareUsesSlug(kind) ? '请填写调用名后再安装。' : '请填写名称后再安装。';
  if (shareUsesSlug(kind)) {
    if (value.length > 64 || !skillSlugPattern.test(value)) {
      return '调用名只能用小写字母、数字和连字符，不能以连字符开头或结尾。';
    }
    return taken.has(value) ? `此主机已有调用名「${value}」的${shareKindLabels[kind]}，请更换。` : '';
  }
  if (kind === 'workflow' && (/[\\/]/.test(value) || value.startsWith('.') || value.startsWith('_'))) {
    return '名称不能包含斜杠，也不能以点或下划线开头。';
  }
  return taken.has(value) ? `此主机已有同名「${value}」的${shareKindLabels[kind]}，请更换。` : '';
}

export async function adoptAutomationWithHash(
  shares: Pick<SharesState, 'act' | 'reload'>,
  id: string,
  hash: string,
  onChanged: (message: string) => void,
): Promise<boolean> {
  try {
    await shares.act({ action: 'adopt', kind: 'automation', id, hash });
    return true;
  } catch (caught) {
    if (isChangedError(caught)) {
      onChanged(errorText(caught));
      shares.reload();
      return false;
    }
    throw caught;
  }
}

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
  if (options.origin && !options.hasCurrent) return '已安装的版本不能覆盖，改动会保存为新版本。';
  if (options.hasCurrent && options.currentShared) return '公开过的版本不能覆盖，改动会保存为新版本。';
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
