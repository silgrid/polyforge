import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import type { ClientWorkstation } from '../shared/client-app-bridge.ts';
import type { AccountQuota, CardRow, Connection, Harness, RunState, Session, WorkRow, Workspace } from '@polyforge/contract';
import { errorText, harnessLabel, isRunID, runnerName } from '@polyforge/contract';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import type { BrowserTransport } from './browser-transport.ts';
import { NewSession } from './NewSession.tsx';
import { WorkstationMenu } from './WorkstationMenu.tsx';
import { ConnectionBar } from './ConnectionBar.tsx';
import './lazy-styles.ts?of=./settings/AddHostDialog.tsx';
import './lazy-styles.ts?of=@polyforge/ui/files';
import { fileEdits } from '@polyforge/ui/files/model';
import { registerRefreshParticipant } from './refresh-check.ts';
import { latestRead } from './latest-read.ts';
import { answerQuestion, ButlerAsk, cardRef, cardTitle, markRead, PrepDecision, ReleaseDecision, RunPane, RunTalk, runAsks, type ButlerSessionSlots, type RenderStep, type RunPanel, type RunTicketButler } from '@polyforge/ui/execution';
import { availableLanes, pageLanes, projectSettings } from './lanes.ts';
import { useDispatchModelsOf, WorkExecution, workLabels } from './pages/work-execution.tsx';
import { readProjects } from '@polyforge/ui/hub';
import { HostMemoryNotice, FeedbackProvider } from '@polyforge/ui/host';
import { call, connectionSnapshot, hostHeartbeatMs, idleTimeoutMs, onHostNotice, subscribeConnection } from '@polyforge/ui/kit/browser';
import { http1Connections, protocolOf, showAfterMs } from './connection-bar-state.ts';
import './lazy-styles.ts?of=@polyforge/ui/workitem/dashboard';
import type { DashboardWaitingAsk } from '@polyforge/ui/workitem/dashboard';
import './lazy-styles.ts?of=@polyforge/ui/memory';
import './lazy-styles.ts?of=@polyforge/ui/workitem';
import './lazy-styles.ts?of=@polyforge/ui/workflow/page';
import './lazy-styles.ts?of=@polyforge/ui/host/debug';
import './lazy-styles.ts?of=@polyforge/ui/session/agents/page';
import './lazy-styles.ts?of=@polyforge/ui/session/skills/page';
import './lazy-styles.ts?of=@polyforge/ui/automation';
import { agentTextUnsaved, LiaisonRestart, onDutyRow } from '@polyforge/ui/session/agents';
import { quotaAgeText, QuotaMeters } from '@polyforge/ui/session/account';
import { skillTextUnsaved } from '@polyforge/ui/session/skills';
import { appendedDraft, emptyComposer, SessionMark, SessionPanel, SessionSender, SessionView, toggleReference, unsentContent, unsentSteering, type ComposerState } from '@polyforge/ui/session/pane';
import { SidebarResize } from '@polyforge/ui/kit/components';
import { rightSidebarMin } from './sidebar-width.ts';
import { OpenInFilesContext } from '@polyforge/ui/kit/browser';
import { NewSessionMenu, SessionPicker } from '@polyforge/ui/session/pane';
import { SessionPanes, type HandoverChange } from '@polyforge/ui/session/pane';
import { PageStateContext, terminalPreferences } from '@polyforge/ui/kit/state';
import { WorkspaceAdd } from '@polyforge/ui/workspace';
import { PreviewDialog } from '@polyforge/ui/files/shell';
import { OpenWebTabContext, PreviewOriginContext } from '@polyforge/ui/kit/browser';
import { hostBackground, UnsentDraftContext, unsentKinds } from '@polyforge/ui/kit/browser';
import type { UnsentKind } from '@polyforge/ui/kit/browser';
import { WorkRefs } from '@polyforge/ui/kit/components';
import { SystemNotices, TeamMessages } from '@polyforge/ui/messaging';
import { WorkspaceShell } from '@polyforge/ui/files/shell';
import { lazyView, loadCopy, LoadDialog, LoadState } from './lazy-view.tsx';
import { Button, ConfirmActionDialog, Dialog, EmptyState, ErrorDetail, Field, toast } from '@polyforge/ui/kit/components';
import { ThemeMenu } from './ThemeMenu.tsx';
import './app-shell.css';
import { ListedSession } from './pages/ListedSession.tsx';
import { SessionNavigation } from './pages/SessionNavigation.tsx';
import { SettingsPageView } from './pages/SettingsPageView.tsx';
import { remoteInstallBridge } from './client-workstations.ts';
import { hostUpdateHttp } from './host-update-http.ts';
import { HostUpdateDot, NativeHostUpdate } from './NativeHostUpdateCard.tsx';
import { conversationHarnesses, heirOf, readableTitle, removedWorkspaceLabel, runQueueKey, sendQueue } from '@polyforge/ui/session/model';
import { useDesktop, deskTools, phoneTools, panelLabels, panelIcons, workspaceTags } from './useDesktop.tsx';
import type { HarnessChoice } from '@polyforge/ui/models';
import { LetterPassing, useAgentWriting, useChatAsking } from './session-chooser.tsx';
import { useTicketChat } from './ticket-chat.tsx';
import { Icon } from './pages/ShellIcon.tsx';
const pageState = (what: string) => (_props: unknown, failed: boolean) => <LoadState className="lazy-load-state" what={what} failed={failed} />;
function EditingSessionSlot({ title, onBusy, onRefresh, onList, statusTick, ...props }: Omit<ComponentProps<typeof SessionPanel>, 'sessionId' | 'onSettled' | 'onActivity'> & { title: string; session: Session; statusTick?: number; onBusy: (busy: boolean) => void; onRefresh: () => void; onList?: () => void }) {
  const serial = useRef(0);
  const read = () => {
    const apply = latestRead(serial);
    void call(props.transport, 'status', { key: props.connection.key, id: props.session.id }).then(
      value => apply(() => onBusy(Boolean(value.running || value.awaiting || (value.background ?? 0) > 0))),
      () => apply(() => onBusy(false)),
    );
  };
  useEffect(() => { read(); }, [props.connection.key, props.session.id, statusTick]);
  const typingIn = useRef<{ host: Element; field: HTMLTextAreaElement } | null>(null);
  const onSwitched = (to: string) => {
    const at = document.activeElement;
    if (at instanceof HTMLTextAreaElement) {
      const host = at.closest('aside');
      typingIn.current = host ? { host, field: at } : null;
    } else {
      typingIn.current = null;
    }
    props.onSwitched?.(to);
  };
  useEffect(() => {
    const saved = typingIn.current;
    typingIn.current = null;
    if (!saved || document.activeElement !== document.body) return;
    const box = saved.host.querySelector('textarea');
    if (!box) return;
    box.focus({ preventScroll: true });
    box.setSelectionRange(saved.field.selectionStart, saved.field.selectionEnd, saved.field.selectionDirection);
  }, [props.session.id]);
  return <SessionPanel {...props} sessionId={props.session.id} session={{ ...props.session, title }} label={title} showLocation={false} onSwitched={onSwitched}
    onSettled={() => { read(); onRefresh(); }} onActivity={() => { read(); onList?.(); }} />;
}
const workDecision: ComponentProps<typeof WorkItemsView>['decide'] = (item, workspace, onDecided, chat) => !item.version
  ? <PrepDecision item={item} workspace={workspace} chat={chat} onDecided={onDecided} />
  : item.status === 'needs_owner'
    ? <ReleaseDecision wi={item.id} profile={item.profile} workspace={workspace} version={item.version} onDecided={onDecided} /> : undefined;
const MemoryView = lazyView(() => import('@polyforge/ui/memory').then(module => module.MemoryView),
  (_props, failed) => <div className="shell-center-page"><LoadState className="lazy-load-state" what="记忆" failed={failed} /></div>);
const WorkItemsView = lazyView(() => import('@polyforge/ui/workitem').then(module => module.WorkItemsView), pageState('工单'));
const WorkflowPage = lazyView(() => import('@polyforge/ui/workflow/page').then(module => module.WorkflowPage), pageState('工作流'));
const AgentsPage = lazyView(() => import('@polyforge/ui/session/agents/page').then(module => module.AgentsPage), pageState('智能体'));
const SkillsPage = lazyView(() => import('@polyforge/ui/session/skills/page').then(module => module.SkillsPage), pageState('技能'));
const AutomationsPage = lazyView(() => import('@polyforge/ui/automation').then(module => module.AutomationsPage), pageState('自动化'));
const DashboardView = lazyView(() => import('@polyforge/ui/workitem/dashboard').then(module => module.DashboardView), pageState('大盘'));
const FileExplorer = lazyView(() => import('@polyforge/ui/files').then(module => module.FileExplorer),
  ({ hidden, onClose }, failed) => <aside className="shell-sidepanel lazy-panel" aria-label={loadCopy.name('文件', failed)} hidden={hidden}>
    <div className="lazy-panel-head"><Button kind="icon" size="small" aria-label="关闭文件栏" icon={<Icon name="close" />} onClick={onClose} /></div>
    <LoadState className="lazy-load-state" what="文件" failed={failed} />
  </aside>);
const shellLazy = { view: lazyView, copy: loadCopy };
const DebugPanel = lazyView(() => import('@polyforge/ui/host/debug').then(module => module.DebugPanel),
  ({ variant, onClose }, failed) => variant === 'side'
    ? <aside className="shell-sidepanel lazy-panel" aria-label={loadCopy.name('调试', failed)}>
      <div className="lazy-panel-head"><Button kind="icon" size="small" aria-label="关闭调试栏" icon={<Icon name="close" />} onClick={onClose} /></div>
      <LoadState className="lazy-load-state" what="调试" failed={failed} />
    </aside>
    : <section className="debug-panel" data-variant={variant} aria-label={loadCopy.name('调试', failed)}>
      <LoadState className="lazy-load-state" what="调试" failed={failed} />
    </section>);
const AddHostDialog = lazyView(() => import('./settings/AddHostDialog.tsx').then(module => module.AddHostDialog),
  ({ onClose }, failed) => <LoadDialog view={WORKSTATION_COPY.dialog.addTitle} failed={failed} onClose={onClose} />);
const NativeManageWindow = lazyView(() => import('./settings/NativeManageWindow.tsx').then(module => module.NativeManageWindow),
  ({ onClose }, failed) => <LoadDialog view="管理主机" failed={failed} onClose={onClose} />);
const HostCheckWindow = lazyView(() => import('./settings/HostCheckWindow.tsx').then(module => module.HostCheckWindow),
  ({ onClose }, failed) => <LoadDialog view="检查主机" failed={failed} onClose={onClose} />);

function Drawn({ session, onDrawn, children }: { session: Session; onDrawn: (session: Session, by: 1 | -1) => void; children: ReactNode }) {
  useEffect(() => { onDrawn(session, 1); return () => onDrawn(session, -1); }, [session.id]);
  return children;
}

const debugWiring = { http1Connections, linkDownAfterMs: showAfterMs, hostHeartbeatMs, idleTimeoutMs, protocolOf };

export function App({ transport }: { transport: BrowserTransport }) {
  const state = useDesktop({ transport });
  const composerRef = useRef(state.composers);
  composerRef.current = state.composers;
  const ticketSessions = useRef(new Map<string, string>());
  const [runSessions, setRunSessions] = useState<ReadonlyMap<string, { row: Session; drawn: number }>>(new Map());
  const onDrawn = useCallback((row: Session, by: 1 | -1) =>
    setRunSessions(known => new Map(known).set(row.id, { row, drawn: (known.get(row.id)?.drawn ?? 0) + by })), []);
  const unsentDrafts = useRef(new Map<string, UnsentKind>());
  const onUnsentDraft = useCallback((box: string, kind?: UnsentKind) => {
    if (kind) unsentDrafts.current.set(box, kind);
    else unsentDrafts.current.delete(box);
  }, []);
  useEffect(() => {
    const offFiles = registerRefreshParticipant({ id: '文件栏', dirty: () => fileEdits.anyDirty() });
    const offAgents = registerRefreshParticipant({ id: '智能体内容', dirty: agentTextUnsaved });
    const offSkills = registerRefreshParticipant({ id: '技能内容', dirty: skillTextUnsaved });
    const offComposer = registerRefreshParticipant({ id: '普通会话输入', dirty: () => [...composerRef.current?.sessions.values() ?? []].some(unsentContent) });
    const offSteering = registerRefreshParticipant({ id: '插话', dirty: () => {
      const { live, sessions } = hostBackground();
      const running = (session: string, taskId: string) => !live || Boolean(sessions.get(session)?.some(task => task.taskId === taskId));
      return [...composerRef.current?.sessions ?? []].some(([session, { steering = {} }]) =>
        Object.entries(steering).some(([taskId, held]) => unsentSteering(held) && (held.relayed || running(session, taskId))));
    } });
    const offQueue = registerRefreshParticipant({ id: '待发送的消息', dirty: () => sendQueue().unsaved() });
    const offDrafts = unsentKinds.map(kind =>
      registerRefreshParticipant({ id: kind, dirty: () => [...unsentDrafts.current.values()].includes(kind) }));
    return () => {
      offFiles();
      offAgents();
      offSkills();
      offComposer();
      offSteering();
      offQueue();
      for (const off of offDrafts) off();
    };
  }, []);
  const panelModels = useDispatchModelsOf(state.workstationSettings, state.settingsScope);
  const { origin, hosts, appHosts, appHostList, readAppHosts, restoring, password, setPassword, layout, dispatchPanes, composers, teamUnread,
    creating, dialog, setDialog, nativeRemote, nativeSsh, nativeAvailable, scopeWorkspaces, erasure, archiving, setArchived,
    erasingSession, erasing, removeWorktrees, setRemoveWorktrees, addPath, dialogPane, settings,
    setSettings, phone, clientState, clientStore, theme, compact, shownTheme,
    preferences, stateSettled, runningJobs, keptFiles, fileReveal, setFileReveal,
    shellRef, terminalOpen, terminalHeight, terminalMinHeight, terminalMaxHeight,
    openTerminal, closeTerminal, resizeTerminal, clearTerminalRequest, terminalRequest, setTerminalRequest,
    toolButtons, forkAttempts, currentConnectionKey, busy, modalError, mobileNav, setMobileNav,
    mobileNavButton, viewport, workItemFocus, setWorkItemFocus, dashboardAgent, setDashboardAgent, dashboardLiveAgents, dashboardWaitingSessions, runningJobFocus, setRunningJobFocus, navFromBack,
    setCenterPage, conversations, stationMenu, connection, harnessOptions, reportTeamUnread,
    onConversationPage, memoryOpen, workItemsOpen, workflowsOpen, agentsOpen, skillsOpen, automationsOpen, agentsClient, aihubOpen, panel, panelOpen, runPanel, confirming, butlers, cards, cardProjects, attention, leftWidth,
    railFolded, rightMax, rightWidth, shellStyle, workspaceState, workspaceIndex,
    removedWorkspaceTitle, registered, placed, panes, session, groupLabel, placeLabel, narrow,
    activity, erasingRunning, keptWorktrees, station, localStation, currentDirectory, dataScope,
    settingsScope, workstationSettings, sessionDefaults, root, sessionTitle, debugVersions, dataConnectionAction, addWorkspaceAction, dataBlocked,
    teamUnreadLabel, jobLabels, filesVisible, filePlaces, fileRoots, filesKey, openInFiles,
    referenceTarget, openWorkItem, findTicket, showWorkItem, sessionRefs, openTask, canCreate, pickable, updateSessionComposer, moveDraft, open,
    openHostDialog, signIn, addedWorkspace, openSettings, closeMobileNav, setPanel, setTheme, openPanel, togglePanel, closePanel,
    previewOrigin, webTabs, openWebTab, resizeSidebar, openSession, configure, closeConnect, refresh, readList, eraseSession,
    recordFork, forkFrom, handOver, showAgents, showAutomations, continueSession, newSession, switchHarness, letterAt, setLetterAt, all, dispatchFromPanes, closing, closeBlank } = state;
  const lastRunPanel = useRef<RunPanel>('jobs');
  if (runPanel) lastRunPanel.current = runPanel;
  const openRun = (wi: string, page?: 'conversation', ended?: CardRow) => { setRunningJobFocus({ wi, ...(ended && { ended }) }); setPanel('jobs', page); };
  const runRefs = useRef<(wi: string) => void>(undefined);
  runRefs.current = wi => isRunID(wi) || cards.rows?.some(row => row.wi === wi) ? openRun(wi) : void findTicket({ wi }).then(found => {
    if (!('row' in found)) return showWorkItem(found);
    const { id, profile, project, slug, goal } = found.row;
    openRun(id, undefined, { key: `wi:${profile}:${id}`, wi: id, profile, project, slug, goal, workspace: '', status: 'running', group: 'running' });
  }, () => openWorkItem?.(wi));
  async function seeStarted(wi: string) {
    const started = (await cards.reload())?.rows.find(row => row.wi === wi);
    if (started && started.group !== 'queue') openRun(wi);
    else toast('它还没进「在跑的工作流」，稍等再去看。');
  }
  const refs = useMemo(() => sessionRefs && { ...sessionRefs, run: (wi: string) => runRefs.current?.(wi) }, [sessionRefs]);
  const runsOf = ({ id }: Session) => cards.rows?.flatMap(row => !row.opener || heirOf(all, row.opener) !== id ? []
    : [{ key: row.key, title: `${cardRef(row)} ${cardTitle(row)}`, state: workLabels.workStatus({ value: row.status, wi: row.wi }), open: () => openRun(row.wi!) }]);
  const foldPanel = () => { if (viewport <= 1000) setPanel('closed', 'conversation'); };
  const [updateMark, setUpdateMark] = useState<string>();
  const [liaisonTalkOn, setLiaisonTalkOn] = useState<string>();
  const [askedAgent, setAskedAgent] = useState<string>();
  const [askedAutomation, setAskedAutomation] = useState<string>();
  const talkToLiaison = (open: boolean) => setLiaisonTalkOn(open ? connection?.key : undefined);
  const editLiaison = () => {
    setAskedAgent('liaison');
    showAgents();
    if (viewport <= 1000) setPanel('closed', 'agents');
  };
  const outbox = sendQueue();
  function moveRunDraft(from: string, to: string) {
    if (unsentContent(composerRef.current?.sessions.get(to) ?? emptyComposer)) outbox.follow(from, to);
    else moveDraft(from, to);
  }
  const behind = new Set([...panes.flatMap(pane => pane.tabs.map(({ id }) => id)), ...runSessions.keys()]
    .filter(id => !runSessions.get(id)?.drawn && !panes.some(pane => pane.active === id)));
  useEffect(() => {
    if (!connection) return;
    let current = true;
    for (const { wi, profile: cell, project, session: now } of cards.rows ?? []) {
      if (!now || !wi) continue;
      const runKey = runQueueKey(connection.address, { hub: cell, project, wi });
      const queued = new Set(outbox.all().filter(item => item.runKey === runKey && item.session !== now && item.state !== 'delivered').map(item => item.session));
      const old = panes.flatMap(({ tabs }) => tabs).filter(tab => 'run' in tab && tab.run?.hub === cell && tab.run.project === project && tab.run.wi === wi && tab.id !== now);
      if (!queued.size && !old.length && (runSessions.has(now) || !outbox.list(now).length)) continue;
      void call(transport, 'butlerSession', { key: connection.key, cell, project, wi }).then(row => {
        if (!current || row.id !== now) return;
        setRunSessions(known => known.has(row.id) ? known : new Map(known).set(row.id, { row, drawn: 0 }));
        for (const { id } of old) if (id !== row.id) { dispatchPanes({ type: 'replace', id, row, pane: layout.selected }); queued.add(id); }
        for (const id of queued) moveRunDraft(id, row.id);
      }, () => {});
    }
    return () => { current = false; };
  }, [connection?.key, cards.rows]);
  const queuedBehind = useSyncExternalStore(outbox.subscribe, () => [...behind].filter(id =>
    ['held', 'sending'].includes(outbox.list(id).find(item => item.state !== 'delivered')?.state ?? '')).join(' ')).split(' ');
  const senders = connection ? [...all, ...[...runSessions.values()].flatMap(({ row }) => all.some(({ id }) => id === row.id) ? [] : [row])]
    .filter(row => queuedBehind.includes(row.id) && !['failed', 'unknown'].includes(composers?.sessions.get(row.id)?.pending?.phase ?? '')) : [];
  const harnessOf = (row: Session, pane?: number): HarnessChoice | undefined => {
    if (row.harness === 'unknown') return undefined;
    const choice: HarnessChoice = {
      current: row.harness,
      options: harnessOptions,
      onManage: () => openSettings('models', { harness: harnessOptions.find(option => option.blocked)?.id, section: 'install' }),
    };
    if (pane === undefined) return choice;
    const { workspace, general } = placed(row);
    if (!workspace && !general) return choice;
    return { ...choice, busy: creating, choose: harness => switchHarness(row, pane, harness) };
  };
  const sessionProps = (connection: Connection, session: Session, pane?: number) => ({
    transport, connection, session,
    composer: composers?.sessions.get(session.id) ?? emptyComposer,
    updateComposer: (update: (current: ComposerState) => ComposerState) => updateSessionComposer(connection.key, session.id, update),
    sendKey: preferences.chatSendKey,
    showThinking: preferences.chatShowThinking,
    onManageConnections: () => openSettings('models', { harness: session.harness === 'unknown' ? 'pi' : session.harness, section: 'auth' }),
    harnessChoice: harnessOf(session, pane),
  });
  const paneProps = (connection: Connection, row: Session, pane?: number) => ({
    ...sessionProps(connection, placed(row).deletedWorkspace ? { ...row, archived: true } : row, pane),
    onSettled: () => void refresh(connection.key),
    onActivity: () => void readList(connection.key),
  });
  const editingProps = (connection: Connection, session: Session, reopen: () => Promise<void>) => ({
    ...sessionProps(connection, session),
    onSwitched: (to: string) => void reopen().then(() => moveDraft(session.id, to, true)),
  });
  const ticketChat = useTicketChat(state);
  const agentWriting = useAgentWriting(state);
  const chatAsking = useChatAsking(state);
  const renderStep: RenderStep = (session, goTo) => connection
    ? <SessionPanel transport={transport} connection={connection} sessionId={session} record label="步骤记录" showLocation={false} ticketInputs goTo={goTo} />
    : null;
  const [nativeManage, setNativeManage] = useState<{ row: ClientWorkstation; target: { host: string; port: number; user: string } } |
    { name: string; session: string }>();
  const [hostCheck, setHostCheck] = useState<{ row: ClientWorkstation; target?: { host: string; port: number; user: string } }>();
  const link = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const checkableRow = (() => {
    const row = hosts?.current ?? hosts?.rows?.find(item => item.origin === origin);
    return row && !row.local && !phone && nativeAvailable && nativeRemote ? row : undefined;
  })();
  const liveCheckRow = hostCheck === undefined ? undefined : hosts?.rows?.find(item => item.id === hostCheck.row.id) ?? hostCheck.row;
  const openHostCheck = (row: ClientWorkstation) => {
    const pending = remoteInstallBridge()?.targets().catch(() => undefined);
    if (!pending) { setHostCheck({ row }); return; }
    void pending.then(targets => {
      const target = targets?.[row.id];
      setHostCheck({ row, ...(target !== undefined && { target }) });
    });
  };
  const openNativeManage = async (row: ClientWorkstation) => {
    if (row.local || !nativeAvailable || !nativeRemote) return openSettings('workstation', { host: row.id });
    const targets = await remoteInstallBridge()?.targets().catch(() => undefined);
    const target = targets?.[row.id];
    if (target) setNativeManage({ row, target });
    else openSettings('workstation', { host: row.id });
  };
  const ticketButler: RunTicketButler | undefined = connection ? {
    transport, connectionKey: connection.key,
    onOpened: (ticket, to) => {
      const from = ticketSessions.current.get(ticket);
      ticketSessions.current.set(ticket, to);
      if (!from || from === to) return;
      moveRunDraft(from, to);
    },
    onOpen: session => { openSession(session); foldPanel(); },
    starter: id => {
      const row = all.find(({ id: own }) => own === heirOf(all, id));
      return row && { title: readableTitle(row.title), open: () => { openSession(row); foldPanel(); } };
    },
    renderSession: (session, slots) => <Drawn key={session.id} session={session} onDrawn={onDrawn}><SessionPanel {...sessionProps(connection, session)} {...slots}
      sessionId={session.id} label={`${runnerName(session.run?.wi)}会话`} showLocation={false} ticketInputs /></Drawn>,
  } : undefined;
  const erasedHarnesses = erasingSession ? conversationHarnesses(connection?.list.sessions ?? [], erasingSession) : [];
  const archivesStarted = `它派出去的 ${archiving.subject?.started} 个子 agent 也会归档，在跑的会停下。`;
  const saveDashboardState = useCallback(
    (patch: Parameters<typeof clientStore.update>[0]) => clientStore.update(patch),
    [clientStore],
  );
  const clearDashboardAgent = useCallback(() => setDashboardAgent(undefined), [setDashboardAgent]);
  const openDashboardSession = useCallback((id: string) => {
    const row = all.find(item => item.id === heirOf(all, id));
    if (!row) return void toast('这个会话已经不在列表里。');
    openSession(row);
  }, [all, openSession]);
  const renderDashboardMark = useCallback((harness: Harness, state?: RunState) => (
    <SessionMark harness={harness} activity={state === 'running' || state === 'awaiting' ? state : undefined} icon={Icon} />
  ), []);
  const renderDashboardQuota = useCallback((account?: AccountQuota) => (
    <QuotaMeters account={account} />
  ), []);
  const dashboardWaitingAsks = useMemo<DashboardWaitingAsk[]>(
    () => (butlers.view?.rows ?? []).flatMap(row => row.pending.map(item => ({
      id: item.id,
      profile: row.cell,
      project: row.project,
      wi: item.slug,
      title: item.title,
      at: Date.parse(item.at) || undefined,
      render: () => <ButlerAsk
        item={item}
        onPick={async text => { await answerQuestion(item.id, text); butlers.reload(); void cards.reload(); }}
        onRead={async () => { await markRead(item.id); butlers.reload(); void cards.reload(); }}
      />,
    }))),
    [butlers, cards],
  );
  return <PageStateContext.Provider value={{ state: clientState, store: clientStore, settled: stateSettled }}><UnsentDraftContext.Provider value={onUnsentDraft}><FeedbackProvider enabled={Boolean(connection)}
    clientVersion={debugVersions.client ?? (workstationSettings.bundleVersion && `${workstationSettings.bundleVersion} (page${phone ? ', phone' : ''})`)}>
  <div ref={shellRef} className="app-shell" data-compact={(compact && !phone) || undefined} data-phone={phone || undefined}
    data-foot={onConversationPage || panelOpen ? 'surface' : undefined}
    data-rail-folded={railFolded || undefined} data-state-pending={!stateSettled || undefined} style={shellStyle}>
    <ConnectionBar onCheck={checkableRow ? () => openHostCheck(checkableRow) : undefined} />
    <SessionNavigation state={state} updateMark={updateMark}
      hostUpdate={connection && <NativeHostUpdate key={connection.key} bridge={hostUpdateHttp} hostKey={connection.key} onMark={setUpdateMark} />} />
    {!railFolded && <SidebarResize side="left" width={leftWidth} min={176} max={340} onResize={width => resizeSidebar('left', width)} />}
    <header className="shell-topbar">
      <button ref={mobileNavButton} className="shell-button shell-icon-button shell-mobile-nav" aria-label={updateMark ? `会话导航，${updateMark}` : '会话导航'} aria-expanded={mobileNav}
        aria-controls="session-navigation" onClick={() => { navFromBack.current = false; setMobileNav(!mobileNav); }}><Icon name="menu" />
        {updateMark && !mobileNav && <HostUpdateDot mark={updateMark} />}</button>
      <WorkstationMenu ref={stationMenu} hosts={hosts} phone={appHosts} phoneList={appHostList} onPhoneRead={readAppHosts}
        own={{ name: station, origin, local: localStation }} disabled={restoring} icon={Icon} onAdd={openHostDialog}
        onKeyRejected={row => openSettings('workstation', { host: row.id, focus: 'key' })}
        onManage={row => void openNativeManage(row)}
        onCheck={nativeAvailable && nativeRemote ? row => openHostCheck(row) : undefined} />
      <div className="shell-top-tools" role="group" aria-label="工作区工具">
        {(phone ? phoneTools : deskTools).map(which =>
          <button key={which} ref={node => { toolButtons.current[which] = node ?? undefined; }} data-tool={which}
            className="shell-button shell-icon-button shell-side-tool" title={panelLabels[which]} aria-label={panelLabels[which]}
            aria-description={which === 'messages' ? teamUnreadLabel : which === 'jobs' || which === 'queue' ? jobLabels[which] : undefined}
            aria-expanded={panelOpen && panel === which}
            aria-controls="workstation-panels" onClick={() => togglePanel(which)}><Icon name={panelIcons[which]} />
            {which === 'messages' && teamUnreadLabel && <span className="shell-tool-attention-count" title={teamUnreadLabel} aria-hidden="true">
              {teamUnread > 99 ? '99+' : teamUnread}</span>}
            {which === 'jobs' && runningJobs ? <span className="shell-tool-count" title={jobLabels.jobs} aria-hidden="true">
              {runningJobs > 99 ? '99+' : runningJobs}</span> : null}
            {(which === 'jobs' || which === 'queue') && attention[which] ? <span className="shell-tool-attention-count" title={jobLabels[which]} aria-hidden="true">
              {attention[which] > 99 ? '99+' : attention[which]}</span> : null}
          </button>)}
        <SystemNotices key={connection?.key} icon={Icon} blocked={dataBlocked}
          findWorkItem={async place => { const found = await findTicket(place); return () => showWorkItem(found); }}
          findSession={id => { const heir = heirOf(all, id); return all.find(row => row.id === heir); }}
          onOpenSession={(row, letter) => { openSession(row); setLetterAt(letter === undefined ? undefined : { session: row.id, goTo: { letter } }); foldPanel(); }}
          onOpenAutomation={id => {
            setAskedAutomation(id);
            showAutomations();
            if (viewport <= 1000) setPanel('closed', 'automations');
          }} />
        <ThemeMenu value={theme} onChange={setTheme} icon={Icon} />
      </div>
    </header>
    <OpenInFilesContext.Provider value={openInFiles}><div className="shell-main">
      <div className="shell-center" inert={mobileNav || (viewport <= 1000 && panelOpen)}>
        <div ref={conversations} className="shell-conversations" data-page-open={!onConversationPage} inert={!onConversationPage}>
          <PreviewOriginContext.Provider value={previewOrigin}>
          <OpenWebTabContext.Provider value={webTabs ? openWebTab : undefined}><WorkRefs.Provider value={refs}>
          <SessionPanes layout={layout} dispatch={dispatchFromPanes} connected={Boolean(connection)} view={phone ? 'phone' : narrow ? 'single' : 'split'}
            minPaneWidth={Number(preferences.paneMinWidth)} icon={Icon} activity={activity}
            onOpen={openSession} onAdd={panes.length > 1 ? pane => open('choose', pane) : canCreate ? newSession : undefined}
            renderContent={(pane, row) => { const view = (slots?: ButlerSessionSlots) => connection && row && <SessionView key={`${connection.key}:${row.id}`} {...paneProps(connection, row, pane.id)} {...slots}
              ticketInputs={row.run !== undefined} runs={runsOf(row)}
              goTo={letterAt?.session === row.id ? letterAt.goTo : undefined}
              readOnly={placed(row).deletedWorkspace ? { workspace: placed(row).deletedWorkspace!, removedWorkspaceLabel,
                onContinue: canCreate ? draft => continueSession(pane.id, draft) : undefined } : undefined}
              {...(!row.run && { onFork: (entryId: string) => forkFrom(row, pane.id, entryId), onHandover: (change: HandoverChange) => handOver(row, change) })}
              fork={forkAttempts.get(row.id)} onForgetFork={() => recordFork(row.id)}
              location={{ project: placed(row).general ? undefined : groupLabel(placed(row)), workstation: station }}
              onOpenSession={opened => openSession(opened, pane.id)}
              onRestoreSession={old => void setArchived(old, false).then(() => {
                openSession({ ...old, archived: false, handedTo: undefined }, pane.id);
                toast('已换回。新会话还开着。');
              }, error => toast(`没能换回去：${errorText(error)}`, { tone: 'error' }))}
              onNewSession={canCreate ? () => newSession(pane.id) : undefined} />;
              return row?.run ? <RunTalk key={row.id} session={row} slug={cards.rows?.find(({ wi }) => wi === row.run!.wi)?.slug} butlers={butlers.view?.rows}
                labels={workLabels} onAnswered={() => { butlers.reload(); void cards.reload(); }}>{view}</RunTalk> : view() || <main className="shell-empty" data-split={panes.length > 1}>
                <span className="shell-empty-icon"><Icon name={connection ? 'session' : 'station'} /></span>
                <h1>{connection ? (panes.length > 1 ? '在此窗格打开会话' : '选择会话') : '连接主机'}</h1>
                {panes.length === 1 && restoring && <p role="status">正在检查主机登录状态…</p>}
                <div className="pane-empty-actions">
                  <NewSession state={state} pane={pane.id}>{start => <Button kind="primary" size="small" className="pane-empty-choose"
                    icon={<Icon name={connection ? 'plus' : 'settings'} />}
                    disabled={restoring || hosts?.signingIn || (connection && panes.length === 1 && !canCreate)}
                    onClick={event => !connection ? signIn() : panes.length > 1 ? open('choose', pane.id) : start(event)}>
                    {connection ? (panes.length > 1 ? '选择会话' : '新建会话') : hosts ? WORKSTATION_COPY.expiredAction : '设置主机'}
                  </Button>}</NewSession>
                  {connection && panes.length > 1 && <NewSessionMenu icon={Icon} disabled={!canCreate}
                    workspaces={workspaceIndex && registered.filter(item => !item.disabled).map(item => ({
                      path: item.path, name: item.name, projects: workspaceTags(item, workspaceIndex) }))}
                    onCreate={path => newSession(pane.id, path)} onAddWorkspace={() => openSettings('workspaces')} />}
                </div>
              </main>; }} />
          {connection && senders.map(row => <SessionSender key={`${connection.key}:${row.id}`} {...paneProps(connection, row)} />)}
          </WorkRefs.Provider></OpenWebTabContext.Provider>
          </PreviewOriginContext.Provider>
        </div>
        {memoryOpen && <MemoryView key={connection?.key} icon={Icon} blocked={dataBlocked}
          connectionAction={dataConnectionAction} onAddWorkspace={addWorkspaceAction} target={referenceTarget?.title} scope={dataScope}
          workspaces={scopeWorkspaces}
          sessionWorkspace={referenceTarget ? placed(referenceTarget).workspace ?? undefined : undefined}
          referencedIds={referenceTarget ? (composers?.sessions.get(referenceTarget.id) ?? emptyComposer).references.map(item => item.id) : undefined}
          truncatedIds={referenceTarget ? (composers?.sessions.get(referenceTarget.id) ?? emptyComposer).references.flatMap(item => item.truncated ? [item.id] : []) : undefined}
          onToggleReference={memory => {
            if (dataBlocked || !connection || !referenceTarget) return;
            updateSessionComposer(connection.key, referenceTarget.id, current => toggleReference(current, memory));
          }} />}
        {workItemsOpen && <div className="shell-center-page">
          <WorkItemsView key={connection?.key} blocked={dataBlocked} scope={dataScope}
            workspaces={scopeWorkspaces}
            connectionAction={dataConnectionAction} onAddWorkspace={addWorkspaceAction} focusRequest={workItemFocus}
            onFocusDone={() => setWorkItemFocus(undefined)} onFileInSession={canCreate ? (cwd, draft) => newSession(layout.selected, cwd, draft) : undefined}
            catalogs={panelModels?.catalogs} runView={(item, workspace) => connection && <WorkExecution
              item={{ id: item.id, profile: item.profile, project: item.project, status: item.status,
                goal: item.goal, currentStep: item.currentStep, workspace }} models={panelModels} phone={phone}
              asks={runAsks(butlers.view?.rows, item.profile, item.project, [item.id, item.slug])}
              onAnswered={() => { butlers.reload(); cards.reload(); }}
              renderStep={renderStep} ticketButler={ticketButler} />}
            decide={workDecision} lanes={availableLanes} projectSettings={projectSettings}
            onOpenRunning={wi => {
            setCenterPage('conversation');
            openRun(wi, 'conversation');
          }} />
        </div>}
        {workflowsOpen && <div className="shell-center-page">
          <WorkflowPage key={connection?.key} blocked={dataBlocked} lanes={pageLanes} registerUnsaved={registerRefreshParticipant}
            workspaces={scopeWorkspaces} configure={dataConnectionAction} onOpenHubs={() => openSettings('cells')}
            runs={{ status: workLabels.workStatus, onOpen: openRun, onQueue: () => openPanel('queue') }}
            ensureSession={connection ? request => call(transport, 'ensureWorkflowSession', { key: connection.key, ...request }) : undefined}
            settings={{ readProjects, settingsOpen: Boolean(settings), catalogs: workstationSettings.harnessCatalogs,
              hostModels: workstationSettings.tiers?.find(tier => tier.id === 'default')?.candidates,
              onOpenConnections: () => openSettings('models', { section: 'auth' }), onOpenProject: (cell, project) => openSettings('projects', { cell, project }) }}
            addToDraft={connection ? (sessionId, text) => updateSessionComposer(connection.key, sessionId, current =>
              ({ ...current, draft: appendedDraft(current.draft, text) })) : undefined}
            sessionShare={clientState.workflowSessionShare} onSessionShare={share => clientStore.update({ workflowSessionShare: share })}
            renderSession={(session, _copyId, { onBusy, statusTick, reopen }) => connection && <EditingSessionSlot title="工作流编辑会话" {...editingProps(connection, session, reopen)} statusTick={statusTick} onBusy={onBusy}
              onRefresh={() => void refresh(connection.key)} onList={() => void readList(connection.key)} />} />
        </div>}
        {agentsOpen && <div className="shell-center-page">
          {agentsClient ? <AgentsPage key={connection?.key} icon={Icon} client={agentsClient} workspaces={registered}
            harnessCatalogs={workstationSettings.harnessCatalogs} sessionDefaults={sessionDefaults.harnessDefaults}
            publicSessions={workstationSettings.publicSessions === true} onOpenHubs={() => openSettings('cells')}
            sessions={{ rows: all, running: connection?.list.running ?? [], activity, renderRow: (row, summary, describedBy) => <ListedSession state={state} row={row} summary={summary} describedBy={describedBy} />,
              onOpen: openSession, onStop: async row => { await call(transport, 'stop', { key: connection!.key, id: row.id }); await readList(connection!.key); }, handOver }}
            sessionShare={clientState.workflowSessionShare} onSessionShare={share => clientStore.update({ workflowSessionShare: share })}
            ensureSession={draft => call(transport, 'agentDraftSession', { key: connection!.key, draft })}
            renderSession={(session, { onBusy, onChanged, onBeforeSend, reopen }) => connection && <EditingSessionSlot title="智能体编辑会话" {...editingProps(connection, session, reopen)}
              onBusy={onBusy} onToolEnd={onChanged} onRefresh={onChanged} onBeforeSend={onBeforeSend} />}
            onTalk={() => { talkToLiaison(true); setPanel('messages'); }} asked={askedAgent} onAsked={() => setAskedAgent(undefined)}
            onStart={start => newSession(layout.selected, start.cwd ?? root, undefined, start)} />
            : <EmptyState actions={dataConnectionAction && <Button onClick={dataConnectionAction.run}>{dataConnectionAction.label}</Button>}>
              {dataBlocked}</EmptyState>}
        </div>}
        {skillsOpen && <div className="shell-center-page">
          {connection ? <SkillsPage key={connection.key} icon={Icon} onOpenHubs={() => openSettings('cells')}
            sessionShare={clientState.workflowSessionShare} onSessionShare={share => clientStore.update({ workflowSessionShare: share })}
            ensureSession={skill => call(transport, 'skillDraftSession', { key: connection.key, skill })}
            renderSession={(session, { onBusy, onChanged, onBeforeSend, reopen }) => <EditingSessionSlot title="技能编辑会话" {...editingProps(connection, session, reopen)}
              onBusy={onBusy} onToolEnd={onChanged} onRefresh={onChanged} onBeforeSend={onBeforeSend} />} />
            : <EmptyState actions={dataConnectionAction && <Button onClick={dataConnectionAction.run}>{dataConnectionAction.label}</Button>}>
              {dataBlocked}</EmptyState>}
        </div>}
        {automationsOpen && <div className="shell-center-page">
          {connection ? <AutomationsPage key={connection.key} icon={Icon} asked={askedAutomation} onAsked={() => setAskedAutomation(undefined)} />
            : <EmptyState actions={dataConnectionAction && <Button onClick={dataConnectionAction.run}>{dataConnectionAction.label}</Button>}>
              {dataBlocked}</EmptyState>}
        </div>}
        {aihubOpen && <div className="shell-center-page">
          <DashboardView
            key={connection?.key}
            blocked={dataBlocked}
            connectionAction={dataConnectionAction}
            cells={workspaceIndex?.cells}
            cellsError={workspaceIndex ? undefined : workspaceState?.error}
            workspaces={registered}
            readAgents={agentsClient?.agents}
            agent={dashboardAgent}
            onClearAgent={clearDashboardAgent}
            liveAgentCount={dashboardLiveAgents}
            waitingAsks={dashboardWaitingAsks}
            waitingSessions={dashboardWaitingSessions}
            openSettings={openSettings}
            onOpenWorkItem={openWorkItem}
            onOpenSession={openDashboardSession}
            onWrite={agentWriting.write}
            renderSessionMark={renderDashboardMark}
            renderQuotaMeters={renderDashboardQuota}
            quotaAge={quotaAgeText}
            saved={clientState}
            save={saveDashboardState}
          />
        </div>}
      </div>
      <div id="workstation-panels" className="shell-panel-slot" hidden={!panelOpen} inert={mobileNav}>
        {panelOpen && <SidebarResize side="right" width={rightWidth} min={rightSidebarMin} max={rightMax} onResize={width => resizeSidebar('right', width)} />}
        <RunPane key={connection ? `jobs:${connection.key}` : 'jobs:disconnected'}
          connectionKey={connection?.key} open={panelOpen && runPanel !== undefined} panel={lastRunPanel.current} onPanel={setPanel} focusRequest={runningJobFocus} onSee={wi => void seeStarted(wi)}
          onFocusDone={() => setRunningJobFocus(undefined)} onClose={closePanel} butlers={butlers} cells={workspaceIndex?.cells}
          models={panelModels} ticketButler={ticketButler} labels={workLabels} onOpenAIHubSettings={() => openSettings('cells')}
          onOpenProjectSettings={(cell, project) => openSettings('projects', { cell, project })}
          onOpenWorkItem={openWorkItem} onOpenTask={openTask} onChat={ticketChat.open} closeIcon={<Icon name="close" />} cards={cards} cardProjects={cardProjects} confirming={confirming}
          renderStep={renderStep} />
        {(filesVisible || keptFiles === filesKey) && <FileExplorer key={connection?.key} hidden={!filesVisible}
          places={filePlaces} roots={fileRoots} session={connection && session}
          unread={dataBlocked ?? (workspaceIndex ? undefined : workspaceState?.error ?? '正在读取工作空间…')}
          onRefresh={scopeWorkspaces.reload}
          onOpenTerminal={(place, folder) => {
            const at = { id: place.id, cwd: folder ? `${place.path}/${folder}` : place.path, ...(folder && { path: folder }) };
            setTerminalRequest(current => ({ at, serial: (current?.serial ?? 0) + 1 }));
            openTerminal();
          }}
          expanded={clientState.fileTrees} onExpandedChange={fileTrees => clientStore.update({ fileTrees })}
          tabs={clientState.fileTabs} onTabsChange={fileTabs => clientStore.update({ fileTabs })}
          viewport={viewport} width={viewport > 1000 ? rightWidth : undefined} treeWidth={clientState.fileTreeWidth} onTreeWidthChange={width => clientStore.update({ fileTreeWidth: width })}
          treeHidden={clientState.fileTreeHidden} onTreeHiddenChange={value => clientStore.update({ fileTreeHidden: value })}
          reveal={fileReveal}
          onRevealDone={serial => setFileReveal(current => current?.serial === serial ? undefined : current)}
          icon={Icon} onClose={closePanel} onInsert={reference => {
            if (!connection || !session) return;
            updateSessionComposer(connection.key, session.id, current => ({
              ...current, draft: `${current.draft}${current.draft && !/\s$/.test(current.draft) ? ' ' : ''}${reference} `,
            }));
          }} />}
        <TeamMessages key={JSON.stringify(['messages', connection?.key])}
          open={panelOpen && panel === 'messages'} blocked={dataBlocked} icon={Icon} scope={dataScope} workspaces={scopeWorkspaces}
          onClose={closePanel} onUnread={reportTeamUnread}
          contactsWidth={clientState.contactsWidth} onContactsWidth={width => clientStore.update({ contactsWidth: width })}
          onAsk={connection?.device ? undefined : chatAsking.ask} onOpenWorkItem={openWorkItem}
          liaison={{
            open: connection !== undefined && liaisonTalkOn === connection.key, onOpen: talkToLiaison,
            restart: <LiaisonRestart session={onDutyRow(all, 'liaison')} handOver={handOver} />,
            sessions: all.filter(row => row.agent?.id === 'liaison'),
            create: () => call(transport, 'create', { key: connection!.key, cwd: root, agent: 'liaison' }),
            render: (session, onSettled) => connection && <SessionPanel {...sessionProps(connection, session)} sessionId={session.id} label="联络员" showLocation={false}
              placeholder="和联络员说，比如「这封给旧部署」" onActivity={() => void readList(connection.key)} onSettled={() => { onSettled(); void refresh(connection.key); }}
              onOpenSession={row => { foldPanel(); openSession(row); }} />,
            onEdit: editLiaison,
            pass: passing => <LetterPassing key={passing.round.lastId} state={state} {...passing} />,
          }}
          onOpenSession={id => {
            const row = all.find(item => item.id === id);
            if (!row) return void toast('这个会话已经不在列表里。');
            foldPanel();
            void openSession(row);
          }} />
        {panelOpen && panel === 'debug' && <DebugPanel variant="side" active titleOf={sessionTitle} versions={debugVersions} wiring={debugWiring}
          onClose={closePanel} resources />}
      </div>
    </div></OpenInFilesContext.Provider>
    <div id="workspace-terminal" className="shell-terminal-slot" hidden={!terminalOpen} inert={mobileNav} style={{ height: terminalHeight }}>
      {terminalOpen && <SidebarResize side="bottom" width={terminalHeight} min={terminalMinHeight} max={terminalMaxHeight}
        onResize={resizeTerminal} />}
      <WorkspaceShell key={connection ? `shell:${connection.key}` : 'shell:disconnected'} hidden={!terminalOpen}
        session={connection && session ? { id: session.id, cwd: session.cwd } : undefined}
        transport={transport} connection={connection?.key} origin={origin} station={station} onClose={closeTerminal}
        preferences={terminalPreferences(clientState)} theme={shownTheme} request={terminalRequest}
        onRequestTaken={clearTerminalRequest} lazy={shellLazy} />
    </div>
    {mobileNav && <button className="shell-nav-scrim" aria-label="关闭会话导航" onClick={closeMobileNav} />}
    <SettingsPageView state={state} debugPanel={active => <DebugPanel variant="page" active={active} titleOf={sessionTitle} versions={debugVersions}
      wiring={debugWiring} />} />
    {dialog === 'connect' && <Dialog title="主机设置" onClose={closeConnect}
      onSubmit={() => void configure()} footer={<Button kind="primary" type="submit" disabled={busy}>{busy ? '连接中…' : '连接'}</Button>}>
      <Field label="主机地址"><input name="address" readOnly value={origin} /></Field>
      <Field label="主机密钥"><input name="password" type="password" autoComplete="current-password" required data-autofocus=""
        value={password} onChange={event => setPassword(event.target.value)} /></Field>
      {modalError && <p className="desktop-form-error" role="alert">{modalError}</p>}
    </Dialog>}
    {dialog === 'workstation' && hosts && <AddHostDialog hosts={hosts}
      wizard={nativeAvailable && nativeRemote ? { bridge: nativeRemote, ssh: nativeSsh,
        onManage: (name, session) => setNativeManage({ name, session }) } : undefined}
      onClose={() => setDialog(undefined)} />}
    {nativeManage && nativeRemote && ('row' in nativeManage
      ? <NativeManageWindow bridge={nativeRemote} ssh={nativeSsh}
        entry={{ name: nativeManage.row.name }} initial={nativeManage.target}
        onClose={() => setNativeManage(undefined)} />
      : <NativeManageWindow bridge={nativeRemote} ssh={nativeSsh} entry={{ name: nativeManage.name }}
        attached={{ session: nativeManage.session }} onClose={() => setNativeManage(undefined)} />)}
    {hostCheck && liveCheckRow && nativeRemote && <HostCheckWindow bridge={nativeRemote} ssh={nativeSsh}
      savedHostId={hostCheck.row.id} initial={hostCheck.target} name={liveCheckRow.name}
      entryDown={liveCheckRow.status !== 'online' || link.down}
      onManage={() => { const row = liveCheckRow; setHostCheck(undefined); void openNativeManage(row); }}
      onStarted={() => hosts?.refresh()} onClose={() => setHostCheck(undefined)} />}
    {dialog === 'choose' && connection && <Dialog title="在当前窗格打开会话" size="large" onClose={() => setDialog(undefined)}
      footer={<NewSession state={state} pane={dialogPane.current}>{start =>
        <Button kind="primary" disabled={!canCreate} onClick={start}>新建会话</Button>}</NewSession>}>
      <SessionPicker rows={pickable} removedWorkspaceTitle={removedWorkspaceTitle} icon={Icon} describe={row => `${placeLabel(row)} · ${harnessLabel(row.harness)}`}
        status={row => {
          const owner = panes.findIndex(pane => pane.tabs.some(tab => tab.id === row.id));
          return owner >= 0 && panes[owner].id !== dialogPane.current ? `已在窗格 ${owner + 1} 打开` : undefined;
        }}
        onOpen={row => {
          openSession(row, dialogPane.current);
          setDialog(undefined);
        }} />
    </Dialog>}
    {ticketChat.dialog}
    {agentWriting.popover}
    {chatAsking.popover}
    {dialog === 'preview' && connection && <PreviewDialog key={connection.key} sessionTitle={sessionTitle} onClose={() => setDialog(undefined)} />}
    {dialog === 'workspace-add' && connection && (() => {
      const onClose = () => setDialog(undefined);
      const onAdded = (workspace: Workspace, closed: boolean) => {
        if (currentConnectionKey.current === connection.key) void addedWorkspace(workspace.path, closed);
      };
      return <WorkspaceAdd key={connection.key} transport={transport} connectionKey={connection.key} initialPath={addPath} onClose={onClose}
        onAdded={onAdded} onUnknown={() => {
          if (currentConnectionKey.current === connection.key) void refresh(connection.key, true);
        }} />;
    })()}
    {erasingSession && connection && <ConfirmActionDialog action={erasure} title="删除会话？" confirmLabel="删除" onConfirm={eraseSession}
      body={<>
        <p className="session-delete-name" title={erasingSession.title}>{erasingSession.title}</p>
        <p>消息记录会永久删除，{erasedHarnesses.length > 1 && '换 Harness 以前的也在内，'}包括 {erasedHarnesses.join('、')} 自己保存的那份。工作目录的文件不受影响。</p>
        {erasingRunning ? <p>会话正在运行，会先停止再删除。</p>
          : !placed(erasingSession).deletedWorkspace && <p>只想收起，可以用「归档」。</p>}
        {keptWorktrees.length > 0 && <>
          <p>它的子代理留下了 {keptWorktrees.length} 个工作树：</p>
          <ul className="session-delete-worktrees" aria-label="保留的子代理工作树">
            {keptWorktrees.map(row => <li key={row.agentId}><code>{row.branch}</code><small>{row.path}</small></li>)}
          </ul>
          <label className="session-delete-worktrees-choice"><input type="checkbox" checked={removeWorktrees} disabled={erasing}
            onChange={event => setRemoveWorktrees(event.target.checked)} />同时移除这 {keptWorktrees.length} 个子代理工作树</label>
          <p>移除时，没提交的改动一起删，有提交的分支留着。</p>
        </>}
      </>} />}
    {archiving.subject && connection && <ConfirmActionDialog action={archiving} title="归档会话？" confirmLabel="归档" danger={false}
      onConfirm={({ row }) => setArchived(row, true)} body={<>
        <p>归档「{archiving.subject.row.title}」{archiving.subject.stops.length ? `会停掉：${archiving.subject.stops.join('、')}。`
          : archiving.subject.timers ? '会停掉它还在跑的东西，定时任务也会停。' : `，${archivesStarted}`}</p>
        {archiving.subject.timers && <p>取消归档后再发一句话，循环的定时任务会接着跑。</p>}
        {archiving.subject.started > 0 && (archiving.subject.stops.length > 0 || archiving.subject.timers) && <p>{archivesStarted}</p>}
      </>} />}
    <ConfirmActionDialog action={closing} title="关掉这个会话？" confirmLabel="关掉" onConfirm={closeBlank}
      body={<p>还没发出或保存的内容会丢掉。</p>} />
    <HostMemoryNotice onHostNotice={onHostNotice} />
  </div></FeedbackProvider></UnsentDraftContext.Provider></PageStateContext.Provider>;
}
