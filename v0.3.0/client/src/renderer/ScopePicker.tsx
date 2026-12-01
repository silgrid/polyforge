import { useEffect, useMemo, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { validProfile } from '../shared/jobs-wire.ts';
import { record } from '../shared/wire.ts';
import type { Binding, Workspace } from '../shared/workspaces.ts';
import { useClientState } from './client-state.ts';
import { Button, EmptyState, ErrorDetail } from './ui/index.ts';
import { WorkspaceIcon } from './ui/icons.tsx';
import './scope-picker.css';

/**
 * Where a data view reads: the workspace of the session it serves (unset for a general conversation or an
 * uninitialized directory). A view without a scope is the global view over every registered workspace (AIHub).
 */
export type DataScope = { workspace?: string };
/** `pair` needs one Cell·项目 (memory), `filter` offers all or one (work items), `cell` needs one Cell (team messages). */
export type ScopeMode = 'pair' | 'filter' | 'cell';
/** `label`: the Cell, or `<Cell>.<项目>` for a pair (owner, 2026-12-01: the short dotted form). */
export type ScopeOption = { key: string; profile: string; project?: string; label: string };
export type ScopeStatus =
  | { kind: 'loading' }
  /** `detail`: pf's own reason, shown folded under the message. */
  | { kind: 'error'; message: string; detail?: string }
  /**
   * Nothing to read yet. `need`: a workspace to add (the add-workspace dialog), or a Cell·项目 to set up for the
   * workspaces there are (the Polyforge settings).
   */
  | { kind: 'empty'; need: 'workspace' | 'cell'; message: string }
  | { kind: 'ready' };
export type Scope = {
  mode: ScopeMode;
  global: boolean;
  status: ScopeStatus;
  workspaces: readonly Workspace[];
  /** The selected workspace; unset in the global view. */
  workspace?: Workspace;
  options: readonly ScopeOption[];
  /** The selected Cell·项目 or Cell; unset means all of them (`filter` only). */
  option?: ScopeOption;
  /**
   * The query every request of the view carries: workspace, then profile and project when one is selected. One object
   * per selection and workspace index read: a view that reads with it as a dependency reads again after a refresh.
   */
  params: Readonly<Record<string, string>>;
  /** Identity of the selection, for state that belongs to one selection. */
  key: string;
  selectWorkspace: (path: string) => void;
  selectOption: (key: string) => void;
  retry: () => void;
};

type Index = { workspaces: Workspace[]; unavailable?: string };

function binding(value: unknown): Binding {
  const { profile, projects } = record(value);
  if (!validProfile(profile) || !Array.isArray(projects) || !projects.every(name => typeof name === 'string' && name.trim() !== '')) {
    throw new Error('主机返回了无效的工作空间配置。');
  }
  return { profile, projects };
}

/** `GET /api/workspaces`: the registered workspaces with each Cell's projects (A's WorkspaceIndex). */
async function readIndex(signal: AbortSignal): Promise<Index> {
  let response: Response;
  try {
    response = await fetch('/api/workspaces', {
      method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('无法连接主机，请稍后重试。', { cause: error });
  }
  if (response.status === 401) throw new Error('主机登录已失效，请重新登录主机。');
  if (!response.ok) throw new Error(`工作空间读取失败（HTTP ${response.status}）。`);
  const { workspaces, unavailable } = record(await response.json().catch(() => null));
  if (!Array.isArray(workspaces) || (unavailable !== undefined && typeof unavailable !== 'string')) {
    throw new Error('主机返回了无效的工作空间列表。');
  }
  // A disabled workspace (停用) is hidden from every picker until it is enabled again.
  const list = workspaces.flatMap(value => {
    const { path, name, bindings, disabled } = record(value);
    if (typeof path !== 'string' || !path.startsWith('/') || typeof name !== 'string' || !name.trim() || !Array.isArray(bindings)) {
      throw new Error('主机返回了无效的工作空间列表。');
    }
    return disabled === true ? [] : [{ path, name, bindings: bindings.map(binding) }];
  });
  return { workspaces: list, ...(unavailable !== undefined ? { unavailable } : {}) };
}

/** The Cell·项目 pairs (or the Cells) of some bindings, each once, in binding order. */
function optionsOf(bindings: readonly Binding[], mode: ScopeMode): ScopeOption[] {
  const options = new Map<string, ScopeOption>();
  for (const { profile, projects } of bindings) {
    if (!projects.length) continue;
    if (mode === 'cell') {
      const key = JSON.stringify([profile]);
      if (!options.has(key)) options.set(key, { key, profile, label: profile });
      continue;
    }
    for (const project of projects) {
      const key = JSON.stringify([profile, project]);
      if (!options.has(key)) options.set(key, { key, profile, project, label: `${profile}.${project}` });
    }
  }
  return [...options.values()];
}

/**
 * The scope a data view reads. The workspace defaults to the session's own, then the one last picked in any data
 * view (client state `dataWorkspace`), then the first registered one. A view without `scope` reads globally.
 * `revision` is the shell's workspace signal: when it changes the index is read again, the current selection staying
 * on screen meanwhile, so the views' state survives a workspace or Cell change made elsewhere.
 */
export function useScope(scope: DataScope | undefined, mode: ScopeMode, enabled = true, revision = 0): Scope {
  const global = scope === undefined;
  const basis = scope?.workspace;
  const [retries, setRetries] = useState(0);
  // `generation` counts the reads that landed: each one renews `params`.
  const [read, setRead] = useState<{ generation: number; index?: Index; error?: string }>();
  // The page's UI state: `dataWorkspace` is the workspace last picked here. The global view keeps no choice.
  const [clientState, clientStore] = useClientState();
  const [stateKnown, setStateKnown] = useState(false);
  const [picked, setPicked] = useState<{ basis?: string; path: string }>();
  const [chosen, setChosen] = useState<{ workspace?: string; key: string }>();

  useEffect(() => {
    if (global || !enabled) return;
    let current = true;
    void clientStore.load().finally(() => { if (current) setStateKnown(true); });
    return () => { current = false; };
  }, [global, enabled, clientStore]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const land = (next: { index?: Index; error?: string }) => {
      if (!controller.signal.aborted) setRead(previous => ({ generation: (previous?.generation ?? 0) + 1, ...next }));
    };
    void readIndex(controller.signal).then(index => land({ index }), error => land({ error: errorText(error) }));
    return () => controller.abort();
  }, [enabled, revision, retries]);

  const current = read;
  const workspaces = current?.index?.workspaces ?? [];
  const registered = (path: unknown) => typeof path === 'string' && workspaces.some(row => row.path === path) ? path : undefined;
  const remembered = stateKnown ? registered(clientState.dataWorkspace) ?? workspaces[0]?.path : undefined;
  const path = global ? undefined
    : (picked?.basis === basis ? registered(picked?.path) : undefined) ?? registered(basis) ?? remembered;
  const workspace = workspaces.find(row => row.path === path);
  const options = optionsOf(global ? workspaces.flatMap(row => row.bindings) : workspace?.bindings ?? [], mode);
  const choice = chosen?.workspace === path ? options.find(option => option.key === chosen?.key) : undefined;
  const option = choice ?? (mode === 'filter' ? undefined : options[0]);

  let status: ScopeStatus;
  if (!current) status = { kind: 'loading' };
  else if (current.error !== undefined) status = { kind: 'error', message: current.error };
  else if (current.index?.unavailable !== undefined) {
    status = { kind: 'error', message: '无法读取 Polyforge 配置。', detail: current.index.unavailable };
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
  // One object per selection and index read: views use it as an effect dependency.
  const params = useMemo(() => selection, [key, current?.generation]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    mode, global, status, workspaces, workspace, options, option, params, key,
    selectWorkspace(next) {
      setPicked({ basis, path: next });
      clientStore.update({ dataWorkspace: next });
    },
    selectOption(key) { setChosen({ workspace: path, key }); },
    retry() {
      setRead(undefined);
      setRetries(value => value + 1);
    },
  };
}

/**
 * The workspace and Cell·项目 selects of a data view. The workspace select shows only when there is another workspace
 * to pick, so the usual single-workspace view has the design's one scope dropdown (split-prototype work.js 全部项目).
 */
export function ScopePicker({ scope, className }: { scope: Scope; className?: string }) {
  const { mode, global, workspaces, workspace, options, option } = scope;
  if (!workspaces.length) return null;
  const optionLabel = mode === 'cell' ? 'AIHub' : 'AIHub · 项目';
  return <div className={`scope-picker${className ? ` ${className}` : ''}`} role="group" aria-label="数据范围">
    {!global && workspaces.length > 1 && <select aria-label="工作空间" title={workspace?.path} value={workspace?.path ?? ''}
      onChange={event => scope.selectWorkspace(event.target.value)}>
      {workspaces.map(row => <option key={row.path} value={row.path} title={row.path}>{row.name}</option>)}
    </select>}
    <select aria-label={optionLabel} value={option?.key ?? ''} disabled={!options.length}
      onChange={event => scope.selectOption(event.target.value)}>
      {/* The unfiltered choice reads as the dotted form of the options it covers. */}
      {mode === 'filter' && options.length > 0 && <option value="">AIHub.项目</option>}
      {!options.length && <option value="">未配置 {optionLabel}</option>}
      {options.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}
    </select>
  </div>;
}

/** What a data view offers to set up its scope: the Polyforge settings (a Cell·项目) and the add-workspace dialog. */
export type ScopeActions = { configure?: { label: string; run: () => void }; addWorkspace?: () => void };

/**
 * A data view's page while its scope is not ready: the shared empty state with the action that fixes it — the
 * add-workspace dialog when there is no workspace, the Polyforge settings when a workspace has no Cell·项目.
 */
export function ScopeState({ scope, configure, addWorkspace }: { scope: Scope } & ScopeActions) {
  const { status } = scope;
  if (status.kind === 'ready') return null;
  if (status.kind === 'loading') return <EmptyState>正在读取工作空间…</EmptyState>;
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
