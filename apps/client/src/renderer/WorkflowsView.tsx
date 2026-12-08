import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { onHostNotice } from '../shared/page-stream.ts';
import { ChoiceSelect, ListSearch } from './CheckboxSelect.tsx';
import { useClientState } from './client-state.ts';
import { addWorkspaceElsewhere, usePhone } from './mobile-shell.ts';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { connectionLost, HostError, writeRefused } from './host-login.ts';
import { createDraft, hubName, listWorkflows, migrateLane, migrationPreviewOf, readMigration, stalePreview } from './workflow-client.ts';
import type { DraftRow, DraftSource, HubView, InstallRow, Looser, MigrationPreview, WorkflowList, WorkflowRow } from './workflow-client.ts';
import { PublicWorkflowDetail, WorkflowDetail } from './workflow-detail.tsx';
import { WorkflowEditor } from './workflow-editor.tsx';
import type { RenderChat } from './workflow-editor.tsx';
import { InstallDialog, looserText } from './workflow-install.tsx';
import { LaneAnalysisDialog } from './workflow-analysis.tsx';
import { openingOf } from './lane-analysis-client.ts';
import type { AnalysisPlace, Suggestion } from './lane-analysis-client.ts';
import { WorkflowMarket } from './workflow-market.tsx';
import { LaneInitButton } from './lane-init.tsx';
import { reviewChecklist } from './workflow-model.ts';
import { DiffView, HostCatalogs } from './workflow-parts.tsx';
import { useWorkstationSettings } from './settings/workstation-settings-client.ts';
import './list-filters.css';
import './work-items-view.css';
import './workflow-view.css';
import { useAfterOutage, useReadAgain } from './after-outage.ts';

type ConnectionAction = { label: string; run: () => void };
type Selection = { kind: 'lane'; source: WorkflowRow['source']; name: string } | { kind: 'public'; profile: string; name: string } | { kind: 'draft'; id: string };
/** The lane name rule of the host and the authoring skill (WFS §0). */
const laneName = /^[a-z][a-z0-9-]{0,39}$/;
/** What a draft starts from, and when it improves a lane: why its source is what it is, and its conversation's opening text. */
type Creating = { name: string; from: DraftSource; note?: string; opening?: string };
/** A lane under analysis: where it comes from decides how 改进 makes its draft. */
type Analyzing = { lane: string; source: 'builtin' } | { lane: string; source: 'workspace' } | { lane: string; source: 'public'; profile: string; mine: boolean; latest: number; publisher: string };

/** `<lane>-<project>`, made a lane name: a copy improved for one project. */
export function copyName(lane: string, project: string): string {
  const name = `${lane}-${project.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`.replace(/-+/g, '-').slice(0, 40).replace(/-$/, '');
  return laneName.test(name) ? name : `${lane}-copy`.slice(0, 40);
}

/** The draft 改进 makes for an analyzed lane: continue it when it is the owner's, else a copy; the note says which. */
export function improveDraft(target: Analyzing, project: string, suggestions: readonly Suggestion[]): Creating {
  const opening = openingOf(target.lane, suggestions);
  if (target.source === 'builtin') {
    return { name: copyName(target.lane, project), from: { source: 'builtin', lane: target.lane }, opening,
      note: `内置工作流只读，改进做成副本。以后内置工作流 ${target.lane} 升级不会自动带到这个副本；发布后，新工单要选新名字才会用它。` };
  }
  if (target.source === 'workspace') {
    return { name: target.lane, from: { source: 'workspace', lane: target.lane }, opening,
      note: `本地工作流复制为草稿。发布并安装后，同名的公共工作流代替本地的 ${target.lane}。` };
  }
  if (target.mine) return { name: target.lane, from: { source: 'public', profile: target.profile, name: target.lane, version: target.latest }, opening };
  return { name: copyName(target.lane, project), from: { source: 'public', profile: target.profile, name: target.lane, version: target.latest }, opening,
    note: `${target.lane} 由 ${target.publisher || '别人'} 发布，只有原发布者能加版本：改进做成副本，原作者以后的更新不会自动带过来。` };
}

const searchIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  strokeLinejoin="round" aria-hidden="true"><path d="M7 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm3-1 3 3" /></svg>;
const plusIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  aria-hidden="true"><path d="M8 3.4v9.2M3.4 8h9.2" /></svg>;

/** Why nothing can be published from a workspace: no AIHub mapped, or none that supports public workflows. */
export function publishBlockedBy(hubs: readonly HubView[]): string | undefined {
  if (!hubs.length) return '这个工作空间没有映射 AIHub，无法发布。';
  if (!hubs.some(hub => hub.registry === 'ok')) return hubs.find(hub => hub.issue)?.issue ?? '无法读取 AIHub 的公共工作流，暂时不能发布。';
}

/**
 * 工作流 (dev.28 WF design §2; since dev.31 the AIHub workflow registry, inv/dev31/workflow-design.md §5.8): the lanes a
 * workspace's work items can run, in two lists — 内置 (the host Bundle's, read-only) and 已安装 (each mapped AIHub's lane
 * installs, every project's: the version, a newer one, its author's delete; and the workspace's local lanes,
 * `.polyforge/workflows/<lane>/`, marked 本地: kept by hand, runnable only on a host that maps it) — and below them the
 * drafts the host keeps. 工作流市场 lists every lane of the mapped AIHubs and of the public AIHub's market, to view and
 * install. A draft opens the editor: the AI conversation beside its live DAG, checks, tests and 「发布到 AIHub」. A
 * public workflow is cloned, installed or (by its publisher or an admin) deleted from its detail. A phone (the phone
 * apps, or a browser at the phone layout) only reads: no new workflow, clone, install, delete or
 * migration, and a draft opens read-only.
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
  // This page reads its own host: its Harness catalogs name the step tables' models.
  const catalogs = useWorkstationSettings(blocked ? undefined : 'page', !blocked).harnessCatalogs;
  const [picked, setPicked] = useState<string>();
  const known = (path?: string) => path && workspaces?.some(row => row.path === path) ? path : undefined;
  const workspace = known(picked) ?? known(initialWorkspace) ?? known(clientState.dataWorkspace) ?? workspaces?.[0]?.path;
  const [read, setRead] = useState<{ key: string; value?: WorkflowList; error?: string }>();
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Selection>();
  const [creating, setCreating] = useState<Creating>();
  const [analyzing, setAnalyzing] = useState<Analyzing>();
  // The drafts started from an analysis (this page's): their opening text, and after a publish the install that makes it used.
  const [improving, setImproving] = useState<ReadonlyMap<string, string>>(new Map());
  const [installing, setInstalling] = useState<{ hub: HubView; name: string; version: number }>();
  const [migrating, setMigrating] = useState<string>();
  const [marketOpen, setMarketOpen] = useState(false);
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
  // Where a lane can be analyzed: each project the workspace maps on an AIHub with the registry (a public lane: its own AIHub's).
  const placesOf = (profile?: string): AnalysisPlace[] => !workspace ? [] : hubs.filter(hub => hub.registry === 'ok' && (!profile || hub.profile === profile))
    .flatMap(hub => hub.projects.map(project => ({ workspace, profile: hub.profile, project })));
  const analysisPlaces = analyzing ? placesOf(analyzing.source === 'public' ? analyzing.profile : undefined) : [];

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
        {row.source === 'workspace' && <small className="wf-badge" data-tone="blue" title="只在映射这个工作空间的主机上运行">本地</small>}
        {row.source === 'builtin' && <small className="wf-badge" title="随这台主机的工作流目录提供">内置</small>}
        {row.steps !== null && <small>{row.steps} 步</small>}
        {row.shadowed ? <small className="wf-badge" data-tone="red">被内置遮蔽</small>
          : row.ok === false ? <small className="wf-badge" data-tone="red">校验失败 {row.errors}</small>
            : row.ok === null ? <small className="wf-badge">未校验</small> : null}
      </span>
    </button>
  </li>;
  const installButton = (hub: HubView, row: InstallRow) => <li key={`${hub.profile}:${row.name}`}>
    <button type="button" className="wf-row" data-installed={row.name} data-profile={hub.profile} aria-pressed={selected('public', `${hub.profile}\0${row.name}`)}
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
  const installed = hubs.flatMap(hub => hub.registry !== 'ok' ? [] : [{ hub, rows: hub.installs.filter(row => matches(row.name)) }]);
  const installedCount = installed.reduce((n, group) => n + group.rows.length, 0) + local.length;

  const editing = selection?.kind === 'draft';
  // A phone reads only (owner 12-04 Q4) and shows what there is (polyforge#318 F-B1): no page description, no drafts.
  return <HostCatalogs.Provider value={catalogs}><main ref={page} className="work-workspace wf-page" aria-labelledby={label} tabIndex={-1}
    data-editing={editing || undefined} data-phone={phone || undefined}>
    <div className="work-content wf-content">
      <span className="shell-visually-hidden" id={label}>工作流</span>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>{blocked}</EmptyState>
        : workspaces && !workspaces.length ? <EmptyState actions={onAddWorkspace && <Button onClick={onAddWorkspace}>添加工作空间</Button>}>
          尚未添加工作空间：工作流按工作空间查看，它映射的 AIHub 与项目决定可选的公共工作流。
          {phone && <><br /><span>{addWorkspaceElsewhere}</span></>}</EmptyState>
          : !workspace ? <p className="wf-muted" role="status">正在读取工作空间…</p>
            : editing ? <WorkflowEditor key={selection.id} draftId={selection.id} readOnly={phone} renderChat={renderChat} opening={improving.get(selection.id)}
              publishBlocked={list ? publishBlockedBy(list.hubs) : undefined}
              onBack={() => { setSelection(undefined); refresh(); }}
              onGone={() => {
                // The draft may be gone after the owner left it (a discard that ended late): only its own selection goes.
                const id = selection.id;
                setSelection(current => current?.kind === 'draft' && current.id === id ? undefined : current);
                refresh();
              }}
              onPublished={(name, profile, version) => {
                // An improved lane is used once installed: its new version is offered for install at once.
                const installed = hubs.find(hub => hub.profile === profile)?.installs.find(row => row.name === name);
                const hub = hubs.find(row => row.profile === profile);
                if (improving.has(selection.id) && hub && installed && installed.version < version) setInstalling({ hub, name, version });
                setSelection({ kind: 'public', profile, name });
                refresh();
              }} />
              : <>
                <header className="work-page-head">
                  <div>
                    <h1>工作流</h1>
                    {/* the list's badges name the sources (内置, 本地, an install's version): not said again here */}
                    {!phone && <p>工单按工作流执行。</p>}
                  </div>
                  <div className="wf-head-actions">
                    {list && <Button className="wf-market-open" onClick={() => setMarketOpen(true)}>工作流市场</Button>}
                    {!phone && list && <Button kind="primary" className="work-create-open" icon={plusIcon}
                      onClick={() => setCreating({ name: '', from: { source: 'blank' } })}>新建工作流</Button>}
                  </div>
                </header>
                {list?.issue && <div className="work-notice"><p role="note">{list.issue}</p></div>}
                {!phone && offered.length > 0 && <div className="work-notice wf-migration" role="note">
                  <p>这些本地工作流由旧版编辑器发布过，可以一次性发布到 AIHub 并安装给所有项目（不会自动搬，本地的不动）：</p>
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
                          <section aria-label="全部工作流"><h2>全部</h2>
                            {builtin.length + installedCount > 0 ? <>
                              {builtin.length > 0 && <ul>{builtin.map(rowButton)}</ul>}
                              {installed.filter(group => group.rows.length).map(group => severalHubs
                                ? <div key={group.hub.profile} className="wf-group"><h3>{hubName(group.hub)}</h3><ul>{group.rows.map(row => installButton(group.hub, row))}</ul></div>
                                : <ul key={group.hub.profile}>{group.rows.map(row => installButton(group.hub, row))}</ul>)}
                              {local.length > 0 && <ul>{local.map(rowButton)}</ul>}
                            </> : term ? <p className="wf-muted">没有匹配的工作流</p>
                              : <div className="wf-empty-lanes"><p className="wf-muted">还没有工作流：主机不自带工作流，初始化车道从工作流市场安装这个版本的官方工作流。</p>
                                {!phone && <LaneInitButton size="small" onDone={refresh} />}</div>}
                            {hubs.flatMap(hub => hub.registry !== 'ok' && hub.issue ? [<p key={hub.profile} className="wf-muted" role="note">{hub.issue}</p>] : [])}</section>
                          {!phone && (drafts.length > 0 || !term) && <section aria-label="草稿"><h2>草稿</h2>
                            {drafts.length ? <ul>{drafts.map(draftButton)}</ul> : <p className="wf-muted">没有草稿</p>}</section>}
                        </nav>}
                  </div>
                  <div className="work-detail wf-detail-pane">
                    {selectedRow ? <WorkflowDetail key={`${selectedRow.source}:${selectedRow.name}`} row={selectedRow} workspace={workspace}
                      onBack={() => setSelection(undefined)}
                      onAnalyze={placesOf().length ? () => setAnalyzing({ lane: selectedRow.name, source: selectedRow.source }) : undefined}
                      onCopy={phone ? undefined : () => setCreating({ name: selectedRow.source === 'workspace' ? selectedRow.name : `${selectedRow.name}-copy`,
                        from: { source: selectedRow.source, lane: selectedRow.name } })} />
                      : selectedHub && selection?.kind === 'public' ? <PublicWorkflowDetail key={`${selectedHub.profile}:${selection.name}`} hub={selectedHub}
                        name={selection.name} workspace={workspace} onBack={() => setSelection(undefined)}
                        onClone={phone ? undefined : version => setCreating({ name: `${selection.name}-copy`,
                          from: { source: 'public', profile: selectedHub.profile, name: selection.name, version } })}
                        onEdit={phone ? undefined : version => setCreating({ name: selection.name,
                          from: { source: 'public', profile: selectedHub.profile, name: selection.name, version } })}
                        onInstall={phone ? undefined : version => setInstalling({ hub: selectedHub, name: selection.name, version })}
                        onAnalyze={placesOf(selectedHub.profile).length ? workflow => setAnalyzing({ lane: selection.name, source: 'public', profile: selectedHub.profile,
                          mine: workflow.mine, latest: workflow.latest, publisher: workflow.publisher }) : undefined}
                        onChanged={phone ? undefined : refresh} />
                      : list && <EmptyState>选择一个工作流查看它的步骤图、步骤与文档。</EmptyState>}
                  </div>
                </div>
              </>}
    </div>
    {creating && workspace && list && <CreateWorkflow workspace={workspace} list={list} initial={creating}
      onClose={() => setCreating(undefined)} onCreated={(id, background) => {
        const opening = creating.opening;
        if (opening) setImproving(current => new Map(current).set(id, opening));
        // A draft made after its dialog closed is only listed: the page stays where the owner went.
        if (!background) {
          setCreating(undefined);
          setSelection({ kind: 'draft', id });
        }
        refresh();
      }} />}
    {analyzing && analysisPlaces.length > 0 && <LaneAnalysisDialog key={analyzing.lane} lane={analyzing.lane} places={analysisPlaces} readOnly={phone}
      onClose={() => setAnalyzing(undefined)}
      onImprove={phone ? undefined : (place, suggestions) => {
        setAnalyzing(undefined);
        setCreating(improveDraft(analyzing, place.project, suggestions));
      }} />}
    {installing && workspace && <InstallDialog profile={installing.hub.profile} hub={hubName(installing.hub)} name={installing.name}
      version={installing.version} workspace={workspace}
      onClose={() => setInstalling(undefined)} onDone={() => { setInstalling(undefined); refresh(); }} />}
    {marketOpen && workspace && list && <WorkflowMarket workspace={workspace} readOnly={phone} onClose={() => setMarketOpen(false)}
      onView={(profile, name) => { setMarketOpen(false); setSelection({ kind: 'public', profile, name }); }}
      onInstall={(profile, name, version) => {
        const hub = hubs.find(row => row.profile === profile);
        setMarketOpen(false);
        if (hub) setInstalling({ hub, name, version });
      }}
      onChanged={refresh} />}
    {migrating && workspace && list && <MigrateLane workspace={workspace} lane={migrating}
      hubs={hubs.filter(hub => hub.registry === 'ok' && !list.migration.find(row => row.lane === migrating)?.published.includes(hub.profile))}
      onClose={() => setMigrating(undefined)} onDone={() => { setMigrating(undefined); refresh(); }} />}
  </main></HostCatalogs.Provider>;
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
  workspace: string; list: WorkflowList; initial: Creating;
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
  return <Dialog title={initial.opening ? '改进工作流' : '新建工作流'} onClose={onClose}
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
    {initial.note && <p className="wf-notice" role="note">{initial.note}</p>}
    {initial.opening && <p className="wf-muted">新建后打开编辑器，选中的改进意见已放在 AI 对话的输入框里，看过再发送。</p>}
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
 * reviewed as a publish to the chosen AIHub (a new public workflow, v1) and installed for every project of it.
 * The local lane is left as it is. Transition: goes when the host's migration routes go (dev.30 rollback window closed).
 */
function MigrateLane({ workspace, lane, hubs, onClose, onDone }: {
  workspace: string; lane: string; hubs: readonly HubView[]; onClose: () => void; onDone: () => void;
}) {
  const closed = useClosed();
  const [profile, setProfile] = useState(hubs[0]?.profile ?? '');
  const [preview, setPreview] = useState<{ key: string; value?: MigrationPreview; error?: string }>();
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const [reviewed, setReviewed] = useState(false);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; stale?: true }>({});
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    if (!profile) return;
    const controller = new AbortController();
    setPreview({ key: profile });
    readMigration(workspace, lane, profile, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setPreview({ key: profile, value });
      setConfirmed(new Set());
      setReviewed(false);
    }, error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) outage.lost();
      else setPreview({ key: profile, error: errorText(error) });
    });
    return () => controller.abort();
  }, [workspace, lane, profile, outage.again]);
  const current = preview?.key === profile ? preview.value : undefined;
  const items = current ? reviewChecklist(current.review) : [];
  const ready = Boolean(current?.ok) && reviewed && items.every(item => confirmed.has(item.id)) && !state.sending;
  async function migrate() {
    if (!current) return;
    setState({ sending: true });
    try {
      const done = await migrateLane({ workspace, lane, profile, contentHash: current.contentHash, reviewHash: current.reviewHash,
        confirmRelaxations: current.looser.length > 0 });
      toast(`已发布 ${lane} v${done.version}，所有项目都可以选它`);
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
  return <Dialog title={`发布 ${lane} 到 AIHub 并安装`} size="large" className="wf-publish" onClose={onClose} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" disabled={!ready} onClick={() => void migrate()}>{state.sending ? '正在发布…' : '发布并安装'}</Button>
  </>}>
    <p className="wf-muted">本地工作流 <code>{lane}</code> 由旧版编辑器发布过。这里把它发布为 AIHub 上的工作流 v1，并安装给所有项目；工作空间里的本地工作流不动。</p>
    {hubs.length > 1 && <Field label="发布到"><select aria-label="发布到" value={profile} disabled={Boolean(state.sending)}
      onChange={event => setProfile(event.target.value)}>{hubs.map(row => <option key={row.profile} value={row.profile}>{hubName(row)}</option>)}</select></Field>}
    {preview?.key === profile && preview.error ? <ErrorDetail>{`无法生成预览：${preview.error}`}</ErrorDetail>
      : !current ? <p className="wf-muted" role="status">正在校验 {lane}…</p> : <>
        {state.stale && <p className="wf-error" role="alert">本地工作流或 AIHub 在审阅期间变了，下面是新的预览，请重新审阅。</p>}
        {current.blockers.map(item => <p key={item} className="wf-error" role="alert">不能发布：{item}</p>)}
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
