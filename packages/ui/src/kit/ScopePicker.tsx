import { useMemo, useState } from 'react';
import type { Binding, CellRef, Workspace, WorkspaceIndex } from '@polyforge/contract';
import { cellLabel, projectLabel } from './aihub-label.ts';
import { usePageState } from './client-state.ts';
import { ChoiceSelect } from './CheckboxSelect.tsx';
import type { ChoiceGroup } from './CheckboxSelect.tsx';
import { Button, EmptyState, ErrorDetail } from './ui/index.ts';
import { WorkspaceIcon } from './ui/icons.tsx';
import './scope-picker.css';

export type DataScope = { workspace?: string };
export type ScopeMode = 'pair' | 'filter' | 'cell';
export type ScopeOption = { key: string; profile: string; project?: string; label: string };
export type ScopeStatus =
  | { kind: 'loading' }
  | { kind: 'error'; message: string; detail?: string }
  | { kind: 'empty'; need: 'workspace' | 'cell'; message: string }
  | { kind: 'ready' };
export type ScopeGroup = { workspace?: Workspace; options: readonly ScopeOption[] };
export type Scope = {
  mode: ScopeMode;
  global: boolean;
  status: ScopeStatus;
  workspaces: readonly Workspace[];
  workspace?: Workspace;
  options: readonly ScopeOption[];
  groups: readonly ScopeGroup[];
  option?: ScopeOption;
  params: Readonly<Record<string, string>>;
  key: string;
  selectOption: (key: string) => void;
  select: (path: string, key: string) => void;
  retry: () => void;
};

export type ScopeWorkspaces = { index?: WorkspaceIndex; error?: string; revision: number; reload: () => Promise<WorkspaceIndex | undefined> };

function optionsOf(bindings: readonly Binding[], mode: ScopeMode, cells: readonly Pick<CellRef, 'profile' | 'builtin'>[] = []): ScopeOption[] {
  const options = new Map<string, ScopeOption>();
  for (const { profile, projects } of bindings) {
    if (!projects.length) continue;
    if (mode === 'cell') {
      const key = JSON.stringify([profile]);
      if (!options.has(key)) options.set(key, { key, profile, label: cellLabel(cells, profile) });
      continue;
    }
    for (const project of projects) {
      const key = JSON.stringify([profile, project]);
      if (!options.has(key)) options.set(key, { key, profile, project, label: projectLabel(cells, profile, project) });
    }
  }
  return [...options.values()];
}

const lastPair = new Map<string | undefined, string>();

export function useScope(scope: DataScope | undefined, mode: ScopeMode, { index, error, revision, reload }: ScopeWorkspaces): Scope {
  const global = scope === undefined;
  const basis = scope?.workspace;
  const { state: { dataWorkspace }, store, settled } = usePageState();
  const [picked, setPicked] = useState<{ basis?: string; path: string }>();
  const [chosen, setChosen] = useState<{ workspace?: string; key: string }>();

  const workspaces = index?.workspaces.filter(row => !row.disabled) ?? [];
  const registered = (path: unknown) => typeof path === 'string' && workspaces.some(row => row.path === path) ? path : undefined;
  const remembered = settled ? registered(dataWorkspace) ?? workspaces[0]?.path : undefined;
  const path = global ? undefined
    : (picked?.basis === basis ? registered(picked?.path) : undefined) ?? registered(basis) ?? remembered;
  const workspace = workspaces.find(row => row.path === path);
  const cells = index?.cells;
  const groups: ScopeGroup[] = global ? [{ options: optionsOf(workspaces.flatMap(row => row.bindings), mode, cells) }]
    : workspaces.map(row => ({ workspace: row, options: optionsOf(row.bindings, mode, cells) }));
  const options = global ? groups[0].options : groups.find(group => group.workspace === workspace)?.options ?? [];
  const kept = chosen?.workspace === path ? chosen?.key : mode === 'pair' ? lastPair.get(path) : undefined;
  const choice = options.find(option => option.key === kept);
  const option = choice ?? (mode === 'filter' ? undefined : options[0]);

  let status: ScopeStatus;
  if (!index) status = error === undefined ? { kind: 'loading' } : { kind: 'error', message: error };
  else if (index.unavailable !== undefined) {
    status = { kind: 'error', message: '无法读取 Polyforge 配置。', detail: index.unavailable };
  } else if (!workspaces.length) {
    status = { kind: 'empty', need: 'workspace', message: '暂无工作空间' };
  } else if (!global && !workspace) status = { kind: 'loading' };
  else if (!options.length) {
    status = { kind: 'empty', need: 'cell', message: workspace
      ? `工作空间「${workspace.name}」未配置 AIHub · 项目` : '工作空间均未配置 AIHub · 项目' };
  } else status = { kind: 'ready' };

  const selection: Record<string, string> = {
    ...(workspace ? { workspace: workspace.path } : {}),
    ...(option ? { profile: option.profile, ...(option.project ? { project: option.project } : {}) } : {}),
  };
  const key = JSON.stringify(selection);
  const params = useMemo(() => selection, [key, revision]);
  const choose = (path: string | undefined, key: string) => {
    setChosen({ workspace: path, key });
    if (mode === 'pair') lastPair.set(path, key);
  };
  return {
    mode, global, status, workspaces, workspace, options, groups, option, params, key,
    selectOption: key => choose(path, key),
    select(next, key) {
      setPicked({ basis, path: next });
      store.update({ dataWorkspace: next });
      choose(next, key);
    },
    retry: reload,
  };
}

const shortName = (option: ScopeOption) => option.project ?? option.label;

function faceOf(option: ScopeOption, group: ScopeGroup, groups: readonly ScopeGroup[]) {
  const name = shortName(option);
  const face = group.options.some(other => other.key !== option.key && shortName(other) === name) ? option.label : name;
  const elsewhere = group.workspace && groups.some(other => other !== group && other.options.some(row => shortName(row) === name));
  return elsewhere ? `${face} · ${group.workspace!.name}` : face;
}

export function ScopePicker({ scope, className }: { scope: Scope; className?: string }) {
  const { mode, global, workspaces, workspace, groups, options, option } = scope;
  if (!workspaces.length) return null;
  const label = mode === 'cell' ? 'AIHub' : '项目';
  const none = mode === 'cell' ? '未配置 AIHub' : '未配置 AIHub · 项目';
  const several = !global && workspaces.length > 1;
  const value = (group: ScopeGroup, key: string) => JSON.stringify([group.workspace?.path ?? '', key]);
  const choiceGroups: ChoiceGroup[] = groups.map(group => ({
    key: group.workspace?.path ?? '',
    ...(group.workspace ? { label: group.workspace.name } : {}),
    choices: [
      ...(mode === 'filter' && group.options.length ? [{ value: value(group, ''), label: '全部项目' }] : []),
      ...group.options.map(row => ({ value: value(group, row.key), label: row.label })),
      ...(!group.options.length && group.workspace ? [{ value: value(group, ''), label: none }] : []),
    ],
  }));
  const group = global ? groups[0] : groups.find(row => row.workspace === workspace);
  const full = option?.label ?? (options.length ? '全部项目' : none);
  const title = workspace ? `${workspace.name} · ${full}` : full;
  const face = option && group ? faceOf(option, group, groups)
    : !options.length ? (several ? `${workspace?.name} · 未配置` : none)
      : several ? `${workspace?.name} · 全部项目` : '项目';
  return <div className={`scope-picker${className ? ` ${className}` : ''}`} role="group" aria-label="数据范围">
    <ChoiceSelect className="scope-picker-select" label={label} groups={choiceGroups} summary={face} spoken={title} title={title}
      value={group ? value(group, option?.key ?? '') : ''}
      disabled={!options.length && (global || workspaces.length < 2)}
      onChange={next => {
        const [path, key] = JSON.parse(next) as [string, string];
        if (global || path === workspace?.path) scope.selectOption(key);
        else scope.select(path, key);
      }} />
  </div>;
}

export type ScopeActions = { configure?: { label: string; run: () => void }; addWorkspace?: () => void };

export function ScopeState({ scope, configure, addWorkspace }: { scope: Scope } & ScopeActions) {
  const { status } = scope;
  if (status.kind === 'ready') return null;
  if (status.kind === 'loading') return <EmptyState busy>正在读取工作空间…</EmptyState>;
  if (status.kind === 'error') {
    return <div className="desktop-empty">
      <ErrorDetail className="desktop-empty-text" detail={status.detail}>{status.message}</ErrorDetail>
      <div className="desktop-empty-actions"><Button onClick={scope.retry}>重试</Button></div>
    </div>;
  }
  const workspace = status.need === 'workspace';
  const action = workspace ? addWorkspace && <Button kind="primary" onClick={addWorkspace}>添加工作空间</Button>
    : configure && <Button onClick={configure.run}>{configure.label}</Button>;
  return <EmptyState icon={workspace ? <WorkspaceIcon /> : undefined} actions={action || undefined}>
    {status.message}
  </EmptyState>;
}
