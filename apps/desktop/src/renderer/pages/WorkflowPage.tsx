import { useEffect, useRef, useState } from 'react';
import { errorText, type LaneCopySummary, type LaneEntry } from '@polyforge/contract';
import { isBuiltin, pendingSave } from '@polyforge/ui';
import { WorkflowEditor, type EnsureWorkflowSession, type RenderWorkflowSession, type WorkflowEditorPlace } from '../workflow-editor.tsx';
import { connectionLost, failedText, usePhone, useReadAgain } from '@polyforge/ui/kit/browser';
import { Button, Dialog, EmptyState, ErrorDetail, Field, useScope, type ScopeActions, type ScopeWorkspaces } from '@polyforge/ui/kit/components';
import type { ComposerState } from '@polyforge/ui/session/pane';
import { pageLanes } from '../lanes.ts';
import { LaneAnalysisDialog } from '../workflow-analysis.tsx';
import { improvementPrompt, type Suggestion } from '../lane-analysis-client.ts';
import { WorkflowDetail, entryVersion, type DetailState } from '../workflow-detail.tsx';
import '../workflow-view.css';
const copyKindText: Record<LaneCopySummary['kind'], string> = { new: '新建', edit: '编辑副本', clone: '克隆' };
function useNarrow(limit = 900) {
  const [narrow, setNarrow] = useState(() => window.matchMedia(`(max-width:${limit}px)`).matches); useEffect(() => {
    const media = window.matchMedia(`(max-width:${limit}px)`); const update = () => setNarrow(media.matches);
    update(); media.addEventListener('change', update); return () => media.removeEventListener('change', update);
  }, [limit]); return narrow;
}
/** The host's one set, whatever workspace is open; the projects are only for 分析 and the project settings link. */
export function WorkflowPage({ workspaces, blocked, ensureSession, renderSession, updateComposer, sessionShare, onSessionShare, onOpenProjectSettings, configure }: Pick<ScopeActions, 'configure'> & {
  workspaces: ScopeWorkspaces; blocked?: string;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession;
  updateComposer?: (sessionId: string, update: (current: ComposerState) => ComposerState) => void;
  sessionShare?: number; onSessionShare?: (share: number) => void;
  /** Opens a project's 工作流 tab in 设置 › AIHub at the selected workflow. */
  onOpenProjectSettings?: (target: { cell: string; project: string; workflow?: string }) => void;
}) {
  const scope = useScope(undefined, 'pair', workspaces, !blocked); const client = blocked ? undefined : pageLanes;
  const phone = usePhone(); const narrow = useNarrow();
  const readOnly = phone || narrow; const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const [query, setQuery] = useState(''); const [reloadTick, setReloadTick] = useState(0);
  const lost = useReadAgain(() => setReloadTick(value => value + 1));
  const [list, setList] = useState<{ loading: boolean; entries: LaneEntry[]; error?: string }>({ loading: true, entries: [] });
  const [selectedName, setSelectedName] = useState<string>(); const [detail, setDetail] = useState<DetailState>({ loading: false });
  const [readTick, setReadTick] = useState(0);
  const [analysisName, setAnalysisName] = useState<string>(); const [editor, setEditor] = useState<WorkflowEditorPlace>();
  const [entryDialog, setEntryDialog] = useState<{ kind: 'new' | 'clone'; source?: string; name: string; summary: string; error?: string; busy?: boolean }>();
  const [copies, setCopies] = useState<{ loading: boolean; items: LaneCopySummary[]; error?: string }>({ loading: false, items: [] });
  const [pageError, setPageError] = useState(''); const [improving, setImproving] = useState(false); const [choosingProject, setChoosingProject] = useState(false);
  const [resaveBusy, setResaveBusy] = useState(''); const [discard, setDiscard] = useState<LaneCopySummary>();
  const [discardBusy, setDiscardBusy] = useState(false); const [discardError, setDiscardError] = useState(''); const [discardConflict, setDiscardConflict] = useState(false);
  const places = scope.options.flatMap(item => item.project ? [{ project: item.project, profile: item.profile }] : []); const selectedEntry = list.entries.find(entry => entry.name === selectedName);
  const projectChoices = scope.options.flatMap(item => item.project ? [{ cell: item.profile, project: item.project, label: item.label }] : []);
  function openProjectOverride() {
    if (!onOpenProjectSettings || !projectChoices.length) return;
    const workflow = selectedEntry?.name;
    const target = (cell: string, project: string) => ({ cell, project, ...(workflow ? { workflow } : {}) });
    if (projectChoices.length === 1) { const only = projectChoices[0]!; onOpenProjectSettings(target(only.cell, only.project)); return; }
    setChoosingProject(true);
  }
  const showDrafts = !readOnly && (copies.items.length > 0 || Boolean(copies.error));
  const pendingIds = new Set(list.entries.filter(entry => entry.pending && entry.id).map(entry => entry.id!));
  const copyName = (copy: LaneCopySummary | undefined) => copy?.name || copy?.lastSavedName || '未命名工作流';
  useEffect(() => {
    if (!client) { setList({ loading: true, entries: [] }); return; }
    let active = true; setList(previous => ({ ...previous, loading: true, error: undefined }));
    client.list().then(entries => {
      if (!active) return; setList({ loading: false, entries });
      setSelectedName(previous => previous && entries.some(entry => entry.name === previous) ? previous
        : readOnlyRef.current ? undefined : entries[0]?.name);
    }, error => {
      if (active) connectionLost(error) ? lost() : setList(previous => ({ ...previous, loading: false, error: errorText(error) }));
    });
    return () => { active = false; };
  }, [client, reloadTick, readOnly, lost]);
  useEffect(() => {
    if (!client || readOnly) { setCopies({ loading: false, items: [] }); return; }
    let active = true;
    setCopies(previous => ({ ...previous, loading: true, error: undefined }));
    (async () => {
      try {
        const rows = await client.copies();
        if (active) setCopies({ loading: false, items: Array.isArray(rows) ? rows : [] });
      } catch (error) {
        if (active) connectionLost(error) ? lost() : setCopies(previous => ({ ...previous, loading: false, error: errorText(error) }));
      }
    })();
    return () => { active = false; };
  }, [client, reloadTick, readOnly, lost]);
  useEffect(() => {
    if (!client || !selectedName) { setDetail({ loading: false }); return; }
    let active = true; setDetail({ loading: true });
    client.read(selectedName).then(read => {
      if (active) setDetail({ loading: false, read });
    }, error => {
      if (active) connectionLost(error) ? lost() : setDetail({ loading: false, error: errorText(error) });
    }); return () => { active = false; };
  }, [client, selectedName, reloadTick, readTick, lost]);
  function openEditor(copyId: string, title?: string) {
    setPageError(''); setEditor({ copyId, ...(title ? { title } : {}), harness: 'pi' });
  }
  function freshName(base: string) {
    const taken = new Set([...list.entries.map(entry => entry.name), ...copies.items.map(copy => copy.name ?? copy.lastSavedName ?? '')]);
    if (!taken.has(base)) return base;
    for (let index = 2; ; index += 1) { const candidate = `${base}-${index}`; if (!taken.has(candidate)) return candidate; }
  }
  async function resaveCopy(id: string, fromDiscard = false) {
    if (!client || resaveBusy) return;
    setResaveBusy(id); setPageError('');
    try {
      const read = await client.saveCopy(id);
      if (fromDiscard) { setDiscard(undefined); setDiscardError(''); setDiscardConflict(false); }
      setReloadTick(value => value + 1); setReadTick(value => value + 1);
      const saved = read?.header?.lane ?? read?.pin?.name; if (saved) setSelectedName(saved);
    } catch (error) {
      const text = failedText('重存失败', error);
      if (fromDiscard) { setDiscardError(text); setDiscardConflict(true); } else setPageError(text);
    } finally { setResaveBusy(''); }
  }
  async function discardCopy(copy: LaneCopySummary) {
    if (!client || discardBusy) return;
    setDiscardBusy(true); setDiscardError(''); setDiscardConflict(false);
    try {
      await client.discardCopy(copy.id);
      setDiscard(undefined); setReloadTick(value => value + 1); setReadTick(value => value + 1);
    } catch (error) {
      setDiscardError(failedText('丢弃失败', error)); setDiscardConflict(pendingSave(error));
    } finally { setDiscardBusy(false); }
  }
  async function improve(suggestions: Suggestion[]) {
    if (!client || readOnly || !selectedEntry || !ensureSession || !updateComposer) return;
    const entry = selectedEntry; setAnalysisName(undefined); setImproving(true); setPageError('');
    try {
      const copy = isBuiltin(entry)
        ? await client.openCopy({ kind: 'clone', name: freshName(`${entry.name}-copy`), source: entry.name })
        : await client.openCopy({ kind: 'edit', name: entry.name, source: entry.name });
      const session = await ensureSession({ id: copy.id, harness: 'pi' });
      const prompt = improvementPrompt(suggestions);
      updateComposer(session.id, current => ({ ...current, draft: current.draft.trim() ? `${current.draft}\n\n${prompt}` : prompt }));
      setReloadTick(value => value + 1);
      openEditor(copy.id, copy.name ?? entry.name);
    } catch (error) {
      setPageError(failedText('无法按建议打开编辑副本', error));
    } finally { setImproving(false); }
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
    setPageError('');
    setEntryDialog({ kind, ...(source ? { source } : {}), name: source ? freshName(`${source}-copy`) : '', summary: '' });
  }
  async function editEntry(name: string) {
    if (!client || readOnlyRef.current) return;
    setPageError('');
    try {
      const copy = await client.openCopy({ kind: 'edit', name, source: name });
      openEditor(copy.id, `编辑 ${name}`);
    } catch (error) { setPageError(errorText(error)); }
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
      openEditor(copy.id, `${entryDialog.kind === 'new' ? '新建' : '克隆'} ${name}`);
    } catch (error) {
      setEntryDialog(current => current && ({ ...current, busy: false, error: errorText(error) }));
    }
  }
  const editing = client && !readOnly ? editor : undefined;
  const page = <main className="work-workspace wf-page" aria-label="工作流" tabIndex={-1} data-phone={phone || undefined}>
    <div className={`work-content wf-content${editing ? ' wf-content-editor' : ''}`}>
      {pageError && <p className="wf-error wf-page-error" role="alert">{pageError}</p>}
      {improving && <p className="wf-muted" role="status">正在按建议打开编辑副本…</p>}
      {!client ? <EmptyState actions={configure && <Button onClick={configure.run}>{configure.label}</Button>}>{blocked}</EmptyState>
        : editing ? <WorkflowEditor key={editing.copyId} title={editing.title} copyId={editing.copyId}
              harness={editing.harness} sessionShare={sessionShare} onSessionShare={onSessionShare}
              ensureSession={ensureSession} renderSession={renderSession} client={client}
              onSaved={read => { const saved = read?.header?.lane ?? read?.pin?.name; if (saved) setSelectedName(saved); setEditor(undefined); setReloadTick(value => value + 1); }}
              onDiscarded={() => { setEditor(undefined); setReloadTick(value => value + 1); }}
              onBack={() => { setEditor(undefined); setReloadTick(value => value + 1); }} />
          : <>
            <header className="work-page-head wf-head">
              <h1>工作流</h1>
              <span className="wf-count" aria-label={`共 ${list.entries.length} 条`}>{list.entries.length}</span>
              {!readOnly && <Button kind="primary" onClick={() => openEntryDialog('new')}>新建</Button>}
            </header>
            <div className={`wf-layout${selectedName ? ' has-selection' : ''}`}>
              <nav className="wf-list" aria-label="工作流列表">
                <input type="search" aria-label="搜索工作流" placeholder="搜索工作流" value={query}
                  onChange={event => setQuery(event.target.value)}/>
                {list.error && <div className="wf-list-error" role="alert">
                  <ErrorDetail>{list.error}</ErrorDetail>
                  <Button size="small" onClick={() => setReloadTick(value => value + 1)}>重试</Button>
                </div>}
                {showDrafts && <section className="wf-drafts" aria-label="未保存的工作流">
                  <h2>未保存的工作流</h2>
                  {copies.error && <div className="wf-list-error" role="alert">
                    <ErrorDetail>{`未保存的工作流读取失败：${copies.error}`}</ErrorDetail>
                    <Button size="small" onClick={() => setReloadTick(value => value + 1)}>重试</Button>
                  </div>}
                  {copies.items.map(copy => {
                    const pending = pendingIds.has(copy.id);
                    return <div key={copy.id} className="wf-draft-row" data-copy={copy.id}>
                      <div className="wf-copy-main">
                        <span className="wf-item-top"><strong>{copyName(copy)}</strong>
                          <small className="wf-badge">{copyKindText[copy.kind]}</small>
                          {pending && <small className="wf-badge wf-update">待完成保存</small>}
                          {(copy.errors?.length ?? 0) > 0 && <small className="wf-badge">不可读</small>}</span>
                        <span className="wf-item-meta">{copy.summary || '（无简介）'} · {copy.createdAt.slice(0, 10)}</span>
                        {copy.errors?.map((message, index) => <small key={index} className="wf-error">{message}</small>)}
                      </div>
                      <div className="wf-version-actions">
                        {pending && <Button size="small" busy={resaveBusy === copy.id} disabled={!!resaveBusy} onClick={() => void resaveCopy(copy.id)}>重存</Button>}
                        <Button size="small" onClick={() => openEditor(copy.id, copyName(copy))}>继续编辑</Button>
                        <Button size="small" kind="danger" disabled={discardBusy}
                          onClick={() => { setDiscard(copy); setDiscardError(''); setDiscardConflict(false); }}>丢弃</Button>
                      </div>
                    </div>;
                  })}
                </section>}
                <section aria-label="已保存的工作流">
                  {showDrafts && <h2>已保存的工作流</h2>}
                  {(() => {
                    const needle = query.trim().toLowerCase(); const filtered = list.entries.filter(entry => `${entry.name} ${entry.header?.summary ?? ''}`.toLowerCase().includes(needle));
                    if (list.loading && !list.entries.length) return <p role="status" className="wf-muted">正在读取工作流…</p>;
                    if (!list.entries.length) return <p className="wf-empty">还没有工作流。</p>;
                    if (!filtered.length) return <p className="wf-empty">没有匹配的工作流。</p>;
                    return filtered.map(entry => <div key={entry.name} className="wf-item-row">
                      <button type="button" className="wf-item" aria-pressed={selectedName === entry.name} onClick={() => setSelectedName(entry.name)}>
                        <span className="wf-item-top"><strong>{entry.name}</strong>
                          {isBuiltin(entry) ? <small className="wf-badge">内置</small> : <small className="wf-badge">本地</small>}
                          {entry.pending && <small className="wf-badge wf-update">待完成保存</small>}</span>
                        <span className="wf-item-meta">{entryVersion(entry)} · {entry.error ? '不可读' : `${entry.header?.steps.length ?? 0} 步`}
                          {entry.header?.summary ? ` · ${entry.header.summary}` : ''}</span>
                        {entry.error && <small className="wf-error">{entry.error}</small>}
                      </button>
                      {!readOnly && entry.pending && entry.id && <div className="wf-item-side">
                        <Button size="small" busy={resaveBusy === entry.id} disabled={!!resaveBusy} onClick={() => void resaveCopy(entry.id!)}>重存</Button>
                      </div>}
                    </div>);
                  })()}
                </section>
              </nav>
              {selectedEntry ? <WorkflowDetail entry={selectedEntry} detail={detail} readOnly={readOnly}
                canAnalyze={places.length > 0} analyzeNote={'message' in scope.status ? scope.status.message : undefined} showBack={readOnly} client={client} copies={copies.items}
                onProjectOverride={onOpenProjectSettings && projectChoices.length ? openProjectOverride : undefined}
                copiesLoading={copies.loading} copiesUnknown={Boolean(copies.error)} onEditCopy={place => openEditor(place.copyId, place.title)}
                onBack={() => setSelectedName(undefined)}
                onRetry={() => setReadTick(value => value + 1)}
                onReloadList={() => { setReloadTick(value => value + 1); setReadTick(value => value + 1); }}
                onAnalyze={() => setAnalysisName(selectedEntry.name)} onEdit={() => void editEntry(selectedEntry.name)}
                onClone={() => openEntryDialog('clone', selectedEntry.name)} onDelete={deleteEntry}/>
                : null}
            </div>
          </>}
    </div>
    {client && <>
      {analysisName && places.length > 0 && <LaneAnalysisDialog lane={analysisName} places={places} readOnly={readOnly} client={client}
        onClose={() => setAnalysisName(undefined)}
        onImprove={!readOnly && ensureSession && updateComposer ? (_place, suggestions) => { void improve(suggestions); } : undefined}/>}
      {choosingProject && <Dialog title="选择项目" size="small" onClose={() => setChoosingProject(false)}
        footer={<Button onClick={() => setChoosingProject(false)}>取消</Button>}>
        <div className="wf-project-choices">
          {projectChoices.map(choice => <Button key={choice.cell + ':' + choice.project} onClick={() => {
            setChoosingProject(false);
            onOpenProjectSettings?.({ cell: choice.cell, project: choice.project, ...(selectedEntry?.name ? { workflow: selectedEntry.name } : {}) });
          }}>{choice.label}</Button>)}
        </div>
      </Dialog>}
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
      {discard && <Dialog size="small" onClose={() => { if (!discardBusy) { setDiscard(undefined); setDiscardError(''); setDiscardConflict(false); } }}
        title={`丢弃 ${copyName(discard)}？`} footer={<>
          <Button onClick={() => { setDiscard(undefined); setDiscardError(''); setDiscardConflict(false); }} disabled={discardBusy}>取消</Button>
          <Button kind="danger" busy={discardBusy} disabled={!!resaveBusy} onClick={() => void discardCopy(discard)}>丢弃</Button>
        </>}>
        <p>{!discard.lastSavedName ? '副本和它的会话会一起移除。' : '丢弃后回到已保存的内容。'}</p>
        {discardError && <div className="wf-error" role="alert">
          <p>{discardError}</p>
          {discardConflict && <Button size="small" busy={resaveBusy === discard.id} disabled={!!resaveBusy} onClick={() => void resaveCopy(discard.id, true)}>重存</Button>}
        </div>}
      </Dialog>}
    </>}
  </main>; return page;
}
