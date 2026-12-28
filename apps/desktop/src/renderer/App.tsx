import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react';
import type { ClientWorkstation } from '../shared/client-app-bridge.ts';
import type { Connection, Session, WorkRow, Workspace } from '@polyforge/contract';
import { harnessLabel } from '@polyforge/contract';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { BrowserTransport } from './browser-transport.ts';
import { WorkstationMenu } from './WorkstationMenu.tsx';
import { ConnectionBar } from './ConnectionBar.tsx';
import './lazy-styles.ts?of=./settings/AddHostDialog.tsx';
import './lazy-styles.ts?of=@polyforge/ui/files';
import { fileEdits } from '@polyforge/ui/files/model';
import { registerRefreshParticipant } from './refresh-check.ts';
import { latestRead } from './latest-read.ts';
import { PrepDecision, ReleaseDecision, RunPane, runAsks, type RenderStep, type RunTicketButler } from '@polyforge/ui/execution';
import { availableLanes, projectSettings } from './lanes.ts';
import { candidateLabel, stepLabel, WorkStatus } from '@polyforge/ui';
import { useDispatchModels, useDispatchModelsOf, useJobRunSettings, WorkExecution } from './pages/work-execution.tsx';
import { HostMemoryNotice, FeedbackProvider } from '@polyforge/ui/host';
import { call, connectionSnapshot, hostHeartbeatMs, idleTimeoutMs, onHostNotice, subscribeConnection } from '@polyforge/ui/kit/browser';
import { http1Connections, protocolOf, showAfterMs } from './connection-bar-state.ts';
import './lazy-styles.ts?of=@polyforge/ui/workitem/dashboard';
import './lazy-styles.ts?of=@polyforge/ui/memory';
import './lazy-styles.ts?of=@polyforge/ui/workitem';
import './lazy-styles.ts?of=./pages/WorkflowPage.tsx';
import './lazy-styles.ts?of=@polyforge/ui/host/debug';
import { emptyComposer, SessionPanel, SessionSender, SessionView, toggleReference, unsentSteering, type ComposerState } from '@polyforge/ui/session/pane';
import { SidebarResize } from '@polyforge/ui/kit/components';
import { rightSidebarMin } from '@polyforge/ui/kit/browser';
import { OpenInFilesContext } from '@polyforge/ui/kit/browser';
import { NewSessionMenu, SessionPicker } from '@polyforge/ui/session/pane';
import { SessionPanes } from '@polyforge/ui/session/pane';
import { terminalPreferences } from '@polyforge/ui/kit/state';
import { withFileTabs, withFileTree } from '@polyforge/ui/kit/state';
import { WorkspaceAdd } from '@polyforge/ui/workspace';
import { PreviewDialog } from '@polyforge/ui/files/shell';
import { OpenWebTabContext, PreviewOriginContext } from '@polyforge/ui/kit/browser';
import { hostBackground, UnsentDraftContext, unsentKinds } from '@polyforge/ui/kit/browser';
import type { UnsentKind } from '@polyforge/ui/kit/browser';
import { WorkRefs } from '@polyforge/ui/kit/components';
import { TeamMessages } from '@polyforge/ui/messaging';
import { WorkspaceShell } from '@polyforge/ui/files/shell';
import { lazyView, loadCopy, LoadDialog, LoadState } from './lazy-view.tsx';
import { phoneShell } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, Dialog, ErrorDetail, Field, toast } from '@polyforge/ui/kit/components';
import { ThemeMenu } from '@polyforge/ui/kit/components';
import './app-shell.css';
import { SessionNavigation } from './pages/SessionNavigation.tsx';
import { SettingsPageView } from './pages/SettingsPageView.tsx';
import { remoteInstallBridge } from './client-workstations.ts';
import { hostUpdateHttp } from './host-update-http.ts';
import { HostUpdateDot, NativeHostUpdate } from './NativeHostUpdateCard.tsx';
import { readableTitle, sendQueue } from '@polyforge/ui/session/model';
import { useDesktop, deskTools, phoneTools, panelLabels, panelIcons, workspaceTags } from './useDesktop.tsx';
import { useChatAsking, useRoundTaking } from './session-chooser.tsx';
import { useTicketChat } from './ticket-chat.tsx';
import { Icon } from './pages/ShellIcon.tsx';
// (lazy-view.tsx), its stand-in in its place meanwhile. The conversations, the composer and the session list stay in the
// main script; so do the panels mounted with it (工单, 团队消息, the 终端's frame: its xterm is WorkspaceShell's own chunk).
const pageState = (what: string) => (_props: unknown, failed: boolean) => <LoadState className="lazy-load-state" what={what} failed={failed} />;
/** The work-item display vocabulary the panels receive (WorkLabels): ui/execution cannot import ui/workitem's. */
const workLabels = { stepLabel, workStatus: WorkStatus, candidateLabel };
const workflowSessionTitle = '工作流编辑会话';
function WorkflowSessionSlot({ onBusy, onRefresh, onList, statusTick, ...props }: Omit<ComponentProps<typeof SessionPanel>, 'sessionId' | 'onSettled' | 'onActivity'> & { session: Session; statusTick?: number; onBusy: (busy: boolean) => void; onRefresh: () => void; onList: () => void }) {
  const serial = useRef(0);
  const read = () => {
    const apply = latestRead(serial);
    void call(props.transport, 'status', { key: props.connection.key, id: props.session.id }).then(
      value => apply(() => onBusy(Boolean(value.running || value.awaiting || (value.background ?? 0) > 0))),
      () => apply(() => onBusy(false)),
    );
  };
  useEffect(() => { read(); }, [props.connection.key, props.session.id, statusTick]);
  return <SessionPanel {...props} sessionId={props.session.id} session={{ ...props.session, title: workflowSessionTitle }} label={workflowSessionTitle} showLocation={false}
    onSettled={() => { read(); onRefresh(); }} onActivity={() => { read(); onList(); }} />;
}
/**
 * What a work item asks of a person before it runs: a version ticket's release confirmation, else the talk, the
 * confirmation or the start of any other ticket. ui/execution's parts, injected into the work page (ui/workitem) by
 * this composition.
 */
const workDecision: ComponentProps<typeof WorkItemsView>['decide'] = (item, workspace, onDecided, chat) => !item.version
  ? <PrepDecision item={item} workspace={workspace} chat={chat} onDecided={onDecided} />
  : item.status === 'needs_owner'
    ? <ReleaseDecision wi={item.id} profile={item.profile} workspace={workspace} version={item.version} onDecided={onDecided} /> : undefined;
const MemoryView = lazyView(() => import('@polyforge/ui/memory').then(module => module.MemoryView),
  (_props, failed) => <div className="shell-center-page"><LoadState className="lazy-load-state" what="记忆" failed={failed} /></div>);
const WorkItemsView = lazyView(() => import('@polyforge/ui/workitem').then(module => module.WorkItemsView), pageState('工单'));
const WorkflowPage = lazyView(() => import('./pages/WorkflowPage.tsx').then(module => module.WorkflowPage), pageState('工作流'));
const DashboardView = lazyView(() => import('@polyforge/ui/workitem/dashboard').then(module => module.DashboardView), pageState('AIHub 大盘'));
const FileExplorer = lazyView(() => import('@polyforge/ui/files').then(module => module.FileExplorer),
  ({ hidden, onClose }, failed) => <aside className="shell-sidepanel lazy-panel" aria-label={loadCopy.name('文件', failed)} hidden={hidden}>
    <div className="lazy-panel-head"><Button kind="icon" size="small" aria-label="关闭文件栏" icon={<Icon name="close" />} onClick={onClose} /></div>
    <LoadState className="lazy-load-state" what="文件" failed={failed} />
  </aside>);
/** The Shell panel's lazy view and its copy, passed to the panel (packages/ui/src/files): its xterm is a chunk of its own. */
const shellLazy = { view: lazyView, copy: loadCopy };
// The 调试 panel (desktop: the side panel's fifth; a phone: 设置 › 主机 › 调试), one mounted at a time. Its stand-in takes
// the panel's place, so loading it moves nothing.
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
  // The loading stand-in's static title; the name arrives with the window.
  ({ onClose }, failed) => <LoadDialog view="管理主机" failed={failed} onClose={onClose} />);
const HostCheckWindow = lazyView(() => import('./settings/HostCheckWindow.tsx').then(module => module.HostCheckWindow),
  ({ onClose }, failed) => <LoadDialog view="检查主机" failed={failed} onClose={onClose} />);

/** The page's own wiring the 调试 panel reads (connection-bar-state.ts, kit/browser page-stream.ts), one object for the page's life. */
const debugWiring = { http1Connections, linkDownAfterMs: showAfterMs, hostHeartbeatMs, idleTimeoutMs, protocolOf };

/** The page's own host without the Mac app's list: 本机 for this Mac's own host only, else its host and port. */
export function App({ transport }: { transport: BrowserTransport }) {
  const state = useDesktop({ transport });
  const composerRef = useRef(state.composers);
  composerRef.current = state.composers;
  // Each ticket's butler session as last opened: a butler may change while nobody looks at its ticket.
  const ticketSessions = useRef(new Map<string, string>());
  const unsentDrafts = useRef(new Map<string, UnsentKind>());
  const onUnsentDraft = useCallback((box: string, kind?: UnsentKind) => {
    if (kind) unsentDrafts.current.set(box, kind);
    else unsentDrafts.current.delete(box);
  }, []);
  useEffect(() => {
    const offFiles = registerRefreshParticipant({ id: '文件栏', dirty: () => fileEdits.anyDirty() });
    const offComposer = registerRefreshParticipant({ id: '普通会话输入', dirty: () => {
      const current = composerRef.current;
      if (!current) return false;
      for (const composer of current.sessions.values()) {
        if (composer.draft.trim() || composer.attachments.length || composer.references.length || composer.mentions?.length) return true;
        // A message that did not go, or may not have, is on this page alone.
        if (composer.pending?.phase === 'failed' || composer.pending?.phase === 'unknown') return true;
      }
      return false;
    } });
    // An ended Pi sub-agent's words can be neither sent nor cleared: asking about them would hold every refresh.
    const offSteering = registerRefreshParticipant({ id: '插话', dirty: () => {
      const { live, sessions } = hostBackground();
      const running = (session: string, taskId: string) => !live || Boolean(sessions.get(session)?.some(task => task.taskId === taskId));
      return [...composerRef.current?.sessions ?? []].some(([session, { steering = {} }]) =>
        Object.entries(steering).some(([taskId, held]) => unsentSteering(held) && (held.relayed || running(session, taskId))));
    } });
    const offDrafts = unsentKinds.map(kind =>
      registerRefreshParticipant({ id: kind, dirty: () => [...unsentDrafts.current.values()].includes(kind) }));
    return () => { offFiles(); offComposer(); offSteering(); for (const off of offDrafts) off(); };
  }, []);
  // The 工单 page reads its own workstation, so its step settings offer that workstation's connected models.
  const workModels = useDispatchModels(state.dataBlocked ? undefined : 'page');
  // The 运行态 panel offers the shell's own workstation's models (its settings scope).
  const panelModels = useDispatchModelsOf(state.workstationSettings, state.settingsScope);
  const { origin, hosts, appHosts, appHostList, readAppHosts, restoring, password, setPassword, layout, dispatchPanes, composers, teamUnread,
    creating, dialog, setDialog, nativeRemote, nativeSsh, nativeAvailable, scopeWorkspaces, erasure, archiving, setArchived,
    erasingSession, erasing, removeWorktrees, setRemoveWorktrees, addPath, dialogPane, settings,
    setSettings, phone, clientState, clientStore, theme, compact, shownTheme,
    preferences, stateSettled, runningJobs, keptFiles, fileReveal, setFileReveal, terminalRequest, setTerminalRequest,
    setFileWorkspace, toolButtons, focusPanel, forkAttempts, currentConnectionKey, busy, modalError, mobileNav, setMobileNav,
    mobileNavButton, viewport, workItemFocus, setWorkItemFocus, runningJobFocus, setRunningJobFocus, navFromBack,
    setCenterPage, conversations, stationMenu, connection, harnessOptions, reportTeamUnread,
    onConversationPage, memoryOpen, workItemsOpen, workflowsOpen, aihubOpen, panel, panelOpen, jobsOpened, butlers, cards, attention, leftWidth,
    railFolded, rightMax, rightWidth, shellStyle, workspaceState, workspaceIndex, removedWorkspaceLabel,
    removedWorkspaceTitle, registered, placed, panes, session, groupLabel, narrow,
    activity, erasingRunning, keptWorktrees, station, localStation, currentDirectory, dataScope,
    settingsScope, workstationSettings, sessionTitle, debugVersions, dataConnectionAction, addWorkspaceAction, dataBlocked,
    teamUnreadLabel, runningJobsLabel, filesVisible, filesWorkspace, filesPlace, filesKey, openInFiles,
    referenceTarget, openWorkItem, sessionRefs, openTask, canCreate, pickable, updateSessionComposer, open,
    openHostDialog, signIn, addedWorkspace, openSettings, closeMobileNav, setPanel, setTheme, togglePanel, closePanel,
    previewOrigin, webTabs, openWebTab, resizeSidebar, openSession, configure, closeConnect, refresh, readList, eraseSession,
    recordFork, forkFrom, continueSession, newSession, switchHarness, all } = state;
  const [updateMark, setUpdateMark] = useState<string>();
  const outbox = sendQueue();
  // The sessions behind another tab of their pane whose next queued message has yet to go, as one string: a stable snapshot.
  const queuedBehind = useSyncExternalStore(outbox.subscribe, () => panes.flatMap(pane => pane.tabs.flatMap(tab => {
    if (tab.id === pane.active) return [];
    const next = outbox.list(tab.id).find(item => item.state !== 'delivered')?.state;
    return next === 'held' || next === 'sending' ? [tab.id] : [];
  })).join(' ')).split(' ');
  // One whose last message needs the user sends nothing until they come back to it.
  const senders = connection ? all.filter(row => queuedBehind.includes(row.id) &&
    !['failed', 'unknown'].includes(composers?.sessions.get(row.id)?.pending?.phase ?? '')) : [];
  /** What a conversation tab's view and its sender (SessionSender) are both given. */
  const paneProps = (connection: Connection, row: Session) => ({
    transport, connection,
    // A deleted workspace's session is read-only history, shown as an archived one.
    session: placed(row).deletedWorkspace ? { ...row, archived: true } : row,
    sendKey: preferences.chatSendKey, showThinking: preferences.chatShowThinking,
    onSettled: () => void refresh(connection.key), onActivity: () => void readList(connection.key),
    composer: composers?.sessions.get(row.id) ?? emptyComposer,
    updateComposer: (update: (current: ComposerState) => ComposerState) => updateSessionComposer(connection.key, row.id, update),
  });
  const ticketChat = useTicketChat(state);
  const roundTaking = useRoundTaking(state);
  const chatAsking = useChatAsking(state);
  // Step sessions are left out of the session list: the run views open them by id in the panel's record mode.
  const renderStep: RenderStep = (session, goTo) => connection
    ? <SessionPanel transport={transport} connection={connection} sessionId={session} record label="步骤记录" showLocation={false} ticketInputs goTo={goTo} />
    : null;
  // 「管理主机」窗口：主机列表行的 ⋯，或向导完成/失败页移交的会话。有保存 SSH target 的原生远程行用它；
  // 本机行、Docker 行和没有 target 的行仍去设置里各自的主机页（target 只在原生 SSH 安装/连接流程里保存）。
  const [nativeManage, setNativeManage] = useState<{ row: ClientWorkstation; target: { host: string; port: number; user: string } } |
    { name: string; session: string }>();
  // 「检查」窗口：主机菜单的行条目，或断连条的按钮。当前宿主行按 origin 匹配。
  const [hostCheck, setHostCheck] = useState<{ row: ClientWorkstation; target?: { host: string; port: number; user: string } }>();
  const link = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const checkableRow = (() => {
    const row = hosts?.current ?? hosts?.rows?.find(item => item.origin === origin);
    return row && !row.local && !row.legacy && !phone && nativeAvailable && nativeRemote ? row : undefined;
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
    if (row.local || row.legacy || !nativeAvailable || !nativeRemote) return openSettings('workstation', { host: row.id });
    const targets = await remoteInstallBridge()?.targets().catch(() => undefined);
    const target = targets?.[row.id];
    if (target) setNativeManage({ row, target });
    else openSettings('workstation', { host: row.id });
  };
  // 反馈: every entry below (session, work item, 设置, an error's or a failed step's card) opens one dialog, through the host.
  // The 工单 page and the 运行态 flyout share the ticket butler region inside RunView, with the shell's session component.
  const ticketButler: RunTicketButler | undefined = connection ? {
    transport, connectionKey: connection.key,
    onOpened: (ticket, to) => {
      const from = ticketSessions.current.get(ticket);
      ticketSessions.current.set(ticket, to);
      if (!from || from === to) return;
      const typed = ({ draft, attachments, references, mentions }: ComposerState) =>
        Boolean(draft || attachments.length || references.length || mentions?.length);
      const { sessions } = composerRef.current ?? {};
      const left = sessions?.get(from), there = sessions?.get(to);
      if (!left || !typed(left) || (there && typed(there))) return;
      const { draft, attachments, references, mentions } = left;
      updateSessionComposer(connection.key, to, current => ({ ...current, draft, attachments, references, mentions }));
      updateSessionComposer(connection.key, from, current => ({ ...current, draft: '', attachments: [], references: [], mentions: undefined }));
    },
    renderSession: (session, slots) => <SessionPanel {...slots} transport={transport} connection={connection}
      sessionId={session.id} session={session} record={session.archived}
      label={session.archived ? '票管家记录' : '票管家会话'} showLocation={false} ticketInputs
      {...(!session.archived ? {
        composer: composers?.sessions.get(session.id) ?? emptyComposer,
        updateComposer: update => updateSessionComposer(connection.key, session.id, update),
        sendKey: preferences.chatSendKey, showThinking: preferences.chatShowThinking,
        onManageConnections: () => openSettings('models', { section: 'auth' }),
      } : {})} />,
  } : undefined;
  return <UnsentDraftContext.Provider value={onUnsentDraft}><FeedbackProvider enabled={Boolean(connection)}
    // The Mac app's own version, else the host's page, which is the Bundle's.
    clientVersion={debugVersions.client ?? (workstationSettings.bundleVersion && `${workstationSettings.bundleVersion} (page${phone ? ', phone' : ''})`)}>
  <div className="app-shell" data-compact={(compact && !phone) || undefined} data-phone={phone || undefined}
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
      {/* The hosts only; signing out is on 设置 › 主机 › 此主机. A phone app lists its own saved hosts here (appHosts). */}
      {(!phoneShell() || appHosts) && <WorkstationMenu ref={stationMenu} hosts={hosts} phone={appHosts} phoneList={appHostList} onPhoneRead={readAppHosts}
        own={{ name: station, origin, local: localStation }} disabled={restoring} icon={Icon} onAdd={openHostDialog}
        onKeyRejected={row => openSettings('workstation', { host: row.id, focus: 'key' })}
        onManage={row => void openNativeManage(row)}
        onCheck={nativeAvailable && nativeRemote ? row => openHostCheck(row) : undefined} />}
      {/* No breadcrumb (UI-COPY R4): every page is top-level, its own title (and the rail's current entry) names it. */}
      <div className="shell-top-tools" role="group" aria-label="工作区工具">
        {(phone ? phoneTools : deskTools).map(which =>
          <button key={which} ref={node => { toolButtons.current[which] = node ?? undefined; }} data-tool={which}
            className="shell-button shell-icon-button shell-side-tool" title={panelLabels[which]} aria-label={panelLabels[which]}
            aria-description={which === 'messages' ? teamUnreadLabel : which === 'jobs' ? runningJobsLabel : undefined}
            aria-expanded={panelOpen && panel === which}
            aria-controls="workstation-panels" onClick={() => togglePanel(which)}><Icon name={panelIcons[which]} />
            {which === 'messages' && teamUnreadLabel && <span className="team-messages-tool-unread" title={teamUnreadLabel} aria-hidden="true">
              {teamUnread > 99 ? '99+' : teamUnread}</span>}
            {which === 'jobs' && runningJobs ? <span className="shell-tool-count" title={runningJobsLabel} aria-hidden="true">
              {runningJobs > 99 ? '99+' : runningJobs}</span> : null}
            {which === 'jobs' && attention ? <span className="shell-tool-attention-count" title={`${attention} 件待你处理`} aria-hidden="true">
              {attention > 99 ? '99+' : attention}</span> : null}
          </button>)}
        {/* The theme menu (ThemeMenu.tsx): the four choices of 设置 › 界面 › 外观, picked and saved at once. */}
        <ThemeMenu value={theme} onChange={setTheme} icon={Icon} />
      </div>
    </header>
    <OpenInFilesContext.Provider value={openInFiles}><div className="shell-main">
      <div className="shell-center" inert={mobileNav || (viewport <= 1000 && panelOpen)}>
        <div ref={conversations} className="shell-conversations" data-page-open={!onConversationPage} inert={!onConversationPage}>
          {/* A reply's /preview/<port>/ or /files/ link opens a 网页 tab when the host names a preview origin; on a phone the
              first keeps a page of its own. */}
          <PreviewOriginContext.Provider value={previewOrigin}>
          <OpenWebTabContext.Provider value={webTabs ? openWebTab : undefined}><WorkRefs.Provider value={sessionRefs}>
          <SessionPanes layout={layout} dispatch={dispatchPanes} connected={Boolean(connection)} narrow={narrow || phone} phone={phone}
            minPaneWidth={Number(preferences.paneMinWidth)} icon={Icon} activity={activity}
            onOpen={openSession} onAdd={panes.length > 1 ? pane => open('choose', pane) : canCreate ? newSession : undefined}
            renderContent={(pane, row) => connection && row ? <SessionView key={`${connection.key}:${row.id}`} {...paneProps(connection, row)}
              readOnly={placed(row).deletedWorkspace ? { workspace: placed(row).deletedWorkspace!, removedWorkspaceLabel,
                onContinue: canCreate ? draft => continueSession(pane.id, draft) : undefined } : undefined}
              onFork={entryId => forkFrom(row, pane.id, entryId)} fork={forkAttempts.get(row.id)}
              onForgetFork={() => recordFork(row.id)}
              location={{ project: placed(row).general ? undefined : groupLabel(placed(row)), workstation: station }}
              harnessChoice={row.harness !== 'unknown' && (placed(row).workspace || placed(row).general) ? {
                current: row.harness, options: harnessOptions, busy: creating,
                // 「打开 Harness 设置」 under a Harness that cannot run: that one's install (S7).
                choose: harness => switchHarness(row, pane.id, harness),
                onManage: () => openSettings('models', { harness: harnessOptions.find(option => option.blocked)?.id, section: 'install' }),
              } : undefined}
              onManageConnections={() => openSettings('models', { harness: row.harness === 'unknown' ? 'pi' : row.harness, section: 'auth' })}
              onNewSession={canCreate ? () => newSession(pane.id) : undefined} />
              : <main className="shell-empty" data-split={panes.length > 1}>
                <span className="shell-empty-icon"><Icon name={connection ? 'session' : 'station'} /></span>
                <h1>{connection ? (panes.length > 1 ? '在此窗格打开会话' : '选择会话') : '连接主机'}</h1>
                {panes.length === 1 && restoring && <p role="status">正在检查主机登录状态…</p>}
                <div className="pane-empty-actions">
                  <Button kind="primary" size="small" className="pane-empty-choose" icon={<Icon name={connection ? 'plus' : 'settings'} />}
                    disabled={restoring || hosts?.signingIn || (connection && panes.length === 1 && !canCreate)}
                    onClick={() => !connection ? signIn() : panes.length > 1 ? open('choose', pane.id) : newSession(pane.id)}>
                    {connection ? (panes.length > 1 ? '选择会话' : '新建会话') : hosts ? WORKSTATION_COPY.expiredAction : '设置主机'}
                  </Button>
                  {/* A split pane's own 「新建会话」: in a workspace of this host, with its default Harness, in this pane. */}
                  {connection && panes.length > 1 && <NewSessionMenu icon={Icon} disabled={!canCreate}
                    workspaces={workspaceIndex && registered.filter(item => !item.disabled).map(item => ({
                      path: item.path, name: item.name, projects: workspaceTags(item, workspaceIndex) }))}
                    onCreate={path => newSession(pane.id, path)} onAddWorkspace={() => openSettings('workspaces')} />}
                </div>
              </main>} />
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
            catalogs={workModels?.catalogs} runView={(item, workspace) => connection && <WorkExecution
              item={{ id: item.id, profile: item.profile, project: item.project, goal: item.goal, currentStep: item.currentStep, workspace }} models={workModels} phone={phone}
              asks={runAsks(butlers.view?.rows, item.profile, item.project, [item.id, item.slug])}
              onAnswered={() => { butlers.reload(); cards.reload(); }}
              renderStep={renderStep} ticketButler={ticketButler} />}
            decide={workDecision} lanes={availableLanes} projectSettings={projectSettings}
            onOpenRunning={wi => {
            setRunningJobFocus({ wi });
            setCenterPage('conversation');
            setPanel('jobs', 'conversation');
          }} />
        </div>}
        {workflowsOpen && <div className="shell-center-page">
          <WorkflowPage key={connection?.key} blocked={dataBlocked}
            workspaces={scopeWorkspaces} configure={dataConnectionAction}
            ensureSession={connection ? request => call(transport, 'ensureWorkflowSession', { key: connection.key, ...request }) : undefined}
            onOpenProjectSettings={target => openSettings('projects', { cell: target.cell, project: target.project, section: 'workflows', ...(target.workflow ? { workflow: target.workflow } : {}) })}
            updateComposer={connection ? (sessionId, update) => updateSessionComposer(connection.key, sessionId, update) : undefined}
            sessionShare={clientState.workflowSessionShare} onSessionShare={share => clientStore.update({ workflowSessionShare: share })}
            renderSession={(session, _copyId, onBusy, statusTick) => connection && <WorkflowSessionSlot transport={transport} connection={connection} session={session} composer={composers?.sessions.get(session.id) ?? emptyComposer}
              updateComposer={update => updateSessionComposer(connection.key, session.id, update)} sendKey={preferences.chatSendKey} showThinking={preferences.chatShowThinking} statusTick={statusTick} onBusy={onBusy}
              onRefresh={() => void refresh(connection.key)} onList={() => void readList(connection.key)} onManageConnections={() => openSettings('models', { harness: session.harness === 'unknown' ? 'pi' : session.harness, section: 'auth' })} />} />
        </div>}
        {aihubOpen && <div className="shell-center-page">
          <DashboardView key={connection?.key} blocked={dataBlocked} connectionAction={dataConnectionAction}
            cells={workspaceIndex?.cells} cellsError={workspaceIndex ? undefined : workspaceState?.error} openSettings={openSettings}
            onOpenWorkItem={openWorkItem}
            saved={clientState} save={patch => clientStore.update(patch)} />
        </div>}
      </div>
      <div id="workstation-panels" className="shell-panel-slot" hidden={!panelOpen} inert={mobileNav}>
        {panelOpen && <SidebarResize side="right" width={rightWidth} min={rightSidebarMin} max={rightMax} onResize={width => resizeSidebar('right', width)} />}
        <RunPane key={connection ? `jobs:${connection.key}` : 'jobs:disconnected'}
          connectionKey={connection?.key} open={panelOpen && panel === 'jobs'} opened={jobsOpened} focusRequest={runningJobFocus}
          onFocusDone={() => setRunningJobFocus(undefined)} onClose={closePanel} butlers={butlers}
          catalogs={panelModels?.catalogs} useSettings={target => useJobRunSettings(target, panelModels)} ticketButler={ticketButler} labels={workLabels} onOpenAIHubSettings={() => openSettings('cells')}
          onOpenProjectSettings={(cell, project) => openSettings('projects', { cell, project })}
          onOpenWorkItem={openWorkItem} onOpenTask={openTask} onChat={ticketChat.open} closeIcon={<Icon name="close" />} cards={cards}
          renderStep={renderStep} />
        {(filesVisible || keptFiles === filesKey) && <FileExplorer key={filesKey} hidden={!filesVisible}
          session={!connection || !session ? undefined : filesWorkspace
            ? { id: filesWorkspace.id, cwd: filesWorkspace.path, label: filesWorkspace.name, workspace: filesWorkspace.name }
            : { id: session.id, cwd: session.cwd, label: currentDirectory || '会话目录' }}
          onLeaveWorkspace={() => setFileWorkspace(undefined)}
          // A terminal starts in a stored session's directory only: another workspace's folder has none.
          onOpenTerminal={connection && session && !filesWorkspace ? folder => {
            const at = { id: session.id, cwd: folder ? `${session.cwd.replace(/\/+$/, '')}/${folder}` : session.cwd, ...(folder && { path: folder }) };
            setTerminalRequest(current => ({ at, serial: (current?.serial ?? 0) + 1 }));
            focusPanel.current = 'shell';
            setPanel('shell');
          } : undefined}
          // A workspace's open folders and tabs are kept by its place id, as a session's by its id.
          expanded={filesPlace ? clientState.fileTrees[filesPlace] : undefined} onExpandedChange={paths => {
            if (filesPlace) clientStore.update({ fileTrees: withFileTree(clientStore.snapshot().fileTrees, filesPlace, paths) });
          }}
          tabs={filesPlace ? clientState.fileTabs[filesPlace] : undefined} onTabsChange={tabs => {
            if (filesPlace) clientStore.update({ fileTabs: withFileTabs(clientStore.snapshot().fileTabs, filesPlace, tabs) });
          }}
          // Above 1000px the panel is the width set here; below it is an overlay of its own width (app-shell.css).
          viewport={viewport} width={viewport > 1000 ? rightWidth : undefined} treeWidth={clientState.fileTreeWidth} onTreeWidthChange={width => clientStore.update({ fileTreeWidth: width })}
          treeHidden={clientState.fileTreeHidden} onTreeHiddenChange={value => clientStore.update({ fileTreeHidden: value })}
          reveal={filesPlace !== undefined && fileReveal?.place === filesPlace ? fileReveal : undefined}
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
          sessionName={id => { const row = all.find(item => item.id === id && !item.archived); return row && readableTitle(row.title); }}
          onTakeRound={roundTaking.take} onOpenSession={id => {
            const row = all.find(item => item.id === id);
            if (!row) return void toast('这个会话已经不在列表里。');
            if (viewport <= 1000) setPanel('closed', 'conversation');
            void openSession(row);
          }} />
        {/* 调试 (@polyforge/ui/host/debug) reads only while it shows: another panel or a closed one unmounts it, its reads dropped. */}
        {panelOpen && panel === 'debug' && <DebugPanel variant="side" active titleOf={sessionTitle} versions={debugVersions} wiring={debugWiring}
          onClose={closePanel} resources />}
        {/* Keyed by the connection only: another panel, a collapsed panel or another session leaves its terminal running. */}
        <WorkspaceShell key={connection ? `shell:${connection.key}` : 'shell:disconnected'} hidden={!(panelOpen && panel === 'shell')}
          session={connection && session ? { id: session.id, cwd: session.cwd } : undefined}
          transport={transport} connection={connection?.key} origin={origin} station={station} onClose={closePanel} preferences={terminalPreferences(clientState)}
          theme={shownTheme} request={terminalRequest} lazy={shellLazy} />
      </div>
    </div></OpenInFilesContext.Provider>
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
      footer={<Button kind="primary" disabled={!canCreate} onClick={() => newSession(dialogPane.current)}>新建会话</Button>}>
      <SessionPicker rows={pickable} removedWorkspaceTitle={removedWorkspaceTitle} icon={Icon} describe={row => `${groupLabel(row)} · ${harnessLabel(row.harness)}`}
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
    {roundTaking.popover}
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
        <p>删除会话「{erasingSession.title}」？</p>
        <p>将从主机删除它的全部消息记录，以及 {erasingSession.harness === 'claude'
          ? 'Claude Code 自己的会话文件（~/.claude/projects 下的会话 JSONL，之后不能再用 claude --resume 打开）'
          : erasingSession.harness === 'pi' ? 'Pi 自己的会话文件（会话 JSONL）' : 'Harness 自己的会话文件'}，删除后无法恢复。工作目录里的文件不受影响。</p>
        {erasingRunning && <p>会话正在运行：确认后会先停止它（本轮未完成的回复、待答的提问和后台任务都会中止），再删除。</p>}
        {!erasingRunning && !placed(erasingSession).deletedWorkspace && <p>只想从列表里收起，可以改用「归档」。</p>}
        {keptWorktrees.length > 0 && <>
          <p>它的子代理保留了 {keptWorktrees.length} 个工作树（分支 · 路径）：</p>
          <ul className="session-delete-worktrees" aria-label="保留的子代理工作树">
            {keptWorktrees.map(row => <li key={row.agentId}><code>{row.branch}</code><small>{row.path}</small></li>)}
          </ul>
          <label className="session-delete-worktrees-choice"><input type="checkbox" checked={removeWorktrees} disabled={erasing}
            onChange={event => setRemoveWorktrees(event.target.checked)} />同时移除这 {keptWorktrees.length} 个子代理工作树</label>
          <p>勾选后其中未提交的改动会一并删除，分支上有提交时保留分支。不勾选时它们留在主机上，之后只能在终端里用 git worktree remove 移除。</p>
        </>}
      </>} />}
    {archiving.subject && connection && <ConfirmActionDialog action={archiving} title="归档会话？" confirmLabel="归档" danger={false}
      onConfirm={({ row }) => setArchived(row, true)} body={<>
        <p>归档「{archiving.subject.row.title}」会停掉{archiving.subject.stops.length
          ? `：${archiving.subject.stops.join('、')}` : '它还在跑的东西，定时任务也会停'}。</p>
        {archiving.subject.timers && <p>取消归档后再发一句话，循环的定时任务会接着跑。</p>}
      </>} />}
    <HostMemoryNotice onHostNotice={onHostNotice} />
  </div></FeedbackProvider></UnsentDraftContext.Provider>;
}
