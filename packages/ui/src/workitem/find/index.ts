import { useEffect, useRef } from 'react';
import { errorText, workRow } from '@polyforge/contract';
import type { Workspace, WorkRow, WorkspaceIndex } from '@polyforge/contract';
import { HostError, hostJson, usePhone, type WorkItemPlace } from '@polyforge/ui/kit/browser';
import type { ScopeWorkspaces } from '@polyforge/ui/kit/components';

export type TicketFocus = { wi: string } & WorkItemPlace;
type TaskFocus = { task: string; profile: string; project: string };
export type FoundTicket = { row: WorkRow; workspaces: string[] } | { twins: TicketFocus[] };
export type WorkItemFocus = TicketFocus | TaskFocus | FoundTicket;

const projectOf = (slug?: string) => slug?.match(/^(.+)#\d+$/)?.[1];
const ownerOf = (focus: TicketFocus | TaskFocus) => focus.project ?? ('task' in focus ? undefined : projectOf(focus.slug ?? focus.wi));
const pairsOf = (row: Workspace) => row.bindings.flatMap(({ profile, projects }) => projects.map(project => ({ profile, project })));
export const holds = (options: readonly { profile: string; project?: string }[], focus: TicketFocus | TaskFocus, owner = ownerOf(focus)) => options.filter(option =>
  option.project !== undefined && (!owner || option.project === owner) && (!focus.profile || option.profile === focus.profile));

export function notFoundText(focus: TicketFocus | TaskFocus, phone: boolean, index?: WorkspaceIndex, from?: string) {
  const owner = ownerOf(focus), task = 'task' in focus;
  const ref = task ? focus.task : focus.slug ?? focus.wi;
  const off = owner && index?.workspaces.find(row => row.disabled && holds(pairsOf(row), focus).length);
  if (off) return `${task ? '任务' : '工单'} ${ref} 在已停用的工作空间「${off.name}」里。先${phone ? '在电脑上' : ''}到「设置 › 工作空间」启用它，再打开。`;
  const workspace = index?.workspaces.find(row => row.path === from);
  const where = workspace ? `工作空间「${workspace.name}」` : '已添加的工作空间';
  return owner && !holds((workspace ? [workspace] : index?.workspaces ?? []).flatMap(pairsOf), focus).length
    ? `${ref} 属于项目 ${owner}，${where}未配置此项目。`
    : `${where}中没有${task ? '任务' : '工单'} ${ref}。`;
}

const isProjectDeletedError = (error: unknown) =>
  error instanceof HostError && error.status === 410 && error.body.reason === 'PROJECT_DELETED';

async function find(asked: TicketFocus, index: WorkspaceIndex | undefined, phone: boolean, from: string | undefined, signal: AbortSignal): Promise<FoundTicket> {
  const spaces = index?.workspaces.filter(row => !row.disabled) ?? [];
  const probed = new Set<string>();
  const boundAtOrigin = Boolean(asked.profile && holds(spaces.flatMap(pairsOf), asked).length);
  if (asked.profile && !boundAtOrigin) {
    probed.add(asked.profile);
    try {
      const query = new URLSearchParams({ profile: asked.profile });
      await hostJson(`/api/polyforge/work-items/${encodeURIComponent(asked.wi)}?${query}`, { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      if (isProjectDeletedError(error)) throw new Error('项目已删除。');
    }
  }
  const known = asked.project || holds(index?.workspaces.flatMap(pairsOf) ?? [], asked).length;
  const focus = known ? asked : { ...asked, profile: undefined };
  const profiles = [...new Set(holds(spaces.flatMap(pairsOf), focus).map(({ profile }) => profile))];
  if (!focus.profile && projectOf(focus.wi) && profiles.length > 1) return { twins: profiles.map(profile => ({ ...focus, profile })) };
  for (const profile of profiles) {
    try {
      const { item } = await hostJson(`/api/polyforge/work-items/${encodeURIComponent(focus.wi)}?${new URLSearchParams({ profile })}`, { signal });
      const row = workRow(item, false);
      const at = { wi: row.id, profile, project: row.project };
      const workspaces = spaces.filter(space => holds(pairsOf(space), at).length).map(({ path }) => path);
      if (workspaces.length) return { row, workspaces };
    } catch (error) {
      if (isProjectDeletedError(error)) throw new Error('项目已删除。');
      if (!(error instanceof HostError && (error.status === 404 || error.status === 403))) throw new Error(`无法读取工单 ${focus.slug ?? focus.wi}：${errorText(error)}`);
    }
  }
  const tried = new Set([...probed, ...profiles]);
  const fallbacks = (asked.profile
    ? [asked.profile]
    : (index?.cells ?? []).filter(cell => cell.state === 'serving' || cell.state === 'degraded').map(cell => cell.profile))
    .filter(profile => !tried.has(profile));
  for (const profile of fallbacks) {
    try {
      await hostJson(`/api/polyforge/work-items/${encodeURIComponent(focus.wi)}?${new URLSearchParams({ profile })}`, { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      if (isProjectDeletedError(error)) throw new Error('项目已删除。');
    }
  }
  throw new Error(notFoundText(focus, phone, index, from));
}

export function useTicketFinder({ index, reload }: ScopeWorkspaces) {
  const phone = usePhone();
  const latest = useRef<AbortController>(undefined);
  useEffect(() => () => latest.current?.abort(), []);
  return (focus: TicketFocus, from?: string) => {
    latest.current?.abort();
    const { signal } = latest.current = new AbortController();
    return new Promise<FoundTicket>((resolve, reject) => {
      reload().then(read => find(focus, read ?? index, phone, from, signal)).then(
        found => { if (!signal.aborted) resolve(found); }, error => { if (!signal.aborted) reject(error); });
    });
  };
}
