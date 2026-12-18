import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { errorText, type LaneClient, type LaneDraftSummary, type LaneEntry, type LaneRead } from '@polyforge/contract';
import { WorkflowCreateDialog, WorkflowDraftEditor } from '@polyforge/ui';
import { usePhone } from '@polyforge/ui/kit/browser';
import { Button, EmptyState, ErrorDetail, ScopePicker, ScopeState, useScope, type ScopeActions } from '@polyforge/ui/kit/components';
import { pageLanes } from '../lanes.ts';
import { openingOf, type Suggestion } from '../lane-analysis-client.ts';
import { LaneAnalysisDialog } from '../workflow-analysis.tsx';
import { WorkflowDetail, entryVersion, useWorkflowModels, type DetailState } from '../workflow-detail.tsx';
import { WorkflowInstallDialog } from '../workflow-install.tsx';
import { registerRefreshParticipant } from '../refresh-check.ts';
import '../workflow-view.css';
function useNarrow(limit = 900) {
  const [narrow, setNarrow] = useState(() => window.matchMedia(`(max-width:${limit}px)`).matches); useEffect(() => {
    const media = window.matchMedia(`(max-width:${limit}px)`); const update = () => setNarrow(media.matches);
    update(); media.addEventListener('change', update); return () => media.removeEventListener('change', update);
  }, [limit]); return narrow;
}
const isBuiltin = (entry: Pick<LaneEntry, 'builtin' | 'readonly' | 'source'>) =>
  entry.builtin === true || entry.readonly === true || (entry.builtin === undefined && entry.source === 'factory');
type CreateRequest = { mode: 'new' | 'clone'; source?: LaneEntry; initialName?: string; initialInput?: string };
export function WorkflowPage({ initialWorkspace, revision, blocked, onLeaveGuard, ...actions }: ScopeActions & {
  initialWorkspace?: string; revision?: number; blocked?: string; onLeaveGuard?: (guard: (() => Promise<boolean>) | undefined) => void;
}) {
  const scope = useScope({ workspace: initialWorkspace }, 'pair', !blocked, revision); const workspace = scope.workspace?.path ?? '';
  const project = scope.option?.project ?? ''; const profile = scope.option?.profile;
  const client = useMemo(() => workspace
    ? pageLanes({ workspace, project, ...(profile ? { profile } : {}) }) : undefined, [workspace, project, profile]);
  const phone = usePhone(); const narrow = useNarrow();
  const readOnly = phone || narrow; const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly; const scopeKeyRef = useRef(scope.key);
  scopeKeyRef.current = scope.key; const models = useWorkflowModels(workspace || undefined, project, revision ?? 0);
  const [query, setQuery] = useState(''); const [reloadTick, setReloadTick] = useState(0);
  const [list, setList] = useState<{ loading: boolean; entries: LaneEntry[]; error?: string }>({ loading: false, entries: [] });
  const [drafts, setDrafts] = useState<LaneDraftSummary[]>([]); const [draftsError, setDraftsError] = useState('');
  const [selectedName, setSelectedName] = useState<string>(); const [detail, setDetail] = useState<DetailState>({ loading: false });
  const [readTick, setReadTick] = useState(0); const [editor, setEditor] = useState<{ client: LaneClient; draftId: string }>();
  const [create, setCreate] = useState<CreateRequest>(); const [installOpen, setInstallOpen] = useState(false);
  const [analysisName, setAnalysisName] = useState<string>(); const [pageError, setPageError] = useState('');
  const [improveBusy, setImproveBusy] = useState(false); const loadedKey = useRef('');
  const editorRef = useRef(editor); editorRef.current = editor;
  const editorParticipantRef = useRef<Parameters<typeof registerRefreshParticipant>[0] | undefined>(undefined);
  const lastScopeRef = useRef(scope.key);
  const registerEditorRefresh = useCallback((participant: Parameters<typeof registerRefreshParticipant>[0]) => {
    const registered = { ...participant, id: participant.id.startsWith('workflow-draft') ? participant.id : `workflow-draft:${participant.id}` };
    editorParticipantRef.current = registered;
    const off = registerRefreshParticipant(registered);
    return () => { if (editorParticipantRef.current === registered) editorParticipantRef.current = undefined; off(); };
  }, []);
  useEffect(() => {
    if (!onLeaveGuard) return;
    onLeaveGuard(async () => { const participant = editorParticipantRef.current;
      if (!editorRef.current || !participant || !participant.dirty()) return true;
      if (!participant.flush) return false;
      try { const saved = await participant.flush(); if (!saved) setPageError('草稿尚未保存，未离开工作流页；请重试保存或先处理名称/修订冲突。'); return saved; }
      catch (error) { setPageError(`草稿尚未保存，未离开工作流页：${errorText(error)}`); return false; }
    }); return () => onLeaveGuard(undefined);
  }, [onLeaveGuard]);
  useEffect(() => {
    if (!editor) return;
    const ask = (event: BeforeUnloadEvent) => { if (!editorParticipantRef.current?.dirty()) return; event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', ask); return () => window.removeEventListener('beforeunload', ask);
  }, [editor]);
  const places = workspace ? scope.options.flatMap(item => item.project ? [{ workspace, project: item.project, profile: item.profile }] : []) : [];
  places.sort((a, b) => Number(b.project === project) - Number(a.project === project)); const selectedEntry = list.entries.find(entry => entry.name === selectedName);
  useEffect(() => {
    if (!client) { setList({ loading: false, entries: [] }); setDrafts([]); setDraftsError(''); return; }
    if (editorRef.current && loadedKey.current !== scope.key) return;
    const changed = loadedKey.current !== scope.key; if (changed) {
      loadedKey.current = scope.key; setList({ loading: true, entries: [] }); setDrafts([]); setDraftsError('');
      setSelectedName(undefined); setDetail({ loading: false }); setReadTick(0);
      setEditor(undefined); setCreate(undefined); setInstallOpen(false); setAnalysisName(undefined); setPageError('');
    }
    let active = true; setList(previous => ({ ...previous, loading: true, error: undefined }));
    client.list().then(entries => {
      if (!active) return; setList({ loading: false, entries });
      setSelectedName(previous => previous && entries.some(entry => entry.name === previous) ? previous
        : readOnlyRef.current ? undefined : entries[0]?.name);
    }, error => {
      if (active) setList(previous => ({ ...previous, loading: false, error: errorText(error) }));
    });
    if (readOnly) { setDrafts([]); setDraftsError(''); } else client.drafts().then(rows => {
      if (active) setDrafts(Array.isArray(rows) ? rows : []);
    }, error => {
      if (active) setDraftsError(errorText(error));
    }); return () => { active = false; };
  }, [client, scope.key, reloadTick, readOnly]);
  useEffect(() => {
    if (lastScopeRef.current === scope.key) return;
    const nextKey = scope.key;
    if (!editorRef.current) { lastScopeRef.current = nextKey; return; }
    let cancelled = false;
    const participant = editorParticipantRef.current;
    const finish = (saved: boolean) => {
      if (cancelled) return;
      if (!saved) { setPageError('草稿尚未保存，未切换数据范围；请重试保存或先返回列表。'); return; }
      lastScopeRef.current = nextKey; editorParticipantRef.current = undefined;
      setEditor(undefined); setCreate(undefined); setInstallOpen(false); setAnalysisName(undefined); setPageError('');
      setReloadTick(value => value + 1);
    };
    void (async () => {
      let saved = false;
      if (participant) {
        if (!participant.dirty()) saved = true;
        else if (participant.flush) { try { saved = !!(await participant.flush()); } catch { saved = false; } }
      }
      finish(saved);
    })();
    return () => { cancelled = true; };
  }, [scope.key]);
  useEffect(() => {
    if (!client || !selectedName) { setDetail({ loading: false }); return; }
    let active = true; setDetail({ loading: true });
    client.read(selectedName).then(read => {
      if (active) setDetail({ loading: false, read });
    }, error => {
      if (active) setDetail({ loading: false, error: errorText(error) });
    }); return () => { active = false; };
  }, [client, selectedName, reloadTick, readTick]); function openEditor(id: string) {
    if (!client) return;
    setCreate(undefined); setInstallOpen(false); setAnalysisName(undefined); setPageError(''); setEditor({ client, draftId: id });
  }
  function freshName(base: string) {
    const taken = new Set([...list.entries.map(entry => entry.name), ...drafts.map(draft => draft.name)]); if (!taken.has(base)) return base;
    for (let index = 2; ; index += 1) {
      const candidate = `${base}-${index}`; if (!taken.has(candidate)) return candidate;
    }
  }
  async function editEntry(entry: LaneEntry) {
    if (!client || readOnly) return; const existing = drafts.find(draft => draft.kind === 'edit' && draft.name === entry.name && (draft.source ?? draft.name) === entry.name);
    if (existing) { openEditor(existing.id); return; }
    const key = scopeKeyRef.current; try {
      const draft = await client.openDraft({ kind: 'edit', name: entry.name, source: entry.name }); if (key === scopeKeyRef.current) openEditor(draft.id);
    } catch (error) {
      if (key === scopeKeyRef.current) setPageError(`无法打开编辑草稿：${errorText(error)}`);
    }
  }
  async function improve(name: string, suggestions: readonly Suggestion[]) {
    const entry = list.entries.find(item => item.name === name) ?? (selectedEntry?.name === name ? selectedEntry : undefined); setAnalysisName(undefined);
    if (!entry || !client || readOnly) return; const opening = openingOf(suggestions);
    if (isBuiltin(entry)) {
      setCreate({ mode: 'clone', source: entry, initialName: freshName(`${entry.name}-copy`), initialInput: opening });
      return;
    }
    const key = scopeKeyRef.current; setImproveBusy(true); setPageError('');
    try {
      const existing = drafts.find(draft => draft.kind === 'edit' && draft.name === entry.name && (draft.source ?? draft.name) === entry.name); let draftId: string;
      if (existing) {
        const full = await client.readDraft(existing.id);
        const input = full.input ? `${full.input}\n\n${opening}` : opening;
        await client.writeDraft(existing.id, { ifRevision: full.revision, input });
        draftId = existing.id;
      } else {
        const opened = await client.openDraft({ kind: 'edit', name: entry.name, source: entry.name });
        const updated = await client.writeDraft(opened.id, { ifRevision: opened.revision, input: opening });
        draftId = updated.id;
      }
      if (key === scopeKeyRef.current) openEditor(draftId);
    } catch (error) {
      if (key === scopeKeyRef.current) setPageError(`无法把改进意见带入草稿：${errorText(error)}`);
    } finally { setImproveBusy(false); }
  }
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
  const page = <main className="work-workspace wf-page" aria-label="工作流" tabIndex={-1} data-phone={phone || undefined}>
    <div className="work-content wf-content">
      {pageError && <p className="wf-error wf-page-error" role="alert">{pageError}</p>}
      {blocked ? <EmptyState actions={actions.configure && <Button onClick={actions.configure.run}>{actions.configure.label}</Button>}>{blocked}</EmptyState>
        : scope.status.kind === 'empty' && scope.status.need === 'workspace'
          ? <EmptyState actions={actions.addWorkspace && <Button onClick={actions.addWorkspace}>添加工作空间</Button>}>
            尚未添加工作空间：工作流按工作空间查看。
          </EmptyState>
          : !workspace || scope.status.kind === 'error' || !client ? <ScopeState scope={scope} {...actions} />
          : editor ? <WorkflowDraftEditor client={editor.client} draftId={editor.draftId} models={models}
              registerRefresh={registerEditorRefresh}
              onBack={() => { lastScopeRef.current = scope.key; setEditor(undefined); setReloadTick(value => value + 1); }}
              onSaved={(entry: LaneRead) => {
                lastScopeRef.current = scope.key; setEditor(undefined); const name = entry?.header?.lane ?? entry?.pin?.name;
                if (name) setSelectedName(name); setReloadTick(value => value + 1);
              }}
              onDiscarded={() => { lastScopeRef.current = scope.key; setEditor(undefined); setReloadTick(value => value + 1); }}/>
          : <>
            <header className="work-page-head wf-head">
              <h1>工作流</h1>
              <span className="wf-count" aria-label={`已安装 ${list.entries.length} 条`}>{list.entries.length}</span>
              <ScopePicker scope={scope}/>
              {!readOnly && <Button kind="primary" className="wf-new" onClick={() => setCreate({ mode: 'new' })}>新建</Button>}
            </header>
            {improveBusy && <p className="wf-muted" role="status">正在把改进意见带入草稿…</p>}
            <div className={`wf-layout${selectedName ? ' has-selection' : ''}`}>
              <nav className="wf-list" aria-label="工作流列表">
                <input type="search" aria-label="搜索工作流" placeholder="搜索工作流" value={query}
                  onChange={event => setQuery(event.target.value)}/>
                {list.error && <div className="wf-list-error" role="alert">
                  <ErrorDetail>{list.error}</ErrorDetail>
                  <Button size="small" onClick={() => setReloadTick(value => value + 1)}>重试</Button>
                </div>}
                {draftsError && <p className="wf-error" role="alert">草稿列表读取失败：{draftsError}</p>}
                {!readOnly && drafts.length > 0 && <section className="wf-drafts" aria-label="继续草稿">
                  <h2>继续草稿</h2>
                  {drafts.map(draft => <button key={draft.id} type="button" className="wf-draft"
                    onClick={() => openEditor(draft.id)}>继续编辑 · {draft.name || '未命名草稿'}</button>)}
                </section>}
                <section aria-label="已安装">
                  <h2>已安装</h2>
                  {(() => {
                    const needle = query.trim().toLowerCase(); const filtered = list.entries.filter(entry => `${entry.name} ${entry.header?.summary ?? ''}`.toLowerCase().includes(needle));
                    if (list.loading && !list.entries.length) return <p role="status" className="wf-muted">正在读取工作流…</p>;
                    if (!list.entries.length) return <p className="wf-empty">还没有工作流：点「新建」创建工作流，或从下方安装入口重装内置工作流。</p>;
                    if (!filtered.length) return <p className="wf-empty">没有匹配的工作流：换个关键词，或从下方安装入口重装内置工作流。</p>;
                    return filtered.map(entry => <button key={entry.name} type="button" className="wf-item"
                      aria-pressed={selectedName === entry.name} onClick={() => { setSelectedName(entry.name); setPageError(''); }}>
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
                onEdit={() => void editEntry(selectedEntry)}
                onClone={() => setCreate({ mode: 'clone', source: selectedEntry, initialName: freshName(`${selectedEntry.name}-copy`) })}
                onAnalyze={() => setAnalysisName(selectedEntry.name)} onUpdate={updateEntry} onDelete={deleteEntry}/>
                : <section className="wf-detail-empty" aria-label="工作流详情"><p className="wf-muted">新建工作流或从安装入口安装</p></section>}
            </div>
          </>}
    </div>
    {client && <>
      {installOpen && <WorkflowInstallDialog client={client} project={project} installed={list.entries}
        onInstalled={name => setSelectedName(name)} onRefresh={() => setReloadTick(value => value + 1)}
        onClose={() => { setInstallOpen(false); setReloadTick(value => value + 1); }}/>}
      {create && <WorkflowCreateDialog client={client} mode={create.mode} source={create.source}
        initialName={create.initialName} initialInput={create.initialInput}
        onOpened={draft => { setCreate(undefined); if (client) setEditor({ client, draftId: draft.id }); setReloadTick(value => value + 1); }}
        onClose={() => setCreate(undefined)}/>}
      {analysisName && places.length > 0 && <LaneAnalysisDialog lane={analysisName} places={places} readOnly={readOnly}
        onClose={() => setAnalysisName(undefined)}
        onImprove={!readOnly ? (_place, suggestions) => { void improve(analysisName, suggestions); } : undefined}/>}
    </>}
  </main>; return page;
}
