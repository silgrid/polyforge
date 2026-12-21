import { useEffect, useMemo, useState } from 'react';
import type { Binding, CellRef, Workspace } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import { workspaceIndex } from '@polyforge/contract';
import { cellLabel, projectLabel } from './aihub-label.ts';
import { useClientState } from './client-state.ts';
import { ChoiceSelect } from './CheckboxSelect.tsx';
import type { ChoiceGroup } from './CheckboxSelect.tsx';
import { Button, EmptyState, ErrorDetail } from './ui/index.ts';
import { WorkspaceIcon } from './ui/icons.tsx';
import { hostJson } from './host-login.ts';
import './scope-picker.css';

/**
 * Where a data view reads: the workspace of the session it serves (unset for a general conversation or an
 * uninitialized directory). A view without a scope is the global view over every registered workspace (AIHub).
 */
export type DataScope = { workspace?: string };
/** `pair` needs one Cell·项目 (memory), `filter` offers all or one (work items), `cell` needs one Cell (team messages). */
export type ScopeMode = 'pair' | 'filter' | 'cell';
/** `label`: the Cell, or `<Cell>.<项目>` for a pair (owner, 2026-12-01: the short dotted form); the built-in AIHub as aihub-label.ts names it. */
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
/** A workspace's options (the picker's group under the workspace's name); the global view has one group without one. */
export type ScopeGroup = { workspace?: Workspace; options: readonly ScopeOption[] };
export type Scope = {
  mode: ScopeMode;
  global: boolean;
  status: ScopeStatus;
  workspaces: readonly Workspace[];
  /** The selected workspace; unset in the global view. */
  workspace?: Workspace;
  options: readonly ScopeOption[];
  /** Every workspace's options, in workspace order (the global view: `options` in one group). */
  groups: readonly ScopeGroup[];
  /** The selected Cell·项目 or Cell; unset means all of them (`filter` only). */
  option?: ScopeOption;
  /**
   * The query every request of the view carries: workspace, then profile and project when one is selected. One object
   * per selection and workspace index read: a view that reads with it as a dependency reads again after a refresh.
   */
  params: Readonly<Record<string, string>>;
  /** Identity of the selection, for state that belongs to one selection. */
  key: string;
  /** Picks an option of the selected workspace (`''`: all of them, `filter` only). */
  selectOption: (key: string) => void;
  /** Picks a workspace and one of its options at once (`''`: all of them, or the first one for `pair`/`cell`). */
  select: (path: string, key: string) => void;
  retry: () => void;
};

/** `cells`: the Cells that are the host's built-in AIHub, for the options' names. */
type Index = { workspaces: Workspace[]; cells: Pick<CellRef, 'profile' | 'builtin'>[]; unavailable?: string };

/** `GET /api/workspaces`: the registered workspaces with each Cell's projects (packages/contract/src/wire/client/workspace-wire.ts). */
export async function readIndex(signal: AbortSignal): Promise<Index> {
  const { workspaces, cells, unavailable } = workspaceIndex(await hostJson('/api/workspaces', { signal }));
  // A disabled workspace (停用) is hidden from every picker until it is enabled again.
  return { workspaces: workspaces.filter(row => !row.disabled), cells, ...(unavailable !== undefined ? { unavailable } : {}) };
}

/** The Cell·项目 pairs (or the Cells) of some bindings, each once, in binding order. */
function optionsOf(bindings: readonly Binding[], mode: ScopeMode, cells: Index['cells'] = []): ScopeOption[] {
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
  const cells = current?.index?.cells;
  const groups: ScopeGroup[] = global ? [{ options: optionsOf(workspaces.flatMap(row => row.bindings), mode, cells) }]
    : workspaces.map(row => ({ workspace: row, options: optionsOf(row.bindings, mode, cells) }));
  const options = global ? groups[0].options : groups.find(group => group.workspace === workspace)?.options ?? [];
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
    mode, global, status, workspaces, workspace, options, groups, option, params, key,
    selectOption(key) { setChosen({ workspace: path, key }); },
    select(next, key) {
      setPicked({ basis, path: next });
      clientStore.update({ dataWorkspace: next });
      setChosen({ workspace: next, key });
    },
    retry() {
      setRead(undefined);
      setRetries(value => value + 1);
    },
  };
}

/** The name an option goes by in the closed picker: its project (its Cell for `cell`). */
const shortName = (option: ScopeOption) => option.project ?? option.label;

/**
 * The closed picker's face for an option: its project's name (owner 2026-12-02), the full 「AIHub·项目」 where another
 * Cell of the same workspace maps a project of that name, and the workspace after it where another workspace lists the
 * same name.
 */
function faceOf(option: ScopeOption, group: ScopeGroup, groups: readonly ScopeGroup[]) {
  const name = shortName(option);
  const face = group.options.some(other => other.key !== option.key && shortName(other) === name) ? option.label : name;
  const elsewhere = group.workspace && groups.some(other => other !== group && other.options.some(row => shortName(row) === name));
  return elsewhere ? `${face} · ${group.workspace!.name}` : face;
}

/**
 * A data view's scope as one dropdown (owner 2026-12-02): the workspaces' 「AIHub·项目」 (or Cells) grouped under each
 * workspace's name, with each workspace's 全部项目 first for `filter`; the global view lists its options without groups.
 * Closed it shows the project (faceOf), or 项目 with nothing filtered; the workspace joins it only where there are several.
 * The tooltip and the accessible name carry the workspace and the full 「AIHub·项目」.
 *
 * A popover of radio buttons (ChoiceSelect), not a native select with optgroups: a native select's closed face is its
 * selected option's text, and the face here is shorter than the choice (the project, not 「AIHub·项目」 under its workspace).
 */
export function ScopePicker({ scope, className, workspacesOnly }: { scope: Scope; className?: string; workspacesOnly?: boolean }) {
  const { mode, global, workspaces, workspace, groups, options, option } = scope;
  if (!workspaces.length) return null;
  if (workspacesOnly) {
    const choiceGroups: ChoiceGroup[] = [{ key: '', choices: workspaces.map(row => ({ value: row.path, label: row.name })) }];
    return <div className={`scope-picker${className ? ` ${className}` : ''}`} role="group" aria-label="工作空间">
      <ChoiceSelect className="scope-picker-select" label="工作空间" groups={choiceGroups} summary={workspace?.name ?? '工作空间'}
        spoken={workspace?.name ?? '工作空间'} title={workspace?.name ?? '工作空间'} value={workspace?.path ?? ''}
        onChange={next => scope.select(next, '')} />
    </div>;
  }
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
      // A workspace without one is still there to pick (its page says what to set up).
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
      // Nothing to pick: no option here and no other workspace.
      disabled={!options.length && (global || workspaces.length < 2)}
      onChange={next => {
        const [path, key] = JSON.parse(next) as [string, string];
        if (global || path === workspace?.path) scope.selectOption(key);
        else scope.select(path, key);
      }} />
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
