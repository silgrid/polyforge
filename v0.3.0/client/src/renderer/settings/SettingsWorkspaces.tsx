// Settings → Polyforge → 工作空间: each registered workspace's projects per writable Cell
// (pf's [workspace."<path>"] section, written by the workstation through pf config set), and the
// pf mappings whose directory the workstation has not registered. A workspace reads as its host location.
import { useEffect, useState } from 'react';
import type { BindingResult, ProjectCandidates } from '../../shared/contract.ts';
import { validProjectName } from '../../shared/workspace-wire.ts';
import type { CellRef, InitResult, Workspace } from '../../shared/workspaces.ts';
import { hostLocation, InitResults, RevealInFinder, topFolder } from '../WorkspaceAdd.tsx';
import { Dialog, ErrorDetail, Field } from '../ui/index.ts';
import type { SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';

const writable = (cell: CellRef) => cell.state === 'serving' || cell.state === 'degraded';

/** The 工作空间 tab's list. `selected` is a workspace path or 'unregistered'. */
export function WorkspaceNav({ props, selected, onSelect }: {
  props: SettingsViewProps; selected?: string; onSelect: (selection: string) => void;
}) {
  const { workspaces, workspacesRead } = props;
  return <nav className="pf-settings-workspace-nav" aria-label="工作空间列表">
    <SectionHead title="工作空间列表" />
    {workspaces?.workspaces.map(workspace => <button type="button" key={workspace.path} className="pf-settings-list-row"
      aria-pressed={selected === workspace.path} onClick={() => onSelect(workspace.path)}>
      <span className="pf-settings-grow">{workspace.name}<small className="pf-settings-cell-url">{hostLocation(workspaces, workspace.path)}</small></span>
      <small>{workspace.bindings.length ? `${workspace.bindings.length} 个 AIHub` : '未配置项目'}</small>
    </button>)}
    {Boolean(workspaces?.unregistered.length) && <button type="button" className="pf-settings-list-row"
      aria-pressed={selected === 'unregistered'} onClick={() => onSelect('unregistered')}>
      <span className="pf-settings-grow">未登记的映射</span><small>{workspaces?.unregistered.length}</small>
    </button>}
    {workspaces && !workspaces.workspaces.length && <Empty>暂无工作空间，在侧栏点「+」添加</Empty>}
    {!workspaces && (workspacesRead?.loading ? <p className="pf-settings-muted" role="status">正在读取工作空间…</p>
      : workspacesRead?.error ? <ErrorDetail className="pf-settings-error" detail={workspacesRead.error}>无法读取工作空间。</ErrorDetail>
      : <Empty>未连接主机</Empty>)}
  </nav>;
}

/** `onOpenCell` shows that Cell's details in place of this workspace's. */
export function WorkspaceDetail({ props, path, onOpenCell }: { props: SettingsViewProps; path: string; onOpenCell?: (profile: string) => void }) {
  const index = props.workspaces;
  const workspace = index?.workspaces.find(item => item.path === path);
  if (!index || !workspace) return <Empty>此工作空间已移除</Empty>;
  const cells = index.cells.filter(writable);
  const folder = topFolder(index.root, workspace.path);
  return <>
    <PageHead title={workspace.name} description={`主机位置：${hostLocation(index, workspace.path)}`} actions={<>
      {folder && <RevealInFinder name={folder} />}
      {props.onRefreshWorkspaces &&
        <Button icon={<Icon name="refresh" />} disabled={props.workspacesRead?.loading} onClick={() => props.onRefreshWorkspaces?.()}>刷新</Button>}
    </>} />
    <p className="pf-settings-muted">保存项目后会重新初始化此工作空间。</p>
    {index.unavailable && <ErrorDetail className="pf-settings-error" detail={index.unavailable}>无法读取 AIHub 配置，项目暂不可编辑。</ErrorDetail>}
    {cells.length ? cells.map(cell => <CellBinding key={cell.profile} props={props} workspace={workspace} cell={cell}
      readOnly={Boolean(index.unavailable || cell.unreadable)} onOpenCell={onOpenCell} />)
      : <Empty>暂无可用 AIHub，请先在「AIHub」中添加</Empty>}
  </>;
}

const reasonText = {
  // Transition: an AIHub without polyforge#290 has no member project list (AUTH-403).
  // 删除条件：PUBLIC AIHub 部署含 polyforge#288/#290 的版本后删除
  unsupported: '此 AIHub 不提供项目列表，请手动填写。',
  unavailable: '无法读取项目列表，请手动填写。',
};

function CellBinding({ props, workspace, cell, readOnly, onOpenCell }: {
  props: SettingsViewProps; workspace: Workspace; cell: CellRef; readOnly: boolean; onOpenCell?: (profile: string) => void;
}) {
  const bound = workspace.bindings.find(binding => binding.profile === cell.profile)?.projects ?? [];
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<{ init: InitResult | null }>();
  return <section className="pf-settings-group pf-settings-binding" aria-label={`AIHub ${cell.profile}`}>
    <div className="pf-settings-section-head">
      <h3>AIHub · {cell.profile}{cell.state === 'degraded' && <small className="pf-settings-badge">降级</small>}</h3>
      <Button icon={<Icon name="pencil" />} disabled={readOnly || !props.onBindWorkspace} onClick={() => { setSaved(undefined); setEditing(true); }}>编辑项目</Button>
    </div>
    {cell.unreadable && <p className="pf-settings-error" role="note">无法读取此 AIHub 的配置，暂不能保存项目。</p>}
    <dl className="pf-settings-info">
      <dt>项目</dt>
      <dd>{bound.length ? <ul className="pf-settings-project-names" aria-label="项目">{bound.map(name => <li key={name}><code>{name}</code></li>)}</ul> : '未配置项目'}</dd>
    </dl>
    {saved && <div role="status">
      <p className="pf-settings-muted">项目已保存。</p>
      {saved.init && <InitBlock path={workspace.path} props={props} result={saved.init} onRetried={init => setSaved({ init })} />}
    </div>}
    {editing && <ProjectsDialog props={props} workspace={workspace} cell={cell} bound={bound} onClose={() => setEditing(false)}
      onSaved={init => { setEditing(false); setSaved({ init }); }}
      onOpenCell={onOpenCell && (profile => { setEditing(false); onOpenCell(profile); })} />}
  </section>;
}

/** Picks one Cell's projects for the workspace; candidates load when it opens. A refused or failed check keeps it open. */
function ProjectsDialog({ props, workspace, cell, bound, onClose, onSaved, onOpenCell }: {
  props: SettingsViewProps; workspace: Workspace; cell: CellRef; bound: readonly string[];
  onClose: () => void; onSaved: (init: InitResult | null) => void; onOpenCell?: (profile: string) => void;
}) {
  const boundKey = bound.join(',');
  const [candidates, setCandidates] = useState<ProjectCandidates | { error: string }>();
  const [chosen, setChosen] = useState<readonly string[]>(bound);
  const [typed, setTyped] = useState(bound.join(', '));
  const [result, setResult] = useState<BindingResult>();
  const action = useSettingsAction();
  const { onLoadProjects, onBindWorkspace, onRefreshWorkspaces } = props;

  useEffect(() => {
    if (!onLoadProjects) return;
    let current = true;
    onLoadProjects(cell.profile).then(value => { if (current) setCandidates(value); },
      failure => { if (current) setCandidates({ error: failure instanceof Error ? failure.message : '无法读取项目列表。' }); });
    return () => { current = false; };
  }, [cell.profile]); // eslint-disable-line react-hooks/exhaustive-deps -- read once per opened dialog

  // Another window's saved binding becomes the new starting point.
  useEffect(() => { setChosen(bound); setTyped(bound.join(', ')); }, [boundKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const listed = candidates && 'candidates' in candidates && candidates.candidates;
  const manual = !listed;
  const typedNames = typed.split(/[\s,，]+/).filter(Boolean);
  const malformed = manual ? typedNames.filter(name => !validProjectName(name)) : [];
  const projects = manual ? [...new Set(typedNames)] : chosen;
  const changed = projects.join(',') !== boundKey;
  const invalid = new Set(result?.kind === 'invalid' ? result.projects.filter(item => !item.ok).map(item => item.name) : []);
  const names = listed ? [...listed.map(item => item.name), ...bound.filter(name => !listed.some(item => item.name === name))] : [];
  const canSave = Boolean(onBindWorkspace) && !action.pending && changed && !malformed.length && candidates !== undefined;

  function save() {
    if (!onBindWorkspace || !canSave) return;
    setResult(undefined);
    void action.run(async () => {
      const next = await onBindWorkspace({ path: workspace.path, profile: cell.profile, projects: [...projects], expectHash: cell.configHash });
      if (next.kind === 'saved') onSaved(next.init);
      else setResult(next);
    });
  }

  return <Dialog title={`编辑项目 · AIHub ${cell.profile}`} onClose={onClose} onSubmit={save} footer={<>
    <Button disabled={action.pending} onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={!canSave}>{action.pending ? '正在保存…' : '保存项目'}</Button>
  </>}>
    <p className="pf-settings-muted">工作空间 {workspace.name}：保存后会重新初始化。</p>
    {!candidates ? <p className="pf-settings-muted" role="status">正在读取项目列表…</p> : listed ? <fieldset className="pf-settings-projects">
      <legend>项目</legend>
      {names.map(name => <label key={name} data-invalid={invalid.has(name) || undefined}>
        <input type="checkbox" checked={chosen.includes(name)} disabled={action.pending}
          onChange={event => setChosen(current => event.target.checked ? [...current, name] : current.filter(item => item !== name))} />
        <span>{name}{listed.find(item => item.name === name)?.description && <small>{listed.find(item => item.name === name)?.description}</small>}
          {!listed.some(item => item.name === name) && <small>不在可见项目列表中</small>}</span>
      </label>)}
      {!names.length && <Empty>暂无可见项目</Empty>}
    </fieldset> : <>
      {'error' in candidates ? <ErrorDetail className="pf-settings-muted" role="status" detail={candidates.error}>无法读取项目列表，请手动填写。</ErrorDetail>
        : <p className="pf-settings-muted">{'reason' in candidates ? reasonText[candidates.reason] : ''}</p>}
      <Field label="项目名（逗号或空格分隔）"><input value={typed} spellCheck={false} disabled={action.pending}
        aria-invalid={Boolean(malformed.length || invalid.size) || undefined} placeholder="例如 polyforge, sandbox"
        onChange={event => setTyped(event.target.value)} /></Field>
      {malformed.length > 0 && <p className="pf-settings-error" role="alert">项目名格式无效：{malformed.join('、')}</p>}
    </>}
    {!projects.length && changed && <small className="pf-settings-muted">保存空列表会移除此 AIHub 的映射。</small>}
    {action.error && <p className="desktop-form-error" role="alert">{action.error}</p>}
    {result?.kind === 'invalid' && <div className="desktop-form-error" role="alert">
      <p>以下项目未通过校验，未做更改：{[...invalid].join('、') || '未知'}</p>
      {result.error && <details className="desktop-error-detail"><summary>详情</summary><pre>{result.error}</pre></details>}
      {manual && <ul className="pf-settings-errors" aria-label="未通过校验的项目">{[...invalid].map(name => <li key={name}>{name}</li>)}</ul>}
    </div>}
    {result?.kind === 'conflict' && <div className="desktop-form-error" role="alert">
      {result.code === 'CORE-409' ? <p>配置已变，请刷新后重试。</p> : result.source === 'pf' && <p>保存被拒绝。</p>}
      {result.source === 'pf' ? result.error && <details className="desktop-error-detail"><summary>详情</summary><pre>{result.error}</pre></details>
        : <p>{result.error || '保存被拒绝。'}</p>}
      {result.cell && onOpenCell ? <Button onClick={() => onOpenCell(result.cell!)}>打开 AIHub {result.cell} 设置</Button>
        : onRefreshWorkspaces && <Button icon={<Icon name="refresh" />} onClick={() => { setResult(undefined); onRefreshWorkspaces(); }}>刷新</Button>}
    </div>}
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
