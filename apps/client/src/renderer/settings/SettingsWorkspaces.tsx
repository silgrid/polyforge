// 设置 › 工作空间, edited in place: each registered workspace's name, whether it is enabled, its projects per writable
// Cell (pf's [workspace."<path>"] section, written by the workstation through pf config set; a tick saves), running pf
// init there again (维护), and deleting it for good (危险操作); the disabled workspaces (停用) listed apart; and the pf
// mappings whose directory the workstation has not registered. 「＋ 添加工作空间」 at the list's end opens the sidebar's
// dialog over 设置. A workspace reads as its host location.
import { useEffect, useRef, useState } from 'react';
import { newProjectName, takenProjects } from '@polyforge/shared';
import type {
  BindingConflict, BuiltinState, CellRef, HostAihub, InitResult, Workspace, WorkspaceDeletePlan, WorkspaceIndex,
} from '@polyforge/shared';
import type { BindingResult, ProjectCandidates } from '../../shared/contract.ts';
import { errorText } from '../../shared/contract.ts';
import { validProjectName } from '../../shared/workspace-wire.ts';
import { aihubName, mappedProjects } from '../aihub-label.ts';
import { hostLocation, InitResults, RevealInFinder, takenText, topFolder } from '../WorkspaceAdd.tsx';
import { Dialog, ErrorDetail, Field, toast, useClosed } from '../ui/index.ts';
import { GroupField, InlineAdd, InlineChecks, InlineField, InlineSwitch } from './inline.tsx';
import { writeProject } from './projects-client.ts';
import { suggestedProject } from './aihub-first-use.ts';
import { builtinBadge } from './SettingsAihub.tsx';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from './types.ts';
import { Button, DangerZone, Empty, failureDetail, Help, Icon, PageHead, PageTabs, ReadState, Row, Section, SectionHead, StatusBadge, useDetailLevel,
  usePageTab, useSettingsAction } from './ui.tsx';
import type { PageTab } from './ui.tsx';
import './aihub-intro.css';
import { connectionLost } from '../host-login.ts';
import { useReadAgain } from '../after-outage.ts';

type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;
const writable = (cell: CellRef) => cell.state === 'serving' || cell.state === 'degraded';
/** The Cells a workspace binds projects of: pf's unset placeholder never; the host's built-in AIHub first. */
const bindable = (cells: readonly CellRef[]) => cells.filter(cell => writable(cell) && !cell.placeholder)
  .sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin)));
/** Why the built-in AIHub's projects cannot be chosen now, by its state. */
const builtinDownText: Partial<Record<BuiltinState, string>> = {
  stopped: '内置 AIHub 已停止，启动后可选择它的项目。', disabled: '内置 AIHub 未启用，启动后可选择它的项目。',
  starting: '内置 AIHub 正在启动，就绪后可选择它的项目。', failed: '内置 AIHub 出现故障，可在「连接」页查看原因。',
};
/** The built-in AIHub's state now: the page's live read (aihub-client.ts) over the index's, which is cached. */
function builtinState(cell: CellRef, aihub: HostAihub | undefined): BuiltinState | undefined {
  if (!cell.builtin) return;
  if (!aihub?.supported) return cell.builtin;
  return aihub.pending === 'start' ? 'starting' : aihub.pending === 'stop' ? 'stopped' : aihub.state;
}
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
export function WorkspacesTab({ props, selected, onSelect, aihub, navigate, section }: {
  props: SettingsViewProps; selected?: string; onSelect: (selection: string | undefined) => void;
  /** The section 设置 opened at (openSettings' `section`): a desktop shows the tab holding it. */
  section?: string;
  /** The host's built-in AIHub, live (aihub-client.ts): its binding greys while it is not running. */
  aihub?: HostAihub;
  navigate: Navigate;
}) {
  const index = props.workspaces;
  const listed = index?.workspaces ?? [];
  const known = selected === 'unregistered' ? Boolean(index?.unregistered.length) : listed.some(item => item.path === selected);
  const shown = (known ? selected : undefined) ?? listed.find(item => !item.disabled)?.path ?? listed[0]?.path
    ?? (index?.unregistered.length ? 'unregistered' : undefined);
  // On a phone the workspaces are a list; the one picked shows a level deeper under its name (ui.tsx useDetailLevel).
  const level = useDetailLevel(shown === 'unregistered' ? unregisteredTitle : listed.find(item => item.path === shown)?.name);
  return <>
    {!level.detail && <PageHead title="工作空间" description="此主机的工作空间，及其映射的 AIHub · 项目。" actions={props.onRefreshWorkspaces &&
      <Button icon={<Icon name="refresh" />} disabled={props.workspacesRead?.loading} onClick={() => props.onRefreshWorkspaces?.()}>刷新</Button>} />}
    <div className="pf-settings-split">
      <WorkspaceNav props={props} selected={shown} hidden={level.detail} onSelect={selection => { onSelect(selection); level.open(); }} />
      <section className="pf-settings-detail" aria-label="工作空间详情" hidden={level.list}>
        {shown === 'unregistered' ? <UnregisteredMappings props={props} />
          : shown && <WorkspaceDetail key={shown} props={props} path={shown} aihub={aihub} navigate={navigate} section={section}
            onDeleted={() => { onSelect(undefined); level.close(); }} />}
      </section>
    </div>
  </>;
}

/** The list: the enabled workspaces, 「＋ 添加工作空间」, then 「已停用」 and the unregistered mappings, each apart. */
export function WorkspaceNav({ props, selected, hidden, onSelect }: {
  props: SettingsViewProps; selected?: string; hidden?: boolean; onSelect: (selection: string) => void;
}) {
  const { workspaces, workspacesRead } = props;
  const enabled = workspaces?.workspaces.filter(workspace => !workspace.disabled) ?? [];
  const disabled = workspaces?.workspaces.filter(workspace => workspace.disabled) ?? [];
  const row = (workspace: Workspace) => <button type="button" key={workspace.path} className="pf-settings-list-row"
    aria-pressed={selected === workspace.path} onClick={() => onSelect(workspace.path)}>
    <span className="pf-settings-grow">{workspace.name}<small className="pf-settings-cell-url">{hostLocation(workspaces!, workspace.path)}</small></span>
    {!workspace.disabled && <small>{workspace.bindings.length ? `${workspace.bindings.length} 个 AIHub` : '未配置项目'}</small>}
  </button>;
  return <nav className="pf-settings-workspace-nav" aria-label="工作空间列表" hidden={hidden}>
    {enabled.map(row)}
    {workspaces && !workspaces.workspaces.length && <Empty>暂无工作空间</Empty>}
    {workspaces && workspaces.workspaces.length > 0 && !enabled.length && <Empty>工作空间均已停用</Empty>}
    {!workspaces && (props.workstation?.connected === false || !workspacesRead ? <Empty>未连接主机</Empty>
      : <ReadState loading={workspacesRead.loading} error={workspacesRead.error && '无法读取工作空间。'} detail={workspacesRead.error} what="工作空间" />)}
    {props.workspaceModeError && <p className="pf-settings-error" role="alert">无法确认工作空间操作方式：{props.workspaceModeError}</p>}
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

/** A desktop's tabs of a workspace (owner 12-05): its name and state, its project bindings, its upkeep. */
const workspaceTabs = [
  { id: 'basics', label: '基本信息' }, { id: 'bindings', label: '项目绑定', sections: ['bindings'] },
  { id: 'upkeep', label: '维护', sections: ['maintenance'] },
] as const satisfies readonly PageTab<string>[];

/** One workspace, edited in place; `onDeleted` after a delete. `section`: the one it opens at (a desktop shows its tab). */
export function WorkspaceDetail({ props, path, aihub, navigate, onDeleted, section }: {
  props: SettingsViewProps; path: string; aihub?: HostAihub; navigate: Navigate; onDeleted?: () => void; section?: string;
}) {
  const index = props.workspaces;
  const workspace = index?.workspaces.find(item => item.path === path);
  const [removal, setRemoval] = useState<'kiri' | 'native'>();
  const [tab, setTab] = usePageTab<typeof workspaceTabs[number]['id']>(workspaceTabs, section);
  if (!index || !workspace) return <Empty>此工作空间已不在登记中</Empty>;
  const cells = bindable(index.cells);
  const folder = props.workspaceMode === 'kiri' && topFolder(index.root, workspace.path);
  const { onRenameWorkspace, onSetWorkspaceDisabled } = props;
  const mapped = mappedProjects(index.cells, workspace.bindings);
  return <>
    <PageHead object title={workspace.name} badge={workspace.disabled ? { label: '已停用', tone: 'amber' } : undefined}
      description={`主机位置：${hostLocation(index, workspace.path)}`} actions={folder && <RevealInFinder name={folder} />} />
    <PageTabs label={`${workspace.name} 设置`} tabs={workspaceTabs} value={tab} onChange={setTab} />
    <div role="tabpanel" hidden={tab !== 'basics'}>
    <Section title="基本信息" scope="host" className="pf-settings-workspace-basics">
      <div data-settings-target="name">
        <InlineField label="名称" value={workspace.name} maxLength={64} validate={nameProblem} description="只改显示的名称，目录不变。"
          onSave={onRenameWorkspace && (name => onRenameWorkspace(workspace.path, name))} />
      </div>
      <div data-settings-target="enabled">
        <InlineSwitch label="启用" checked={!workspace.disabled}
          description={workspace.disabled ? '已停用：侧栏和选择器里不显示。' : '停用后从侧栏和选择器隐藏，目录和映射保留。'}
          onChange={onSetWorkspaceDisabled && (on => onSetWorkspaceDisabled(workspace.path, !on))} />
      </div>
      {workspace.disabled && <p className="pf-settings-note" role="note">
        {`停用不会停止自动认领${mapped.length ? `（${mapped.join('、')}）` : ''}；要停止，请解除「项目绑定」里的项目绑定。`}</p>}
    </Section>
    </div>
    <div role="tabpanel" hidden={tab !== 'bindings'}>
    <Section id="bindings" title="项目绑定" scope="host">
      {index.unavailable && <ErrorDetail className="pf-settings-error" detail={index.unavailable}>无法读取 AIHub 配置，项目暂不可编辑。</ErrorDetail>}
      {cells.length ? <>
        <Help>勾选即保存；一个项目在同一 AIHub 只能绑一个工作空间。</Help>
        {cells.map(cell => <CellBinding key={cell.profile} props={props} index={index} workspace={workspace} cell={cell}
          builtin={builtinState(cell, aihub)} aihub={aihub} readOnly={Boolean(index.unavailable || cell.unreadable)} />)}
      </> : <>
        <Empty>暂无可用的 AIHub。</Empty>
        <Button size="small" onClick={() => navigate('cells')}>去添加 AIHub ›</Button>
      </>}
    </Section>
    </div>
    <div role="tabpanel" hidden={tab !== 'upkeep'}>
    <Maintenance props={props} workspace={workspace} />
    {props.onDeregisterWorkspace && <Section title="注销">
      <Row label="注销工作空间" help="仅移除登记，保留目录、文件、capsule 和 pf 映射；会话留作只读历史。">
        <Button size="small" onClick={() => setRemoval('native')}>注销工作空间</Button>
      </Row>
    </Section>}
    {props.workspaceMode === 'kiri' && <DangerZone>
      <Row label="删除工作空间" help="解除全部映射并删除目录，无法恢复；会话留作只读历史。">
        <Button size="small" disabled={!props.onDeleteWorkspace || !props.onWorkspaceDeletePlan} onClick={() => setRemoval('kiri')}>删除工作空间</Button>
      </Row>
    </DangerZone>}
    </div>
    {removal === 'kiri' && props.workspaceMode === 'kiri' && <DeleteWorkspace props={props} index={index} workspace={workspace}
      onClose={() => setRemoval(undefined)} onDeleted={() => { setRemoval(undefined); onDeleted?.(); }} />}
    {removal === 'native' && props.onDeregisterWorkspace && <DeregisterWorkspace workspace={workspace} deregister={props.onDeregisterWorkspace}
      onClose={() => setRemoval(undefined)} onRemoved={() => { setRemoval(undefined); onDeleted?.(); }} />}
  </>;
}

/**
 * 维护 (Q6: once the sidebar's 「重新初始化」): pf init runs again once per AIHub the workspace maps (none: once without
 * one), rebuilding the workspace's notes and adding a mapped project's memory policy. The button stays off until every
 * run answered; each failed run offers its own retry.
 */
function Maintenance({ props, workspace }: { props: SettingsViewProps; workspace: Workspace }) {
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
  return <Section title="维护" id="maintenance">
    <Row label="重新初始化" help="重建工作空间说明，并为已配置的项目补写记忆策略。">
      <Button size="small" disabled={!onInitWorkspace || running !== undefined} onClick={() => void run()}>
        {running !== undefined ? `正在初始化（${running + 1}/${profiles.length}）…` : '重新初始化'}</Button>
    </Row>
    {results && results.length > 0 && <InitResults results={results} cells={props.workspaces?.cells}
      onRetry={running === undefined && onInitWorkspace ? async at => {
        const result = await init(results[at].profile);
        setResults(current => current?.map((item, i) => i === at ? result : item));
      } : undefined} />}
  </Section>;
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
function CellBinding({ props, index, workspace, cell, builtin, aihub, readOnly }: {
  props: SettingsViewProps; index: WorkspaceIndex; workspace: Workspace; cell: CellRef;
  /** The built-in AIHub's state when this Cell is it. */
  builtin?: BuiltinState;
  /** The built-in AIHub, live: its badge says a start or stop under way, as the AIHub tab's. */
  aihub?: HostAihub;
  readOnly: boolean;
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
  // The Cell file's hash for the next write: the index's, or the one the last save left (the index reloads after it).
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
    try { await writeProject({ action: 'create', profile: cell.profile, name }); }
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
  const name = builtin ? '内置 AIHub' : `AIHub ${cell.profile}`;
  const badge = builtin ? builtinBadge(aihub?.supported ? aihub : { state: builtin }) : cell.state === 'degraded' ? { text: '降级', tone: 'amber' as const } : undefined;
  return <section className="pf-settings-card pf-settings-binding" aria-label={name} data-builtin-down={down ? true : undefined}>
    <h4 className="pf-settings-binding-head">{name}{badge && <StatusBadge label={badge.text} tone={badge.tone} />}</h4>
    {cell.unreadable && <p className="pf-settings-error" role="note">无法读取此 AIHub 的配置，暂不能保存项目。</p>}
    {down ? <>
      <p className="pf-settings-note" role="note">{down}</p>
      {bound.length > 0 && <ProjectChecks names={bound} descriptions={new Map()} listed={new Set(bound)} taken={taken} bound={bound} />}
    </> : !candidates ? <p className="pf-settings-muted" role="status">正在读取项目列表…</p>
      : listed ? <ProjectChecks key={typedKey} names={[...listed.map(item => item.name), ...bound.filter(name => !listed.some(item => item.name === name))]}
        descriptions={new Map(listed.flatMap(item => item.description ? [[item.name, item.description]] : []))} listed={new Set(listed.map(item => item.name))}
        taken={taken} bound={bound} onSave={readOnly || !onBindWorkspace ? undefined : projects => save(projects)} />
      : <>
        {'error' in candidates ? <ErrorDetail className="pf-settings-muted" role="status" detail={candidates.error}>无法读取项目列表，请手动填写。</ErrorDetail>
          : <p className="pf-settings-muted">{'reason' in candidates ? reasonText[candidates.reason] : ''}</p>}
        <InlineField key={typedKey} label="项目名（逗号或空格分隔）" value={bound.join(', ')} mono placeholder="例如 polyforge, sandbox"
          description="清空并按 Enter 会解除此 AIHub 的映射。" validate={typedProblem}
          onSave={readOnly || !onBindWorkspace ? undefined : text => save([...new Set(typedNames(text))])} />
      </>}
    {builtin && !down && candidates && !readOnly && onBindWorkspace && <CreateAndBind workspace={workspace}
      taken={new Set([...listed?.map(item => item.name) ?? [], ...bound, ...taken.keys()])} action={creating} done={created}
      onCreate={async name => { await creating.run(() => createAndBind(name)); }} />}
    {conflict && <div className="pf-settings-conflict" role="group" aria-label="绑定冲突">
      <Button size="small" disabled={releasing.pending} onClick={releaseAll}>{releasing.pending ? '正在解绑并绑定…' : `从 ${places} 解绑后绑到这里`}</Button>
      <Help>先在 {places} 解除，再绑到这里；中途失败可直接重试。</Help>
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
      <GroupField name="name" label="项目名" mono maxLength={40} placeholder="例如 my-project" validate={newProjectProblem} />
      <Help>在内置 AIHub 新建这个项目（你是维护者）并绑定到这里。</Help>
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
function ProjectChecks({ names, descriptions, listed, taken, bound, onSave }: {
  names: readonly string[]; descriptions: ReadonlyMap<string, string>; listed: ReadonlySet<string>;
  taken: ReadonlyMap<string, { path: string; name: string | null }>; bound: readonly string[]; onSave?: (projects: readonly string[]) => Promise<void>;
}) {
  return <InlineChecks label="项目" className="pf-settings-projects" values={bound} onChange={onSave} empty={<Empty>暂无可见项目</Empty>}
    options={names.map(name => {
      const place = taken.get(name);
      return { value: name, label: <span data-taken={place ? true : undefined}>{name}{descriptions.get(name) && <small>{descriptions.get(name)}</small>}
        {place && <small className="pf-settings-taken" title={place.path}>{takenText(place)}</small>}
        {!listed.has(name) && <small>不在可见项目列表中</small>}</span> };
    })} />;
}

/**
 * Deleting a workspace for good, behind its typed name: the plan (what goes, what stays, why it cannot now) is read
 * when it opens and again on 「重新检查」; the workstation checks it all once more before any write. ×, Esc and 取消 close
 * it at any time (owner 12-03): a delete under way goes on, and a toast says how it ended.
 */
function DeleteWorkspace({ props, index, workspace, onClose, onDeleted }: {
  props: SettingsViewProps; index: WorkspaceIndex; workspace: Workspace; onClose: () => void; onDeleted: () => void;
}) {
  const { onWorkspaceDeletePlan, onDeleteWorkspace } = props;
  const [plan, setPlan] = useState<WorkspaceDeletePlan | { error: string }>();
  const [typed, setTyped] = useState('');
  const action = useSettingsAction();
  const closed = useClosed();
  // The plan read under way: a read, so 重新检查 and closing the dialog abort it (owner 12-03).
  const read = useRef<AbortController>(undefined);
  // No answer is the connection bar's to say: the check stays under way and runs again once the connection is back.
  const planLost = useReadAgain(() => check());
  function check() {
    if (!onWorkspaceDeletePlan) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setPlan(undefined);
    onWorkspaceDeletePlan(workspace.path, controller.signal).then(value => { if (!controller.signal.aborted) setPlan(value); },
      failure => {
        if (controller.signal.aborted) return;
        if (connectionLost(failure)) planLost();
        else setPlan({ error: errorText(failure) });
      });
  }
  useEffect(() => {
    check();
    return () => read.current?.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per opened dialog
  const ready = plan && 'blockers' in plan && !plan.blockers.length;
  const canDelete = Boolean(ready && typed === workspace.name && !action.pending && onDeleteWorkspace);
  const unbinding = plan && 'bindings' in plan ? mappedProjects(index.cells, plan.bindings) : [];
  return <Dialog title="删除工作空间" size="small" onClose={onClose} onSubmit={() => {
    if (!canDelete || !plan || !('expect' in plan)) return;
    void action.run(async () => {
      try {
        await onDeleteWorkspace!({ path: workspace.path, confirmName: typed, expect: plan.expect });
      } catch (failure) {
        if (!closed.current) throw failure;
        toast(`删除工作空间 ${workspace.name} 出错：${errorText(failure)}`, { tone: 'error' });
        return;
      }
      // Closed meanwhile: a toast only; the page stays on what the owner picked since.
      if (closed.current) toast(`已删除工作空间 ${workspace.name}`);
      else onDeleted();
    });
  }} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="danger" type="submit" disabled={!canDelete}>{action.pending ? '正在删除…' : '永久删除'}</Button>
  </>}>
    <p>永久删除工作空间 <strong>{workspace.name}</strong>？无法恢复。要留文件，请先在侧栏「⋯ → 导出」。</p>
    {!plan ? <p className="pf-settings-muted" role="status">正在检查能否删除…</p>
      : 'error' in plan ? <ErrorDetail className="pf-settings-error" detail={plan.error}>无法检查能否删除。</ErrorDetail>
      : <>
        <ul className="pf-settings-delete-plan" aria-label="删除内容">
          <li>解除映射：{unbinding.length ? unbinding.join('、') : '无'}</li>
          <li>删除目录 <code>{hostLocation(index, workspace.path)}</code>{plan.capsules ? `（含 ${plan.capsules} 个已精简的 capsule）` : ''}</li>
          <li>{plan.sessions ? `${plan.sessions} 个会话保留为只读历史，在侧栏「已删除的工作空间」里查看或单独删除` : '此工作空间下没有会话'}</li>
        </ul>
        {plan.blockers.length > 0 && <div className="pf-settings-error" role="alert">
          <p>暂不能删除：</p>
          <ul className="workspace-reasons">{plan.blockers.map(line => <li key={line}>{line}</li>)}</ul>
        </div>}
      </>}
    {/* 重新检查 beside why it cannot go now (B38): the plan read again. */}
    {plan && ('error' in plan || plan.blockers.length > 0) &&
      <Button size="small" icon={<Icon name="refresh" />} disabled={action.pending} onClick={check}>重新检查</Button>}
    <Field label={`输入工作空间名称「${workspace.name}」以确认`}>
      <input value={typed} spellCheck={false} autoComplete="off" disabled={action.pending || !ready} maxLength={80}
        onChange={event => setTyped(event.target.value)} />
    </Field>
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
  </Dialog>;
}

function DeregisterWorkspace({ workspace, deregister, onClose, onRemoved }: {
  workspace: Workspace; deregister: NonNullable<SettingsViewProps['onDeregisterWorkspace']>; onClose: () => void; onRemoved: () => void;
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
    <p>仅移除登记，不删除目录、文件或 capsule，也不解除 pf 映射或更改记忆策略。会话保留为只读历史；pf 不会因此停止接活。</p>
    {action.error && <p className="pf-settings-error" role="alert" style={{ whiteSpace: 'pre-line' }}>{action.error}</p>}
  </Dialog>;
}

function InitBlock({ props, path, result, onRetried }: {
  props: SettingsViewProps; path: string; result: InitResult; onRetried: (result: InitResult) => void;
}) {
  const { onInitWorkspace } = props;
  return <InitResults results={[result]} cells={props.workspaces?.cells} onRetry={onInitWorkspace ? async () => {
    try { onRetried(await onInitWorkspace(path, result.profile)); }
    catch (failure) { onRetried({ ok: false, profile: result.profile, error: errorText(failure) }); }
  } : undefined} />;
}

/**
 * pf maps these directories, but the workstation has not registered them; registering runs pf init there. Only a
 * first-level folder of the root can be registered, as every workspace now is.
 */
export function UnregisteredMappings({ props }: { props: SettingsViewProps }) {
  // A registered row leaves the index's unregistered list; it stays here to show its pf init.
  const [registered, setRegistered] = useState<ReadonlyMap<string, Mapping[]>>(new Map());
  const rows = props.workspaces?.unregistered ?? [];
  const pending = new Map<string, Mapping[]>();
  for (const { path, ...binding } of rows) pending.set(path, [...pending.get(path) ?? [], binding]);
  const paths = [...new Set([...pending.keys(), ...registered.keys()])];
  return <>
    <PageHead object title={unregisteredTitle} description="已映射 AIHub · 项目、但未登记为工作空间的目录。" />
    {paths.length ? paths.map(path => <RegisterRow key={path} props={props} path={path} name={props.workspaceMode === 'kiri' ? topFolder(props.workspaces?.root ?? '', path) : undefined}
      bindings={pending.get(path) ?? registered.get(path) ?? []}
      onRegistered={() => setRegistered(current => new Map(current).set(path, pending.get(path) ?? []))} />)
      : <Empty>暂无未登记的映射</Empty>}
  </>;
}

type Mapping = { profile: string; projects: string[] };

function RegisterRow({ props, path, name, bindings, onRegistered }: {
  props: SettingsViewProps; path: string; name?: string; bindings: Mapping[]; onRegistered: () => void;
}) {
  const action = useSettingsAction();
  const [init, setInit] = useState<InitResult[]>();
  const { onRegisterWorkspace, onInitWorkspace } = props;
  return <Section title={path} className="pf-settings-unregistered">
    <Help>{bindings.map(binding => `${aihubName(props.workspaces?.cells, binding.profile)}·${binding.projects.join(', ') || '无项目'}`).join('；')}</Help>
    {props.onChooseWorkspacePath && <Button size="small" onClick={() => props.onChooseWorkspacePath?.(path)}>登记此目录</Button>}
    {props.workspaceMode === 'kiri' && !init && !name && <p className="pf-settings-note" role="note">只有主机根目录下的一级文件夹能登记，此目录不能。</p>}
    {!init && name && <Button size="small" disabled={!onRegisterWorkspace || action.pending} onClick={() => onRegisterWorkspace &&
      void action.run(async () => {
        const result = await onRegisterWorkspace(name);
        setInit(result.init);
        onRegistered();
      })}>{action.pending ? '正在登记…' : '登记'}</Button>}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    {init && <div role="status"><p className="pf-settings-muted">已登记为工作空间。</p>
      <InitResults results={init} cells={props.workspaces?.cells} onRetry={onInitWorkspace ? async index => {
        let result: InitResult;
        try { result = await onInitWorkspace(path, init[index].profile); }
        catch (failure) { result = { ok: false, profile: init[index].profile, error: errorText(failure) }; }
        setInit(current => current?.map((item, at) => at === index ? result : item));
      } : undefined} /></div>}
  </Section>;
}
