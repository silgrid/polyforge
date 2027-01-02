import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LANE_AGENT_FILE, errorText, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneRead } from '@polyforge/contract';
import { connectionLost, failedText, isLaneBuiltin, partitionLibrary, pickLibraryItem, shareAuthor, useNarrow, usePhone, useReadAgain, useShares } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, EmptyState, ErrorDetail, LibraryList, ShareScopeTabs, shareSearchIcon, SharedPage, useConfirmAction, useInstalledFold, useScope, useShareTab, type ScopeActions, type ScopeWorkspaces } from '@polyforge/ui/kit/components';
import { pendingSave, workflowHasScripts } from '../index.ts';
import { improvementPrompt, trialPrompt } from './lane-analysis-client.ts';
import { LaneAnalysisDialog } from './workflow-analysis.tsx';
import { readAgent } from './workflow-agent.tsx';
import { useWorkflowProjects, WorkflowProjects, type OwnSettings } from './workflow-projects.tsx';
import { WorkflowDetail, WorkflowSharePreview, type DetailState } from './workflow-detail.tsx';
import { WorkflowEditor, type EnsureWorkflowSession, type RegisterUnsaved, type RenderWorkflowSession, type WorkflowEditorPlace } from './workflow-editor.tsx';
import { copyDiscardInfo, copyName, entrySig, freshCopyName, useWorkflowLibrary, WorkflowDraftRows, WorkflowEntryDialog, WorkflowEntryRow, type EntryDialog } from './workflow-list.tsx';
import type { RunsPort } from './workflow-runs.tsx';
import './workflow-view.css';

function startModels(read: LaneRead, hostModels?: readonly string[]) {
  const { agent } = readAgent(read.files[LANE_AGENT_FILE]);
  return agent && (agent.models ?? hostModels);
}

type WorkflowPageProps = Pick<ScopeActions, 'configure'> & {
  runs?: Omit<RunsPort, 'workspaces'>; lanes: LaneClient; workspaces: ScopeWorkspaces; blocked?: string;
  registerUnsaved: RegisterUnsaved; ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession;
  addToDraft?: (sessionId: string, text: string) => void; sessionShare?: number; onSessionShare?: (share: number) => void;
  settings: OwnSettings; onOpenHubs: () => void;
};

function selectWorkflowEntries({ entries, query, shares, installedFolded, readOnly, selectedName, lockedName }: {
  entries: LaneEntry[]; query: string; shares: ReturnType<typeof useShares>; installedFolded: boolean;
  readOnly: boolean; selectedName?: string; lockedName?: string;
}) {
  const needle = query.trim().toLowerCase();
  const filtered = entries.filter(entry => {
    const author = entry.origin ? shareAuthor(entry.origin, shares) : '';
    return `${entry.name} ${entry.header?.summary ?? ''} ${author}`.toLowerCase().includes(needle);
  });
  const groupOptions = {
    name: (entry: LaneEntry) => entry.name,
    builtin: isLaneBuiltin,
    origin: (entry: LaneEntry) => entry.origin,
    author: (origin: NonNullable<LaneEntry['origin']>) => shareAuthor(origin, shares),
  };
  const { installed: allInstalled } = partitionLibrary(entries, groupOptions);
  const { installed, custom } = partitionLibrary(filtered, groupOptions);
  const visible = [...(needle.length > 0 || !installedFolded ? installed : []), ...custom];
  const selectedEntry = readOnly
    ? (selectedName ? entries.find(entry => entry.name === selectedName) : undefined)
    : pickLibraryItem({
      selected: selectedName ?? lockedName,
      keyOf: entry => entry.name,
      all: entries,
      visible,
      installed: allInstalled,
    });
  return { installed, custom, visible, selectedEntry };
}

function useWorkflowDetailRead({ client, activeName, activeSig, reloadTick, lost }: {
  client?: LaneClient; activeName?: string; activeSig: string; reloadTick: number; lost: () => void;
}) {
  const [lastRead, setLastRead] = useState<DetailState & { name?: string }>({ loading: false });
  const [readTick, setReadTick] = useState(0);
  const detail: DetailState = activeName && lastRead.name === activeName ? lastRead : { loading: true };
  const reread = () => setReadTick(value => value + 1);

  useEffect(() => {
    if (!client || !activeName) {
      setLastRead({ loading: false });
      return;
    }
    let active = true;
    setLastRead(previous => (previous.name === activeName
      ? { ...previous, loading: true, error: undefined }
      : { name: activeName, loading: true }));
    client.read(activeName).then(read => {
      if (active) setLastRead({ name: activeName, loading: false, read });
    }, error => {
      if (!active) return;
      if (connectionLost(error)) lost();
      else setLastRead(previous => (previous.name === activeName
        ? { ...previous, loading: false, error: errorText(error) }
        : { name: activeName, loading: false, error: errorText(error) }));
    });
    return () => {
      active = false;
    };
  }, [client, activeName, activeSig, reloadTick, readTick, lost]);

  return { detail, reread };
}

type LibraryViewProps = {
  phone: boolean; readOnly: boolean; folded: boolean; browsing: boolean; tab: 'local' | 'hub';
  switchTab: (next: 'local' | 'hub') => void; shares: ReturnType<typeof useShares>;
  list: ReturnType<typeof useWorkflowLibrary>['list']; copies: ReturnType<typeof useWorkflowLibrary>['copies'];
  installed: LaneEntry[]; custom: LaneEntry[]; installedFolded: boolean; setInstalledFolded: (next: boolean) => void;
  query: string; onQuery: (next: string) => void; selectedEntry?: LaneEntry; detail: DetailState;
  places: { project: string; profile: string; label: string }[]; analyzeNote?: string; client: LaneClient;
  settings: OwnSettings; projects: ReturnType<typeof WorkflowProjects> | false | undefined;
  runs?: Omit<RunsPort, 'workspaces'>; workspaces: ScopeWorkspaces; resaveBusy: string; discardBusy: boolean;
  onOpenHubs: () => void; onNew: () => void; onReload: () => void; onReread: () => void; onSelect: (name: string) => void;
  onBack: () => void; onResave: (id: string) => void; onEditCopy: (copy: LaneCopySummary) => void;
  onOpenEditor: (place: WorkflowEditorPlace) => void; onDiscard: (copy: LaneCopySummary) => void;
  onAnalyze: (name: string) => void; onEdit: (name: string) => void;
  onAskTrial?: (trial: Parameters<typeof trialPrompt>[0]) => void; onClone: (name: string) => void;
  onDelete: (target: LaneEntry) => Promise<void>;
};

function WorkflowLibraryView({
  phone, readOnly, folded, browsing, tab, switchTab, shares, list, copies, installed, custom,
  installedFolded, setInstalledFolded, query, onQuery, selectedEntry, detail, places, analyzeNote,
  client, settings, projects, runs, workspaces, resaveBusy, discardBusy, onOpenHubs, onNew, onReload,
  onReread, onSelect, onBack, onResave, onEditCopy, onOpenEditor, onDiscard, onAnalyze, onEdit,
  onAskTrial, onClone, onDelete,
}: LibraryViewProps) {
  const pendingIds = new Set(list.entries.filter(entry => entry.pending && entry.id).map(entry => entry.id!));
  const unsaved = copies.items.filter(copy => pendingIds.has(copy.id) || !copy.lastSavedName || copy.hash !== copy.baseHash);
  const unsavedIds = new Set(unsaved.map(copy => copy.id));
  const editingBySaved = new Map<string, LaneCopySummary>();
  if (!readOnly) {
    for (const copy of copies.items) {
      if (copy.editing && copy.lastSavedName && !unsavedIds.has(copy.id)) {
        editingBySaved.set(copy.lastSavedName, copy);
      }
    }
  }
  const showDrafts = !readOnly && (unsaved.length > 0 || Boolean(copies.error));
  const listLoading = list.loading && !list.entries.length;
  const emptyCustom = readOnly ? '暂无自定义工作流，请在电脑上新建。' : '暂无自定义工作流，点右上角「新建工作流」创建。';
  const draftRows = showDrafts ? <WorkflowDraftRows copiesError={copies.error} unsaved={unsaved} pendingIds={pendingIds}
    resaveBusy={resaveBusy} discardBusy={discardBusy} onReload={onReload} onResave={onResave}
    onEdit={onEditCopy} onDiscard={onDiscard} /> : undefined;

  return <>
    <header className="work-page-head wf-head">
      <h1>工作流</h1>
      {phone && <ShareScopeTabs className="wf-head-tabs" tab={tab} localCount={list.entries.length} shares={shares} onChange={switchTab} />}
      {!readOnly && <Button kind="primary" onClick={onNew}>新建工作流</Button>}
    </header>
    {!phone && <ShareScopeTabs tab={tab} localCount={list.entries.length} shares={shares} onChange={switchTab} />}
    {tab === 'hub' ? <SharedPage kind="workflow" shares={shares} onOpenSettings={onOpenHubs}
      localItems={list.entries.map(entry => ({ id: entry.name, name: entry.name, origin: entry.origin, shared: entry.shared }))}
      onInstalled={() => onReload()}
      onGoLocal={id => {
        switchTab('local');
        setInstalledFolded(false);
        onSelect(id);
      }}
      installNotice={content => workflowHasScripts(content.files)
        ? '里面的脚本会以你的身份在此主机上运行。'
        : undefined}
      renderContent={content => <WorkflowSharePreview files={content.files} settings={settings} />} />
      : listLoading ? <p role="status" className="wf-muted">正在读取工作流…</p>
      : <div data-folded={folded || undefined} className={`wf-layout${selectedEntry && !browsing ? ' has-selection' : ''}`}>
        <LibraryList className="wf-list" ariaLabel="工作流列表" searchLabel="搜索工作流" query={query}
          onQuery={onQuery}
          searchIcon={shareSearchIcon}
          beforeGroups={list.error && <div className="wf-list-error" role="alert">
            <ErrorDetail>{list.error}</ErrorDetail>
            <Button size="small" onClick={onReload}>重试</Button>
          </div>}
          drafts={draftRows} installed={installed} custom={custom}
          folded={installedFolded} onToggleFold={() => setInstalledFolded(!installedFolded)}
          renderRow={entry => <WorkflowEntryRow key={entry.name} entry={entry} selected={entry === selectedEntry}
            readOnly={readOnly} shares={shares} resaveBusy={resaveBusy}
            editingCopy={editingBySaved.get(entry.name)} onEditCopy={onEditCopy}
            onSelect={onSelect} onResave={onResave} />}
          emptyCustom={emptyCustom} emptySearch="没有匹配的工作流。" />
        {selectedEntry ? <WorkflowDetail entry={selectedEntry} detail={detail} readOnly={readOnly}
          canAnalyze={places.length > 0} analyzeNote={analyzeNote}
          showBack={readOnly || folded} client={client} copies={copies.items}
          settings={settings} projects={projects} shares={shares}
          runs={runs && {
            ...runs,
            workspaces: workspaces.index?.workspaces.filter(({ disabled }) => !disabled) ?? [],
          }}
          copiesLoading={copies.loading} copiesUnknown={Boolean(copies.error)}
          onEditCopy={onOpenEditor}
          onBack={onBack}
          onRetry={onReread}
          onReloadList={() => {
            onReload();
            onReread();
          }}
          onAnalyze={() => onAnalyze(selectedEntry.name)} onEdit={() => onEdit(selectedEntry.name)}
          onAskTrial={onAskTrial}
          onClone={() => onClone(selectedEntry.name)} onDelete={onDelete} />
          : null}
      </div>}
  </>;
}

function WorkflowPageDialogs({
  client, analysisName, places, readOnly, canImprove, entryDialog, discarding, discardConflict, resaveBusy,
  onCloseAnalysis, onAskInCopy, onEntryDialogChange, onSubmitEntryDialog, onConfirmDiscard, onResaveFromDiscard,
}: {
  client: LaneClient; analysisName?: string; places: { project: string; profile: string; label: string }[];
  readOnly: boolean; canImprove: boolean; entryDialog?: EntryDialog;
  discarding: ReturnType<typeof useConfirmAction<LaneCopySummary>>; discardConflict: boolean; resaveBusy: string;
  onCloseAnalysis: () => void; onAskInCopy: (prompt: string) => Promise<void>;
  onEntryDialogChange: (next?: EntryDialog) => void; onSubmitEntryDialog: () => void;
  onConfirmDiscard: (copy: LaneCopySummary) => Promise<void>; onResaveFromDiscard: (copy: LaneCopySummary) => Promise<void>;
}) {
  return <>
    {analysisName && places.length > 0 && <LaneAnalysisDialog lane={analysisName} places={places} readOnly={readOnly} client={client}
      onClose={onCloseAnalysis}
      onImprove={!readOnly && canImprove ? (_place, suggestions) => { void onAskInCopy(improvementPrompt(suggestions)); } : undefined} />}
    {entryDialog && <WorkflowEntryDialog dialog={entryDialog} onChange={onEntryDialogChange}
      onClose={() => { if (!entryDialog.busy) onEntryDialogChange(undefined); }} onSubmit={onSubmitEntryDialog} />}
    <ConfirmActionDialog action={discarding}
      title={discarding.subject ? `${copyDiscardInfo(discarding.subject).label}「${copyName(discarding.subject)}」？` : ''}
      points={discarding.subject ? [copyDiscardInfo(discarding.subject).point] : []}
      confirmLabel={discarding.subject ? copyDiscardInfo(discarding.subject).label : '放弃修改'} onConfirm={onConfirmDiscard}
      more={discarding.subject && discardConflict
        ? <Button size="small" busy={discarding.active === 'resave'} disabled={discarding.busy || !!resaveBusy}
          onClick={() => void discarding.run('resave', onResaveFromDiscard, {
            title: `重新保存「${copyName(discarding.subject!)}」`, confirmLabel: '重新保存',
          })}>重新保存</Button>
        : undefined} />
  </>;
}

export function WorkflowPage({
  lanes, workspaces, blocked, registerUnsaved, ensureSession, renderSession, addToDraft, sessionShare, onSessionShare,
  settings, configure, runs, onOpenHubs,
}: WorkflowPageProps) {
  const scope = useScope(undefined, 'pair', workspaces);
  const client = blocked ? undefined : lanes;
  const phone = usePhone();
  const narrow = useNarrow();
  const readOnly = phone || narrow;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const [query, setQuery] = useState('');
  const shares = useShares('workflow', Boolean(client));
  const [tab, switchTab] = useShareTab(shares);
  const [installedFolded, setInstalledFolded] = useInstalledFold('workflowsInstalledFolded');
  const [reloadTick, setReloadTick] = useState(0);
  const lost = useReadAgain(() => setReloadTick(value => value + 1));
  const [selectedName, setSelectedName] = useState<string>();
  const [lockedName, setLockedName] = useState<string>();
  const shownNameRef = useRef<string | undefined>(undefined);
  const keepSelected = useCallback((entries: LaneEntry[]) => {
    setSelectedName(previous => (previous && entries.some(entry => entry.name === previous) ? previous : undefined));
    setLockedName(previous => {
      const candidate = previous ?? shownNameRef.current;
      return candidate && entries.some(entry => entry.name === candidate) ? candidate : undefined;
    });
  }, []);
  const { list, copies } = useWorkflowLibrary({ client, readOnly, reloadTick, lost, onEntries: keepSelected });
  const [browsing, setBrowsing] = useState(false);
  const [folded, setFolded] = useState(false);
  const page = useRef<HTMLElement>(null);
  const [analysisName, setAnalysisName] = useState<string>();
  const [editor, setEditor] = useState<WorkflowEditorPlace>();
  const [entryDialog, setEntryDialog] = useState<EntryDialog>();
  const [pageError, setPageError] = useState('');
  const [improving, setImproving] = useState(false);
  const [resaveBusy, setResaveBusy] = useState('');
  const discarding = useConfirmAction<LaneCopySummary>();
  const [discardConflict, setDiscardConflict] = useState(false);

  const { installed, custom, visible, selectedEntry } = selectWorkflowEntries({
    entries: list.entries, query, shares, installedFolded, readOnly, selectedName, lockedName,
  });
  shownNameRef.current = selectedEntry?.name;
  const activeName = selectedEntry?.name;
  const activeSig = entrySig(selectedEntry);
  const places = scope.options.flatMap(item => item.project ? [{ project: item.project, profile: item.profile, label: item.label }] : []);
  const projectData = useWorkflowProjects(settings, Boolean(client && list.entries.length), lanes, registerUnsaved);
  const reload = () => setReloadTick(value => value + 1);
  function selectWorkflow(name: string) {
    setBrowsing(false);
    setLockedName(undefined);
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

  const { detail, reread } = useWorkflowDetailRead({ client, activeName, activeSig, reloadTick, lost });
  const projects = selectedEntry && detail.read && <WorkflowProjects
    key={`own-${selectedEntry.name}`} name={selectedEntry.name} header={detail.read.header}
    models={startModels(detail.read, settings.hostModels)} lanes={list.entries} settings={settings} data={projectData} />;
  const selectSaved = (read: LaneRead) => {
    const saved = read?.header?.lane ?? read?.pin?.name;
    if (saved) selectWorkflow(saved);
  };
  const closeEditor = () => {
    setEditor(undefined);
    reload();
  };

  function openEditor(copyId: string, title?: string, lastSavedName?: string) {
    setPageError('');
    setEditor({ copyId, ...(title ? { title } : {}), ...(lastSavedName ? { lastSavedName } : {}) });
  }

  function openCopyEditor(copy: LaneCopySummary) {
    openEditor(copy.id, copy.kind === 'new' ? '新建工作流' : `编辑「${copyName(copy)}」`, copy.lastSavedName);
  }

  async function resaveCopy(id: string) {
    if (!client || resaveBusy) return;
    setResaveBusy(id);
    setPageError('');
    try {
      const read = await client.saveCopy(id);
      reload();
      reread();
      selectSaved(read);
    } catch (caught) {
      setPageError(failedText('重新保存失败', caught));
    } finally { setResaveBusy(''); }
  }

  async function resaveFromDiscard(copy: LaneCopySummary) {
    if (!client) return;
    try {
      const read = await client.saveCopy(copy.id);
      reload();
      reread();
      selectSaved(read);
    } catch (caught) {
      throw new Error(failedText('重新保存失败', caught));
    }
  }

  function askDiscard(copy: LaneCopySummary) {
    setDiscardConflict(false);
    discarding.ask(copy);
  }

  async function confirmDiscard(copy: LaneCopySummary) {
    if (!client) return;
    setDiscardConflict(false);
    try {
      await client.discardCopy(copy.id);
      reload();
      reread();
    } catch (error) {
      setDiscardConflict(pendingSave(error));
      throw error;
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
      openEditor(copy.id, `编辑「${copy.name ?? entry.name}」`, copy.lastSavedName ?? entry.name);
    } catch (error) {
      setPageError(failedText('无法打开编辑副本', error));
    } finally { setImproving(false); }
  }

  async function deleteEntry(target: LaneEntry) {
    if (!client) return;
    const ifHash = target.hash;
    if (!ifHash) {
      reread();
      throw new Error('工作流内容标识缺失或已变化，请重新加载后再删除');
    }
    const index = visible.findIndex(entry => entry.name === target.name);
    const neighbor = index >= 0 ? visible[index + 1]?.name ?? visible[index - 1]?.name : undefined;
    await client.remove(target.name, { ifHash });
    if (selectedEntry?.name === target.name) {
      setLockedName(undefined);
      setSelectedName(neighbor);
    }
    reload();
  }

  function openEntryDialog(kind: 'new' | 'clone', source?: string) {
    setPageError('');
    setEntryDialog({
      kind,
      ...(source ? { source } : {}),
      name: source ? freshCopyName(`${source}-copy`, list.entries, copies.items) : '',
      summary: '',
    });
  }

  async function editEntry(name: string) {
    if (!client || readOnlyRef.current) return;
    setPageError('');
    try {
      const copy = await client.openCopy({ kind: 'edit', name, source: name });
      openEditor(copy.id, `编辑「${name}」`, copy.lastSavedName ?? name);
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
      const copy = await client.openCopy({
        kind: entryDialog.kind,
        name,
        ...(entryDialog.source ? { source: entryDialog.source } : {}),
        ...(entryDialog.summary.trim() ? { summary: entryDialog.summary.trim() } : {}),
      });
      setEntryDialog(undefined);
      openEditor(copy.id, entryDialog.kind === 'new' ? '新建工作流' : `编辑「${name}」`);
    } catch (error) {
      setEntryDialog(current => current && ({ ...current, busy: false, error: errorText(error) }));
    }
  }

  const editing = client && !readOnly ? editor : undefined;
  const editingCopy = editing ? copies.items.find(item => item.id === editing.copyId) : undefined;
  const savedName = editing?.lastSavedName ?? editingCopy?.lastSavedName;
  const editingEntry = savedName ? list.entries.find(entry => entry.name === savedName) : undefined;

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
              onRestart={nextCopyId => openEditor(nextCopyId, editing.title, editing.lastSavedName)}
              onAskTrial={addToDraft && ((sessionId, trial) => addToDraft(sessionId, trialPrompt(trial)))} />
          : <WorkflowLibraryView phone={phone} readOnly={readOnly} folded={folded} browsing={browsing} tab={tab}
            switchTab={switchTab} shares={shares} list={list} copies={copies} installed={installed} custom={custom}
            installedFolded={installedFolded} setInstalledFolded={setInstalledFolded} query={query}
            onQuery={next => {
              setQuery(next);
              setLockedName(undefined);
            }}
            selectedEntry={selectedEntry} detail={detail} places={places}
            analyzeNote={'message' in scope.status ? scope.status.message : undefined}
            client={client} settings={settings} projects={projects} runs={runs} workspaces={workspaces}
            resaveBusy={resaveBusy} discardBusy={discarding.busy} onOpenHubs={onOpenHubs}
            onNew={() => openEntryDialog('new')} onReload={reload} onReread={reread} onSelect={selectWorkflow}
            onBack={() => {
              if (readOnly) setSelectedName(undefined);
              else setBrowsing(true);
            }}
            onResave={id => void resaveCopy(id)} onEditCopy={openCopyEditor}
            onOpenEditor={place => openEditor(place.copyId, place.title, place.lastSavedName)} onDiscard={askDiscard}
            onAnalyze={setAnalysisName} onEdit={name => void editEntry(name)}
            onAskTrial={ensureSession && addToDraft ? trial => void askInCopy(trialPrompt(trial)) : undefined}
            onClone={name => openEntryDialog('clone', name)} onDelete={deleteEntry} />}
    </div>
    {client && <WorkflowPageDialogs client={client} analysisName={analysisName} places={places} readOnly={readOnly}
      canImprove={Boolean(ensureSession && addToDraft)} entryDialog={entryDialog} discarding={discarding}
      discardConflict={discardConflict} resaveBusy={resaveBusy} onCloseAnalysis={() => setAnalysisName(undefined)}
      onAskInCopy={askInCopy} onEntryDialogChange={setEntryDialog} onSubmitEntryDialog={() => void submitEntryDialog()}
      onConfirmDiscard={confirmDiscard} onResaveFromDiscard={resaveFromDiscard} />}
  </main>;
}
