import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { Workspace } from '../../../../packages/contract/src/index.ts';
import { errorText, harnessLabel } from '../../../../packages/contract/src/index.ts';
import type { Connection, Session, Transport } from '../../../../packages/contract/src/index.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { BrowserTransport } from './browser-transport.ts';
import { WorkstationMenu } from './WorkstationMenu.tsx';
import './lazy-styles.ts?of=./settings/WorkstationDialog.tsx';
import { call } from '@polyforge/ui/kit/browser';
import './lazy-styles.ts?of=@polyforge/ui/files';
import { RunPane, type ExecutionClient } from './RunPane.tsx';
import { ButlerConversation } from '@polyforge/ui/execution';
import { HostMemoryNotice } from './HostMemoryNotice.tsx';
import './lazy-styles.ts?of=./dashboard/DashboardView.tsx';
import './lazy-styles.ts?of=@polyforge/ui/memory';
import './lazy-styles.ts?of=./WorkItemsView.tsx';
import './lazy-styles.ts?of=./WorkflowsView.tsx';
import './lazy-styles.ts?of=./debug/DebugPanel.tsx';
import { emptyComposer, SessionPanel, SessionView, toggleReference } from '@polyforge/ui/session/pane';
import { SidebarResize } from '@polyforge/ui/kit/components';
import { rightSidebarMin } from '@polyforge/ui/kit/browser';
import { OpenInFilesContext } from '@polyforge/ui/kit/browser';
import { NewSessionMenu, SessionPicker } from '@polyforge/ui/session/pane';
import { SessionPanes } from '@polyforge/ui/session/pane';
import { terminalPreferences } from '@polyforge/ui/kit/state';
import { withFileTabs, withFileTree } from '@polyforge/ui/kit/state';
import { WorkspaceDialog } from './pages/WorkspaceDialog.tsx';
import { PreviewDialog } from './PreviewDialog.tsx';
import { OpenWebTabContext, PreviewOriginContext } from '@polyforge/ui/kit/browser';
import { WorkRefs } from '@polyforge/ui/kit/components';
import { TeamMessages } from '@polyforge/ui/messaging';
import { WorkspaceShell } from './WorkspaceShell.tsx';
import { lazyView, loadCopy, LoadDialog, LoadState } from './lazy-view.tsx';
import { phoneShell } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, Dialog, ErrorDetail, Field } from '@polyforge/ui/kit/components';
import { ThemeMenu } from '@polyforge/ui/kit/components';
import './app-shell.css';
import { FeedbackProvider } from './feedback/FeedbackDialog.tsx';
import { SessionNavigation } from './pages/SessionNavigation.tsx';
import { SettingsPageView } from './pages/SettingsPageView.tsx';
import { useDesktop, deskTools, phoneTools, panelLabels, panelIcons, workspaceTags, openingShown } from './useDesktop.tsx';
import { Icon } from './pages/ShellIcon.tsx';
// (lazy-view.tsx), its stand-in in its place meanwhile. The conversations, the composer and the session list stay in the
// main script; so do the panels mounted with it (工单, 团队消息, the 终端's frame: its xterm is WorkspaceShell's own chunk).
const pageState = (what: string) => (_props: unknown, failed: boolean) => <LoadState className="lazy-load-state" what={what} failed={failed} />;
const MemoryView = lazyView(() => import('@polyforge/ui/memory').then(module => module.MemoryView),
  (_props, failed) => <div className="shell-center-page"><LoadState className="lazy-load-state" what="记忆" failed={failed} /></div>);
const WorkItemsView = lazyView(() => import('./WorkItemsView.tsx').then(module => module.WorkItemsView), pageState('工单'));
const WorkflowPage = lazyView(() => import('./pages/WorkflowPage.tsx').then(module => module.WorkflowPage), pageState('工作流'));
const WorkflowsView = lazyView(() => import('./WorkflowsView.tsx').then(module => module.WorkflowsView), pageState('工作流'));
const DashboardView = lazyView(() => import('./dashboard/DashboardView.tsx').then(module => module.DashboardView), pageState('AIHub 大盘'));
const FileExplorer = lazyView(() => import('@polyforge/ui/files').then(module => module.FileExplorer),
  ({ hidden, onClose }, failed) => <aside className="shell-sidepanel lazy-panel" aria-label={loadCopy.name('文件', failed)} hidden={hidden}>
    <div className="lazy-panel-head"><Button kind="icon" size="small" aria-label="关闭文件栏" icon={<Icon name="close" />} onClick={onClose} /></div>
    <LoadState className="lazy-load-state" what="文件" failed={failed} />
  </aside>);
// The 调试 panel (desktop: the side panel's fifth; a phone: 设置 › 主机 › 调试), one mounted at a time. Its stand-in takes
// the panel's place, so loading it moves nothing.
const DebugPanel = lazyView(() => import('./debug/DebugPanel.tsx').then(module => module.DebugPanel),
  ({ variant, onClose }, failed) => variant === 'side'
    ? <aside className="shell-sidepanel lazy-panel" aria-label={loadCopy.name('调试', failed)}>
      <div className="lazy-panel-head"><Button kind="icon" size="small" aria-label="关闭调试栏" icon={<Icon name="close" />} onClick={onClose} /></div>
      <LoadState className="lazy-load-state" what="调试" failed={failed} />
    </aside>
    : <section className="debug-panel" data-variant={variant} aria-label={loadCopy.name('调试', failed)}>
      <LoadState className="lazy-load-state" what="调试" failed={failed} />
    </section>);
const WorkstationDialog = lazyView(() => import('./settings/WorkstationDialog.tsx').then(module => module.WorkstationDialog),
  ({ onClose }, failed) => <LoadDialog view={WORKSTATION_COPY.dialog.addTitle} failed={failed} onClose={onClose} />);
const NativeHostUpdate = lazyView(() => import('./NativeHostUpdateCard.tsx').then(module => module.NativeHostUpdate),
  () => null);
const NativeRemoteDialog = lazyView(() => import('./settings/NativeRemoteDialog.tsx').then(module => module.NativeRemoteDialog),
  ({ onClose }, failed) => <LoadDialog view="远程 Linux 原生主机" failed={failed} onClose={onClose} />);

/** The page's own host without the Mac app's list: 本机 for this Mac's own host only, else its host and port. */
/**
 * The workflow editor's conversation: the draft's workflow-author session, opened through the connection's session
 * bridge (the host makes it on the first request and leaves it out of its session list, so only the host's answer makes
 * it a session the bridge knows), then shown by `children`. Each connection opens it anew.
 */
function AuthorChat({ transport, connection, draftId, onOpened, children }: {
  transport: Transport; connection: Connection; draftId: string; children: (session: Session) => ReactNode;
  /** The session is open (each time the chat opens it). */
  onOpened?: (session: Session) => void;
}) {
  const [opened, setOpened] = useState<{ session?: Session; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setOpened({});
    call(transport, 'authorSession', { key: connection.key, draftId }).then(session => {
      if (!live) return;
      onOpened?.(session);
      setOpened({ session });
    }, failure => { if (live) setOpened({ error: errorText(failure) }); });
    return () => { live = false; };
  }, [transport, connection.key, draftId, attempt]);
  if (opened.session) return children(opened.session);
  return <div className="wf-chat-start">
    {opened.error ? <>
      <ErrorDetail>{`无法开始对话：${opened.error}`}</ErrorDetail>
      <Button onClick={() => setAttempt(value => value + 1)}>重试</Button>
    </> : <p className="wf-muted" role="status">正在准备对话…</p>}
  </div>;
}

/** The page of the host that serves it, signed in with the browser's login cookie (browser-transport.ts). */
export function App({ transport, lanes, execution }: {
  transport: BrowserTransport; lanes?: import('./pages/WorkflowPage.tsx').LaneClients;
  execution?: {
    runs: ExecutionClient['runs'];
    butlers: Omit<ExecutionClient['butlers'], 'conversation' | 'onCount'>;
    readButler: React.ComponentProps<typeof ButlerConversation>['read'];
  };
}) {
  const state = useDesktop({ transport, live: !!execution });
  const { origin, hosts, appHosts, restoring, password, setPassword, layout, dispatchPanes, composers, teamUnread,
    creating, dialog, setDialog, nativeRemote, nativeSsh, nativeAvailable, workspaceRevision, erasure,
    erasingSession, erasing, removeWorktrees, setRemoveWorktrees, addPath, addedFromSettings, dialogPane, settings,
    setSettings, phone, clientState, clientStore, theme, compact, shownTheme,
    preferences, stateSettled, runningJobs, keptFiles, fileReveal, setFileReveal, terminalRequest, setTerminalRequest,
    setFileWorkspace, toolButtons, focusPanel, forkAttempts, currentConnectionKey, busy, modalError, mobileNav, setMobileNav,
    mobileNavButton, viewport, workItemFocus, setWorkItemFocus, runningJobFocus, setRunningJobFocus, navFromBack,
    setCenterPage, conversations, stationMenu, connection, harnessOptions, reportTeamUnread,
    onConversationPage, memoryOpen, workItemsOpen, workflowsOpen, aihubOpen, panel, panelOpen, butlers, attention, leftWidth,
    railFolded, rightMax, rightWidth, shellStyle, workspaceState, workspaceIndex, removedWorkspaceLabel,
    removedWorkspaceTitle, registered, runWorkspaces, placed, panes, session, groupLabel, narrow,
    activity, erasingRunning, keptWorktrees, station, localStation, currentDirectory, sessionWorkspace, dataScope,
    settingsScope, workstationSettings, sessionTitle, debugVersions, dataConnectionAction, addWorkspaceAction, dataBlocked,
    teamUnreadLabel, runningJobsLabel, filesVisible, filesWorkspace, filesPlace, filesKey, openInFiles, quoteTarget,
    referenceTarget, openWorkItem, sessionRefs, openTask, canCreate, pickable, quoteTeamMessage, updateSessionComposer, open,
    openHostDialog, signIn, addedWorkspace, openSettings, closeMobileNav, setPanel, setTheme, togglePanel, closePanel,
    previewOrigin, webTabs, openWebTab, resizeSidebar, openSession, configure, closeConnect, refresh, readList, eraseSession,
    recordFork, forkFrom, continueSession, newSession, switchHarness } = state;
  // 反馈: every entry below (session, work item, 设置, an error's or a failed step's card) opens one dialog, through the host.
  return <FeedbackProvider enabled={Boolean(connection)}
    // The Mac app's own version, else the host's page, which is the Bundle's.
    clientVersion={debugVersions.client ?? (workstationSettings.bundleVersion && `${workstationSettings.bundleVersion} (page${phone ? ', phone' : ''})`)}>
  <div className="app-shell" data-compact={compact || undefined} data-phone={phone || undefined}
    data-foot={onConversationPage || panelOpen ? 'surface' : undefined}
    data-rail-folded={railFolded || undefined} data-state-pending={!stateSettled || undefined} style={shellStyle}>
    <SessionNavigation state={state} />
    {!railFolded && <SidebarResize side="left" width={leftWidth} min={176} max={340} onResize={width => resizeSidebar('left', width)} />}
    <header className="shell-topbar">
      <button ref={mobileNavButton} className="shell-button shell-icon-button shell-mobile-nav" aria-label="会话导航" aria-expanded={mobileNav}
        aria-controls="session-navigation" onClick={() => { navFromBack.current = false; setMobileNav(!mobileNav); }}><Icon name="menu" /></button>
      {/* The hosts only; signing out is on 设置 › 主机 › 此主机. A phone app lists its own saved hosts here (appHosts). */}
      {(!phoneShell() || appHosts) && <WorkstationMenu ref={stationMenu} hosts={hosts} phone={appHosts}
        own={{ name: station, origin, local: localStation }} disabled={restoring} icon={Icon} onAdd={openHostDialog}
        onNative={nativeAvailable ? () => { setSettings(undefined); setMobileNav(false); setDialog('native-remote'); } : undefined}
        onKeyRejected={row => openSettings('workstation', { host: row.id, focus: 'key' })}
        onManage={row => openSettings('workstation', { host: row.id })} />}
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
          {/* A reply's /preview/<port>/ link opens a 网页 tab on a desktop whose host names a preview origin; a phone keeps
              a page of its own. */}
          <PreviewOriginContext.Provider value={phone ? undefined : previewOrigin}>
          <OpenWebTabContext.Provider value={webTabs ? openWebTab : undefined}><WorkRefs.Provider value={sessionRefs}>
          <SessionPanes layout={layout} dispatch={dispatchPanes} connected={Boolean(connection)} narrow={narrow || phone} phone={phone}
            minPaneWidth={Number(preferences.paneMinWidth)} icon={Icon} activity={activity}
            onOpen={openSession} onAdd={pane => panes.length === 1 ? newSession(pane) : open('choose', pane)}
            renderContent={(pane, row) => connection && row ? <SessionView key={`${connection.key}:${row.id}`} transport={transport}
              // A deleted workspace's session is read-only history, shown as an archived one.
              session={placed(row).deletedWorkspace ? { ...row, archived: true } : row}
              readOnly={placed(row).deletedWorkspace ? { workspace: placed(row).deletedWorkspace!, removedWorkspaceLabel,
                onContinue: canCreate ? draft => continueSession(pane.id, draft) : undefined } : undefined}
              connection={connection} sendKey={preferences.chatSendKey} showThinking={preferences.chatShowThinking} onSettled={() => void refresh(connection.key)}
              onActivity={() => void readList(connection.key)}
              onFork={entryId => forkFrom(row, pane.id, entryId)} fork={forkAttempts.get(row.id)}
              onForgetFork={() => recordFork(row.id)}
              composer={composers?.sessions.get(row.id) ?? emptyComposer}
              updateComposer={update => updateSessionComposer(connection.key, row.id, update)}
              location={{ project: placed(row).general ? undefined : groupLabel(placed(row)), workstation: station }}
              harnessChoice={placed(row).workspace || placed(row).general ? {
                current: row.harness === 'claude' ? 'claude' : 'pi', options: harnessOptions, busy: creating,
                // 「打开 Harness 设置」 under a Harness that cannot run: that one's install (S7).
                choose: harness => switchHarness(row, pane.id, harness),
                onManage: () => openSettings('models', { harness: harnessOptions.find(option => option.blocked)?.id, section: 'install' }),
              } : undefined}
              onManageConnections={() => openSettings('models', { harness: row.harness === 'claude' ? 'claude' : 'pi', section: 'auth' })}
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
          </WorkRefs.Provider></OpenWebTabContext.Provider>
          </PreviewOriginContext.Provider>
        </div>
        {memoryOpen && <MemoryView key={connection?.key} icon={Icon} blocked={dataBlocked}
          connectionAction={dataConnectionAction} onAddWorkspace={addWorkspaceAction} target={referenceTarget?.title} scope={dataScope}
          workspaceRevision={workspaceRevision}
          sessionWorkspace={referenceTarget ? placed(referenceTarget).workspace ?? undefined : undefined}
          referencedIds={referenceTarget ? (composers?.sessions.get(referenceTarget.id) ?? emptyComposer).references.map(item => item.id) : undefined}
          truncatedIds={referenceTarget ? (composers?.sessions.get(referenceTarget.id) ?? emptyComposer).references.flatMap(item => item.truncated ? [item.id] : []) : undefined}
          onToggleReference={memory => {
            if (dataBlocked || !connection || !referenceTarget) return;
            updateSessionComposer(connection.key, referenceTarget.id, current => toggleReference(current, memory));
          }} />}
        {workItemsOpen && <div className="shell-center-page">
          <WorkItemsView key={connection?.key} blocked={dataBlocked} scope={dataScope}
            workspaceRevision={workspaceRevision}
            connectionAction={dataConnectionAction} onAddWorkspace={addWorkspaceAction} focusRequest={workItemFocus}
            onFocusDone={() => setWorkItemFocus(undefined)} onFileInSession={canCreate ? (cwd, draft) => newSession(layout.selected, cwd, draft) : undefined}
            onOpenRunning={wi => {
            setRunningJobFocus({ wi });
            setCenterPage('conversation');
            setPanel('jobs', 'conversation');
          }} />
        </div>}
        {workflowsOpen && <div className="shell-center-page">
          {lanes && !dataBlocked ? <WorkflowPage key={connection?.key} lanes={lanes} initialWorkspace={sessionWorkspace}
            revision={workspaceRevision} configure={dataConnectionAction} addWorkspace={addWorkspaceAction} /> :
          <WorkflowsView key={connection?.key} blocked={dataBlocked} connectionAction={dataConnectionAction} onAddWorkspace={addWorkspaceAction}
            workspaces={workspaceIndex ? registered.filter(item => !item.disabled) : undefined} initialWorkspace={sessionWorkspace}
            // The draft's workflow-author session in the shell's own session component (owner 12-03: the editor's AI
            // conversation reuses the regular session code); the host keeps it out of the session list (WFS §5), so
            // AuthorChat opens it through the bridge first. Its composer is kept here per session like a conversation
            // tab's, so unsent text outlives leaving the editor.
            renderChat={connection ? ({ draftId, workspace, lane, onChange, opening }) => <AuthorChat key={`${connection.key}:${draftId}`}
              transport={transport} connection={connection} draftId={draftId}
              // The suggestions an analysis chose wait in the composer once per draft: the owner reads them and sends.
              onOpened={opening ? session => {
                if (openingShown.has(draftId)) return;
                openingShown.add(draftId);
                updateSessionComposer(connection.key, session.id, current => current.draft ? current : { ...current, draft: opening });
              } : undefined}>{session => <SessionPanel
              transport={transport} connection={connection} sessionId={session.id} label="工作流编辑对话" showLocation={false}
              session={{ ...session, title: `编辑工作流 ${lane}`, workspace }}
              composer={composers?.sessions.get(session.id) ?? emptyComposer}
              updateComposer={update => updateSessionComposer(connection.key, session.id, update)}
              sendKey={preferences.chatSendKey} showThinking={preferences.chatShowThinking} onManageConnections={() => openSettings('models', { section: 'auth' })}
              onToolEnd={tool => { if (tool.toolName.startsWith('wf_')) onChange(); }} onSettled={onChange} />}</AuthorChat> : undefined} />}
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
        <RunPane key={connection ? `jobs:${connection.key}` : 'jobs:disconnected'} transport={transport}
          connectionKey={connection?.key} open={panelOpen && panel === 'jobs'} focusRequest={runningJobFocus}
          onFocusDone={() => setRunningJobFocus(undefined)} onClose={closePanel} butlers={butlers}
          execution={execution && connection ? { runs: execution.runs, butlers: {
            ...execution.butlers, onCount: state.setPendingCount,
            conversation: scope => <ButlerConversation scope={scope} read={execution.readButler} render={row =>
              <SessionPanel key={row.id} transport={transport} connection={connection} sessionId={row.id} session={row}
                label={`${scope.project} 的管家会话`} showLocation={false}
                composer={composers?.sessions.get(row.id) ?? emptyComposer}
                updateComposer={update => updateSessionComposer(connection.key, row.id, update)}
                sendKey={preferences.chatSendKey} showThinking={preferences.chatShowThinking}
                onManageConnections={() => openSettings('models', { section: 'auth' })} />} />,
          } } : undefined}
          workspaceRevision={workspaceRevision}
          modelScope={settingsScope} onOpenAIHubSettings={() => openSettings('cells')}
          onOpenWorkItem={openWorkItem} onOpenTask={openTask} closeIcon={<Icon name="close" />} workspaces={runWorkspaces}
          // The butler's session in the shell's own session component, as the workflow editor's.
          renderButler={(butler, row) => connection && <SessionPanel transport={transport} connection={connection} sessionId={butler.id}
            label={`${row.project} 的管家会话`} showLocation={false} session={butler}
            composer={composers?.sessions.get(butler.id) ?? emptyComposer}
            updateComposer={update => updateSessionComposer(connection.key, butler.id, update)}
            sendKey={preferences.chatSendKey} showThinking={preferences.chatShowThinking}
            onManageConnections={() => openSettings('models', { section: 'auth' })} />} />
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
          open={panelOpen && panel === 'messages'} blocked={dataBlocked} icon={Icon} scope={dataScope} workspaceRevision={workspaceRevision}
          onClose={closePanel} onUnread={reportTeamUnread}
          contactsWidth={clientState.contactsWidth} onContactsWidth={width => clientStore.update({ contactsWidth: width })}
          quoteTarget={quoteTarget?.title} insertion={composers?.teamInsertion} onQuote={quoteTeamMessage} onOpenWorkItem={openWorkItem} />
        {/* 调试 (debug/DebugPanel.tsx) reads only while it shows: another panel or a closed one unmounts it, its reads dropped. */}
        {panelOpen && panel === 'debug' && <DebugPanel variant="side" active titleOf={sessionTitle} versions={debugVersions} onClose={closePanel}
          resources />}
        {/* Keyed by the connection only: another panel, a collapsed panel or another session leaves its terminal running. */}
        <WorkspaceShell key={connection ? `shell:${connection.key}` : 'shell:disconnected'} hidden={!(panelOpen && panel === 'shell')}
          session={connection && session ? { id: session.id, cwd: session.cwd } : undefined}
          transport={transport} connection={connection?.key} station={station} onClose={closePanel} preferences={terminalPreferences(clientState)}
          theme={shownTheme} request={terminalRequest} />
      </div>
    </div></OpenInFilesContext.Provider>
    {mobileNav && <button className="shell-nav-scrim" aria-label="关闭会话导航" onClick={closeMobileNav} />}
    <SettingsPageView state={state} debugPanel={active => <DebugPanel variant="page" active={active} titleOf={sessionTitle} versions={debugVersions} />} />
    {dialog === 'connect' && <Dialog title="主机设置" onClose={closeConnect}
      onSubmit={() => void configure()} footer={<Button kind="primary" type="submit" disabled={busy}>{busy ? '连接中…' : '连接'}</Button>}>
      <Field label="主机地址"><input name="address" readOnly value={origin} /></Field>
      <Field label="主机密码"><input name="password" type="password" autoComplete="current-password" required data-autofocus=""
        value={password} onChange={event => setPassword(event.target.value)} /></Field>
      {modalError && <p className="desktop-form-error" role="alert">{modalError}</p>}
    </Dialog>}
    {dialog === 'workstation' && hosts && <WorkstationDialog hosts={hosts}
      onClose={() => setDialog(undefined)} />}
    {dialog === 'native-remote' && nativeRemote && <NativeRemoteDialog bridge={nativeRemote} ssh={nativeSsh} onClose={() => setDialog(undefined)} />}
    {typeof nativeRemote?.update === 'function' && nativeAvailable && <NativeHostUpdate bridge={nativeRemote} />}
    {dialog === 'choose' && connection && <Dialog title="在当前窗格打开会话" onClose={() => setDialog(undefined)}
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
    {dialog === 'preview' && connection && <PreviewDialog key={connection.key} sessionTitle={sessionTitle} onClose={() => setDialog(undefined)} />}
    {dialog === 'workspace-add' && connection && (() => {
      const onClose = () => {
        setDialog(undefined);
        // Added from 设置: 工作空间 shows the new workspace once this dialog closes.
        const added = addedFromSettings.current;
        addedFromSettings.current = undefined;
        if (added && settings) setSettings({ page: 'workspaces', workspace: added });
      };
      const onAdded = (workspace: Workspace, closed: boolean) => {
        if (currentConnectionKey.current !== connection.key) return;
        void addedWorkspace(workspace.path, closed);
        if (!closed && settings) addedFromSettings.current = workspace.path;
      };
      return <WorkspaceDialog key={connection.key} transport={transport} connectionKey={connection.key} initialPath={addPath} onClose={onClose}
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
    <HostMemoryNotice />
  </div></FeedbackProvider>;
}
