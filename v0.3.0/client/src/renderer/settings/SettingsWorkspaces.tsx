// Settings → Polyforge → 工作空间, edited in place: each registered workspace's name, whether it is enabled, its
// projects per writable Cell (pf's [workspace."<path>"] section, written by the workstation through pf config set; a
// tick saves), and deleting it for good; the disabled workspaces (停用, from the sidebar) with 启用; and the pf mappings
// whose directory the workstation has not registered. A workspace reads as its host location.
import { useEffect, useRef, useState } from 'react';
import type { BindingResult, ProjectCandidates } from '../../shared/contract.ts';
import { errorText } from '../../shared/contract.ts';
import { validProjectName } from '../../shared/workspace-wire.ts';
import { takenProjects } from '../../shared/workspaces.ts';
import type { BindingConflict, CellRef, InitResult, Workspace, WorkspaceDeletePlan, WorkspaceIndex } from '../../shared/workspaces.ts';
import { hostLocation, InitResults, RevealInFinder, takenText, topFolder } from '../WorkspaceAdd.tsx';
import { Dialog, ErrorDetail, Field } from '../ui/index.ts';
import { InlineField, InlineStatus, InlineSwitch, useInstant } from './inline.tsx';
import type { SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';

const writable = (cell: CellRef) => cell.state === 'serving' || cell.state === 'degraded';
/** A workspace's display name: 1–64 characters, no control character (workspaces.ts validName). */
const nameProblem = (value: string) => !value ? '请填写名称。' : value.length > 64 ? '名称最多 64 个字符。'
  : /\p{Cc}/u.test(value) ? '名称不能包含控制字符。' : undefined;
const mappedText = (workspace: Workspace) => workspace.bindings.flatMap(binding => binding.projects.map(project => `AIHub ${binding.profile}·${project}`));

/**
 * The 工作空间 tab: the list (240 px) and the selected workspace. `selected` is a workspace path or 'unregistered'; the
 * first enabled workspace shows until one is picked.
 */
export function WorkspacesTab({ props, selected, onSelect }: {
  props: SettingsViewProps; selected?: string; onSelect: (selection: string | undefined) => void;
}) {
  const index = props.workspaces;
  const listed = index?.workspaces ?? [];
  const known = selected === 'unregistered' ? Boolean(index?.unregistered.length) : listed.some(item => item.path === selected);
  const shown = (known ? selected : undefined) ?? listed.find(item => !item.disabled)?.path ?? listed[0]?.path
    ?? (index?.unregistered.length ? 'unregistered' : undefined);
  return <>
    <PageHead title="工作空间" description="各工作空间及其映射的 AIHub · 项目。" />
    <div className="pf-settings-split pf-settings-workflows">
      <WorkspaceNav props={props} selected={shown} onSelect={onSelect} />
      <section className="pf-settings-detail" aria-label="工作空间详情">
        {shown === 'unregistered' ? <UnregisteredMappings props={props} />
          : shown && <WorkspaceDetail key={shown} props={props} path={shown} onDeleted={() => onSelect(undefined)} />}
      </section>
    </div>
  </>;
}

/** The 工作空间 tab's list: the enabled workspaces, the unregistered mappings, then 「已停用」 with 启用 on each. */
export function WorkspaceNav({ props, selected, onSelect }: {
  props: SettingsViewProps; selected?: string; onSelect: (selection: string) => void;
}) {
  const { workspaces, workspacesRead } = props;
  const enabled = workspaces?.workspaces.filter(workspace => !workspace.disabled) ?? [];
  const disabled = workspaces?.workspaces.filter(workspace => workspace.disabled) ?? [];
  return <nav className="pf-settings-workspace-nav" aria-label="工作空间列表">
    <SectionHead title="工作空间列表" />
    {enabled.map(workspace => <button type="button" key={workspace.path} className="pf-settings-list-row"
      aria-pressed={selected === workspace.path} onClick={() => onSelect(workspace.path)}>
      <span className="pf-settings-grow">{workspace.name}<small className="pf-settings-cell-url">{hostLocation(workspaces!, workspace.path)}</small></span>
      <small>{workspace.bindings.length ? `${workspace.bindings.length} 个 AIHub` : '未配置项目'}</small>
    </button>)}
    {Boolean(workspaces?.unregistered.length) && <button type="button" className="pf-settings-list-row"
      aria-pressed={selected === 'unregistered'} onClick={() => onSelect('unregistered')}>
      <span className="pf-settings-grow">未登记的映射</span><small>{workspaces?.unregistered.length}</small>
    </button>}
    {workspaces && !workspaces.workspaces.length && <Empty>暂无工作空间，在侧栏点「+」添加</Empty>}
    {workspaces && workspaces.workspaces.length > 0 && !enabled.length && <Empty>工作空间均已停用</Empty>}
    {!workspaces && (workspacesRead?.loading ? <p className="pf-settings-muted" role="status">正在读取工作空间…</p>
      : workspacesRead?.error ? <ErrorDetail className="pf-settings-error" detail={workspacesRead.error}>无法读取工作空间。</ErrorDetail>
      : <Empty>未连接主机</Empty>)}
    {disabled.length > 0 && <section className="pf-settings-disabled-workspaces" aria-label="已停用">
      <SectionHead title="已停用" />
      {disabled.map(workspace => <div key={workspace.path} className="pf-settings-disabled-row">
        <button type="button" className="pf-settings-list-row" aria-pressed={selected === workspace.path} onClick={() => onSelect(workspace.path)}>
          <span className="pf-settings-grow">{workspace.name}<small className="pf-settings-cell-url">{hostLocation(workspaces!, workspace.path)}</small></span>
        </button>
        <EnableButton props={props} workspace={workspace} />
      </div>)}
    </section>}
  </nav>;
}

/** 「启用」 of a disabled workspace: applies at once (the registry only), with its spinner and its refusal. */
function EnableButton({ props, workspace }: { props: SettingsViewProps; workspace: Workspace }) {
  const { onSetWorkspaceDisabled } = props;
  const instant = useInstant<boolean>(true, onSetWorkspaceDisabled && (next => onSetWorkspaceDisabled(workspace.path, next)));
  return <span className="pf-settings-enable">
    <InlineStatus phase={instant.phase} />
    <Button size="small" disabled={!instant.enabled || instant.phase === 'saving'} aria-label={`启用 ${workspace.name}`}
      onClick={() => instant.change(false)}>启用</Button>
    {instant.error && <span className="pf-settings-error" role="alert">{instant.error}</span>}
  </span>;
}

/** One workspace, edited in place; `onDeleted` after a delete. */
export function WorkspaceDetail({ props, path, onDeleted }: { props: SettingsViewProps; path: string; onDeleted?: () => void }) {
  const index = props.workspaces;
  const workspace = index?.workspaces.find(item => item.path === path);
  const [deleting, setDeleting] = useState(false);
  if (!index || !workspace) return <Empty>此工作空间已不在登记中</Empty>;
  const cells = index.cells.filter(writable);
  const folder = topFolder(index.root, workspace.path);
  const { onRenameWorkspace, onSetWorkspaceDisabled } = props;
  const mapped = mappedText(workspace);
  return <>
    <PageHead title={workspace.name} description={`主机位置：${hostLocation(index, workspace.path)}`} actions={<>
      {folder && <RevealInFinder name={folder} />}
      {props.onRefreshWorkspaces &&
        <Button icon={<Icon name="refresh" />} disabled={props.workspacesRead?.loading} onClick={() => props.onRefreshWorkspaces?.()}>刷新</Button>}
    </>} />
    <section className="pf-settings-group pf-settings-workspace-basics" aria-label="基本信息">
      <InlineField label="名称" value={workspace.name} maxLength={64} validate={nameProblem} description="只改显示的名称，目录不变。"
        onSave={onRenameWorkspace && (name => onRenameWorkspace(workspace.path, name))} />
      <InlineSwitch label="启用" checked={!workspace.disabled}
        description={workspace.disabled ? '已停用：侧栏和各个选择器里不显示。' : '停用后从侧栏和各个选择器里隐藏；目录和 AIHub 映射都保留。'}
        onChange={onSetWorkspaceDisabled && (on => onSetWorkspaceDisabled(workspace.path, !on))} />
      {workspace.disabled && <p className="pf-settings-note" role="note">停用期间如果 pf 开着自动认领，仍可能往这个目录领取工单
        {mapped.length ? `（${mapped.join('、')}）` : ''}。要停止认领，请在下方解除项目绑定，或删除这个工作空间。</p>}
    </section>
    {index.unavailable && <ErrorDetail className="pf-settings-error" detail={index.unavailable}>无法读取 AIHub 配置，项目暂不可编辑。</ErrorDetail>}
    {cells.length ? <>
      <p className="pf-settings-muted">勾选即保存；保存后会重新初始化此工作空间。一个项目在同一个 AIHub 里只能绑定到一个工作空间。</p>
      {cells.map(cell => <CellBinding key={cell.profile} props={props} index={index} workspace={workspace} cell={cell}
        readOnly={Boolean(index.unavailable || cell.unreadable)} />)}
    </> : <Empty>暂无可用 AIHub，请先在「AIHub」中添加</Empty>}
    <section className="pf-settings-group pf-settings-danger" aria-label="删除工作空间">
      <SectionHead title="删除工作空间" actions={<Button kind="danger" disabled={!props.onDeleteWorkspace || !props.onWorkspaceDeletePlan}
        onClick={() => setDeleting(true)}>删除…</Button>} />
      <p className="pf-settings-muted">解除它在所有 AIHub 的项目映射，并删除整个目录。删除后无法恢复（Mac 上没有废纸篓）；会话保留为只读历史。</p>
    </section>
    {deleting && <DeleteWorkspace props={props} index={index} workspace={workspace} onClose={() => setDeleting(false)}
      onDeleted={() => { setDeleting(false); onDeleted?.(); }} />}
  </>;
}

const reasonText = {
  // Transition: an AIHub without polyforge#290 has no member project list (AUTH-403).
  // 删除条件：PUBLIC AIHub 部署含 polyforge#288/#290 的版本后删除
  unsupported: '此 AIHub 不提供项目列表，请手动填写。',
  unavailable: '无法读取项目列表，请手动填写。',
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
function CellBinding({ props, index, workspace, cell, readOnly }: {
  props: SettingsViewProps; index: WorkspaceIndex; workspace: Workspace; cell: CellRef; readOnly: boolean;
}) {
  const bound = workspace.bindings.find(binding => binding.profile === cell.profile)?.projects ?? [];
  const { onLoadProjects, onBindWorkspace } = props;
  const [candidates, setCandidates] = useState<ProjectCandidates | { error: string }>();
  const [init, setInit] = useState<InitResult>();
  const [conflict, setConflict] = useState<{ projects: readonly string[]; conflicts: BindingConflict[] }>();
  const [typedKey, setTypedKey] = useState(0);
  const releasing = useSettingsAction();
  // The Cell file's hash for the next write: the index's, or the one the last save left (the index reloads after it).
  const hash = useRef(cell.configHash);
  const seen = useRef(cell.configHash);
  if (seen.current !== cell.configHash) { seen.current = cell.configHash; hash.current = cell.configHash; }

  useEffect(() => {
    if (!onLoadProjects) return;
    let current = true;
    onLoadProjects(cell.profile).then(value => { if (current) setCandidates(value); },
      failure => { if (current) setCandidates({ error: errorText(failure) }); });
    return () => { current = false; };
  }, [cell.profile]); // eslint-disable-line react-hooks/exhaustive-deps -- read once per shown workspace

  async function save(projects: readonly string[], release?: string[]) {
    if (!onBindWorkspace) return;
    setConflict(undefined);
    const result = await onBindWorkspace({ path: workspace.path, profile: cell.profile, projects: [...projects], expectHash: hash.current,
      ...(release ? { release } : {}) });
    if (result.kind === 'saved') {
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
  return <section className="pf-settings-group pf-settings-binding" aria-label={`AIHub ${cell.profile}`}>
    <div className="pf-settings-section-head">
      <h3>AIHub · {cell.profile}{cell.state === 'degraded' && <small className="pf-settings-badge">降级</small>}</h3>
    </div>
    {cell.unreadable && <p className="pf-settings-error" role="note">无法读取此 AIHub 的配置，暂不能保存项目。</p>}
    {!candidates ? <p className="pf-settings-muted" role="status">正在读取项目列表…</p>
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
    {conflict && <div className="pf-settings-conflict" role="group" aria-label="绑定冲突">
      <Button size="small" disabled={releasing.pending} onClick={releaseAll}>{releasing.pending ? '正在解绑并绑定…' : `从 ${places} 解绑后绑到这里`}</Button>
      <small className="pf-settings-muted">先在 {places} 解除这些项目，再绑到 {workspace.name}；中途失败时项目处于未绑定，可直接重试。</small>
      {releasing.error && <p className="pf-settings-error" role="alert">{releasing.error}</p>}
    </div>}
    {init && <InitBlock path={workspace.path} props={props} result={init} onRetried={result => setInit(result.ok ? undefined : result)} />}
  </section>;
}

const typedNames = (text: string) => text.split(/[\s,，]+/).filter(Boolean);
const typedProblem = (text: string) => {
  const malformed = typedNames(text).filter(name => !validProjectName(name));
  return malformed.length ? `项目名格式无效：${malformed.join('、')}` : undefined;
};

/** The Cell's projects as checkboxes, each tick saved at once (the next one waits for it); a refusal ticks back. */
function ProjectChecks({ names, descriptions, listed, taken, bound, onSave }: {
  names: readonly string[]; descriptions: ReadonlyMap<string, string>; listed: ReadonlySet<string>;
  taken: ReadonlyMap<string, { path: string; name: string | null }>; bound: readonly string[]; onSave?: (projects: readonly string[]) => Promise<void>;
}) {
  const instant = useInstant<readonly string[]>(bound, onSave);
  return <fieldset className="pf-inline-checks pf-settings-projects" disabled={!instant.enabled}>
    <legend>项目<InlineStatus phase={instant.phase} /></legend>
    {names.map(name => {
      const place = taken.get(name);
      return <label key={name} data-taken={place ? true : undefined}>
        <input type="checkbox" checked={instant.value.includes(name)} onChange={event => instant.change(event.target.checked
          ? names.filter(item => item === name || instant.value.includes(item)) : instant.value.filter(item => item !== name))} />
        <span>{name}{descriptions.get(name) && <small>{descriptions.get(name)}</small>}
          {place && <small className="pf-settings-taken" title={place.path}>{takenText(place)}</small>}
          {!listed.has(name) && <small>不在可见项目列表中</small>}</span>
      </label>;
    })}
    {!names.length && <Empty>暂无可见项目</Empty>}
    {instant.error && <p className="pf-settings-error pf-inline-error" role="alert">{instant.error}</p>}
  </fieldset>;
}

/**
 * Deleting a workspace for good, behind its typed name: the plan (what goes, what stays, why it cannot now) is read
 * when it opens and again on 「重新检查」; the workstation checks it all once more before any write.
 */
function DeleteWorkspace({ props, index, workspace, onClose, onDeleted }: {
  props: SettingsViewProps; index: WorkspaceIndex; workspace: Workspace; onClose: () => void; onDeleted: () => void;
}) {
  const { onWorkspaceDeletePlan, onDeleteWorkspace } = props;
  const [plan, setPlan] = useState<WorkspaceDeletePlan | { error: string }>();
  const [typed, setTyped] = useState('');
  const action = useSettingsAction();
  const read = useRef(0);
  function check() {
    if (!onWorkspaceDeletePlan) return;
    const id = ++read.current;
    setPlan(undefined);
    onWorkspaceDeletePlan(workspace.path).then(value => { if (id === read.current) setPlan(value); },
      failure => { if (id === read.current) setPlan({ error: errorText(failure) }); });
  }
  useEffect(check, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per opened dialog
  const ready = plan && 'blockers' in plan && !plan.blockers.length;
  const canDelete = Boolean(ready && typed === workspace.name && !action.pending && onDeleteWorkspace);
  const unbinding = plan && 'bindings' in plan ? plan.bindings.flatMap(binding => binding.projects.map(project => `AIHub ${binding.profile}·${project}`)) : [];
  return <Dialog title="删除工作空间" size="small" onClose={() => { if (!action.pending) onClose(); }} onSubmit={() => {
    if (!canDelete || !plan || !('expect' in plan)) return;
    void action.run(async () => {
      await onDeleteWorkspace!({ path: workspace.path, confirmName: typed, expect: plan.expect });
      onDeleted();
    });
  }} footer={<>
    <Button disabled={action.pending} onClick={onClose}>取消</Button>
    <Button kind="danger" type="submit" disabled={!canDelete}>{action.pending ? '正在删除…' : '永久删除'}</Button>
  </>}>
    <p>永久删除工作空间 <strong>{workspace.name}</strong>？删除后无法恢复（Mac 上没有废纸篓）。需要保留文件，请先在「设置 → 主机」导出数据。</p>
    {!plan ? <p className="pf-settings-muted" role="status">正在检查能否删除…</p>
      : 'error' in plan ? <ErrorDetail className="pf-settings-error" detail={plan.error}>无法检查能否删除。</ErrorDetail>
      : <>
        <ul className="pf-settings-delete-plan" aria-label="删除内容">
          <li>解除映射：{unbinding.length ? unbinding.join('、') : '无'}</li>
          <li>删除目录 <code>{hostLocation(index, workspace.path)}</code>{plan.capsules ? `（含 ${plan.capsules} 个已精简的 capsule）` : ''}</li>
          <li>{plan.sessions ? `${plan.sessions} 个会话保留为只读历史，在侧栏「已删除的工作空间」里查看或单独删除` : '此工作空间下没有会话'}</li>
        </ul>
        {plan.blockers.length > 0 && <div className="desktop-form-error" role="alert">
          <p>暂不能删除：</p>
          <ul className="workspace-reasons">{plan.blockers.map(line => <li key={line}>{line}</li>)}</ul>
        </div>}
      </>}
    {plan && <Button size="small" icon={<Icon name="refresh" />} disabled={action.pending} onClick={check}>重新检查</Button>}
    <Field label={`输入工作空间名称「${workspace.name}」以确认`}>
      <input value={typed} spellCheck={false} autoComplete="off" disabled={action.pending || !ready} maxLength={80}
        onChange={event => setTyped(event.target.value)} />
    </Field>
    {action.error && <p className="desktop-form-error" role="alert">{action.error}</p>}
  </Dialog>;
}

function InitBlock({ props, path, result, onRetried }: {
  props: SettingsViewProps; path: string; result: InitResult; onRetried: (result: InitResult) => void;
}) {
  const { onInitWorkspace } = props;
  return <InitResults results={[result]} onRetry={onInitWorkspace ? async () => {
    try { onRetried(await onInitWorkspace(path, result.profile)); }
    catch (failure) { onRetried({ ok: false, profile: result.profile, error: failure instanceof Error ? failure.message : '初始化失败。' }); }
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
    <PageHead title="未登记的映射" description="已在 AIHub 中映射项目、但未登记为工作空间的目录。" />
    {paths.length ? paths.map(path => <RegisterRow key={path} props={props} path={path} name={topFolder(props.workspaces?.root ?? '', path)}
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
  return <section className="pf-settings-group" aria-label={path}>
    <h3><code>{path}</code></h3>
    <p className="pf-settings-muted">{bindings.map(binding => `${binding.profile}·${binding.projects.join(', ') || '无项目'}`).join('；')}</p>
    {!init && !name && <p className="pf-settings-muted" role="note">只有主机根目录下的一级文件夹能登记为工作空间，此目录不能登记。</p>}
    {!init && name && <Button disabled={!onRegisterWorkspace || action.pending} onClick={() => onRegisterWorkspace &&
      void action.run(async () => {
        const result = await onRegisterWorkspace(name);
        setInit(result.init);
        onRegistered();
      })}>{action.pending ? '正在登记…' : '登记'}</Button>}
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    {init && <div role="status"><p className="pf-settings-muted">已登记为工作空间。</p>
      <InitResults results={init} onRetry={onInitWorkspace ? async index => {
        let result: InitResult;
        try { result = await onInitWorkspace(path, init[index].profile); }
        catch (failure) { result = { ok: false, profile: init[index].profile, error: failure instanceof Error ? failure.message : '初始化失败。' }; }
        setInit(current => current?.map((item, at) => at === index ? result : item));
      } : undefined} /></div>}
  </section>;
}
