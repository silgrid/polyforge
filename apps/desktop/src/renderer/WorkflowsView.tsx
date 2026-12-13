import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import { onHostNotice } from '../shared/page-stream.ts';
import { ChoiceSelect, ListSearch } from '@polyforge/ui/kit/components';
import { useClientState } from '@polyforge/ui/kit/state';
import { addWorkspaceElsewhere, usePhone } from '@polyforge/ui/kit/browser';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from '@polyforge/ui/kit/components';
import { connectionLost, HostError } from '@polyforge/ui/kit/browser';
import { createDraft, listWorkflows } from './workflow-client.ts';
import type { DraftRow, DraftSource, InstalledState, WorkflowList, WorkflowRow } from './workflow-client.ts';
import { installedStateText, WorkflowDetail } from './workflow-detail.tsx';
import { WorkflowEditor } from './workflow-editor.tsx';
import type { RenderChat } from './workflow-editor.tsx';
import { LaneAnalysisDialog } from './workflow-analysis.tsx';
import { openingOf } from './lane-analysis-client.ts';
import type { AnalysisPlace, Suggestion } from './lane-analysis-client.ts';
import { HostCatalogs } from './workflow-parts.tsx';
import { useWorkstationSettings } from '@polyforge/ui/kit/state';
import '@polyforge/ui/kit/components';
import './work-items-view.css';
import './workflow-view.css';
import { useReadAgain } from '@polyforge/ui/kit/browser';

type ConnectionAction = { label: string; run: () => void };
type Selection = { kind: 'lane'; source: WorkflowRow['source']; name: string } | { kind: 'draft'; id: string };
/** The lane name rule of the host and the authoring skill (WFS §0). */
const laneName = /^[a-z][a-z0-9-]{0,39}$/;
/** What a draft starts from, and when it improves a lane: why its source is what it is, and its conversation's opening text. */
type Creating = { name: string; from: DraftSource; note?: string; opening?: string };
/** A lane under analysis: where it comes from (and whether the host writes its installed lanes) decides how 改进 makes its draft. */
type Analyzing = { lane: string; source: 'builtin'; writable: boolean } | { lane: string; source: 'workspace' };

/** `<lane>-<project>`, made a lane name: a copy improved for one project. */
export function copyName(lane: string, project: string): string {
  const name = `${lane}-${project.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`.replace(/-+/g, '-').slice(0, 40).replace(/-$/, '');
  return laneName.test(name) ? name : `${lane}-copy`.slice(0, 40);
}

/** The draft 改进 makes for an analyzed lane: an installed lane is edited under its name where the host writes them, else copied. */
export function improveDraft(target: Analyzing, project: string, suggestions: readonly Suggestion[]): Creating {
  const opening = openingOf(target.lane, suggestions);
  if (target.source === 'builtin' && target.writable) {
    return { name: target.lane, from: { source: 'builtin', lane: target.lane }, opening,
      note: `改进已安装的 ${target.lane}：保存后替换它，新领的工单按改进后的版本运行。` };
  }
  if (target.source === 'builtin') {
    return { name: copyName(target.lane, project), from: { source: 'builtin', lane: target.lane }, opening,
      note: `这台主机的工作流来自开发检出，不能在页面保存：改进做成副本 ${copyName(target.lane, project)}。` };
  }
  return { name: copyName(target.lane, project), from: { source: 'workspace', lane: target.lane }, opening,
    note: `本地工作流复制为草稿，保存后成为这台主机上已安装的 ${copyName(target.lane, project)}；工作空间里的 ${target.lane} 不动。` };
}

/** The badge tone of each installed state: a waiting factory version stands out, an edit or the owner's own is marked. */
const stateTone: Record<InstalledState, string | undefined> = { factory: undefined, modified: 'blue', update: 'amber', user: 'blue', retired: undefined };

const searchIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  strokeLinejoin="round" aria-hidden="true"><path d="M7 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm3-1 3 3" /></svg>;
const plusIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  aria-hidden="true"><path d="M8 3.4v9.2M3.4 8h9.2" /></svg>;

/**
 * 工作流: the lanes a workspace's work items can run — 已安装 (this host's installed lanes, synced
 * from its release at each start: each with its state — 出厂, 已修改, 出厂版本有更新, 自建, 已不随主机发布 — and the
 * workspace's local lanes, `.polyforge/workflows/<lane>/`, marked 本地: kept by hand, runnable only on a host that maps
 * it) — and below them the drafts the host keeps. A draft opens the editor: the AI conversation beside its live DAG,
 * checks, tests and 「保存到已安装」. An installed lane is edited, copied, restored to its factory version, kept as edited
 * or (the owner's own) removed from its detail. A phone (the phone apps, or a browser at the phone layout) only reads:
 * no new workflow, edit, restore or removal, and a draft opens read-only.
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
  // The drafts started from an analysis (this page's): their opening text.
  const [improving, setImproving] = useState<ReadonlyMap<string, string>>(new Map());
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
  // Another page or the AI changed a lane or a draft of this workspace (WFS §4): read the list again — once the list
  // shows: the editor reads its own draft, and leaving it reads the list.
  const editingNow = useRef(false);
  editingNow.current = selection?.kind === 'draft';
  useEffect(() => onHostNotice(frame => {
    if (editingNow.current) return;
    if ((frame.type === 'workflows' || frame.type === 'workflow-draft') && frame.workspace === workspace) refresh();
  }), [workspace, refresh]);

  const current = read?.key === workspace ? read : undefined;
  const list = current?.value;
  const term = query.trim().toLocaleLowerCase();
  const matches = (...fields: string[]) => !term || fields.join(' ').toLocaleLowerCase().includes(term);
  const builtin = list?.builtin.filter(row => matches(row.name, row.description, ...row.stepIds)) ?? [];
  const local = list?.local.filter(row => matches(row.name, row.description, ...row.stepIds)) ?? [];
  const drafts = list?.drafts.filter(row => matches(row.lane)) ?? [];
  const writable = list?.writable === true;
  const selectedRow = selection?.kind === 'lane' ? (selection.source === 'builtin' ? list?.builtin : list?.local)?.find(row => row.name === selection.name) : undefined;
  // Where a lane can be analyzed: each project the workspace maps on an AIHub.
  const analysisPlaces: AnalysisPlace[] = !workspace ? [] : (list?.places ?? []).map(place => ({ workspace, ...place }));

  function pickWorkspace(path: string) {
    setPicked(path);
    setSelection(undefined);
    clientStore.update({ dataWorkspace: path });
  }

  const selected = (kind: Selection['kind'], key: string) => selection?.kind === kind &&
    (selection.kind === 'draft' ? selection.id : `${selection.source}\0${selection.name}`) === key;
  const rowButton = (row: WorkflowRow) => <li key={`${row.source}:${row.name}`}>
    <button type="button" className="wf-row" data-name={row.name} aria-pressed={selected('lane', `${row.source}\0${row.name}`)}
      onClick={() => setSelection({ kind: 'lane', source: row.source, name: row.name })}>
      <span className="wf-row-text"><strong>{row.name}</strong><small>{row.description || (row.source === 'builtin' ? '已安装的工作流' : '本地工作流')}</small></span>
      <span className="wf-row-meta">
        {row.source === 'workspace' && <small className="wf-badge" data-tone="blue" title="只在映射这个工作空间的主机上运行">本地</small>}
        {row.source === 'builtin' && <small className="wf-badge" data-tone={stateTone[row.state ?? 'factory']} title="装在这台主机上">
          {row.state ? installedStateText[row.state] : '已安装'}</small>}
        {row.steps !== null && <small>{row.steps} 步</small>}
        {row.shadowed ? <small className="wf-badge" data-tone="red">被已安装的遮蔽</small>
          : row.ok === false ? <small className="wf-badge" data-tone="red">校验失败 {row.errors}</small>
            : row.ok === null ? <small className="wf-badge">未校验</small> : null}
      </span>
    </button>
  </li>;
  const draftButton = (row: DraftRow) => <li key={row.id}>
    <button type="button" className="wf-row" data-draft={row.id} aria-pressed={selected('draft', row.id)}
      onClick={() => setSelection({ kind: 'draft', id: row.id })}>
      <span className="wf-row-text"><strong>{row.lane}</strong><small>{row.editing ? '编辑已安装的工作流' : '新工作流'} · rev {row.head}
        {row.saved ? ` · 已保存 rev ${row.saved.rev}` : ''}</small></span>
      <span className="wf-row-meta">
        {row.rejected ? <small className="wf-badge" data-tone="red">最后修改被拒</small>
          : row.ok ? <small className="wf-badge" data-tone="green">已校验</small> : <small className="wf-badge" data-tone="amber">有错误</small>}
      </span>
    </button>
  </li>;

  const editing = selection?.kind === 'draft';
  // A phone reads only and shows what there is: no page description, no drafts.
  return <HostCatalogs.Provider value={catalogs}><main ref={page} className="work-workspace wf-page" aria-labelledby={label} tabIndex={-1}
    data-editing={editing || undefined} data-phone={phone || undefined}>
    <div className="work-content wf-content">
      <span className="shell-visually-hidden" id={label}>工作流</span>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>{blocked}</EmptyState>
        : workspaces && !workspaces.length ? <EmptyState actions={onAddWorkspace && <Button onClick={onAddWorkspace}>添加工作空间</Button>}>
          尚未添加工作空间：工作流按工作空间查看，工作空间里的本地工作流随它一起列出。
          {phone && <><br /><span>{addWorkspaceElsewhere}</span></>}</EmptyState>
          : !workspace ? <p className="wf-muted" role="status">正在读取工作空间…</p>
            : editing ? <WorkflowEditor key={selection.id} draftId={selection.id} readOnly={phone} renderChat={renderChat} opening={improving.get(selection.id)}
              saveBlocked={list && !list.writable ? '这台主机的工作流来自开发检出，不能在页面保存。' : undefined}
              onBack={() => { setSelection(undefined); refresh(); }}
              onGone={() => {
                // The draft may be gone after the owner left it (a discard that ended late): only its own selection goes.
                const id = selection.id;
                setSelection(current => current?.kind === 'draft' && current.id === id ? undefined : current);
                refresh();
              }}
              onSaved={name => {
                setSelection({ kind: 'lane', source: 'builtin', name });
                refresh();
              }} />
              : <>
                <header className="work-page-head">
                  <div>
                    <h1>工作流</h1>
                    {/* the list's badges name the sources (an installed lane's state, 本地): not said again here */}
                    {!phone && <p>工单按工作流执行。</p>}
                  </div>
                  <div className="wf-head-actions">
                    {!phone && list && <Button kind="primary" className="work-create-open" icon={plusIcon}
                      onClick={() => setCreating({ name: '', from: { source: 'blank' } })}>新建工作流</Button>}
                  </div>
                </header>
                {list?.issue && <div className="work-notice"><p role="note">{list.issue}</p></div>}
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
                          <section aria-label="已安装"><h2>已安装</h2>
                            {builtin.length + local.length > 0 ? <>
                              {builtin.length > 0 && <ul>{builtin.map(rowButton)}</ul>}
                              {local.length > 0 && <ul>{local.map(rowButton)}</ul>}
                            </> : term ? <p className="wf-muted">没有匹配的工作流</p>
                              : <div className="wf-empty-lanes"><p className="wf-muted">还没有工作流：新建一条，或在工作空间的 <code>.polyforge/workflows/</code> 里加一条。</p></div>}</section>
                          {!phone && (drafts.length > 0 || !term) && <section aria-label="草稿"><h2>草稿</h2>
                            {drafts.length ? <ul>{drafts.map(draftButton)}</ul> : <p className="wf-muted">没有草稿</p>}</section>}
                        </nav>}
                  </div>
                  <div className="work-detail wf-detail-pane">
                    {selectedRow ? <WorkflowDetail key={`${selectedRow.source}:${selectedRow.name}`} row={selectedRow} workspace={workspace}
                      writable={writable} onBack={() => setSelection(undefined)}
                      onAnalyze={analysisPlaces.length ? () => setAnalyzing(selectedRow.source === 'builtin'
                        ? { lane: selectedRow.name, source: 'builtin', writable } : { lane: selectedRow.name, source: 'workspace' }) : undefined}
                      onEdit={phone ? undefined : () => setCreating({ name: selectedRow.name, from: { source: 'builtin', lane: selectedRow.name } })}
                      onCopy={phone ? undefined : () => setCreating({ name: selectedRow.source === 'workspace' ? selectedRow.name : `${selectedRow.name}-copy`,
                        from: { source: selectedRow.source, lane: selectedRow.name } })}
                      onChanged={phone ? undefined : removed => { if (removed) setSelection(undefined); refresh(); }} />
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
  </main></HostCatalogs.Provider>;
}

type Origin = string;
const originOf = (from: DraftSource): Origin => from.source === 'blank' ? 'blank' : `${from.source}:${from.lane}`;

/**
 * 新建工作流: a name and where it starts — blank, or a copy of an installed lane or of a local lane. Named like an
 * installed lane and started from it, the draft edits that lane (saving replaces it); no other draft takes an installed
 * lane's name. Closing it while the draft is being made lets that write finish; a toast then says how it ended.
 */
function CreateWorkflow({ workspace, list, initial, onClose, onCreated }: {
  workspace: string; list: WorkflowList; initial: Creating;
  onClose: () => void; onCreated: (id: string, closed: boolean) => void;
}) {
  const closed = useClosed();
  const [name, setName] = useState(initial.name);
  const [from, setFrom] = useState(originOf(initial.from));
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  const value = name.trim();
  const [kind, ...rest] = from.split(':');
  const source: DraftSource = kind === 'builtin' || kind === 'workspace' ? { source: kind, lane: rest.join(':') } : { source: 'blank' };
  const editing = source.source === 'builtin' && source.lane === value;
  const problem = !value ? undefined : !laneName.test(value) ? '名称须以小写字母开头，只含小写字母、数字和 -，最多 40 个字符。'
    : !editing && list.builtin.some(row => row.name === value) ? `已安装里已有 ${value}：要改它，请以它本身为起点；新工作流请换一个名字。` : undefined;
  async function create() {
    setState({ sending: true });
    try {
      const draft = await createDraft({ workspace, name: value, from: source });
      if (closed.current) toast(`已新建草稿 ${value}`);
      onCreated(draft.id, closed.current);
    } catch (error) {
      const code = error instanceof HostError ? error.code : undefined;
      const refusal = code === 'name-builtin' ? '已安装里已有同名工作流。' : undefined;
      if (closed.current) toast(refusal ? `没有新建草稿 ${value}：${refusal}` : `新建草稿 ${value} 出错：${errorText(error)}`, { tone: 'error' });
      else setState({ error: refusal ?? `无法新建草稿：${errorText(error)}` });
    }
  }
  return <Dialog title={initial.opening ? '改进工作流' : editing ? '编辑工作流' : '新建工作流'} onClose={onClose}
    onSubmit={() => { if (value && !problem && !state.sending) void create(); }} footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="primary" type="submit" disabled={!value || Boolean(problem) || Boolean(state.sending)}>
        {state.sending ? '正在新建…' : '新建草稿'}</Button>
    </>}>
    <Field label="名称" hint="工单的「工作流」里显示这个名字；与已安装的同名时，保存会替换已安装的那条。" error={problem}>
      <input aria-label="名称" value={name} spellCheck={false} autoComplete="off" data-autofocus="" placeholder="例如 docs-review"
        onChange={event => setName(event.target.value)} /></Field>
    <Field label="起点"><select aria-label="起点" value={from} onChange={event => setFrom(event.target.value)}>
      <option value="blank">空白（一个步骤）</option>
      {list.builtin.length > 0 && <optgroup label="已安装的工作流">{list.builtin.map(row => <option key={row.name} value={`builtin:${row.name}`}>{row.name}</option>)}</optgroup>}
      {list.local.length > 0 && <optgroup label="复制本地工作流">{list.local.map(row => <option key={row.name} value={`workspace:${row.name}`}>{row.name}</option>)}</optgroup>}
    </select></Field>
    {initial.note && <p className="wf-notice" role="note">{initial.note}</p>}
    {initial.opening && <p className="wf-muted">新建后打开编辑器，选中的改进意见已放在 AI 对话的输入框里，看过再发送。</p>}
    <p className="wf-muted">草稿保存在本主机上，保存到已安装前不影响任何工单。工作流不能是 epic 类；可以带 <code>scripts/*.py</code>，保存时须逐个审阅。</p>
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
