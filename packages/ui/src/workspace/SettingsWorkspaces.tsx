// 设置 › 工作空间, edited in place: each registered workspace's name, whether it is enabled, its projects per writable
// connection, maintenance, and deregistration; the disabled workspaces (停用) listed apart; and the mappings
// whose directory the workstation has not registered. 「＋ 添加工作空间」 at the list's end opens the sidebar's dialog
// over 设置. A workspace reads as its host path.
import { useEffect, useRef, useState } from 'react';
import { newProjectName, takenProjects } from '@polyforge/contract';
import type { BindingConflict, BuiltinState, CellRef, InitResult, Workspace, WorkspaceBinding, WorkspaceDeregistered, WorkspaceIndex } from '@polyforge/contract';
import type { BindingResult, ProjectCandidates } from '@polyforge/contract';
import { errorText, validProjectName } from '@polyforge/contract';
import { aihubName, builtinBadge, cellName, suggestedProject } from '@polyforge/ui/kit/browser';
import { InitResults, takenText } from './WorkspaceAdd.tsx';
import { Dialog, ErrorDetail, toast, useClosed } from '@polyforge/ui/kit/components';
import { GroupField, InlineAdd, InlineChecks, InlineField, InlineSwitch } from '@polyforge/ui/kit/components';
import { Button, Empty, failureDetail, Icon, PageHead, PageTabs, ReadState, SectionHead, StatusBadge, useDetailLevel,
  usePageTab, useSettingsAction } from '@polyforge/ui/kit/components';
import { HelpTip, PageBody, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import type { PageTab } from '@polyforge/ui/kit/components';
import './aihub-intro.css';
import { connectionLost, usePhone } from '@polyforge/ui/kit/browser';
import { useReadAgain } from '@polyforge/ui/kit/browser';

/** Where this page goes: the AIHub list and a project's page in its own mount. */
type Navigate = (page: 'cells' | 'projects', target?: { cell?: string; project?: string; workspace?: string; section?: string }) => void;
/** What the page reads and writes of the settings view's props (settings' types.ts SettingsViewProps, in step by hand). */
type WorkspacesPageProps = {
  workspaces?: WorkspaceIndex;
  workspacesRead?: { loading: boolean; error?: string };
  workstation?: { connected: boolean };
  onRefreshWorkspaces?: () => void;
  onAddWorkspace?: () => void;
  onChooseWorkspacePath?: (path: string) => void;
  onRenameWorkspace?: (path: string, name: string) => Promise<void>;
  onSetWorkspaceDisabled?: (path: string, disabled: boolean) => Promise<void>;
  onLoadProjects?: (profile: string) => Promise<ProjectCandidates>;
  onBindWorkspace?: (input: WorkspaceBinding) => Promise<BindingResult>;
  onInitWorkspace?: (path: string, profile: string | null) => Promise<InitResult>;
  onDeregisterWorkspace?: (path: string) => Promise<WorkspaceDeregistered>;
};
const writable = (cell: CellRef) => cell.state === 'serving' || cell.state === 'degraded';
/** The Cells a workspace binds projects of: pf's unset placeholder never; the host's built-in AIHub first. */
const bindable = (cells: readonly CellRef[]) => cells.filter(cell => writable(cell) && !cell.placeholder)
  .sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin)));
/** Why the built-in AIHub's projects cannot be chosen now, by its state. */
const builtinDownText: Partial<Record<BuiltinState, string>> = {
  stopped: '内置 AIHub 已停止，启动后可选择它的项目。', disabled: '内置 AIHub 未启用，启动后可选择它的项目。',
  starting: '内置 AIHub 正在启动，就绪后可选择它的项目。', failed: '内置 AIHub 出现故障，可在「连接」页查看原因。',
};
const newProjectProblem = (value: string) => newProjectName.test(value) ? undefined : '只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。';
/** A refusal of the one-click step, in its own sentence, the host's words kept for 「详情」. */
class CreateBindError extends Error {
  readonly detail?: string;

  constructor(message: string, detail?: string) {
    super(message);
    this.detail = detail || undefined;
  }
}
/** A workspace's display name: 1–64 characters, no control character (workspaces.ts validName). */
const nameProblem = (value: string) => !value ? '请填写名称。' : value.length > 64 ? '名称最多 64 个字符。'
  : /\p{Cc}/u.test(value) ? '名称不能包含控制字符。' : undefined;

/**
 * 工作空间: the list (240 px) and the selected workspace. `selected` is a workspace path or 'unregistered'; the first
 * enabled workspace shows until one is picked. 刷新 at the page head reads the whole index again (K20).
 */
export function WorkspacesTab({ props, selected, onSelect, navigate, section, createProject }: {
  props: WorkspacesPageProps; selected?: string; onSelect: (selection: string | undefined) => void;
  /** The section 设置 opened at (openSettings' `section`): a desktop shows the tab holding it. */
  section?: string;
  navigate: Navigate;
  /** Makes a project in a Cell's AIHub (ui/hub's projects client), for 「新建项目并绑定」. */
  createProject?: (profile: string, name: string) => Promise<unknown>;
}) {
  const index = props.workspaces;
  const listed = index?.workspaces ?? [];
  const known = selected === 'unregistered' ? Boolean(index?.unregistered.length) : listed.some(item => item.path === selected);
  const shown = (known ? selected : undefined) ?? listed.find(item => !item.disabled)?.path ?? listed[0]?.path
    ?? (index?.unregistered.length ? 'unregistered' : undefined);
  // On a phone the workspaces are a list; the one picked shows a level deeper under its name (ui.tsx useDetailLevel).
  const level = useDetailLevel(shown === 'unregistered' ? unregisteredTitle : listed.find(item => item.path === shown)?.name);
  const phone = usePhone();
  return <PageBody>
    {!level.detail && <PageHead title="工作空间" actions={props.onRefreshWorkspaces &&
      <Button icon={<Icon name="refresh" />} disabled={props.workspacesRead?.loading} onClick={() => props.onRefreshWorkspaces?.()}>刷新</Button>} />}
    <div className={phone ? 'pf-settings-split' : undefined}>
      {phone && <WorkspaceNav props={props} selected={shown} hidden={level.detail} onSelect={selection => { onSelect(selection); level.open(); }} />}
      <section className="pf-settings-detail" aria-label="工作空间详情" hidden={level.list}>
        {shown === 'unregistered' ? <UnregisteredMappings props={props} />
          : shown && <WorkspaceDetail key={shown} props={props} path={shown} navigate={navigate} section={section}
            createProject={createProject}
            onDeleted={() => { onSelect(undefined); level.close(); }} />}
      </section>
    </div>
  </PageBody>;
}

/** The list: the enabled workspaces, 「＋ 添加工作空间」, then 「已停用」 and the unregistered mappings, each apart. */
export function WorkspaceNav({ props, selected, hidden, onSelect }: {
  props: WorkspacesPageProps; selected?: string; hidden?: boolean; onSelect: (selection: string) => void;
}) {
  const { workspaces, workspacesRead } = props;
  const enabled = workspaces?.workspaces.filter(workspace => !workspace.disabled) ?? [];
  const disabled = workspaces?.workspaces.filter(workspace => workspace.disabled) ?? [];
  const row = (workspace: Workspace) => <button type="button" key={workspace.path} className="pf-settings-list-row"
    aria-pressed={selected === workspace.path} onClick={() => onSelect(workspace.path)}>
    <span className="pf-settings-grow">{workspace.name}<small className="pf-settings-cell-url">{workspace.path}</small></span>
    {!workspace.disabled && <small>{workspace.bindings.length ? `${workspace.bindings.length} 个 AIHub` : '未配置项目'}</small>}
  </button>;
  return <nav className="pf-settings-workspace-nav" aria-label="工作空间列表" hidden={hidden}>
    {enabled.map(row)}
    {workspaces && !workspaces.workspaces.length && <Empty>暂无工作空间</Empty>}
    {workspaces && workspaces.workspaces.length > 0 && !enabled.length && <Empty>工作空间均已停用</Empty>}
    {!workspaces && (props.workstation?.connected === false || !workspacesRead ? <Empty>未连接主机</Empty>
      : <ReadState loading={workspacesRead.loading} error={workspacesRead.error && '无法读取工作空间。'} detail={workspacesRead.error} what="工作空间" />)}
    {props.onAddWorkspace && <button type="button" className="pf-inline-add-button pf-settings-workspace-add" onClick={props.onAddWorkspace}>
      <Icon name="plus" />添加工作空间</button>}
    {disabled.length > 0 && <section className="pf-settings-disabled-workspaces" aria-label="已停用">
      <SectionHead title="已停用" />
      {disabled.map(row)}
    </section>}
    {Boolean(workspaces?.unregistered.length) && <section className="pf-settings-disabled-workspaces" aria-label="未登记">
      <SectionHead title="未登记" />
      <button type="button" className="pf-settings-list-row" aria-pressed={selected === 'unregistered'} onClick={() => onSelect('unregistered')}>
        <span className="pf-settings-grow">{unregisteredTitle}</span><small>{workspaces?.unregistered.length}</small>
      </button>
    </section>}
  </nav>;
}

const unregisteredTitle = '未登记的映射';

/** A desktop's tabs of a workspace: its name and state, its project bindings, its upkeep. */
const workspaceTabs = [
  { id: 'basics', label: '基本信息' }, { id: 'bindings', label: '项目绑定', sections: ['bindings'] },
  { id: 'upkeep', label: '维护', sections: ['maintenance'] },
] as const satisfies readonly PageTab<string>[];

/** One workspace, edited in place; `onDeleted` after it is deregistered. `section`: the one it opens at (a desktop shows its tab). */
export function WorkspaceDetail({ props, path, navigate, onDeleted, section, createProject }: {
  props: WorkspacesPageProps; path: string; navigate: Navigate; onDeleted?: () => void; section?: string;
  createProject?: (profile: string, name: string) => Promise<unknown>;
}) {
  const index = props.workspaces;
  const workspace = index?.workspaces.find(item => item.path === path);
  const [removing, setRemoving] = useState(false);
  const [tab, setTab] = usePageTab<typeof workspaceTabs[number]['id']>(workspaceTabs, section);
  if (!index || !workspace) return <Empty>此工作空间已不在登记中</Empty>;
  const cells = bindable(index.cells);
  const { onRenameWorkspace, onSetWorkspaceDisabled } = props;
  return <>
    <PageHead object title={workspace.name} badge={workspace.disabled ? { label: '已停用', tone: 'amber' } : undefined}
      description={`主机位置：${workspace.path}`} />
    <PageTabs label={`${workspace.name} 设置`} tabs={workspaceTabs} value={tab} onChange={setTab} />
    <div role="tabpanel" hidden={tab !== 'basics'}>
    <SettingsSection title="基本信息" className="pf-settings-workspace-basics">
      <SettingRow label="名称" htmlFor="workspace-name" help="只改显示的名称，目录不变。">
        <span data-settings-target="name">
          <InlineField layout="bare" label="名称" value={workspace.name} maxLength={64} validate={nameProblem}
            onSave={onRenameWorkspace && (name => onRenameWorkspace(workspace.path, name))} />
        </span>
      </SettingRow>
      <SettingRow label="启用" htmlFor="workspace-enabled" help={workspace.disabled ? '已停用：不在侧栏显示，不用于新会话和认领；项目绑定保留。' : '停用后从侧栏和选择器隐藏，目录和映射保留。'}>
        <span data-settings-target="enabled">
          <InlineSwitch layout="bare" label="启用" checked={!workspace.disabled}
            onChange={onSetWorkspaceDisabled && (on => onSetWorkspaceDisabled(workspace.path, !on))} />
        </span>
      </SettingRow>
    </SettingsSection>
    </div>
    <div role="tabpanel" hidden={tab !== 'bindings'}>
    <SettingsSection id="bindings" title="项目绑定" help="勾选即保存；一个项目在同一 AIHub 只能绑一个工作空间。">
      {index.unavailable && <SettingBlock>
        <ErrorDetail className="pf-settings-error" detail={index.unavailable}>无法读取 AIHub 配置，项目暂不可编辑。</ErrorDetail>
      </SettingBlock>}
      {cells.length ? cells.map(cell => <CellBinding key={cell.profile} props={props} index={index} workspace={workspace} cell={cell}
          builtin={cell.builtin} readOnly={Boolean(index.unavailable || cell.unreadable)} createProject={createProject}
          onOpenProject={name => navigate('projects', { cell: cell.profile, project: name })} />) : <SettingBlock>
        <Empty>暂无可用的 AIHub。</Empty>
        <Button size="small" onClick={() => navigate('cells')}>去添加 AIHub ›</Button>
      </SettingBlock>}
    </SettingsSection>
    </div>
    <div role="tabpanel" hidden={tab !== 'upkeep'}>
    <Maintenance props={props} workspace={workspace} />
    {props.onDeregisterWorkspace && <SettingsSection title="注销">
      <SettingRow label="注销工作空间" controlId="workspace-deregister" help="移除登记和项目映射；目录和文件保留，会话变为只读历史。">
        <Button id="workspace-deregister" size="small" onClick={() => setRemoving(true)}>注销工作空间</Button>
      </SettingRow>
    </SettingsSection>}
    </div>
    {removing && props.onDeregisterWorkspace && <DeregisterWorkspace workspace={workspace} deregister={props.onDeregisterWorkspace}
      onClose={() => setRemoving(false)} onRemoved={() => { setRemoving(false); onDeleted?.(); }} />}
  </>;
}

/**
 * Maintenance runs once per AIHub the workspace maps (none: once without
 * one), rebuilding the workspace's notes. The button stays off until every
 * run answered; each failed run offers its own retry.
 */
function Maintenance({ props, workspace }: { props: WorkspacesPageProps; workspace: Workspace }) {
  const { onInitWorkspace } = props;
  const [results, setResults] = useState<InitResult[]>();
  const [running, setRunning] = useState<number>();
  const profiles = workspace.bindings.length ? workspace.bindings.map(binding => binding.profile) : [null];
  const init = async (profile: string | null): Promise<InitResult> => {
    try { return await onInitWorkspace!(workspace.path, profile); }
    catch (failure) { return { ok: false, profile, error: errorText(failure) }; }
  };
  async function run() {
    setResults([]);
    for (const [at, profile] of profiles.entries()) {
      setRunning(at);
      const result = await init(profile);
      setResults(current => [...current ?? [], result]);
    }
    setRunning(undefined);
  }
  return <SettingsSection title="维护" id="maintenance">
    <SettingRow label="重新初始化" controlId="workspace-reinit" help="重建工作空间说明。">
      <Button id="workspace-reinit" size="small" disabled={!onInitWorkspace || running !== undefined} onClick={() => void run()}>
        {running !== undefined ? `正在初始化（${running + 1}/${profiles.length}）…` : '重新初始化'}</Button>
    </SettingRow>
    {results && results.length > 0 && <SettingBlock><InitResults results={results} cells={props.workspaces?.cells}
      onRetry={running === undefined && onInitWorkspace ? async at => {
        const result = await init(results[at].profile);
        setResults(current => current?.map((item, i) => i === at ? result : item));
      } : undefined} /></SettingBlock>}
  </SettingsSection>;
}

const reasonText = {
  unavailable: '无法读取项目列表，请手动填写。',
  stopped: '内置 AIHub 未运行，启动后可选择它的项目。',
};

/** The refusal of a binding as one line; a project mapped elsewhere keeps its conflicts for the one-step offer. */
function refusal(result: Exclude<BindingResult, { kind: 'saved' }>): string {
  if (result.kind === 'invalid') {
    return `以下项目无法通过该 AIHub 读取，未做更改：${result.projects.filter(item => !item.ok).map(item => item.name).join('、') || '未知'}`;
  }
  if (result.code === 'CORE-409') return '配置已变，请刷新后重试。';
  return result.error || '保存被拒绝。';
}

/**
 * One Cell's projects for the workspace, saved on each tick (or, without a project list, on Enter in the typed names).
 * A project this Cell maps to another workspace says so; ticking it is refused with that workspace's name, and
 * 「从 A 解绑后绑到这里」 then gives it up there first and binds it here (two pf writes, so nothing is ever held twice).
 */
function CellBinding({ props, index, workspace, cell, builtin, readOnly, createProject, onOpenProject }: {
  props: WorkspacesPageProps; index: WorkspaceIndex; workspace: Workspace; cell: CellRef;
  /** The built-in AIHub's state when this Cell is it. */
  builtin?: BuiltinState;
  readOnly: boolean;
  /** Makes a project in this Cell's AIHub, for 「新建项目并绑定」. */
  createProject?: (profile: string, name: string) => Promise<unknown>;
  /** Opens the project's page in 设置 › AIHub. */
  onOpenProject?: (name: string) => void;
}) {
  // The built-in AIHub not running: its projects cannot be read or chosen; the bound ones show greyed with the reason.
  const down = builtin ? builtinDownText[builtin] : undefined;
  const bound = workspace.bindings.find(binding => binding.profile === cell.profile)?.projects ?? [];
  const { onLoadProjects, onBindWorkspace } = props;
  const [candidates, setCandidates] = useState<ProjectCandidates | { error: string }>();
  const [init, setInit] = useState<InitResult>();
  const [conflict, setConflict] = useState<{ projects: readonly string[]; conflicts: BindingConflict[] }>();
  const [typedKey, setTypedKey] = useState(0);
  const releasing = useSettingsAction();
  const creating = useSettingsAction();
  const [created, setCreated] = useState<string>();
  // The binding version comes from the index or the latest successful write.
  const hash = useRef(cell.configHash);
  const seen = useRef(cell.configHash);
  if (seen.current !== cell.configHash) { seen.current = cell.configHash; hash.current = cell.configHash; }

  // No answer is the connection bar's to say: the list stays under way and is read again once the connection is back.
  const candidatesLost = useReadAgain(() => void reloadCandidates());
  useEffect(() => {
    if (!onLoadProjects || down) return;
    let current = true;
    setCandidates(undefined);
    onLoadProjects(cell.profile).then(value => { if (current) setCandidates(value); },
      failure => {
        if (!current) return;
        if (connectionLost(failure)) candidatesLost();
        else setCandidates({ error: errorText(failure) });
      });
    return () => { current = false; };
  }, [cell.profile, Boolean(down)]); // eslint-disable-line react-hooks/exhaustive-deps -- read once per shown workspace, again once it runs

  // A refused one-click bind is retried by ticking the new project: once the bound projects change, its line goes.
  const boundKey = bound.join(',');
  useEffect(() => { creating.clearError(); }, [boundKey]); // eslint-disable-line react-hooks/exhaustive-deps -- on a change of the bound projects only

  /** The project list read again in place (after a project was made here). */
  async function reloadCandidates() {
    if (!onLoadProjects) return;
    try { setCandidates(await onLoadProjects(cell.profile)); }
    catch (failure) {
      if (connectionLost(failure)) candidatesLost();
      else setCandidates({ error: errorText(failure) });
    }
  }

  /**
   * 「新建项目并绑定」 (§7.4, D4): the host makes the project in this Cell's AIHub (I become its maintainer), then binds
   * it here beside the bound ones; the list and the workspace are read again. Each half that fails says which.
   */
  async function createAndBind(name: string) {
    setCreated(undefined);
    creating.clearError();
    if (!createProject) return;
    try { await createProject(cell.profile, name); }
    catch (failure) { throw new CreateBindError(`未能新建项目 ${name}：${errorText(failure)}`, failureDetail(failure)); }
    try { await save([...bound.filter(item => item !== name), name]); }
    catch (failure) {
      await reloadCandidates();
      setTypedKey(key => key + 1);
      throw new CreateBindError(`项目 ${name} 已建，绑定失败：${errorText(failure).replace(/[。.]\s*$/, '')}。勾选它即可重试。`,
        failureDetail(failure));
    }
    await reloadCandidates();
    setTypedKey(key => key + 1);
    setCreated(`已新建项目 ${name} 并绑定到 ${workspace.name}。`);
  }

  async function save(projects: readonly string[], release?: string[]) {
    if (!onBindWorkspace) return;
    // A move (`release`) keeps its offer until it is saved: one that fails says why there and can be retried.
    if (!release) setConflict(undefined);
    const result = await onBindWorkspace({ path: workspace.path, profile: cell.profile, projects: [...projects], expectHash: hash.current,
      ...(release ? { release } : {}) });
    if (result.kind === 'saved') {
      setConflict(undefined);
      hash.current = result.configHash;
      setInit(result.init?.ok === false ? result.init : undefined);
      return;
    }
    if (result.kind === 'conflict' && result.conflicts?.length) setConflict({ projects, conflicts: result.conflicts });
    throw new Error(refusal(result));
  }

  const listed = candidates && 'candidates' in candidates ? candidates.candidates : undefined;
  const taken = takenProjects(index, cell.profile, workspace.path);
  const places = conflict ? [...new Set(conflict.conflicts.map(item => item.name ?? item.path))].join('、') : '';
  const releaseAll = conflict && (() => {
    const { projects, conflicts } = conflict;
    void releasing.run(async () => {
      await save(projects, [...new Set(conflicts.map(item => item.path))]);
      setTypedKey(key => key + 1);
    });
  });
  const name = cellName(cell);
  const badge = builtin ? builtinBadge(builtin) : cell.state === 'degraded' ? { text: '降级', tone: 'amber' as const } : undefined;
  return <section className="pf-set-block pf-settings-binding" aria-label={name} data-builtin-down={down ? true : undefined}>
    <h4 className="pf-settings-binding-head">{name}{badge && <StatusBadge label={badge.text} tone={badge.tone} />}</h4>
    {cell.unreadable && <p className="pf-settings-error" role="note">无法读取此 AIHub 的配置，暂不能保存项目。</p>}
    {down ? <>
      <p className="pf-settings-note" role="note">{down}</p>
      {bound.length > 0 && <ProjectChecks names={bound} descriptions={new Map()} listed={new Set(bound)} taken={taken} bound={bound} onOpenProject={onOpenProject} />}
    </> : !candidates ? <p className="pf-settings-muted" role="status">正在读取项目列表…</p>
      : listed ? <ProjectChecks key={typedKey} names={[...listed.map(item => item.name), ...bound.filter(name => !listed.some(item => item.name === name))]}
        descriptions={new Map(listed.flatMap(item => item.description ? [[item.name, item.description]] : []))} listed={new Set(listed.map(item => item.name))}
        taken={taken} bound={bound} onSave={readOnly || !onBindWorkspace ? undefined : projects => save(projects)} onOpenProject={onOpenProject} />
      : <>
        {'error' in candidates ? <ErrorDetail className="pf-settings-muted" role="status" detail={candidates.error}>无法读取项目列表，请手动填写。</ErrorDetail>
          : <p className="pf-settings-muted">{'reason' in candidates ? reasonText[candidates.reason] : ''}</p>}
        <SettingRow label="项目名（逗号或空格分隔）" htmlFor={`workspace-projects-${cell.profile}`} help="清空并按 Enter 会解除此 AIHub 的映射。">
          <InlineField key={typedKey} layout="bare" label="项目名（逗号或空格分隔）" value={bound.join(', ')} mono placeholder="例如 polyforge, sandbox"
            validate={typedProblem}
            onSave={readOnly || !onBindWorkspace ? undefined : text => save([...new Set(typedNames(text))])} />
        </SettingRow>
      </>}
    {builtin && !down && candidates && !readOnly && onBindWorkspace && createProject && <CreateAndBind workspace={workspace}
      taken={new Set([...listed?.map(item => item.name) ?? [], ...bound, ...taken.keys()])} action={creating} done={created}
      onCreate={async name => { await creating.run(() => createAndBind(name)); }} />}
    {conflict && <div className="pf-settings-conflict" role="group" aria-label="绑定冲突">
      <Button size="small" disabled={releasing.pending} onClick={releaseAll}>{releasing.pending ? '正在解绑并绑定…' : `从 ${places} 解绑后绑到这里`}</Button>
      <HelpTip>{`先在 ${places} 解除，再绑到这里；中途失败可直接重试。`}</HelpTip>
      {releasing.error && <ErrorDetail className="pf-settings-error" detail={releasing.detail}>{releasing.error}</ErrorDetail>}
    </div>}
    {init && <InitBlock path={workspace.path} props={props} result={init} onRetried={result => setInit(result.ok ? undefined : result)} />}
  </section>;
}

/**
 * 「新建项目〈目录名〉并绑定」 under the built-in AIHub's projects: one click with the folder's name when it makes a free
 * project name, else (or for another name) the name asked in place. `taken`: the names it must not offer.
 */
function CreateAndBind({ workspace, taken, action, done, onCreate }: {
  workspace: Workspace; taken: ReadonlySet<string>; action: ReturnType<typeof useSettingsAction>; done?: string;
  onCreate: (name: string) => Promise<void>;
}) {
  const folder = workspace.path.split('/').filter(Boolean).pop() ?? workspace.name;
  const suggested = suggestedProject(folder);
  const offer = suggested && !taken.has(suggested) ? suggested : undefined;
  return <div className="pf-settings-create-bind">
    {offer && <Button size="small" icon={<Icon name="plus" />} disabled={action.pending} onClick={() => void onCreate(offer)}>
      {action.pending ? '正在新建并绑定…' : `新建项目 ${offer} 并绑定`}</Button>}
    <InlineAdd label={offer ? '换个名称新建' : '新建项目并绑定'} groupLabel={`在内置 AIHub 新建项目并绑定到 ${workspace.name}`}
      disabled={action.pending} values={{ name: offer ? '' : suggested ?? '' }} hint="Enter 新建并绑定 · Esc 取消"
      validate={draft => taken.has(draft.name) ? `项目 ${draft.name} 已存在，请换一个名称。` : undefined}
      onSave={async ({ name }) => {
        await onCreate(name);
        // The refusal shows below the form's button; the form closes either way (the name is kept in the sentence).
      }}>
      <GroupField name="name" label="项目名" mono maxLength={40} placeholder="例如 my-project" validate={newProjectProblem}
        description={<HelpTip>在内置 AIHub 新建这个项目（你是维护者）并绑定到这里。</HelpTip>} />
    </InlineAdd>
    {action.error ? <ErrorDetail className="pf-settings-error" role="alert" detail={action.detail}>{action.error}</ErrorDetail>
      : done && <p className="pf-settings-muted" role="status">{done}</p>}
  </div>;
}

const typedNames = (text: string) => text.split(/[\s,，]+/).filter(Boolean);
const typedProblem = (text: string) => {
  const malformed = typedNames(text).filter(name => !validProjectName(name));
  return malformed.length ? `项目名格式无效：${malformed.join('、')}` : undefined;
};

/** The Cell's projects as checkboxes, each tick saved at once (InlineChecks). */
function ProjectChecks({ names, descriptions, listed, taken, bound, onSave, onOpenProject }: {
  names: readonly string[]; descriptions: ReadonlyMap<string, string>; listed: ReadonlySet<string>;
  taken: ReadonlyMap<string, { path: string; name: string | null }>; bound: readonly string[]; onSave?: (projects: readonly string[]) => Promise<void>;
  onOpenProject?: (name: string) => void;
}) {
  return <InlineChecks label="项目" className="pf-settings-projects" values={bound} onChange={onSave} empty={<Empty>暂无可见项目</Empty>}
    options={names.map(name => {
      const place = taken.get(name);
      return { value: name, label: <span data-taken={place ? true : undefined}>{name}{descriptions.get(name) && <small>{descriptions.get(name)}</small>}
        {place && <small className="pf-settings-taken" title={place.path}>{takenText(place)}</small>}
        {!listed.has(name) && <small>不在可见项目列表中</small>}</span>,
        ...(onOpenProject ? { action: <button type="button" className="pf-settings-jump" aria-label={`${name} 的项目设置 ›`} onClick={() => onOpenProject(name)}>项目设置 ›</button> } : {}) };
    })} />;
}

function DeregisterWorkspace({ workspace, deregister, onClose, onRemoved }: {
  workspace: Workspace; deregister: NonNullable<WorkspacesPageProps['onDeregisterWorkspace']>; onClose: () => void; onRemoved: () => void;
}) {
  const action = useSettingsAction();
  const closed = useClosed();
  return <Dialog title="注销工作空间" size="small" onClose={onClose} onSubmit={() => void action.run(async () => {
    try { await deregister(workspace.path); }
    catch (failure) {
      if (!closed.current) throw failure;
      toast(`注销工作空间 ${workspace.name}：${errorText(failure)}`, { tone: 'error' });
      return;
    }
    toast(`已注销工作空间 ${workspace.name}，文件保留。`);
    if (!closed.current) onRemoved();
  })} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={action.pending}>{action.pending ? '正在注销…' : '注销'}</Button>
  </>}>
    <p>注销工作空间 <strong>{workspace.name}</strong>（<code>{workspace.path}</code>）？</p>
    <p>移除登记和项目映射；目录和文件都保留，会话变为只读历史。</p>
    {action.error && <p className="pf-settings-error" role="alert" style={{ whiteSpace: 'pre-line' }}>{action.error}</p>}
  </Dialog>;
}

function InitBlock({ props, path, result, onRetried }: {
  props: WorkspacesPageProps; path: string; result: InitResult; onRetried: (result: InitResult) => void;
}) {
  const { onInitWorkspace } = props;
  return <InitResults results={[result]} cells={props.workspaces?.cells} onRetry={onInitWorkspace ? async () => {
    try { onRetried(await onInitWorkspace(path, result.profile)); }
    catch (failure) { onRetried({ ok: false, profile: result.profile, error: errorText(failure) }); }
  } : undefined} />;
}

/** pf maps these directories, but the workstation has not registered them; 「登记此目录」 opens 添加工作空间 at one. */
export function UnregisteredMappings({ props }: { props: WorkspacesPageProps }) {
  const pending = new Map<string, Mapping[]>();
  for (const { path, ...binding } of props.workspaces?.unregistered ?? []) pending.set(path, [...pending.get(path) ?? [], binding]);
  return <>
    <PageHead object title={unregisteredTitle} />
    {pending.size ? [...pending].map(([path, bindings]) => <SettingsSection key={path} title={path} className="pf-settings-unregistered">
      <SettingRow label="映射"><span className="pf-set-value">
        {bindings.map(binding => `${aihubName(props.workspaces?.cells, binding.profile)}·${binding.projects.join(', ') || '无项目'}`).join('；')}
      </span></SettingRow>
      {props.onChooseWorkspacePath && <SettingRow label="登记此目录">
        <Button size="small" onClick={() => props.onChooseWorkspacePath?.(path)}>登记此目录</Button>
      </SettingRow>}
    </SettingsSection>) : <Empty>暂无未登记的映射</Empty>}
  </>;
}

type Mapping = { profile: string; projects: string[] };
