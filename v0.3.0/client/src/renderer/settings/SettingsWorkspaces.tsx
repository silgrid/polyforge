// Settings → Polyforge → 工作空间: each registered workspace's projects per writable Cell
// (pf's [workspace."<path>"] section, written by the workstation through pf config set), and the
// pf mappings whose directory the workstation has not registered.
import { useEffect, useState } from 'react';
import type { BindingResult, ProjectCandidates } from '../../shared/contract.ts';
import { validProjectName } from '../../shared/workspace-wire.ts';
import type { CellRef, InitResult, Workspace } from '../../shared/workspaces.ts';
import { InitResults } from '../WorkspaceAdd.tsx';
import { Dialog, Field } from '../ui/index.ts';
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
      <span className="pf-settings-grow">{workspace.name}<small className="pf-settings-cell-url">{workspace.path}</small></span>
      <small>{workspace.bindings.length ? `${workspace.bindings.length} 个 Cell` : '未配置项目'}</small>
    </button>)}
    {Boolean(workspaces?.unregistered.length) && <button type="button" className="pf-settings-list-row"
      aria-pressed={selected === 'unregistered'} onClick={() => onSelect('unregistered')}>
      <span className="pf-settings-grow">未登记的 pf 映射</span><small>{workspaces?.unregistered.length}</small>
    </button>}
    {workspaces && !workspaces.workspaces.length && <Empty>尚未添加工作空间。在侧栏「工作空间」旁点「+」添加。</Empty>}
    {!workspaces && (workspacesRead?.loading ? <p className="pf-settings-muted" role="status">正在读取工作空间…</p>
      : <Empty>{workspacesRead?.error ? `无法读取工作空间。${workspacesRead.error}` : '连接工作站后即可配置工作空间。'}</Empty>)}
  </nav>;
}

/** `onOpenCell` shows that Cell's details in place of this workspace's. */
export function WorkspaceDetail({ props, path, onOpenCell }: { props: SettingsViewProps; path: string; onOpenCell?: (profile: string) => void }) {
  const index = props.workspaces;
  const workspace = index?.workspaces.find(item => item.path === path);
  if (!index || !workspace) return <Empty>这个工作空间已不在登记表中。</Empty>;
  const cells = index.cells.filter(writable);
  return <>
    <PageHead title={workspace.name} description={workspace.path} actions={props.onRefreshWorkspaces &&
      <Button icon={<Icon name="refresh" />} disabled={props.workspacesRead?.loading} onClick={() => props.onRefreshWorkspaces?.()}>刷新</Button>} />
    <p className="pf-settings-muted">每个 Cell 一段 <code>[workspace."{workspace.path}"]</code> 映射。保存后工作站会再运行一次 pf init，为新项目补写记忆策略。</p>
    {index.unavailable && <p className="pf-settings-error" role="alert">无法读取 pf 的 Cell 配置：{index.unavailable}</p>}
    {cells.length ? cells.map(cell => <CellBinding key={cell.profile} props={props} workspace={workspace} cell={cell}
      readOnly={Boolean(index.unavailable || cell.unreadable)} onOpenCell={onOpenCell} />)
      : <Empty>没有运行中或降级的 Cell 可以配置。先在 Cells 中新增 Cell。</Empty>}
  </>;
}

const reasonText = {
  // Transition: an AIHub without polyforge#290 has no member project list (AUTH-403).
  // 删除条件：PUBLIC AIHub 部署含 polyforge#288/#290 的版本后删除
  unsupported: '这个 Cell 的 AIHub 不提供成员可见的项目列表，请手动填写项目名。',
  unavailable: '暂时无法读取项目列表，请手动填写项目名。',
};

function CellBinding({ props, workspace, cell, readOnly, onOpenCell }: {
  props: SettingsViewProps; workspace: Workspace; cell: CellRef; readOnly: boolean; onOpenCell?: (profile: string) => void;
}) {
  const bound = workspace.bindings.find(binding => binding.profile === cell.profile)?.projects ?? [];
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<{ init: InitResult | null }>();
  return <section className="pf-settings-group pf-settings-binding" aria-label={`Cell ${cell.profile}`}>
    <div className="pf-settings-section-head">
      <h3>Cell · {cell.profile}{cell.state === 'degraded' && <small className="pf-settings-badge">降级</small>}</h3>
      <Button icon={<Icon name="pencil" />} disabled={readOnly || !props.onBindWorkspace} onClick={() => { setSaved(undefined); setEditing(true); }}>编辑项目</Button>
    </div>
    {cell.unreadable && <p className="pf-settings-error" role="note">无法读取这个 Cell 的 pf 配置，暂不能保存它的项目。</p>}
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

  return <Dialog title={`编辑项目 · Cell ${cell.profile}`} onClose={onClose} onSubmit={save} footer={<>
    <Button disabled={action.pending} onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={!canSave}>{action.pending ? '正在保存…' : '保存项目'}</Button>
  </>}>
    <p className="pf-settings-muted">工作空间 {workspace.name}（<code>{workspace.path}</code>）。保存后工作站会再运行一次 pf init，为新项目补写记忆策略。</p>
    {!candidates ? <p className="pf-settings-muted" role="status">正在读取项目列表…</p> : listed ? <fieldset className="pf-settings-projects">
      <legend>项目</legend>
      {names.map(name => <label key={name} data-invalid={invalid.has(name) || undefined}>
        <input type="checkbox" checked={chosen.includes(name)} disabled={action.pending}
          onChange={event => setChosen(current => event.target.checked ? [...current, name] : current.filter(item => item !== name))} />
        <span>{name}{listed.find(item => item.name === name)?.description && <small>{listed.find(item => item.name === name)?.description}</small>}
          {!listed.some(item => item.name === name) && <small>不在可见项目列表中</small>}</span>
      </label>)}
      {!names.length && <Empty>这个 Cell 的账号没有可见的项目。</Empty>}
    </fieldset> : <>
      <p className="pf-settings-muted">{'error' in candidates ? `无法读取项目列表：${candidates.error} 请手动填写项目名。`
        : 'reason' in candidates ? reasonText[candidates.reason] : ''}</p>
      <Field label="项目名（逗号或空格分隔）"><input value={typed} spellCheck={false} disabled={action.pending}
        aria-invalid={Boolean(malformed.length || invalid.size) || undefined} placeholder="例如 polyforge, sandbox"
        onChange={event => setTyped(event.target.value)} /></Field>
      {malformed.length > 0 && <p className="pf-settings-error" role="alert">项目名格式无效：{malformed.join('、')}</p>}
    </>}
    {!projects.length && changed && <small className="pf-settings-muted">保存空列表会移除这个 Cell 对该目录的映射。</small>}
    {action.error && <p className="desktop-form-error" role="alert">{action.error}</p>}
    {result?.kind === 'invalid' && <div className="desktop-form-error" role="alert">
      <p>以下项目未通过校验，没有写入任何更改：{[...invalid].join('、') || '未知'}</p>
      {result.error && <p>{result.error}</p>}
      {manual && <ul className="pf-settings-errors" aria-label="未通过校验的项目">{[...invalid].map(name => <li key={name}>{name}</li>)}</ul>}
    </div>}
    {result?.kind === 'conflict' && <div className="desktop-form-error" role="alert">
      {result.code === 'CORE-409' && <p>配置已变，刷新后重试。</p>}
      <p>{result.source === 'pf' ? 'pf：' : ''}{result.error || '写入被拒绝。'}</p>
      {result.cell && onOpenCell ? <Button onClick={() => onOpenCell(result.cell!)}>打开 Cell {result.cell} 设置</Button>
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
    catch (failure) { onRetried({ ok: false, profile: result.profile, error: failure instanceof Error ? failure.message : 'pf init 失败。' }); }
  } : undefined} />;
}

/** pf maps these directories, but the workstation has not registered them; registering runs pf init there. */
export function UnregisteredMappings({ props }: { props: SettingsViewProps }) {
  // A registered row leaves the index's unregistered list; it stays here to show its pf init.
  const [registered, setRegistered] = useState<ReadonlyMap<string, Mapping[]>>(new Map());
  const rows = props.workspaces?.unregistered ?? [];
  const pending = new Map<string, Mapping[]>();
  for (const { path, ...binding } of rows) pending.set(path, [...pending.get(path) ?? [], binding]);
  const paths = [...new Set([...pending.keys(), ...registered.keys()])];
  return <>
    <PageHead title="未登记的 pf 映射" description="这些目录在 pf 的 Cell 配置中映射了项目，但工作站尚未登记为工作空间。" />
    {paths.length ? paths.map(path => <RegisterRow key={path} props={props} path={path}
      bindings={pending.get(path) ?? registered.get(path) ?? []}
      onRegistered={() => setRegistered(current => new Map(current).set(path, pending.get(path) ?? []))} />)
      : <Empty>没有未登记的映射。</Empty>}
  </>;
}

type Mapping = { profile: string; projects: string[] };

function RegisterRow({ props, path, bindings, onRegistered }: { props: SettingsViewProps; path: string; bindings: Mapping[]; onRegistered: () => void }) {
  const action = useSettingsAction();
  const [init, setInit] = useState<InitResult[]>();
  const { onRegisterWorkspace, onInitWorkspace } = props;
  return <section className="pf-settings-group" aria-label={path}>
    <h3><code>{path}</code></h3>
    <p className="pf-settings-muted">{bindings.map(binding => `${binding.profile}·${binding.projects.join(', ') || '无项目'}`).join('；')}</p>
    {!init && <Button disabled={!onRegisterWorkspace || action.pending} onClick={() => onRegisterWorkspace &&
      void action.run(async () => {
        const result = await onRegisterWorkspace(path);
        setInit(result.init);
        onRegistered();
      })}>{action.pending ? '正在登记…' : '登记'}</Button>}
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    {init && <div role="status"><p className="pf-settings-muted">已登记为工作空间。</p>
      <InitResults results={init} onRetry={onInitWorkspace ? async index => {
        let result: InitResult;
        try { result = await onInitWorkspace(path, init[index].profile); }
        catch (failure) { result = { ok: false, profile: init[index].profile, error: failure instanceof Error ? failure.message : 'pf init 失败。' }; }
        setInit(current => current?.map((item, at) => at === index ? result : item));
      } : undefined} /></div>}
  </section>;
}
