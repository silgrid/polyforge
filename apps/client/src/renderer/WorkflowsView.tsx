import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { onHostNotice } from '../shared/page-stream.ts';
import { ChoiceSelect, ListSearch } from './CheckboxSelect.tsx';
import { useClientState } from './client-state.ts';
import { addWorkspaceElsewhere, usePhone } from './mobile-shell.ts';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { connectionLost, HostError, writeRefused } from './host-login.ts';
import { createDraft, hubName, listWorkflows, migrateLane, migrationPreviewOf, readMigration, stalePreview } from './workflow-client.ts';
import type { DraftRow, DraftSource, HubView, InstallRow, Looser, MigrationPreview, PublicRow, WorkflowList, WorkflowRow } from './workflow-client.ts';
import { PublicWorkflowDetail, WorkflowDetail } from './workflow-detail.tsx';
import { WorkflowEditor } from './workflow-editor.tsx';
import type { RenderChat } from './workflow-editor.tsx';
import { InstallDialog, looserText } from './workflow-install.tsx';
import { reviewChecklist } from './workflow-model.ts';
import { DiffView } from './workflow-parts.tsx';
import './list-filters.css';
import './work-items-view.css';
import './workflow-view.css';
import { useAfterOutage, useReadAgain } from './after-outage.ts';

type ConnectionAction = { label: string; run: () => void };
type Selection = { kind: 'lane'; source: WorkflowRow['source']; name: string } | { kind: 'public'; profile: string; name: string } | { kind: 'draft'; id: string };
/** The lane name rule of the host and the authoring skill (WFS §0). */
const laneName = /^[a-z][a-z0-9-]{0,39}$/;

const searchIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  strokeLinejoin="round" aria-hidden="true"><path d="M7 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm3-1 3 3" /></svg>;
const plusIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  aria-hidden="true"><path d="M8 3.4v9.2M3.4 8h9.2" /></svg>;

/** The workspace's projects on `hub` a public workflow may be installed into: a project workflow only into its own project. */
export function installable(hub: HubView, name: string): string[] {
  const row = [...hub.catalog, ...hub.deleted].find(item => item.name === name);
  return hub.projects.map(project => project.project).filter(project => !row?.project || row.project === project);
}

/** Why nothing can be published from a workspace: no AIHub mapped, or none that supports public workflows. */
export function publishBlockedBy(hubs: readonly HubView[]): string | undefined {
  if (!hubs.length) return '这个工作空间没有映射 AIHub，无法发布。';
  if (!hubs.some(hub => hub.registry === 'ok')) return hubs.find(hub => hub.issue)?.issue ?? '无法读取 AIHub 的公共工作流，暂时不能发布。';
}

/**
 * 工作流 (dev.28 WF design §2; since dev.31 the AIHub workflow registry, inv/dev31/workflow-design.md §5.8): the lanes a
 * workspace's work items can run, in four groups — 内置 (the host Bundle's, read-only), 本项目已安装 (each mapped project's
 * installs: the version, a newer one, its author's delete), 公共目录 (each mapped AIHub's public workflows; its deleted
 * ones folded at the foot) and 本地 (the workspace's `.polyforge/workflows/<lane>/`, kept by hand, runnable only on a host
 * that maps it) — and the drafts the host keeps. A draft opens the editor: the AI conversation beside its live DAG,
 * checks, tests and 「发布到 AIHub」. A public workflow is cloned, installed into a project or (by its publisher or an
 * admin) deleted from its detail. A phone (the phone apps, or a browser at the phone layout; owner 12-04 Q4) only reads:
 * no new workflow, clone, install, delete or migration, and a draft opens read-only.
 */
export function WorkflowsView({ blocked, connectionAction, onAddWorkspace, workspaces, initialWorkspace, renderChat }: {
  blocked?: string; connectionAction?: ConnectionAction;
  /** Opens the add-workspace dialog, offered when no workspace is registered yet. */
  onAddWorkspace?: () => void;
  /** The registered, enabled workspaces; undefined until the shell read them. */
  workspaces?: readonly { path: string; name: string }[];
  /** The workspace the page starts on: the current session's, else the one last picked on a data page. */
  initialWorkspace?: string;
  renderChat?: RenderChat;
}) {
  const [clientState, clientStore] = useClientState();
  const [picked, setPicked] = useState<string>();
  const known = (path?: string) => path && workspaces?.some(row => row.path === path) ? path : undefined;
  const workspace = known(picked) ?? known(initialWorkspace) ?? known(clientState.dataWorkspace) ?? workspaces?.[0]?.path;
  const [read, setRead] = useState<{ key: string; value?: WorkflowList; error?: string }>();
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Selection>();
  const [creating, setCreating] = useState<{ name: string; from: DraftSource }>();
  const [installing, setInstalling] = useState<{ hub: HubView; name: string; version: number }>();
  const [migrating, setMigrating] = useState<string>();
  const phone = usePhone();
  const label = useId();
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => { page.current?.focus({ preventScroll: true }); }, []);

  const refresh = useCallback(() => setRevision(value => value + 1), []);
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const lost = useReadAgain(refresh);
  useEffect(() => {
    if (blocked || !workspace) return;
    const controller = new AbortController();
    const key = workspace;
    listWorkflows(workspace, controller.signal).then(value => { if (!controller.signal.aborted) setRead({ key, value }); },
      error => {
        if (controller.signal.aborted) return;
        if (connectionLost(error)) lost();
        else setRead({ key, error: errorText(error) });
      });
    return () => controller.abort();
  }, [blocked, workspace, revision, lost]);
  // Another page or the AI changed a lane, a draft or a public workflow of this workspace's AIHubs (WFS §4): read the
  // list again — once the list shows: the editor reads its own draft, and leaving it reads the list.
  const editingNow = useRef(false);
  editingNow.current = selection?.kind === 'draft';
  const profiles = useRef<readonly string[]>([]);
  useEffect(() => onHostNotice(frame => {
    if (editingNow.current) return;
    if ((frame.type === 'workflows' || frame.type === 'workflow-draft') && frame.workspace === workspace) refresh();
    else if (frame.type === 'workflows' && typeof frame.profile === 'string' && profiles.current.includes(frame.profile)) refresh();
  }), [workspace, refresh]);

  const current = read?.key === workspace ? read : undefined;
  const list = current?.value;
  profiles.current = list?.hubs.map(hub => hub.profile) ?? [];
  const term = query.trim().toLocaleLowerCase();
  const matches = (...fields: string[]) => !term || fields.join(' ').toLocaleLowerCase().includes(term);
  const builtin = list?.builtin.filter(row => matches(row.name, row.description, ...row.stepIds)) ?? [];
  const local = list?.local.filter(row => matches(row.name, row.description, ...row.stepIds)) ?? [];
  const drafts = list?.drafts.filter(row => matches(row.lane)) ?? [];
  const hubs = list?.hubs ?? [];
  const severalHubs = hubs.length > 1;
  const selectedRow = selection?.kind === 'lane' ? (selection.source === 'builtin' ? list?.builtin : list?.local)?.find(row => row.name === selection.name) : undefined;
  const selectedHub = selection?.kind === 'public' ? hubs.find(hub => hub.profile === selection.profile) : undefined;
  const offered = list?.migration.filter(row => hubs.some(hub => hub.registry === 'ok' && !row.published.includes(hub.profile))) ?? [];

  function pickWorkspace(path: string) {
    setPicked(path);
    setSelection(undefined);
    clientStore.update({ dataWorkspace: path });
  }

  const selected = (kind: Selection['kind'], key: string) => selection?.kind === kind &&
    (selection.kind === 'draft' ? selection.id : selection.kind === 'public' ? `${selection.profile}\0${selection.name}` : `${selection.source}\0${selection.name}`) === key;
  const rowButton = (row: WorkflowRow) => <li key={`${row.source}:${row.name}`}>
    <button type="button" className="wf-row" data-name={row.name} aria-pressed={selected('lane', `${row.source}\0${row.name}`)}
      onClick={() => setSelection({ kind: 'lane', source: row.source, name: row.name })}>
      <span className="wf-row-text"><strong>{row.name}</strong><small>{row.description || (row.source === 'builtin' ? '内置工作流' : '本地工作流')}</small></span>
      <span className="wf-row-meta">
        {row.steps !== null && <small>{row.steps} 步</small>}
        {row.shadowed ? <small className="wf-badge" data-tone="red">被内置遮蔽</small>
          : row.ok === false ? <small className="wf-badge" data-tone="red">校验失败 {row.errors}</small>
            : row.ok === null ? <small className="wf-badge">未校验</small> : null}
      </span>
    </button>
  </li>;
  const publicButton = (hub: HubView, row: PublicRow) => <li key={`${hub.profile}:${row.name}`}>
    <button type="button" className="wf-row" data-public={row.name} data-profile={hub.profile} aria-pressed={selected('public', `${hub.profile}\0${row.name}`)}
      onClick={() => setSelection({ kind: 'public', profile: hub.profile, name: row.name })}>
      <span className="wf-row-text"><strong>{row.name}</strong><small>{row.status === 'deleted' ? `作者已删除 · 最后是 v${row.latest}` : `v${row.latest} · ${row.publisher || row.publisherId}`}</small></span>
      <span className="wf-row-meta">
        {row.mine && <small className="wf-badge" data-tone="blue">我发布的</small>}
        {row.drafts.some(id => !list?.drafts.find(draft => draft.id === id)?.matchesPublished) && <small className="wf-badge" data-tone="amber">有未发布草稿</small>}
      </span>
    </button>
  </li>;
  const installButton = (hub: HubView, project: string, row: InstallRow) => <li key={`${hub.profile}:${project}:${row.name}`}>
    <button type="button" className="wf-row" data-installed={row.name} data-project={project} aria-pressed={selected('public', `${hub.profile}\0${row.name}`)}
      onClick={() => setSelection({ kind: 'public', profile: hub.profile, name: row.name })}>
      <span className="wf-row-text"><strong>{row.name}</strong><small>已安装 v{row.version}</small></span>
      <span className="wf-row-meta">
        {row.status === 'deleted' ? <small className="wf-badge" data-tone="red">作者已删除，不再更新</small>
          : row.latest > row.version ? <small className="wf-badge" data-tone="amber">有新版本 v{row.latest}</small> : null}
      </span>
    </button>
  </li>;
  const draftButton = (row: DraftRow) => <li key={row.id}>
    <button type="button" className="wf-row" data-draft={row.id} aria-pressed={selected('draft', row.id)}
      onClick={() => setSelection({ kind: 'draft', id: row.id })}>
      <span className="wf-row-text"><strong>{row.lane}</strong><small>{row.editing ? '编辑公共工作流' : '新工作流'} · rev {row.head}
        {row.published ? ` · 已发布 v${row.published.version}` : ''}</small></span>
      <span className="wf-row-meta">
        {row.rejected ? <small className="wf-badge" data-tone="red">最后修改被拒</small>
          : row.ok ? <small className="wf-badge" data-tone="green">已校验</small> : <small className="wf-badge" data-tone="amber">有错误</small>}
      </span>
    </button>
  </li>;
  const installed = hubs.flatMap(hub => hub.registry !== 'ok' ? [] : hub.projects.map(project => ({ hub, ...project,
    rows: project.installs.filter(row => matches(row.name)) })));
  const deletedCount = hubs.reduce((n, hub) => n + hub.deleted.filter(row => matches(row.name)).length, 0);

  const editing = selection?.kind === 'draft';
  // A phone reads only (owner 12-04 Q4) and shows what there is (polyforge#318 F-B1): no page description, no section
  // without a workflow, no drafts.
  const installedShown = installed.some(group => group.rows.length);
  return <main ref={page} className="work-workspace wf-page" aria-labelledby={label} tabIndex={-1} data-editing={editing || undefined}
    data-phone={phone || undefined}>
    <div className="work-content wf-content">
      <span className="shell-visually-hidden" id={label}>工作流</span>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>{blocked}</EmptyState>
        : workspaces && !workspaces.length ? <EmptyState actions={onAddWorkspace && <Button onClick={onAddWorkspace}>添加工作空间</Button>}>
          尚未添加工作空间：工作流按工作空间查看，它映射的 AIHub 与项目决定可选的公共工作流。
          {phone && <><br /><span>{addWorkspaceElsewhere}</span></>}</EmptyState>
          : !workspace ? <p className="wf-muted" role="status">正在读取工作空间…</p>
            : editing ? <WorkflowEditor key={selection.id} draftId={selection.id} readOnly={phone} renderChat={renderChat}
              publishBlocked={list ? publishBlockedBy(list.hubs) : undefined}
              onBack={() => { setSelection(undefined); refresh(); }}
              onGone={() => {
                // The draft may be gone after the owner left it (a discard that ended late): only its own selection goes.
                const id = selection.id;
                setSelection(current => current?.kind === 'draft' && current.id === id ? undefined : current);
                refresh();
              }}
              onPublished={(name, profile) => { setSelection({ kind: 'public', profile, name }); refresh(); }} />
              : <>
                <header className="work-page-head">
                  <div>
                    <h1>工作流</h1>
                    {/* the list's sections name the three sources (内置 · 只读, 公共目录, 本地 · 仅本主机): not said again here */}
                    {!phone && <p>工单按工作流执行。</p>}
                  </div>
                  {!phone && list && <Button kind="primary" className="work-create-open" icon={plusIcon}
                    onClick={() => setCreating({ name: '', from: { source: 'blank' } })}>新建工作流</Button>}
                </header>
                {list?.issue && <div className="work-notice"><p role="note">{list.issue}</p></div>}
                {!phone && offered.length > 0 && <div className="work-notice wf-migration" role="note">
                  <p>这些本地工作流由旧版编辑器发布过，可以一次性发布到 AIHub 并安装到项目（不会自动搬，本地的不动）：</p>
                  <ul>{offered.map(row => <li key={row.lane}><code>{row.lane}</code>
                    <Button size="small" onClick={() => setMigrating(row.lane)}>发布到 AIHub 并安装…</Button></li>)}</ul>
                </div>}
                <div className={`work-columns${selection ? ' has-selection' : ''}`}>
                  <div className="work-list-pane">
                    <div className="work-toolbar list-toolbar" data-filters={1}>
                      <ChoiceSelect className="wf-workspace-select" label="工作空间" value={workspace}
                        summary={workspaces?.find(row => row.path === workspace)?.name ?? workspace}
                        groups={[{ key: 'workspaces', choices: (workspaces ?? []).map(row => ({ value: row.path, label: row.name, title: row.path })) }]}
                        onChange={pickWorkspace} />
                      <ListSearch label="搜索工作流" value={query} onChange={setQuery} icon={searchIcon} />
                    </div>
                    {current?.error ? <EmptyState tone="alert" actions={<Button onClick={refresh}>重试</Button>}>无法读取工作流：{current.error}</EmptyState>
                      : !list ? <p className="wf-muted" role="status">正在读取工作流…</p>
                        : <nav className="work-card wf-list" aria-label="工作流列表">
                          <section aria-label="内置工作流"><h2>内置 · 只读</h2>
                            {builtin.length ? <ul>{builtin.map(rowButton)}</ul> : <p className="wf-muted">{term ? '没有匹配的内置工作流' : '主机没有列出内置工作流'}</p>}</section>
                          {(!phone || installedShown) && <section aria-label="本项目已安装"><h2>本项目已安装</h2>
                            {installed.some(group => group.rows.length) ? installed.filter(group => group.rows.length).map(group =>
                              <div key={`${group.hub.profile}:${group.project}`} className="wf-group">
                                <h3>{severalHubs ? `${hubName(group.hub)} · ` : ''}项目 {group.project}</h3>
                                <ul>{group.rows.map(row => installButton(group.hub, group.project, row))}</ul>
                              </div>)
                              : <p className="wf-muted">{term ? '没有匹配的已安装工作流' : installed.length ? '这个工作空间的项目还没有安装公共工作流' : '没有可读取的项目安装'}</p>}
                            {installed.flatMap(group => group.issue ? [<p key={group.project} className="wf-muted">{group.issue}</p>] : [])}</section>}
                          {hubs.filter(hub => !phone || (hub.registry === 'ok' && hub.catalog.some(row => matches(row.name)))).map(hub => <section key={hub.profile} aria-label={`公共目录 ${hubName(hub)}`}>
                            <h2>公共目录{severalHubs || hub.builtin ? ` · ${hubName(hub)}` : ''}</h2>
                            {hub.registry !== 'ok' ? <p className="wf-muted" role="note">{hub.issue}</p>
                              : hub.catalog.filter(row => matches(row.name)).length ? scopeGroups(hub, hub.catalog.filter(row => matches(row.name))).map(group =>
                                <div key={group.key} className="wf-group" data-scope={group.key}><h3>{group.label}</h3>
                                  <ul>{group.rows.map(row => publicButton(hub, row))}</ul></div>)
                                : <p className="wf-muted">{term ? '没有匹配的公共工作流' : '这个 AIHub 还没有公共工作流'}</p>}
                          </section>)}
                          {(!phone || local.length > 0) && <section aria-label="本地工作流"><h2>本地 · 仅本主机</h2>
                            {local.length ? <ul>{local.map(rowButton)}</ul> : <p className="wf-muted">{term ? '没有匹配的本地工作流' : '这个工作空间没有本地工作流'}</p>}</section>}
                          {!phone && (drafts.length > 0 || !term) && <section aria-label="草稿"><h2>草稿</h2>
                            {drafts.length ? <ul>{drafts.map(draftButton)}</ul> : <p className="wf-muted">没有草稿</p>}</section>}
                          {/* Deleted public workflows: every version still readable and clonable; folded, open while a search finds one. */}
                          {deletedCount > 0 && <section aria-label="已删除"><details className="wf-deleted" open={term ? true : undefined}>
                            <summary><h2>已删除（{deletedCount}）</h2></summary>
                            <ul>{hubs.flatMap(hub => hub.deleted.filter(row => matches(row.name)).map(row => publicButton(hub, row)))}</ul>
                          </details></section>}
                        </nav>}
                  </div>
                  <div className="work-detail wf-detail-pane">
                    {selectedRow ? <WorkflowDetail key={`${selectedRow.source}:${selectedRow.name}`} row={selectedRow} workspace={workspace}
                      onBack={() => setSelection(undefined)}
                      onCopy={phone ? undefined : () => setCreating({ name: selectedRow.source === 'workspace' ? selectedRow.name : `${selectedRow.name}-copy`,
                        from: { source: selectedRow.source, lane: selectedRow.name } })} />
                      : selectedHub && selection?.kind === 'public' ? <PublicWorkflowDetail key={`${selectedHub.profile}:${selection.name}`} hub={selectedHub}
                        name={selection.name} workspace={workspace} onBack={() => setSelection(undefined)}
                        onClone={phone ? undefined : version => setCreating({ name: `${selection.name}-copy`,
                          from: { source: 'public', profile: selectedHub.profile, name: selection.name, version } })}
                        onEdit={phone ? undefined : version => setCreating({ name: selection.name,
                          from: { source: 'public', profile: selectedHub.profile, name: selection.name, version } })}
                        onInstall={phone ? undefined : version => setInstalling({ hub: selectedHub, name: selection.name, version })}
                        onChanged={phone ? undefined : refresh} />
                      : list && <EmptyState>选择一个工作流查看它的步骤图、步骤与文档。</EmptyState>}
                  </div>
                </div>
              </>}
    </div>
    {creating && workspace && list && <CreateWorkflow workspace={workspace} list={list} initial={creating}
      onClose={() => setCreating(undefined)} onCreated={(id, background) => {
        // A draft made after its dialog closed is only listed: the page stays where the owner went.
        if (!background) {
          setCreating(undefined);
          setSelection({ kind: 'draft', id });
        }
        refresh();
      }} />}
    {installing && workspace && <InstallDialog profile={installing.hub.profile} hub={hubName(installing.hub)} name={installing.name}
      version={installing.version} projects={installable(installing.hub, installing.name)} workspace={workspace}
      onClose={() => setInstalling(undefined)} onDone={() => { setInstalling(undefined); refresh(); }} />}
    {migrating && workspace && list && <MigrateLane workspace={workspace} lane={migrating}
      hubs={hubs.filter(hub => hub.registry === 'ok' && !list.migration.find(row => row.lane === migrating)?.published.includes(hub.profile))}
      onClose={() => setMigrating(undefined)} onDone={() => { setMigrating(undefined); refresh(); }} />}
  </main>;
}

/**
 * A catalog by scope: the global workflows, then each project's (the workspace's own projects first, 「本项目」); an AIHub
 * lists only the project workflows the page's key may read.
 */
function scopeGroups(hub: HubView, rows: readonly PublicRow[]) {
  const mapped = hub.projects.map(project => project.project);
  const projects = [...new Set(rows.flatMap(row => row.project ? [row.project] : []))]
    .sort((a, b) => Number(mapped.includes(b)) - Number(mapped.includes(a)) || a.localeCompare(b));
  return [
    ...rows.some(row => row.scope === 'global') ? [{ key: 'global', label: '全局', rows: rows.filter(row => row.scope === 'global') }] : [],
    ...projects.map(project => ({ key: `project:${project}`, label: `${mapped.includes(project) ? '本项目' : '项目'} · ${project}`,
      rows: rows.filter(row => row.project === project) })),
  ];
}

type Origin = string;
const originOf = (from: DraftSource): Origin => from.source === 'blank' ? 'blank'
  : from.source === 'public' ? `public:${from.profile}:${from.name}` : `${from.source}:${from.lane}`;

/**
 * 新建工作流: a name and where it starts — blank, a copy of a built-in lane (a clone), of a local lane (under its own
 * name too: publishing it moves it to AIHub) or of a public workflow (under its own name its next version — its
 * publisher's —, under another a clone). A clone looser than the default access is made only once that is confirmed
 * here (OD-AM15). Closing it while the draft is being made lets that write finish; a toast then says how it ended.
 */
function CreateWorkflow({ workspace, list, initial, onClose, onCreated }: {
  workspace: string; list: WorkflowList; initial: { name: string; from: DraftSource };
  onClose: () => void; onCreated: (id: string, closed: boolean) => void;
}) {
  const closed = useClosed();
  const [name, setName] = useState(initial.name);
  const [from, setFrom] = useState(originOf(initial.from));
  const [looser, setLooser] = useState<Looser[]>();
  const [confirmed, setConfirmed] = useState(false);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  const value = name.trim();
  const publicNames = new Map(list.hubs.flatMap(hub => [...hub.catalog, ...hub.deleted].map(row => [row.name, row] as const)));
  const [kind, ...rest] = from.split(':');
  const source: DraftSource = kind === 'public' ? { source: 'public', profile: rest[0], name: rest.slice(1).join(':'),
    ...(initial.from.source === 'public' && originOf(initial.from) === from && initial.from.version ? { version: initial.from.version } : {}) }
    : kind === 'builtin' || kind === 'workspace' ? { source: kind, lane: rest.join(':') } : { source: 'blank' };
  const continuing = source.source === 'public' && source.name === value;
  const owner = publicNames.get(value);
  const problem = !value ? undefined : !laneName.test(value) ? '名称须以小写字母开头，只含小写字母、数字和 -，最多 40 个字符。'
    : list.builtin.some(row => row.name === value) ? '与内置工作流同名：内置的优先，同名的工作流永远不会运行。'
      : continuing && owner && !owner.mine ? `${value} 不是你发布的：只有原发布者能加版本，请换一个名字克隆。`
        : !continuing && owner ? `AIHub 上已有公共工作流 ${value}（名字不会复用）：请换一个名字。` : undefined;
  async function create() {
    setState({ sending: true });
    try {
      const draft = await createDraft({ workspace, name: value, from: source, ...(looser && confirmed ? { confirmRelaxations: true } : {}) });
      if (closed.current) toast(`已新建草稿 ${value}`);
      onCreated(draft.id, closed.current);
    } catch (error) {
      const code = error instanceof HostError ? error.code : undefined;
      if (code === 'relaxations' && error instanceof HostError && !closed.current) {
        setLooser((Array.isArray(error.body.looser) ? error.body.looser : []) as Looser[]);
        setConfirmed(false);
        setState({});
        return;
      }
      const refusal = code === 'name-builtin' ? '与内置工作流同名。' : code === 'registry-absent' ? error instanceof HostError ? error.message : '' : undefined;
      if (closed.current) toast(refusal ? `没有新建草稿 ${value}：${refusal}` : `新建草稿 ${value} 出错：${errorText(error)}`, { tone: 'error' });
      else setState({ error: refusal ?? `无法新建草稿：${errorText(error)}` });
    }
  }
  return <Dialog title="新建工作流" onClose={onClose}
    onSubmit={() => { if (value && !problem && !state.sending && (!looser || confirmed)) void create(); }} footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="primary" type="submit" disabled={!value || Boolean(problem) || Boolean(state.sending) || Boolean(looser && !confirmed)}>
        {state.sending ? '正在新建…' : '新建草稿'}</Button>
    </>}>
    <Field label="名称" hint="工单的「工作流」里显示这个名字；发布到 AIHub 后名字全局唯一。" error={problem}>
      <input aria-label="名称" value={name} spellCheck={false} autoComplete="off" data-autofocus="" placeholder="例如 docs-review"
        onChange={event => setName(event.target.value)} /></Field>
    <Field label="起点"><select aria-label="起点" value={from} onChange={event => { setFrom(event.target.value); setLooser(undefined); }}>
      <option value="blank">空白（一个步骤）</option>
      {list.builtin.length > 0 && <optgroup label="克隆内置工作流">{list.builtin.map(row => <option key={row.name} value={`builtin:${row.name}`}>{row.name}</option>)}</optgroup>}
      {list.hubs.filter(hub => hub.catalog.length || hub.deleted.length).map(hub => <optgroup key={hub.profile} label={`公共工作流 · ${hubName(hub)}`}>
        {[...hub.catalog, ...hub.deleted].map(row => <option key={row.name} value={`public:${hub.profile}:${row.name}`}>
          {`${row.name} v${row.latest}${row.status === 'deleted' ? '（已删除）' : ''}`}</option>)}</optgroup>)}
      {list.local.length > 0 && <optgroup label="复制本地工作流">{list.local.map(row => <option key={row.name} value={`workspace:${row.name}`}>{row.name}</option>)}</optgroup>}
    </select></Field>
    <p className="wf-muted">草稿保存在本主机上，发布到 AIHub 前不影响任何工单。工作流不能是 epic 类；可以带 <code>scripts/*.py</code>，发布时须逐个审阅。</p>
    {looser && <section className="wf-publish-section" aria-label="放宽项">
      <p className="wf-error">这个起点有比默认宽松的步骤权限，确认后才能克隆：</p>
      <ul>{looser.map(item => <li key={`${item.step}:${item.key}`}>{looserText(item)}</li>)}</ul>
      <label className="wf-review-all"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />我已确认这些放宽项</label>
    </section>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}

/**
 * 发布到 AIHub 并安装 (the one-time migration, inv/dev31/workflow-design.md §5.9): a local lane the old editor published,
 * reviewed as a publish to the chosen AIHub (a new public workflow, v1) and installed into the chosen mapped projects.
 * The local lane is left as it is. Transition: goes when the host's migration routes go (dev.30 rollback window closed).
 */
function MigrateLane({ workspace, lane, hubs, onClose, onDone }: {
  workspace: string; lane: string; hubs: readonly HubView[]; onClose: () => void; onDone: () => void;
}) {
  const closed = useClosed();
  const [profile, setProfile] = useState(hubs[0]?.profile ?? '');
  // Its scope, as for a publish: a project of the workspace's by default (installed there with v1), global only when chosen.
  const [scope, setScope] = useState<{ scope: 'global' | 'project'; project?: string }>();
  const [preview, setPreview] = useState<{ key: string; value?: MigrationPreview; error?: string }>();
  const [projects, setProjects] = useState<ReadonlySet<string>>(new Set());
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const [reviewed, setReviewed] = useState(false);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; stale?: true }>({});
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    if (!profile) return;
    const controller = new AbortController();
    setPreview({ key: profile });
    readMigration(workspace, lane, profile, scope ?? {}, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setPreview({ key: profile, value });
      setProjects(new Set(value.project ? [value.project] : value.projects));
      setConfirmed(new Set());
      setReviewed(false);
    }, error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) outage.lost();
      else setPreview({ key: profile, error: errorText(error) });
    });
    return () => controller.abort();
  }, [workspace, lane, profile, scope?.scope, scope?.project, outage.again]);
  const current = preview?.key === profile ? preview.value : undefined;
  const items = current ? reviewChecklist(current.review) : [];
  const ready = Boolean(current?.ok) && reviewed && items.every(item => confirmed.has(item.id)) && !state.sending;
  async function migrate() {
    if (!current) return;
    setState({ sending: true });
    try {
      const done = await migrateLane({ workspace, lane, profile, projects: current.project ? [current.project] : [...projects], contentHash: current.contentHash,
        reviewHash: current.reviewHash, confirmRelaxations: current.looser.length > 0, scope: current.scope, ...current.project ? { project: current.project } : {} });
      toast(`已发布 ${lane} v${done.version}${done.installed.length ? `，安装到 ${done.installed.join('、')}` : ''}` +
        `${done.failed.length ? `；没装上：${done.failed.map(item => `${item.project}（${item.reason}）`).join('、')}` : ''}`, done.failed.length ? { tone: 'error' } : undefined);
      if (!closed.current) onDone();
    } catch (error) {
      const fresh = stalePreview(error);
      if (!closed.current && fresh) {
        setPreview({ key: profile, value: migrationPreviewOf(fresh) });
        setConfirmed(new Set());
        setReviewed(false);
        setState({ stale: true });
        return;
      }
      const words = writeRefused(error) ? `没有发布 ${lane}：${error.message}` : `无法确认 ${lane} 是否已发布，请刷新核对：${errorText(error)}`;
      if (closed.current) toast(words, { tone: 'error' });
      else setState({ error: words });
    }
  }
  const hub = hubs.find(row => row.profile === profile);
  return <Dialog title={`发布 ${lane} 到 AIHub 并安装`} size="large" className="wf-publish" onClose={onClose} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" disabled={!ready} onClick={() => void migrate()}>{state.sending ? '正在发布…' : '发布并安装'}</Button>
  </>}>
    <p className="wf-muted">本地工作流 <code>{lane}</code> 由旧版编辑器发布过。这里把它发布为 AIHub 上的工作流 v1，并安装到项目；工作空间里的本地工作流不动。</p>
    {hubs.length > 1 && <Field label="发布到"><select aria-label="发布到" value={profile} disabled={Boolean(state.sending)}
      onChange={event => setProfile(event.target.value)}>{hubs.map(row => <option key={row.profile} value={row.profile}>{hubName(row)}</option>)}</select></Field>}
    {preview?.key === profile && preview.error ? <ErrorDetail>{`无法生成预览：${preview.error}`}</ErrorDetail>
      : !current ? <p className="wf-muted" role="status">正在校验 {lane}…</p> : <>
        {state.stale && <p className="wf-error" role="alert">本地工作流或 AIHub 在审阅期间变了，下面是新的预览，请重新审阅。</p>}
        {current.blockers.map(item => <p key={item} className="wf-error" role="alert">不能发布：{item}</p>)}
        <fieldset className="wf-publish-section wf-scope"><legend>范围</legend>
          {current.projects.map(project => <label key={project} className="wf-review-all"><input type="radio" name="wf-migrate-scope"
            checked={current.project === project} disabled={Boolean(state.sending)} onChange={() => setScope({ scope: 'project', project })} />
            项目 {project}：只有项目成员看得到，发布即安装到这个项目</label>)}
          <label className="wf-review-all"><input type="radio" name="wf-migrate-scope" checked={current.scope === 'global'} disabled={Boolean(state.sending)}
            onChange={() => setScope({ scope: 'global' })} />全局：{hub ? hubName(hub) : profile} 上所有人看得到</label>
        </fieldset>
        {current.scope === 'global' && <fieldset className="wf-publish-section"><legend>安装到项目（{hub ? hubName(hub) : profile}）</legend>
          {current.projects.map(project => <label key={project} className="wf-review-all"><input type="checkbox" checked={projects.has(project)}
            disabled={Boolean(state.sending)} onChange={event => setProjects(previous => {
              const next = new Set(previous);
              if (event.target.checked) next.add(project); else next.delete(project);
              return next;
            })} />{project}</label>)}
        </fieldset>}
        {current.looser.length > 0 && <section className="wf-publish-section" aria-label="放宽项">
          <p className="wf-error">它有比默认宽松的步骤权限，发布并安装即确认：</p>
          <ul>{current.looser.map(item => <li key={`${item.step}:${item.key}`}>{looserText(item)}</li>)}</ul>
        </section>}
        <section aria-label="需要逐项确认" className="wf-publish-section">
          <h3>需要逐项确认（{items.length}）</h3>
          {items.length ? <ul className="wf-review-items">{items.map(item => <li key={item.id} data-kind={item.kind}>
            <label><input type="checkbox" checked={confirmed.has(item.id)} disabled={Boolean(state.sending)} aria-label={`已审阅 ${item.title}`}
              onChange={event => setConfirmed(previous => {
                const next = new Set(previous);
                if (event.target.checked) next.add(item.id); else next.delete(item.id);
                return next;
              })} />
              <span><strong>{item.kind === 'script' ? '脚本 ' : '高风险 '}{item.title}</strong><small>{item.detail}</small></span></label>
            {item.kind === 'script' && item.content !== undefined && <pre className="wf-script">{item.content}</pre>}
          </li>)}</ul> : <p className="wf-muted">没有脚本和高风险项。</p>}
        </section>
        <section aria-label="全部文件" className="wf-publish-section"><h3>全部文件</h3><DiffView files={current.diff} label="迁移内容" /></section>
        <label className="wf-review-all"><input type="checkbox" checked={reviewed} disabled={Boolean(state.sending) || !current.ok}
          onChange={event => setReviewed(event.target.checked)} />我已审阅以上全部内容</label>
      </>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
