import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LANE_AGENT_FILE, errorText, hasNews, onlineMark, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneRead } from '@polyforge/contract';
import { connectionLost, failedText, shareAuthor, useNarrow, usePhone, useReadAgain, useShares } from '@polyforge/ui/kit/browser';
import { Button, Dialog, EmptyState, ErrorDetail, Field, ListSearch, PageTabs, SharedPage, useScope, type ScopeActions, type ScopeWorkspaces } from '@polyforge/ui/kit/components';
import { isBuiltin, pendingSave } from '../index.ts';
import { improvementPrompt, trialPrompt } from './lane-analysis-client.ts';
import { LaneAnalysisDialog } from './workflow-analysis.tsx';
import { readAgent } from './workflow-agent.tsx';
import { useWorkflowProjects, WorkflowProjects, type OwnSettings } from './workflow-projects.tsx';
import { WorkflowDetail, WorkflowSharePreview, entryVersion, type DetailState } from './workflow-detail.tsx';
import { WorkflowEditor, type EnsureWorkflowSession, type RegisterUnsaved, type RenderWorkflowSession, type WorkflowEditorPlace } from './workflow-editor.tsx';
import type { RunsPort } from './workflow-runs.tsx';
import './workflow-view.css';

const searchIcon = <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"
  strokeLinecap="round"><path d="M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z" /></svg>;
const copyKindText: Record<LaneCopySummary['kind'], string> = { new: '新建', edit: '编辑副本', clone: '复制一份' };

type EntryDialog = { kind: 'new' | 'clone'; source?: string; name: string; summary: string; error?: string; busy?: boolean };
type Discard = { copy: LaneCopySummary; busy?: boolean; error?: string; conflict?: boolean };

function startModels(read: LaneRead, hostModels?: readonly string[]) {
  const { agent } = readAgent(read.files[LANE_AGENT_FILE]);
  return agent && (agent.models ?? hostModels);
}

export function WorkflowPage({ lanes, workspaces, blocked, registerUnsaved, ensureSession, renderSession, addToDraft, sessionShare, onSessionShare, settings,
  configure, runs, onOpenHubs }: Pick<ScopeActions, 'configure'> & {
  runs?: Omit<RunsPort, 'workspaces'>;
  lanes: LaneClient; workspaces: ScopeWorkspaces; blocked?: string;
  registerUnsaved: RegisterUnsaved;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession;
  addToDraft?: (sessionId: string, text: string) => void;
  sessionShare?: number; onSessionShare?: (share: number) => void;
  settings: OwnSettings;
  onOpenHubs: () => void;
}) {
  const scope = useScope(undefined, 'pair', workspaces);
  const client = blocked ? undefined : lanes;
  const phone = usePhone();
  const narrow = useNarrow();
  const readOnly = phone || narrow;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const [tab, setTab] = useState<'local' | 'hub'>('local');
  const [query, setQuery] = useState('');
  const shares = useShares('workflow', Boolean(client));
  const [reloadTick, setReloadTick] = useState(0);
  const lost = useReadAgain(() => setReloadTick(value => value + 1));
  const [list, setList] = useState<{ loading: boolean; entries: LaneEntry[]; error?: string }>({ loading: true, entries: [] });
  const [selectedName, setSelectedName] = useState<string>();
  const [browsing, setBrowsing] = useState(false);
  const [folded, setFolded] = useState(false);
  const page = useRef<HTMLElement>(null);
  const [detail, setDetail] = useState<DetailState>({ loading: false });
  const [readTick, setReadTick] = useState(0);
  const [analysisName, setAnalysisName] = useState<string>();
  const [editor, setEditor] = useState<WorkflowEditorPlace>();
  const [entryDialog, setEntryDialog] = useState<EntryDialog>();
  const [copies, setCopies] = useState<{ loading: boolean; items: LaneCopySummary[]; error?: string }>({ loading: false, items: [] });
  const [pageError, setPageError] = useState('');
  const [improving, setImproving] = useState(false);
  const [resaveBusy, setResaveBusy] = useState('');
  const [discard, setDiscard] = useState<Discard>();
  const places = scope.options.flatMap(item => item.project ? [{ project: item.project, profile: item.profile, label: item.label }] : []);
  const selectedEntry = list.entries.find(entry => entry.name === selectedName);
  const projectData = useWorkflowProjects(settings, Boolean(client && list.entries.length));
  const projects = selectedEntry && detail.read && <WorkflowProjects key={`own-${selectedEntry.name}`} name={selectedEntry.name} header={detail.read.header}
    models={startModels(detail.read, settings.hostModels)} lanes={list.entries} settings={settings} data={projectData} />;

  const showDrafts = !readOnly && (copies.items.length > 0 || Boolean(copies.error));
  const pendingIds = new Set(list.entries.filter(entry => entry.pending && entry.id).map(entry => entry.id!));
  const copyName = (copy: LaneCopySummary) => copy.name || copy.lastSavedName || '未命名工作流';
  const reload = () => setReloadTick(value => value + 1);
  const reread = () => setReadTick(value => value + 1);
  function selectWorkflow(name: string) {
    setBrowsing(false);
    setSelectedName(name);
  }

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.borderBoxSize[0]!.inlineSize;
      if (!width) return;
      const fold = width < 700;
      setFolded(fold);
      if (!fold) setBrowsing(false);
    });
    observer.observe(page.current!);
    return () => observer.disconnect();
  }, []);

  const selectSaved = (read: LaneRead) => {
    const saved = read?.header?.lane ?? read?.pin?.name;
    if (saved) selectWorkflow(saved);
  };
  const closeEditor = () => {
    setEditor(undefined);
    reload();
  };

  useEffect(() => {
    if (!client) {
      setList({ loading: true, entries: [] });
      return;
    }
    let active = true;
    setList(previous => ({ ...previous, loading: true, error: undefined }));
    client.list().then(entries => {
      if (!active) return;
      setList({ loading: false, entries });
      setSelectedName(previous => previous && entries.some(entry => entry.name === previous) ? previous
        : readOnlyRef.current ? undefined : entries[0]?.name);
    }, error => {
      if (active) connectionLost(error) ? lost() : setList(previous => ({ ...previous, loading: false, error: errorText(error) }));
    });
    return () => { active = false; };
  }, [client, reloadTick, readOnly, lost]);

  useEffect(() => {
    if (!client || readOnly) {
      setCopies({ loading: false, items: [] });
      return;
    }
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
    if (!client || !selectedName) {
      setDetail({ loading: false });
      return;
    }
    let active = true;
    setDetail({ loading: true });
    client.read(selectedName).then(read => {
      if (active) setDetail({ loading: false, read });
    }, error => {
      if (active) connectionLost(error) ? lost() : setDetail({ loading: false, error: errorText(error) });
    });
    return () => { active = false; };
  }, [client, selectedName, reloadTick, readTick, lost]);

  function openEditor(copyId: string, title?: string) {
    setPageError('');
    setEditor({ copyId, ...(title ? { title } : {}) });
  }

  function freshName(base: string) {
    const taken = new Set([...list.entries.map(entry => entry.name), ...copies.items.map(copy => copy.name ?? copy.lastSavedName ?? '')]);
    if (!taken.has(base)) return base;
    for (let index = 2; ; index += 1) {
      const candidate = `${base}-${index}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  async function resaveCopy(id: string, fromDiscard = false) {
    if (!client || resaveBusy) return;
    setResaveBusy(id);
    setPageError('');
    try {
      const read = await client.saveCopy(id);
      if (fromDiscard) setDiscard(undefined);
      reload();
      reread();
      selectSaved(read);
    } catch (caught) {
      const error = failedText('重存失败', caught);
      if (fromDiscard) setDiscard(current => current && { ...current, error, conflict: true });
      else setPageError(error);
    } finally { setResaveBusy(''); }
  }

  async function discardCopy({ copy, busy }: Discard) {
    if (!client || busy) return;
    setDiscard({ copy, busy: true });
    try {
      await client.discardCopy(copy.id);
      setDiscard(undefined);
      reload();
      reread();
    } catch (error) {
      setDiscard({ copy, error: failedText('丢弃失败', error), conflict: pendingSave(error) });
    }
  }

  async function askInCopy(prompt: string) {
    if (!client || readOnly || !selectedEntry || !ensureSession || !addToDraft) return;
    const entry = selectedEntry;
    setAnalysisName(undefined);
    setImproving(true);
    setPageError('');
    try {
      const copy = await client.openCopy({ kind: 'edit', name: entry.name, source: entry.name });
      const session = await ensureSession({ id: copy.id });
      addToDraft(session.id, prompt);
      reload();
      openEditor(copy.id, copy.name ?? entry.name);
    } catch (error) {
      setPageError(failedText('无法打开编辑副本', error));
    } finally { setImproving(false); }
  }

  async function deleteEntry() {
    if (!client || !selectedEntry) return;
    const ifHash = selectedEntry.hash ?? detail.read?.hash;
    if (!ifHash) {
      reread();
      throw new Error('工作流内容标识缺失或已变化，请重新加载后再删除');
    }
    const index = list.entries.findIndex(entry => entry.name === selectedEntry.name);
    const neighbor = list.entries[index + 1]?.name ?? list.entries[index - 1]?.name;
    await client.remove(selectedEntry.name, { ifHash });
    setSelectedName(neighbor);
    reload();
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
    if (!name) {
      setEntryDialog({ ...entryDialog, error: '请输入名称。' });
      return;
    }
    setEntryDialog({ ...entryDialog, busy: true, error: undefined });
    try {
      const copy = await client.openCopy({ kind: entryDialog.kind, name,
        ...(entryDialog.source ? { source: entryDialog.source } : {}),
        ...(entryDialog.summary.trim() ? { summary: entryDialog.summary.trim() } : {}) });
      setEntryDialog(undefined);
      openEditor(copy.id, `${entryDialog.kind === 'new' ? '新建' : '复制一份'} ${name}`);
    } catch (error) {
      setEntryDialog(current => current && ({ ...current, busy: false, error: errorText(error) }));
    }
  }

  const editing = client && !readOnly ? editor : undefined;
  const editingCopy = editing ? copies.items.find(item => item.id === editing.copyId) : undefined;
  const editingEntry = editingCopy?.lastSavedName ? list.entries.find(entry => entry.name === editingCopy.lastSavedName) : selectedEntry;
  const switchTab = (next: 'local' | 'hub') => {
    setTab(next);
    if (next === 'hub') shares.reload();
  };
  const renderEntryRow = (entry: LaneEntry) => {
    const shareNews = hasNews('workflow', entry.origin, shares.rows, entry.shared);
    const published = onlineMark('workflow', entry.shared, entry.name, shares.rows).length > 0;
    const modifiedInstalled = Boolean(entry.origin && entry.versionLabel && !entry.versionLabel.startsWith('AIHub '));
    const author = entry.origin ? shareAuthor(entry.origin, shares.rows, 'workflow') : undefined;
    return <div key={entry.name} className="wf-item-row">
      <button type="button" className="pf-list-row wf-item" aria-pressed={selectedName === entry.name} onClick={() => selectWorkflow(entry.name)}>
        <span className="wf-item-top"><strong>{entry.name}</strong>
          <span className="pf-tag">{entry.origin ? '来自 AIHub' : isBuiltin(entry) ? '内置' : '本地'}</span>
          {shareNews ? <span className="pf-tag" data-tone="blue">有新版本</span>
            : entry.news ? <span className="pf-tag" data-tone="blue">官方有更新</span>
            : entry.customized || modifiedInstalled ? <span className="pf-tag">改过</span> : null}
          {published && <span className="pf-tag" data-tone="green">已公开</span>}
          {entry.pending && <span className="pf-tag" data-tone="amber">待完成保存</span>}</span>
        <span className="wf-item-meta">{author ? `${author}公开 · ` : ''}{entryVersion(entry)} · {entry.error ? '不可读' : `${entry.header?.steps.length ?? 0} 步`}
          {entry.header?.summary ? ` · ${entry.header.summary}` : ''}</span>
        {entry.error && <small className="wf-error">{entry.error}</small>}
      </button>
      {!readOnly && entry.pending && entry.id && <div className="wf-item-side">
        <Button size="small" busy={resaveBusy === entry.id} disabled={!!resaveBusy} onClick={() => void resaveCopy(entry.id!)}>重存</Button>
      </div>}
    </div>;
  };
  return <main ref={page} className="work-workspace wf-page" aria-label="工作流" tabIndex={-1} data-phone={phone || undefined}>
    {projectData.readers}
    <div className={`work-content wf-content${editing ? ' wf-content-editor' : ''}`}>
      {pageError && <p className="wf-error wf-page-error" role="alert">{pageError}</p>}
      {improving && <p className="wf-muted" role="status">正在打开编辑副本…</p>}
      {!client ? <EmptyState actions={configure && <Button onClick={configure.run}>{configure.label}</Button>}>{blocked}</EmptyState>
        : editing ? <WorkflowEditor key={editing.copyId} title={editing.title} copyId={editing.copyId} origin={editingEntry?.origin}
              sessionShare={sessionShare} onSessionShare={onSessionShare}
              registerUnsaved={registerUnsaved} ensureSession={ensureSession} renderSession={renderSession} client={client}
              settings={settings}
              onSaved={read => {
                selectSaved(read);
                closeEditor();
              }}
              onDiscarded={error => {
                closeEditor();
                if (error) setPageError(error);
              }} onBack={closeEditor}
              onRestart={nextCopyId => openEditor(nextCopyId, editing.title)}
              onAskTrial={addToDraft && ((sessionId, trial) => addToDraft(sessionId, trialPrompt(trial)))} />
          : <>
            <header className="work-page-head wf-head">
              <h1>工作流</h1>
              {!phone && <span className="wf-count" aria-label={`共 ${list.entries.length} 条`}>{list.entries.length}</span>}
              {phone && <PageTabs className="share-tabs wf-head-tabs" label="查看范围" value={tab} onChange={switchTab} tabs={[
                { id: 'local', label: '本机', count: list.entries.length },
                { id: 'hub', label: 'AIHub 公开', count: shares.hubs.length ? shares.rows.length : undefined },
              ]} />}
              {!readOnly && <Button kind="primary" onClick={() => openEntryDialog('new')}>新建</Button>}
            </header>
            {!phone && <PageTabs className="share-tabs" label="查看范围" value={tab} onChange={switchTab} tabs={[
              { id: 'local', label: '本机', count: list.entries.length },
              { id: 'hub', label: 'AIHub 公开', count: shares.hubs.length ? shares.rows.length : undefined },
            ]} />}
            {tab === 'hub' ? <SharedPage kind="workflow" shares={shares} onOpenSettings={onOpenHubs}
              localItems={list.entries.map(entry => ({ id: entry.name, name: entry.name, origin: entry.origin, shared: entry.shared }))}
              onInstalled={() => reload()}
              onGoLocal={id => {
                setTab('local');
                selectWorkflow(id);
              }}
              renderContent={content => <WorkflowSharePreview files={content.files} settings={settings} />} /> : <div data-folded={folded || undefined} className={`wf-layout${selectedName && !browsing ? ' has-selection' : ''}`}>
              <nav className="wf-list" aria-label="工作流列表">
                <div className="list-toolbar"><ListSearch label="搜索工作流" value={query} onChange={setQuery} icon={searchIcon} /></div>
                {list.error && <div className="wf-list-error" role="alert">
                  <ErrorDetail>{list.error}</ErrorDetail>
                  <Button size="small" onClick={reload}>重试</Button>
                </div>}
                {showDrafts && <section className="wf-drafts" aria-label="未保存的工作流">
                  <h2>未保存的工作流</h2>
                  {copies.error && <div className="wf-list-error" role="alert">
                    <ErrorDetail>{`未保存的工作流读取失败：${copies.error}`}</ErrorDetail>
                    <Button size="small" onClick={reload}>重试</Button>
                  </div>}
                  {copies.items.map(copy => {
                    const pending = pendingIds.has(copy.id);
                    return <div key={copy.id} className="wf-draft-row" data-copy={copy.id}>
                      <div className="wf-copy-main">
                        <span className="wf-item-top"><strong>{copyName(copy)}</strong>
                          <span className="pf-tag">{copyKindText[copy.kind]}</span>
                          {pending && <span className="pf-tag" data-tone="amber">待完成保存</span>}
                          {(copy.errors?.length ?? 0) > 0 && <span className="pf-tag">不可读</span>}</span>
                        <span className="wf-item-meta">{copy.summary || '（无简介）'} · {copy.createdAt.slice(0, 10)}</span>
                        {copy.errors?.map((message, index) => <small key={index} className="wf-error">{message}</small>)}
                      </div>
                      <div className="wf-version-actions">
                        {pending && <Button size="small" busy={resaveBusy === copy.id} disabled={!!resaveBusy} onClick={() => void resaveCopy(copy.id)}>重存</Button>}
                        <Button size="small" onClick={() => openEditor(copy.id, copyName(copy))}>继续编辑</Button>
                        <Button size="small" kind="danger-outline" disabled={discard?.busy} onClick={() => setDiscard({ copy })}>丢弃</Button>
                      </div>
                    </div>;
                  })}
                </section>}
                {(() => {
                  const needle = query.trim().toLowerCase();
                  const filtered = list.entries.filter(entry => {
                    const author = entry.origin ? shareAuthor(entry.origin, shares.rows, 'workflow') : '';
                    return `${entry.name} ${entry.header?.summary ?? ''} ${author}`.toLowerCase().includes(needle);
                  });
                  const fromHub = filtered.filter(entry => Boolean(entry.origin));
                  const ownAndBuiltin = filtered.filter(entry => !entry.origin);
                  if (list.loading && !list.entries.length) return <section aria-label="已保存的工作流"><p role="status" className="wf-muted">正在读取工作流…</p></section>;
                  if (!list.entries.length) return <section aria-label="已保存的工作流"><p className="wf-empty">还没有工作流。</p></section>;
                  if (!filtered.length) return <section aria-label="已保存的工作流"><p className="wf-empty">没有匹配的工作流。</p></section>;
                  return <>
                    {fromHub.length > 0 && <section className="wf-group" aria-label="来自 AIHub">
                      <h2>来自 AIHub</h2>
                      {fromHub.map(renderEntryRow)}
                    </section>}
                    {ownAndBuiltin.length > 0 && <section aria-label="已保存的工作流">
                      {(showDrafts || fromHub.length > 0) && <h2>已保存的工作流</h2>}
                      {ownAndBuiltin.map(renderEntryRow)}
                    </section>}
                  </>;
                })()}
              </nav>
              {selectedEntry ? <WorkflowDetail entry={selectedEntry} detail={detail} readOnly={readOnly}
                canAnalyze={places.length > 0} analyzeNote={'message' in scope.status ? scope.status.message : undefined} showBack={readOnly || folded} client={client} copies={copies.items}
                settings={settings} projects={projects} shares={shares}
                runs={runs && {
                  ...runs,
                  workspaces: workspaces.index?.workspaces.filter(({ disabled }) => !disabled) ?? [],
                }}
                copiesLoading={copies.loading} copiesUnknown={Boolean(copies.error)} onEditCopy={place => openEditor(place.copyId, place.title)}
                onBack={() => {
                  if (readOnly) setSelectedName(undefined);
                  else setBrowsing(true);
                }}
                onRetry={reread}
                onReloadList={() => {
                  reload();
                  reread();
                }}
                onAnalyze={() => setAnalysisName(selectedEntry.name)} onEdit={() => void editEntry(selectedEntry.name)}
                onAskTrial={ensureSession && addToDraft ? trial => void askInCopy(trialPrompt(trial)) : undefined}
                onClone={() => openEntryDialog('clone', selectedEntry.name)} onDelete={deleteEntry} />
                : null}
            </div>}
          </>}
    </div>
    {client && <>
      {analysisName && places.length > 0 && <LaneAnalysisDialog lane={analysisName} places={places} readOnly={readOnly} client={client}
        onClose={() => setAnalysisName(undefined)}
        onImprove={!readOnly && ensureSession && addToDraft ? (_place, suggestions) => { void askInCopy(improvementPrompt(suggestions)); } : undefined}/>}
      {entryDialog && <Dialog title={entryDialog.kind === 'new' ? '新建工作流' : `复制一份 ${entryDialog.source ?? ''}`}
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
      {discard && <Dialog size="small" onClose={() => { if (!discard.busy) setDiscard(undefined); }}
        title={`丢弃 ${copyName(discard.copy)}？`} footer={<>
          <Button onClick={() => setDiscard(undefined)} disabled={discard.busy}>取消</Button>
          <Button kind="danger" busy={discard.busy} disabled={!!resaveBusy} onClick={() => void discardCopy(discard)}>丢弃</Button>
        </>}>
        <p>{!discard.copy.lastSavedName ? '副本和它的会话会一起移除。' : '丢弃后回到已保存的内容。'}</p>
        {discard.error && <div className="wf-error" role="alert">
          <p>{discard.error}</p>
          {discard.conflict && <Button size="small" busy={resaveBusy === discard.copy.id} disabled={!!resaveBusy} onClick={() => void resaveCopy(discard.copy.id, true)}>重存</Button>}
        </div>}
      </Dialog>}
    </>}
  </main>;
}
