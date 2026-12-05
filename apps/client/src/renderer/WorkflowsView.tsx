import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { onHostNotice } from '../shared/page-stream.ts';
import { ChoiceSelect, ListSearch } from './CheckboxSelect.tsx';
import { useClientState } from './client-state.ts';
import { usePhone } from './mobile-shell.ts';
import { Button, ConfirmDialog, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { HostError } from './host-login.ts';
import { createDraft, deletePreview, deletePreviewOf, deleteWorkflow, listWorkflows, stalePreview } from './workflow-client.ts';
import type { DeletePreview, DraftRow, DraftSource, WorkflowList, WorkflowRow } from './workflow-client.ts';
import { DeletedWorkflow, WorkflowDetail } from './workflow-detail.tsx';
import { WorkflowEditor } from './workflow-editor.tsx';
import type { RenderChat } from './workflow-editor.tsx';
import './list-filters.css';
import './work-items-view.css';
import './workflow-view.css';

type ConnectionAction = { label: string; run: () => void };
type Selection = { kind: 'lane'; source: WorkflowRow['source']; name: string } | { kind: 'draft'; id: string } | { kind: 'deleted'; name: string };
/** The lane name rule of the host and the authoring skill (WFS §0). */
const laneName = /^[a-z][a-z0-9-]{0,39}$/;

const searchIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  strokeLinejoin="round" aria-hidden="true"><path d="M7 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm3-1 3 3" /></svg>;
const plusIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
  aria-hidden="true"><path d="M8 3.4v9.2M3.4 8h9.2" /></svg>;

/**
 * 工作流 (dev.28 WF design §2): the lanes a workspace's work items can run — the built-in ones, read-only, and the
 * workspace's own (自定义, `<ws>/.polyforge/workflows/<lane>/`, runnable on this host only) — and the drafts the host keeps
 * for them. A draft opens the editor: the AI conversation beside its live DAG, checks, tests and the publish review. A
 * phone (the phone apps, or a browser at the phone layout; owner 12-04 Q4) only reads: no new lane, copy, edit, delete or
 * rollback, and a draft opens read-only; a narrow desktop window or a tablet edits like a wide one.
 */
export function WorkflowsView({ blocked, connectionAction, onAddWorkspace, workspaces, initialWorkspace, renderChat }: {
  blocked?: string; connectionAction?: ConnectionAction;
  /** Opens the add-workspace dialog, offered when no workspace is registered yet. */
  onAddWorkspace?: () => void;
  /** The registered, enabled workspaces (custom lanes live in one of them); undefined until the shell read them. */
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
  const [deleting, setDeleting] = useState<{ row: WorkflowRow; preview?: DeletePreview; busy?: true; error?: string; stale?: true }>();
  // The delete confirmation on screen (closing it never waits, owner 12-03), and its preview read, aborted on close.
  const deletingShown = useRef(deleting);
  deletingShown.current = deleting;
  const previewRead = useRef<AbortController>(undefined);
  useEffect(() => () => previewRead.current?.abort(), []);
  const closed = useClosed();
  const phone = usePhone();
  const label = useId();
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => { page.current?.focus({ preventScroll: true }); }, []);

  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (blocked || !workspace) return;
    const controller = new AbortController();
    const key = workspace;
    listWorkflows(workspace, controller.signal).then(value => { if (!controller.signal.aborted) setRead({ key, value }); },
      error => { if (!controller.signal.aborted) setRead({ key, error: errorText(error) }); });
    return () => controller.abort();
  }, [blocked, workspace, revision]);
  // Another page or the AI changed a lane or a draft of this workspace (WFS §4): read the list again — once the list shows:
  // the editor reads its own draft, and leaving it reads the list.
  const editingNow = useRef(false);
  editingNow.current = selection?.kind === 'draft';
  useEffect(() => onHostNotice(frame => {
    if ((frame.type === 'workflows' || frame.type === 'workflow-draft') && frame.workspace === workspace && !editingNow.current) refresh();
  }), [workspace, refresh]);

  const current = read?.key === workspace ? read : undefined;
  const list = current?.value;
  const term = query.trim().toLocaleLowerCase();
  const matches = (...fields: string[]) => !term || fields.join(' ').toLocaleLowerCase().includes(term);
  const builtin = list?.builtin.filter(row => matches(row.name, row.description, ...row.stepIds)) ?? [];
  const custom = list?.custom.filter(row => matches(row.name, row.description, ...row.stepIds)) ?? [];
  const drafts = list?.drafts.filter(row => matches(row.lane)) ?? [];
  const deletedRows = list?.deleted.filter(row => matches(row.name)) ?? [];
  const selectedDeleted = selection?.kind === 'deleted' ? list?.deleted.find(row => row.name === selection.name) : undefined;
  const selectedRow = selection?.kind === 'lane' ? (selection.source === 'builtin' ? list?.builtin : list?.custom)?.find(row => row.name === selection.name) : undefined;
  const taken = new Set([...(list?.builtin ?? []), ...(list?.custom ?? [])].map(row => row.name));

  function pickWorkspace(path: string) {
    setPicked(path);
    setSelection(undefined);
    clientStore.update({ dataWorkspace: path });
  }

  /** Edits a workspace lane: its draft if it has one, else a new draft of it under its own name. */
  async function edit(row: WorkflowRow) {
    if (!workspace) return;
    const existing = row.drafts[0];
    if (existing) { setSelection({ kind: 'draft', id: existing }); return; }
    try {
      const draft = await createDraft({ workspace, name: row.name, from: { source: 'workspace', lane: row.name } });
      setSelection({ kind: 'draft', id: draft.id });
      refresh();
    } catch (error) { toast(`无法开始编辑：${errorText(error)}`, { tone: 'error' }); }
  }

  async function openDelete(row: WorkflowRow) {
    if (!workspace) return;
    previewRead.current?.abort();
    const controller = new AbortController();
    previewRead.current = controller;
    setDeleting({ row, busy: true });
    try {
      const preview = await deletePreview(row.name, workspace, controller.signal);
      if (!controller.signal.aborted) setDeleting({ row, preview });
    } catch (error) { if (!controller.signal.aborted) setDeleting({ row, error: errorText(error) }); }
  }

  function closeDelete() {
    previewRead.current?.abort();
    setDeleting(undefined);
  }

  /** The delete goes on when its confirmation closes meanwhile: then a toast says how it ended. */
  async function confirmDelete() {
    if (!deleting?.preview || !workspace) return;
    const { row, preview } = deleting;
    const shown = () => !closed.current && deletingShown.current?.row === row;
    setDeleting({ row, preview, busy: true });
    try {
      await deleteWorkflow(row.name, workspace, preview.expect);
      if (shown()) setDeleting(undefined);
      setSelection(current => current?.kind === 'lane' && current.source === 'workspace' && current.name === row.name ? undefined : current);
      toast(`已删除工作流 ${row.name}`);
      refresh();
    } catch (error) {
      const fresh = stalePreview(error);
      if (!shown()) {
        toast(fresh ? `工作流 ${row.name} 或它的工单在确认期间变了，没有删除。` : `删除工作流 ${row.name} 出错：${errorText(error)}`, { tone: 'error' });
      } else if (fresh) setDeleting({ row, preview: deletePreviewOf(fresh), stale: true });
      else setDeleting({ row, preview, error: errorText(error) });
    }
  }

  const rowButton = (row: WorkflowRow) => <li key={`${row.source}:${row.name}`}>
    <button type="button" className="wf-row" data-name={row.name} aria-pressed={selection?.kind === 'lane' && selection.source === row.source && selection.name === row.name}
      onClick={() => setSelection({ kind: 'lane', source: row.source, name: row.name })}>
      <span className="wf-row-text"><strong>{row.name}</strong><small>{row.description || (row.source === 'builtin' ? '内置工作流' : '自定义工作流')}</small></span>
      <span className="wf-row-meta">
        {row.steps !== null && <small>{row.steps} 步</small>}
        {row.shadowed ? <small className="wf-badge" data-tone="red">被内置遮蔽</small>
          : row.ok === false ? <small className="wf-badge" data-tone="red">校验失败 {row.errors}</small>
            : row.ok === null ? <small className="wf-badge">未校验</small> : null}
        {row.drafts.some(id => !list?.drafts.find(draft => draft.id === id)?.matchesPublished) &&
          <small className="wf-badge" data-tone="amber">有未发布草稿</small>}
      </span>
    </button>
  </li>;
  const draftButton = (row: DraftRow) => <li key={row.id}>
    <button type="button" className="wf-row" data-draft={row.id} aria-pressed={selection?.kind === 'draft' && selection.id === row.id}
      onClick={() => setSelection({ kind: 'draft', id: row.id })}>
      <span className="wf-row-text"><strong>{row.lane}</strong><small>{list?.custom.some(lane => lane.name === row.lane) ? '编辑已发布的工作流' : '新工作流'} · rev {row.head}</small></span>
      <span className="wf-row-meta">
        {row.rejected ? <small className="wf-badge" data-tone="red">最后修改被拒</small>
          : row.ok ? <small className="wf-badge" data-tone="green">已校验</small> : <small className="wf-badge" data-tone="amber">有错误</small>}
      </span>
    </button>
  </li>;

  const editing = selection?.kind === 'draft';
  return <main ref={page} className="work-workspace wf-page" aria-labelledby={label} tabIndex={-1} data-editing={editing || undefined}>
    <div className="work-content wf-content">
      <span className="shell-visually-hidden" id={label}>工作流</span>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>{blocked}</EmptyState>
        : workspaces && !workspaces.length ? <EmptyState actions={onAddWorkspace && <Button onClick={onAddWorkspace}>添加工作空间</Button>}>
          尚未添加工作空间：自定义工作流放在工作空间里，内置工作流也按工作空间查看本机生效的模型。</EmptyState>
          : !workspace ? <p className="wf-muted" role="status">正在读取工作空间…</p>
            : editing ? <WorkflowEditor key={selection.id} draftId={selection.id} readOnly={phone} renderChat={renderChat}
              onBack={() => { setSelection(undefined); refresh(); }}
              onGone={() => {
                // The draft may be gone after the owner left it (a discard that ended late): only its own selection goes.
                const id = selection.id;
                setSelection(current => current?.kind === 'draft' && current.id === id ? undefined : current);
                refresh();
              }}
              onPublished={name => { setSelection({ kind: 'lane', source: 'workspace', name }); refresh(); }} />
              : <>
                <header className="work-page-head">
                  <div>
                    <h1>工作流</h1>
                    <p>工单按工作流执行。内置工作流只读；自定义工作流放在所选工作空间里，仅本主机可执行。</p>
                  </div>
                  {!phone && list && <Button kind="primary" className="work-create-open" icon={plusIcon}
                    onClick={() => setCreating({ name: '', from: { source: 'blank' } })}>新建自定义工作流</Button>}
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
                          <section aria-label="内置工作流"><h2>内置 · 只读</h2>
                            {builtin.length ? <ul>{builtin.map(rowButton)}</ul> : <p className="wf-muted">{term ? '没有匹配的内置工作流' : '主机没有列出内置工作流'}</p>}</section>
                          <section aria-label="自定义工作流"><h2>自定义</h2>
                            {custom.length ? <ul>{custom.map(rowButton)}</ul> : <p className="wf-muted">{term ? '没有匹配的自定义工作流' : '这个工作空间还没有自定义工作流'}</p>}</section>
                          {(drafts.length > 0 || !term) && <section aria-label="草稿"><h2>草稿</h2>
                            {drafts.length ? <ul>{drafts.map(draftButton)}</ul> : <p className="wf-muted">没有草稿</p>}</section>}
                          {/* What a delete kept (its promise: 「可以复制回来」), folded at the foot; open while a search finds one. */}
                          {deletedRows.length > 0 && <section aria-label="已删除"><details className="wf-deleted" open={term ? true : undefined}>
                            <summary><h2>已删除（{deletedRows.length}）</h2></summary>
                            <ul>{deletedRows.map(row => <li key={row.name}>
                              <button type="button" className="wf-row" data-deleted={row.name}
                                aria-pressed={selection?.kind === 'deleted' && selection.name === row.name}
                                onClick={() => setSelection({ kind: 'deleted', name: row.name })}>
                                <span className="wf-row-text"><strong>{row.name}</strong><small>删除前是 v{row.version}</small></span>
                              </button>
                            </li>)}</ul>
                          </details></section>}
                        </nav>}
                  </div>
                  <div className="work-detail wf-detail-pane">
                    {selectedRow ? <WorkflowDetail key={`${selectedRow.source}:${selectedRow.name}`} row={selectedRow} workspace={workspace}
                      onBack={() => setSelection(undefined)} draftOpen={selectedRow.drafts.length > 0}
                      onCopy={phone ? undefined : () => setCreating({ name: `${selectedRow.name}-copy`, from: { source: selectedRow.source, lane: selectedRow.name } })}
                      onEdit={phone || selectedRow.source !== 'workspace' || selectedRow.shadowed ? undefined : () => void edit(selectedRow)}
                      onDelete={phone || selectedRow.source !== 'workspace' ? undefined : () => void openDelete(selectedRow)}
                      onRestored={phone || selectedRow.shadowed ? undefined : id => { setSelection({ kind: 'draft', id }); refresh(); }} />
                      : selectedDeleted ? <DeletedWorkflow key={`deleted:${selectedDeleted.name}`} row={selectedDeleted} workspace={workspace}
                        drafts={list?.drafts.filter(row => row.lane === selectedDeleted.name).length ?? 0} onBack={() => setSelection(undefined)}
                        onRestored={phone ? undefined : id => { setSelection({ kind: 'draft', id }); refresh(); }} />
                      : list && <EmptyState>选择一个工作流查看它的步骤图、步骤与文档。</EmptyState>}
                  </div>
                </div>
              </>}
    </div>
    {creating && workspace && list && <CreateWorkflow workspace={workspace} list={list} initial={creating} taken={taken}
      onClose={() => setCreating(undefined)} onCreated={(id, background) => {
        // A draft made after its dialog closed is only listed: the page stays where the owner went.
        if (!background) {
          setCreating(undefined);
          setSelection({ kind: 'draft', id });
        }
        refresh();
      }} />}
    {deleting && <ConfirmDialog title={`删除工作流 ${deleting.row.name}？`} danger confirmLabel="删除"
      busy={Boolean(deleting.busy) || !deleting.preview} onCancel={closeDelete} onConfirm={() => void confirmDelete()}
      message={<>
        <p>从工作空间删除自定义工作流「{deleting.row.name}」？删除前的内容留在主机的历史里，可以在列表底部「已删除」里复制回来。</p>
        {deleting.stale && <p className="wf-error" role="alert">工作流或它的工单在确认期间变了，请按下面的最新情况重新确认。</p>}
        {deleting.preview && (deleting.preview.workItems.length ? <>
          <p className="wf-error">还有 {deleting.preview.workItems.length} 个未完成的工单使用它：排队中的会卡在队列里，暂停或阻塞的无法恢复。</p>
          <ul className="wf-work-items">{deleting.preview.workItems.map(item => <li key={`${item.profile}:${item.id}`}>
            <code>{item.slug ?? item.id}</code><span>{item.goal}</span><small>{item.status}</small></li>)}</ul>
        </> : <p>没有未完成的工单使用它。</p>)}
        {deleting.preview?.queueIssues.map(issue => <p key={issue} className="wf-muted">{issue}</p>)}
        {deleting.error && <ErrorDetail>{deleting.error}</ErrorDetail>}
      </>} />}
  </main>;
}

/**
 * 新建自定义工作流: a name and where it starts — blank, or a copy of a built-in or workspace lane. Closing it while the
 * draft is being made lets that write finish; a toast then says how it ended (`closed` in onCreated).
 */
function CreateWorkflow({ workspace, list, initial, taken, onClose, onCreated }: {
  workspace: string; list: WorkflowList; initial: { name: string; from: DraftSource }; taken: ReadonlySet<string>;
  onClose: () => void; onCreated: (id: string, closed: boolean) => void;
}) {
  const closed = useClosed();
  const [name, setName] = useState(initial.name);
  const [from, setFrom] = useState(initial.from.source === 'blank' ? 'blank' : `${initial.from.source}:${initial.from.lane}`);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  const value = name.trim();
  const problem = !value ? undefined : !laneName.test(value) ? '名称须以小写字母开头，只含小写字母、数字和 -，最多 40 个字符。'
    : list.builtin.some(row => row.name === value) ? '与内置工作流同名：内置的优先，同名的自定义工作流永远不会运行。'
      : taken.has(value) ? '这个工作空间已有同名的自定义工作流；要修改它，请在它的详情里点「编辑」。' : undefined;
  async function create() {
    const [source, ...rest] = from.split(':');
    const lane = rest.join(':');
    setState({ sending: true });
    try {
      const draft = await createDraft({ workspace, name: value,
        from: source === 'builtin' || source === 'workspace' ? { source, lane } : { source: 'blank' } });
      if (closed.current) toast(`已新建草稿 ${value}`);
      onCreated(draft.id, closed.current);
    } catch (error) {
      const code = error instanceof HostError ? error.code : undefined;
      const refusal = code === 'name-builtin' ? '与内置工作流同名。' : code === 'name-taken' ? '这个工作空间已有同名的自定义工作流。' : undefined;
      if (closed.current) toast(refusal ? `没有新建草稿 ${value}：${refusal}` : `新建草稿 ${value} 出错：${errorText(error)}`, { tone: 'error' });
      else setState({ error: refusal ?? `无法新建草稿：${errorText(error)}` });
    }
  }
  return <Dialog title="新建自定义工作流" onClose={onClose}
    onSubmit={() => { if (value && !problem && !state.sending) void create(); }} footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="primary" type="submit" disabled={!value || Boolean(problem) || Boolean(state.sending)}>{state.sending ? '正在新建…' : '新建草稿'}</Button>
    </>}>
    <Field label="名称" hint="工单的「工作流」里显示这个名字。" error={problem}>
      <input aria-label="名称" value={name} spellCheck={false} autoComplete="off" data-autofocus="" placeholder="例如 docs-review"
        onChange={event => setName(event.target.value)} /></Field>
    <Field label="起点"><select aria-label="起点" value={from} onChange={event => setFrom(event.target.value)}>
      <option value="blank">空白（一个步骤）</option>
      {list.builtin.length > 0 && <optgroup label="复制内置工作流">{list.builtin.map(row => <option key={row.name} value={`builtin:${row.name}`}>{row.name}</option>)}</optgroup>}
      {list.custom.length > 0 && <optgroup label="复制自定义工作流">{list.custom.map(row => <option key={row.name} value={`workspace:${row.name}`}>{row.name}</option>)}</optgroup>}
    </select></Field>
    <p className="wf-muted">草稿保存在本主机上，发布前不影响任何工单。自定义工作流不能是 epic 类；可以带 <code>scripts/*.py</code>，发布时须逐个审阅。</p>
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
