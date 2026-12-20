import { useEffect, useMemo, useRef, useState } from 'react';
import { errorText, type LaneEntry } from '@polyforge/contract';
import { isBuiltin } from '@polyforge/ui';
import { WorkflowEditor, type EnsureWorkflowSession, type PollWorkflowSessionStatus, type RenderWorkflowSession, type WorkflowEditorPlace } from '../workflow-editor.tsx';
import { usePhone } from '@polyforge/ui/kit/browser';
import { Button, Dialog, EmptyState, ErrorDetail, Field, ScopePicker, ScopeState, useScope, type ScopeActions } from '@polyforge/ui/kit/components';
import { pageLanes } from '../lanes.ts';
import { LaneAnalysisDialog } from '../workflow-analysis.tsx';
import { WorkflowDetail, entryVersion, useWorkflowModels, type DetailState } from '../workflow-detail.tsx';
import { WorkflowInstallDialog } from '../workflow-install.tsx';
import '../workflow-view.css';
function useNarrow(limit = 900) {
  const [narrow, setNarrow] = useState(() => window.matchMedia(`(max-width:${limit}px)`).matches); useEffect(() => {
    const media = window.matchMedia(`(max-width:${limit}px)`); const update = () => setNarrow(media.matches);
    update(); media.addEventListener('change', update); return () => media.removeEventListener('change', update);
  }, [limit]); return narrow;
}
export function WorkflowPage({ initialWorkspace, revision, blocked, initialEditor, ensureSession, renderSession, sessionStatus, ...actions }: ScopeActions & {
  initialWorkspace?: string; revision?: number; blocked?: string;
  /** The edit copy opened at once (the edit flows open the same state). */
  initialEditor?: WorkflowEditorPlace; ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession;
  sessionStatus?: PollWorkflowSessionStatus;
}) {
  const scope = useScope({ workspace: initialWorkspace }, 'pair', !blocked, revision); const workspace = scope.workspace?.path ?? '';
  const project = scope.option?.project ?? ''; const profile = scope.option?.profile;
  const client = useMemo(() => workspace
    ? pageLanes({ workspace, project, ...(profile ? { profile } : {}) }) : undefined, [workspace, project, profile]);
  const phone = usePhone(); const narrow = useNarrow();
  const readOnly = phone || narrow; const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const models = useWorkflowModels(workspace || undefined, project, revision ?? 0);
  const [query, setQuery] = useState(''); const [reloadTick, setReloadTick] = useState(0);
  const [list, setList] = useState<{ loading: boolean; entries: LaneEntry[]; error?: string }>({ loading: false, entries: [] });
  const [selectedName, setSelectedName] = useState<string>(); const [detail, setDetail] = useState<DetailState>({ loading: false });
  const [readTick, setReadTick] = useState(0); const [installOpen, setInstallOpen] = useState(false);
  const [analysisName, setAnalysisName] = useState<string>();
  const [editor, setEditor] = useState<WorkflowEditorPlace | undefined>(() => readOnly ? undefined : initialEditor);
  const [entryError, setEntryError] = useState('');
  const [entryDialog, setEntryDialog] = useState<{ kind: 'new' | 'clone'; source?: string; name: string; summary: string; error?: string; busy?: boolean }>();
  const loadedKey = useRef('');
  const places = workspace ? scope.options.flatMap(item => item.project ? [{ workspace, project: item.project, profile: item.profile }] : []) : [];
  places.sort((a, b) => Number(b.project === project) - Number(a.project === project)); const selectedEntry = list.entries.find(entry => entry.name === selectedName);
  useEffect(() => {
    if (!client) { setList({ loading: false, entries: [] }); return; }
    const changed = loadedKey.current !== scope.key; if (changed) {
      loadedKey.current = scope.key; setList({ loading: true, entries: [] }); setSelectedName(undefined); setDetail({ loading: false }); setReadTick(0); setInstallOpen(false); setAnalysisName(undefined);
    }
    let active = true; setList(previous => ({ ...previous, loading: true, error: undefined }));
    client.list().then(entries => {
      if (!active) return; setList({ loading: false, entries });
      setSelectedName(previous => previous && entries.some(entry => entry.name === previous) ? previous
        : readOnlyRef.current ? undefined : entries[0]?.name);
    }, error => {
      if (active) setList(previous => ({ ...previous, loading: false, error: errorText(error) }));
    });
    return () => { active = false; };
  }, [client, scope.key, reloadTick, readOnly]);
  useEffect(() => {
    if (!client || !selectedName) { setDetail({ loading: false }); return; }
    let active = true; setDetail({ loading: true });
    client.read(selectedName).then(read => {
      if (active) setDetail({ loading: false, read });
    }, error => {
      if (active) setDetail({ loading: false, error: errorText(error) });
    }); return () => { active = false; };
  }, [client, selectedName, reloadTick, readTick]);
  async function updateEntry() {
    if (!client || !selectedEntry) return;
    const seedHash = selectedEntry.update?.hash ?? detail.read?.update?.hash;
    const ifHash = selectedEntry.hash ?? detail.read?.hash;
    if (!seedHash || !ifHash) { setReadTick(value => value + 1); throw new Error('工作流内容标识缺失或已变化，请重新加载后再更新'); }
    await client.installBuiltin(selectedEntry.name, { seedHash, expect: 'installed', ifHash });
    setSelectedName(selectedEntry.name); setReloadTick(value => value + 1);
  }
  async function deleteEntry() {
    if (!client || !selectedEntry) return;
    const ifHash = selectedEntry.hash ?? detail.read?.hash;
    if (!ifHash) { setReadTick(value => value + 1); throw new Error('工作流内容标识缺失或已变化，请重新加载后再删除'); }
    const index = list.entries.findIndex(entry => entry.name === selectedEntry.name);
    const neighbor = list.entries[index + 1]?.name ?? list.entries[index - 1]?.name;
    await client.remove(selectedEntry.name, { ifHash });
    setSelectedName(neighbor); setReloadTick(value => value + 1);
  }
  function openEntryDialog(kind: 'new' | 'clone', source?: string) {
    setEntryError('');
    setEntryDialog({ kind, ...(source ? { source } : {}), name: source ? `${source}-copy` : '', summary: '' });
  }
  async function editEntry(name: string) {
    if (!client || readOnlyRef.current) return;
    setEntryError('');
    try {
      const copy = await client.openCopy({ kind: 'edit', name });
      setEditor({ copyId: copy.id, title: `编辑 ${name}`, harness: 'pi' });
    } catch (error) { setEntryError(errorText(error)); }
  }
  async function submitEntryDialog() {
    if (!client || !entryDialog || entryDialog.busy) return;
    const name = entryDialog.name.trim();
    if (!name) { setEntryDialog({ ...entryDialog, error: '请输入名称。' }); return; }
    setEntryDialog({ ...entryDialog, busy: true, error: undefined });
    try {
      const copy = await client.openCopy({ kind: entryDialog.kind, name,
        ...(entryDialog.source ? { source: entryDialog.source } : {}),
        ...(entryDialog.summary.trim() ? { summary: entryDialog.summary.trim() } : {}) });
      setEntryDialog(undefined);
      setEditor({ copyId: copy.id, title: `${entryDialog.kind === 'new' ? '新建' : '克隆'} ${name}`, harness: 'pi' });
    } catch (error) {
      setEntryDialog(current => current && ({ ...current, busy: false, error: errorText(error) }));
    }
  }
  const page = <main className="work-workspace wf-page" aria-label="工作流" tabIndex={-1} data-phone={phone || undefined}>
    <div className="work-content wf-content">
      {blocked ? <EmptyState actions={actions.configure && <Button onClick={actions.configure.run}>{actions.configure.label}</Button>}>{blocked}</EmptyState>
        : scope.status.kind === 'empty' && scope.status.need === 'workspace'
          ? <EmptyState actions={actions.addWorkspace && <Button onClick={actions.addWorkspace}>添加工作空间</Button>}>
            尚未添加工作空间：工作流按工作空间查看。
          </EmptyState>
          : !workspace || scope.status.kind === 'error' || !client ? <ScopeState scope={scope} {...actions} />
          : editor && !readOnly ? <WorkflowEditor key={`${scope.key}:${editor.copyId}`} title={editor.title} copyId={editor.copyId}
              harness={editor.harness} workspace={workspace} project={project} profile={profile}
              ensureSession={ensureSession} renderSession={renderSession} client={client} sessionStatus={sessionStatus}
              onSaved={() => { setEditor(undefined); setReloadTick(value => value + 1); }}
              onDiscarded={() => { setEditor(undefined); setReloadTick(value => value + 1); }}
              onBack={() => { setEditor(undefined); setReloadTick(value => value + 1); }} />
          : <>
            <header className="work-page-head wf-head">
              <h1>工作流</h1>
              <span className="wf-count" aria-label={`已安装 ${list.entries.length} 条`}>{list.entries.length}</span>
              {!readOnly && <Button kind="primary" onClick={() => openEntryDialog('new')}>新建</Button>}
              <ScopePicker scope={scope}/>
            </header>
            {entryError && <p className="wf-error" role="alert">{entryError}</p>}
            <div className={`wf-layout${selectedName ? ' has-selection' : ''}`}>
              <nav className="wf-list" aria-label="工作流列表">
                <input type="search" aria-label="搜索工作流" placeholder="搜索工作流" value={query}
                  onChange={event => setQuery(event.target.value)}/>
                {list.error && <div className="wf-list-error" role="alert">
                  <ErrorDetail>{list.error}</ErrorDetail>
                  <Button size="small" onClick={() => setReloadTick(value => value + 1)}>重试</Button>
                </div>}
                <section aria-label="已安装">
                  <h2>已安装</h2>
                  {(() => {
                    const needle = query.trim().toLowerCase(); const filtered = list.entries.filter(entry => `${entry.name} ${entry.header?.summary ?? ''}`.toLowerCase().includes(needle));
                    if (list.loading && !list.entries.length) return <p role="status" className="wf-muted">正在读取工作流…</p>;
                    if (!list.entries.length) return <p className="wf-empty">还没有工作流：从下方安装入口重装内置工作流。</p>;
                    if (!filtered.length) return <p className="wf-empty">没有匹配的工作流：换个关键词，或从下方安装入口重装内置工作流。</p>;
                    return filtered.map(entry => <button key={entry.name} type="button" className="wf-item"
                      aria-pressed={selectedName === entry.name} onClick={() => setSelectedName(entry.name)}>
                      <span className="wf-item-top"><strong>{entry.name}</strong>
                        {isBuiltin(entry) && <small className="wf-badge">内置</small>}
                        {entry.update && <small className="wf-badge wf-update">可更新</small>}</span>
                      <span className="wf-item-meta">{entryVersion(entry)} · {entry.error ? '不可读' : `${entry.header?.steps.length ?? 0} 步`}
                        {entry.header?.summary ? ` · ${entry.header.summary}` : ''}</span>
                      {entry.error && <small className="wf-error">{entry.error}</small>}
                    </button>);
                  })()}
                </section>
                {!readOnly && <div className="wf-list-foot"><Button onClick={() => setInstallOpen(true)}>安装工作流…</Button></div>}
              </nav>
              {selectedEntry ? <WorkflowDetail entry={selectedEntry} detail={detail} models={models} readOnly={readOnly}
                canAnalyze={places.length > 0} showBack={readOnly} onBack={() => setSelectedName(undefined)}
                onRetry={() => setReadTick(value => value + 1)}
                onReloadList={() => { setReloadTick(value => value + 1); setReadTick(value => value + 1); }}
                onAnalyze={() => setAnalysisName(selectedEntry.name)} onEdit={() => void editEntry(selectedEntry.name)}
                onClone={() => openEntryDialog('clone', selectedEntry.name)} onUpdate={updateEntry} onDelete={deleteEntry}/>
                : <section className="wf-detail-empty" aria-label="工作流详情"><p className="wf-muted">从安装入口安装工作流</p></section>}
            </div>
          </>}
    </div>
    {client && <>
      {installOpen && <WorkflowInstallDialog client={client} project={project} installed={list.entries}
        onInstalled={name => setSelectedName(name)} onRefresh={() => setReloadTick(value => value + 1)}
        onClose={() => { setInstallOpen(false); setReloadTick(value => value + 1); }}/>}
      {analysisName && places.length > 0 && <LaneAnalysisDialog lane={analysisName} places={places} readOnly={readOnly}
        onClose={() => setAnalysisName(undefined)}/>}
      {entryDialog && <Dialog title={entryDialog.kind === 'new' ? '新建工作流' : `克隆 ${entryDialog.source ?? ''}`}
        size="small" onClose={() => { if (!entryDialog.busy) setEntryDialog(undefined); }} onSubmit={() => void submitEntryDialog()}
        footer={<>
          <Button disabled={entryDialog.busy} onClick={() => setEntryDialog(undefined)}>取消</Button>
          <Button type="submit" kind="primary" busy={entryDialog.busy}>创建副本</Button>
        </>}>
        <Field label="名称">
          <input aria-label="名称" disabled={entryDialog.busy} value={entryDialog.name}
            onChange={event => setEntryDialog({ ...entryDialog, name: event.target.value })}/>
        </Field>
        <Field label="说明（可选）">
          <input aria-label="说明（可选）" disabled={entryDialog.busy} value={entryDialog.summary}
            onChange={event => setEntryDialog({ ...entryDialog, summary: event.target.value })}/>
        </Field>
        {entryDialog.error && <p className="wf-error" role="alert">{entryDialog.error}</p>}
      </Dialog>}
    </>}
  </main>; return page;
}
