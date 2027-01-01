import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { matchWorkspace } from '@polyforge/contract';
import type { Workspace, WorkspaceIndex } from '@polyforge/contract';
import { effectiveClaude, effectiveHarness, errorText, namedBy, randomUuid } from '@polyforge/contract';
import type { Harness, HarnessPicks, Session, TaskRow } from '@polyforge/contract';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { TERM } from '@polyforge/ui/kit/state';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { setAppThemeSource } from './apply-window-chrome.ts';
import type { BrowserTransport } from './browser-transport.ts';
import { clientApp, nativeSetupSsh, remoteInstallBridge, useClientWorkstations } from './client-workstations.ts';
import type { NativeSetupSsh } from '../shared/native-remote-bridge.ts';
import type { AppHost } from '../shared/client-app-bridge.ts';
import { phoneHosts } from './app-hosts.ts';
import { groupRunCards, useButlers, useCards, type RunPaneFocus } from '@polyforge/ui/execution';
import { useTicketFinder, type WorkItemFocus } from '@polyforge/ui/workitem/find';
import { emptyComposer, movedDraft, unsentContent } from '@polyforge/ui/session/pane';
import type { ComposerState, GoTo } from '@polyforge/ui/session/pane';
import { fileEdits } from '@polyforge/ui/files/model';
import { useSessionList } from '@polyforge/ui/session/list';
import { useWorkspaceRead } from '@polyforge/ui/workspace';
import type { ScopeWorkspaces } from '@polyforge/ui/kit/components';
import { harnessChoice, useWorkstationSettings } from '@polyforge/ui/settings/read';
import { reloadPlace, useReloadPlace } from './reload-place.ts';
import type { CenterPage } from './reload-place.ts';
import { useWorkstationSessionDefaults } from '@polyforge/ui/settings/read';
import { useUsersAccess } from '@polyforge/ui/hub';
import { useWorkstationConnections } from '@polyforge/ui/settings/read';
import type { SettingsPage, SettingsPlace, SettingsTarget } from '@polyforge/ui/settings';
import { rightSidebarMax, rightSidebarMin, shownRightSidebarWidth } from './sidebar-width.ts';
import { terminalHeight as shownTerminalHeight, terminalMax, terminalMin, terminalShareOf } from './terminal-height.ts';
import { useHostConnection } from './useHostConnection.ts';
import { openInFilesFailure, probeSessionPath, resolveOpenInFiles, targetLine } from '@polyforge/ui/kit/browser';
import type { FileReveal, FilesWorkspace, OpenInFiles, OpenWorkItem } from '@polyforge/ui/kit/browser';
import type { SidebarSide } from '@polyforge/ui/kit/components';
import { addMention, countLiveAgentSessions, draftWith, latestStretchOf, initialPaneLayout, isSessionTab, isWebTab, listPanes, reducePanes, restorePaneLayout, savePaneLayout, waitingDashboardSessions, webTab } from '@polyforge/ui/session/model';
import type { PaneAction } from '@polyforge/ui/session/model';
import { applyDocumentPreferences, terminalPreferences } from '@polyforge/ui/kit/state';
import { cellLabel, useHighDpi } from '@polyforge/ui/kit/browser';
import { useClientState } from '@polyforge/ui/kit/state';
import { usePullRefresh } from '@polyforge/ui/kit/browser';
import type { ClientState, SidePanelChoice } from '@polyforge/ui/kit/state';
import { call, hostBackground, onHostBackground } from '@polyforge/ui/kit/browser';
import { onDutyRow, useAgents, type AgentsClient, type AgentStart } from '@polyforge/ui/session/agents';
import { backgroundSessions, sessionActivity, sessionsInView, withStarted } from '@polyforge/ui/session/model';
import { agentsKey, directoryLabel, groupKey, groupLabel, groupSessions, heirOf, placeLabel, removedWorkspaceLabel, starterOf, stepStarter, workspaceKey } from '@polyforge/ui/session/model';
import { invalidateSessionOptions, useHarnessSetup } from '@polyforge/ui/models';
import { onPhone, phoneShell, useBackLayer, usePhone } from '@polyforge/ui/kit/browser';
import { toast, useConfirmAction, useDocumentTheme } from '@polyforge/ui/kit/components';
import { sendQueue } from '@polyforge/ui/session/model';

export type HandedLetter = Pick<ComposerState, 'mentions'>;
type ShellDialog = 'connect' | 'choose' | 'workstation' | 'workspace-add' | 'preview';
const panelKeys = { conversation: 'conversationPanel', memory: 'memoryPanel', 'work-items': 'workItemsPanel', workflows: 'workflowsPanel',
  agents: 'agentsPanel', skills: 'skillsPanel', automations: 'automationsPanel', aihub: 'dashboardPanel' } as const satisfies
  Record<CenterPage, keyof ClientState>;

type Drawer = SidePanelChoice;
type SidePanel = Exclude<Drawer, 'closed'>;
const panelLabels = { jobs: '在跑的工作流', queue: '票队列', messages: '团队消息', files: '文件', debug: '调试' } as const;
const panelIcons = { jobs: 'flow', queue: 'document', messages: 'message', files: 'folder', debug: 'bug' } as const;
const deskTools: readonly SidePanel[] = ['jobs', 'queue', 'messages', 'files', 'debug'];
const phoneTools: readonly SidePanel[] = ['jobs', 'queue', 'messages', 'files'];

function stationLabel(origin: string) {
  if (origin === LOCAL_ORIGIN) return TERM.local;
  try { return new URL(origin).host; } catch { return origin; }
}

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

const railFoldKey = 'polyforge.rail-collapsed';
const railFoldedWidth = 52;

function storedRailFold(): boolean {
  try { return globalThis.localStorage?.getItem(railFoldKey) === '1'; } catch { return false; }
}

function storeRailFold(folded: boolean): void {
  try {
    if (folded) globalThis.localStorage?.setItem(railFoldKey, '1');
    else globalThis.localStorage?.removeItem(railFoldKey);
  } catch {}
}

function workspaceTags(workspace: Workspace | undefined, index: WorkspaceIndex | undefined) {
  if (!workspace || index?.unavailable) return '项目暂不可读';
  const tags = workspace.bindings.flatMap(binding => binding.projects.map(project => `${cellLabel(index?.cells, binding.profile)}·${project}`));
  return tags.length ? tags.join(' ') : '未配置项目';
}

export { deskTools, phoneTools, panelLabels, panelIcons, workspaceTags };

const directoryPath = ({ cwd }: Session) => cwd.replace(/\/+$/, '');

export function useDesktop({ transport }: { transport: BrowserTransport }) {
  const { origin } = transport;
  const hosts = useClientWorkstations();
  const [appHosts] = useState(() => phoneShell() ? phoneHosts() : undefined);
  const [appHostList, setAppHostList] = useState<AppHost[]>();
  const readAppHosts = useCallback(() => void appHosts?.list().then(setAppHostList, () => undefined), [appHosts]);
  const [layout, dispatchPanes] = useReducer(reducePanes, initialPaneLayout);
  const [composers, setComposers] = useState<{
    key: string; sessions: Map<string, ComposerState>;
  }>();
  const [teamUnread, setTeamUnread] = useState(0);
  const hostWork = useSyncExternalStore(onHostBackground, hostBackground);
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<ShellDialog>();
  const nativeRemote = clientApp()?.nativeRemote;
  const [nativeSsh] = useState<NativeSetupSsh | undefined>(() => {
    const remote = remoteInstallBridge();
    return remote && nativeSetupSsh(remote);
  });
  const [nativeAvailable, setNativeAvailable] = useState(false);
  useEffect(() => {
    let active = true;
    void nativeRemote?.available().then(available => { if (active) setNativeAvailable(available); }, () => {});
    return () => { active = false; };
  }, [nativeRemote]);
  const [clientState, clientStore] = useClientState();
  const { connected, restoring, stateSettled, password, setPassword, busy, modalError, setModalError, currentConnectionKey,
    patchConnection, expireConnection, signIn, configure, closeConnect, signOut } = useHostConnection({
    transport, hosts, clientStore,
    onClearing: () => sessions.reset(),
    onCleared() {
      setPreviewOrigin(undefined);
      dispatchPanes({ type: 'reset' });
      setTeamUnread(0);
      setFilter('');
      setExpandedGroup(undefined);
      setGeneralExpanded(true);
      setWorkspacesExpanded(true);
      workspaces.reset();
      restoredView.current = undefined;
      setShowArchived(false);
    },
    onConnected(result) {
      setComposers(current => ({ key: result.key, sessions: current?.sessions ?? new Map() }));
      setTeamUnread(0);
      const restored = restorePaneLayout(clientStore.snapshot().paneLayout, new Map(result.list.sessions.map(row => [row.id, latestStretchOf(result.list.sessions, row)])));
      if (restored) dispatchPanes({ type: 'restore', layout: restored });
      restoredView.current = result.key;
    },
    onFailed: message => setListError(message),
    dropDrafts: () => setComposers(undefined),
    openPasswordDialog: () => open('connect'),
    closeDialog: () => setDialog(undefined),
    closeSettings: () => setSettings(undefined),
    openHostKey: host => openSettings('workstation', { host, focus: 'key' }),
  });
  const workspaces = useWorkspaceRead(transport, connected?.key);
  const loadWorkspaces = workspaces.load;
  const adoptWorkspaces = workspaces.adopt;
  const [showArchived, setShowArchived] = useState(false);
  const [addPath, setAddPath] = useState<string>();
  const dialogPane = useRef(0);
  const [settings, setSettings] = useState<SettingsPlace | undefined>(reloadPlace?.settings);
  const [settingsShown, setSettingsShown] = useState(settings?.page);
  const phone = usePhone();
  const { theme, chatFontSize, uiFontSizeStandard, uiFontSizeHighDpi, chatContentWidth, chatSendKey, paneMinWidth, compact, chatShowThinking } = clientState;
  const highDpi = useHighDpi();
  const shownTheme = useDocumentTheme(theme);
  const preferences = {
    chatFontSize, uiFontSizeStandard, uiFontSizeHighDpi, chatContentWidth, chatSendKey, paneMinWidth, compact, chatShowThinking,
    ...terminalPreferences(clientState),
  };
  useEffect(() => { if (stateSettled) setAppThemeSource(theme); }, [stateSettled, theme]);
  const [expandedGroup, setExpandedGroup] = useState<string | null>();
  const [generalExpanded, setGeneralExpanded] = useState(true);
  const [workspacesExpanded, setWorkspacesExpanded] = useState(true);
  const [railFoldChosen, setRailFoldChosen] = useState(storedRailFold);
  const restoredView = useRef<string>(undefined);
  const [jobsRevision, setJobsRevision] = useState(0);
  const [keptFiles, setKeptFiles] = useState<string>();
  const [fileReveal, setFileReveal] = useState<FileReveal>();
  const [terminalOpen, setTerminalOpen] = useState(Boolean(reloadPlace?.terminal));
  const [terminalRequest, setTerminalRequest] = useState<{ at: { id: string; cwd: string; path?: string }; serial: number }>();
  const revealSerial = useRef(0);
  const shellRef = useRef<HTMLDivElement>(null);
  const terminalButton = useRef<HTMLButtonElement>(null);
  const toolButtons = useRef<Partial<Record<SidePanel, HTMLButtonElement>>>({});
  const focusPanel = useRef<SidePanel>(undefined);
  const [showFilter, setShowFilter] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const mobileNavButton = useRef<HTMLButtonElement>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [shellRoom, setShellRoom] = useState(() => ({ room: window.innerHeight, topbar: 42 }));
  const [workItemFocus, setWorkItemFocus] = useState<WorkItemFocus>();
  const [letterAt, setLetterAt] = useState<{ session: string; goTo: GoTo }>();
  const [runningJobFocus, setRunningJobFocus] = useState<RunPaneFocus>();
  const [phonePanel, setPhonePanel] = useState<Drawer>('closed');
  const navFromBack = useRef(false);
  const webTabOpeners = useRef(new Map<string, string>());
  const drawers: Partial<Record<CenterPage, Drawer>> = {
    conversation: clientState.conversationPanel, memory: clientState.memoryPanel, 'work-items': clientState.workItemsPanel,
    workflows: clientState.workflowsPanel, agents: clientState.agentsPanel, skills: clientState.skillsPanel,
    automations: clientState.automationsPanel, aihub: clientState.dashboardPanel,
  };
  const [centerPage, setCenterPage] = useState<CenterPage>(reloadPlace?.page ?? 'conversation');
  useReloadPlace({ page: centerPage, ...(settings && { settings: { page: settingsShown } }), ...(terminalOpen && { terminal: true }) });
  const conversations = useRef<HTMLDivElement>(null);
  const focusNewSession = useRef<string>(undefined);
  const stationMenu = useRef<HTMLDetailsElement>(null);
  const menuSettings = useRef<() => void>(undefined);
  useEffect(() => {
    const subscribe = clientApp()?.onSettingsRequest;
    if (typeof subscribe !== 'function') return;
    return subscribe(() => menuSettings.current?.());
  }, []);
  const filterInput = useRef<HTMLInputElement>(null);

  const panes = listPanes(layout.tree);
  const onConversationPage = centerPage === 'conversation';
  const narrow = viewport <= 700;
  const inView = sessionsInView(panes, { page: onConversationPage, narrow: narrow || phone, selected: layout.selected });
  const root = connected?.list.defaultCwd || workspaces.state?.index?.root || '/workspace';
  const sessions = useSessionList({
    transport, connection: connected, panes, inView, root, dispatchPanes, patchConnection, refresh,
    currentConnectionKey,
    onForked: (row, pane) => { openSession(row, pane); setFilter(''); },
    onTakenOver: (from, to) => { if (document.activeElement?.matches(`[data-session="${from}"] .session-composer textarea`)) focusNewSession.current = to; },
    onCreated: () => setFilter(''),
    onErased: dropComposer,
  });
  const { created, creating, listError, setListError, refreshing, forkAttempts, erasure, erasingSession, erasing, erasingRunning,
    keptWorktrees, removeWorktrees, setRemoveWorktrees, readList, renameSession, archiving, askArchive, setArchived,
    archiveSession, publishSession, pinSession, reload, eraseSession, recordFork, forkFrom, handOver, startSession, deleteUnused, patchSession } = sessions;

  const harnessSetup = useHarnessSetup(transport, connected?.key, expireConnection);
  const settingsOpen = Boolean(settings);
  const wasSettingsOpen = useRef(settingsOpen);
  useEffect(() => {
    if (wasSettingsOpen.current && !settingsOpen) {
      invalidateSessionOptions();
      harnessSetup.refresh?.();
    }
    wasSettingsOpen.current = settingsOpen;
  }, [settingsOpen]);
  const claude = connected && effectiveClaude(connected.claude, harnessSetup.rows);
  const antigravity = connected && effectiveHarness('antigravity', 'unknown', harnessSetup.rows ?? connected.harnesses);
  const codex = connected && effectiveHarness('codex', 'unknown', harnessSetup.rows ?? connected.harnesses);
  const harnesses = harnessSetup.rows;
  const connection = connected && ((claude && claude !== connected.claude) || (harnesses && harnesses !== connected.harnesses))
    ? { ...connected, ...(claude ? { claude } : {}), ...(harnesses ? { harnesses } : {}) } : connected;
  const { startHarness, options: harnessOptions } = harnessChoice(harnessSetup, { claude: connection?.claude, antigravity, codex });

  const reportTeamUnread = useCallback((count: number) => {
    if (currentConnectionKey.current === connection?.key) setTeamUnread(count);
  }, [connection?.key]);

  // The app only hides the page meanwhile: its return is no visibilitychange, focus or pageshow, but a viewport resize.
  useEffect(() => {
    if (!appHosts) return;
    readAppHosts();
    window.visualViewport?.addEventListener('resize', readAppHosts);
    return () => window.visualViewport?.removeEventListener('resize', readAppHosts);
  }, [appHosts, readAppHosts]);

  useEffect(() => {
    const update = () => setViewport(window.innerWidth);
    window.addEventListener('resize', update);
    update();
    return () => window.removeEventListener('resize', update);
  }, []);

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell || !terminalOpen) return;
    const measure = () => {
      const room = shell.clientHeight;
      const topbar = shell.querySelector<HTMLElement>('.shell-topbar')?.offsetHeight || 42;
      setShellRoom(current => current.room === room && current.topbar === topbar ? current : { room, topbar });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [terminalOpen]);

  useLayoutEffect(() => {
    applyDocumentPreferences(preferences, highDpi);
  }, [chatFontSize, uiFontSizeStandard, uiFontSizeHighDpi, highDpi, chatContentWidth]);

  useEffect(() => {
    if (connection && restoredView.current === connection.key && layout !== initialPaneLayout) {
      clientStore.update({ paneLayout: savePaneLayout(layout) });
    }
  }, [layout, connection?.key]);

  useEffect(() => {
    if (viewport > 760) setMobileNav(false);
  }, [viewport]);

  useEffect(() => {
    if (showFilter) filterInput.current?.focus();
  }, [showFilter]);

  const memoryOpen = centerPage === 'memory';
  const workItemsOpen = centerPage === 'work-items';
  const workflowsOpen = centerPage === 'workflows';
  const agentsOpen = centerPage === 'agents';
  const skillsOpen = centerPage === 'skills';
  const automationsOpen = centerPage === 'automations';
  const aihubOpen = centerPage === 'aihub';
  const conversationPanel = drawers.conversation ?? (viewport > 1000 ? 'jobs' : 'closed');
  const savedPanel: Drawer = onConversationPage ? conversationPanel
    : memoryOpen ? drawers.memory ?? (viewport > 1000 && conversationPanel !== 'jobs' ? conversationPanel : 'closed')
      : drawers[centerPage] ?? 'closed';
  const panel = phoneShell() ? phonePanel : phone && savedPanel === 'debug' ? 'closed' : savedPanel;
  const panelOpen = panel !== 'closed';
  const butlers = useButlers(Boolean(connection));
  const { leftSidebarWidth, rightSidebarWidth } = clientState;
  const leftWidth = leftSidebarWidth === undefined ? clamp(184, viewport * .16, 224) : clamp(176, leftSidebarWidth, 340);
  const railFolded = railFoldChosen && !phone && viewport > 760;
  const railWidth = railFolded ? railFoldedWidth : leftWidth;
  const rightMax = rightSidebarMax(viewport, railWidth);
  const rightWidth = shownRightSidebarWidth(viewport, railWidth, rightSidebarWidth);
  const terminalShare = phone ? clientState.phoneTerminalShare : clientState.terminalShare;
  const terminalMinHeight = terminalMin(phone);
  const terminalMaxHeight = terminalMax(shellRoom.room, shellRoom.topbar);
  const terminalHeight = shownTerminalHeight(shellRoom.room, shellRoom.topbar, terminalShare, phone);
  const shellStyle = { '--shell-rail-width': `${railWidth}px`, '--shell-panel-width': `${rightWidth}px` } as CSSProperties;
  const foldRail = (folded: boolean) => {
    setRailFoldChosen(folded);
    storeRailFold(folded);
  };
  const railTitle = (name: string) => railFolded ? name : undefined;
  const workspaceState = workspaces.state;
  const workspaceIndex = workspaceState?.index;
  const scopeWorkspaces: ScopeWorkspaces = { index: workspaceIndex, error: workspaceState?.error, revision: workspaces.revision,
    reload: async () => connection && loadWorkspaces(connection.key) };
  useEffect(() => { if (memoryOpen || workItemsOpen || workflowsOpen) void scopeWorkspaces.reload(); }, [centerPage]);
  const removedWorkspaceTitle = `${removedWorkspaceLabel}的工作空间`;
  const registered = workspaceIndex?.workspaces ?? [];
  const cardProjects = useMemo(() => {
    const seen = new Map<string, { profile: string; project: string }>();
    for (const workspace of registered) for (const binding of workspace.bindings) for (const project of binding.projects) {
      const key = `${binding.profile}\n${project}`;
      if (!seen.has(key)) seen.set(key, { profile: binding.profile, project });
    }
    return [...seen.values()];
  }, [registered]);
  const runPanel = panel === 'jobs' || panel === 'queue' ? panel : undefined;
  const cards = useCards(transport, connection?.key, panelOpen && runPanel !== undefined, cardProjects, jobsRevision);
  const confirming = useMemo(() => (connection?.list.sessions ?? []).flatMap(({ id, fromStep }) => fromStep?.wi && connection!.list.awaiting.includes(id) ? [fromStep] : []), [connection?.list]);
  const grouped = useMemo(() => groupRunCards(cards.rows, butlers.view?.rows, confirming), [cards.rows, butlers.view, confirming]);
  const runningJobs = grouped.running.length;
  const attention = { jobs: connection ? grouped.waiting.length : 0, queue: connection ? grouped.queueAsks : 0 };

  const listed = connection?.list.sessions ?? [];
  const sessionsById = new Map(listed.map(row => [row.id, row]));
  const openListed = useRef<(id: string) => void>(() => undefined);
  openListed.current = id => {
    const row = sessionsById.get(id);
    if (row) return openSession(row);
    const card = cards.rows?.find(({ session }) => session === id);
    if (card) { setRunningJobFocus({ wi: card.wi! }); setPanel('jobs'); }
  };
  useEffect(() => sendQueue().onReveal(id => openListed.current(id)), []);
  const placed = (row: Session): Session => {
    const known = sessionsById.get(row.id);
    return known ? { ...row, workspace: known.workspace, general: known.general, deletedWorkspace: known.deletedWorkspace }
      : { ...row, workspace: matchWorkspace(registered, row.cwd) ?? null, general: row.cwd === root };
  };
  const all = [...created.filter(row => !sessionsById.has(row.id)).map(placed), ...listed];
  const known = (id: string) => all.some(row => row.id === id);
  const saidNothing = ({ id, blank }: Session) => blank || (blank === false && !known(id));
  const pendingOf = (id: string) => composers?.sessions.get(id)?.pending;
  const sendingIn = (id: string) => ['sending', 'sent'].includes(pendingOf(id)?.phase ?? '');
  const filesOnlyIn = (row: Session) => {
    const directory = directoryPath(row);
    if (matchWorkspace(registered, directory) || all.some(other => other.id !== row.id && directoryPath(other) === directory)) return [];
    return fileEdits.dirtyFiles().filter(file => matchWorkspace([...filePlaces, { path: directory }], file) === directory);
  };
  const unsentIn = (row: Session) => unsentContent(composers?.sessions.get(row.id) ?? emptyComposer) ||
    sendQueue().list(row.id).some(item => item.state !== 'sending' && item.state !== 'delivered') || filesOnlyIn(row).length > 0;
  useLayoutEffect(() => {
    if (!connection) return;
    for (const { id, blank, title } of all) {
      const pending = pendingOf(id), held = sendQueue().list(id).find(item => item.state === 'held');
      const open = panes.some(pane => pane.tabs.some(tab => tab.id === id));
      const said = open && !sendingIn(id) ? undefined : pending ?? held;
      const back = pending?.phase === 'failed' ? pending : held;
      if (blank && said) patchSession(connection.key, id, { blank: false, title: namedBy(said.text) });
      else if (blank === false && !said && back && namedBy(back.text) === title) patchSession(connection.key, id, { blank: true });
    }
  });
  useEffect(() => {
    if (!connection) return;
    for (const pane of panes) for (const tab of pane.tabs) {
      if (!isSessionTab(tab) || !saidNothing(tab) || known(tab.id) || sendingIn(tab.id) || unsentIn(tab)) continue;
      dispatchPanes({ type: 'close-tab', pane: pane.id, id: tab.id });
    }
  }, [connection?.list]);
  const closing = useConfirmAction<{ row: Session; pane: number }>();
  function dispatchFromPanes(action: PaneAction) {
    const row = action.type === 'close-tab' ? panes.flatMap(pane => pane.tabs).find(tab => tab.id === action.id) : undefined;
    if (action.type !== 'close-tab' || !isSessionTab(row) || !saidNothing(row) || sendingIn(row.id) || running.has(row.id) || awaiting.has(row.id)) {
      dispatchPanes(action);
    } else if (unsentIn(row)) closing.ask({ row, pane: action.pane });
    else void closeBlank({ row, pane: action.pane });
  }
  // The tab goes first: one whose session left the list reads as deleted elsewhere.
  function closeBlank({ row, pane }: { row: Session; pane: number }) {
    const { id } = row;
    dispatchPanes({ type: 'close-tab', pane, id });
    dropComposer(id);
    for (const item of sendQueue().list(id)) sendQueue().remove(id, item.requestId);
    for (const path of filesOnlyIn(row)) fileEdits.discard(path);
    if (connection && known(id)) void deleteUnused(connection.key, row);
  }
  const selected = panes.find(pane => pane.id === layout.selected);
  const shownTab = selected?.tabs.find(row => row.id === selected.active);
  const session = isSessionTab(shownTab) ? shownTab : undefined;
  const running = new Set(connection?.list.running);
  const awaiting = new Set(connection?.list.awaiting);
  const background = backgroundSessions(connection?.list, hostWork);
  const inUse = new Set([...panes.flatMap(pane => pane.tabs.map(tab => tab.id)), ...running, ...awaiting, ...background]);
  const sessionFilter = { rules: clientState.sessionHideRules, showFiltered: clientState.showFilteredSessions, days: clientState.sessionRecentDays };
  const term = filter.trim().toLowerCase();
  const settingsScope = connection?.key;
  const agentsClient = useMemo<AgentsClient | undefined>(() => settingsScope ? {
    agents: () => call(transport, 'agents', { key: settingsScope }),
    async changeAgent(input) {
      const reply = await call(transport, 'changeAgent', { key: settingsScope, input });
      if (['change', 'use', 'draft-save'].includes(input.action)) void readList(settingsScope);
      return reply;
    },
  } : undefined, [transport, settingsScope]);
  const { agents, reload: rereadAgents } = useAgents(agentsClient);
  const liaison = onDutyRow(all, 'liaison');
  useEffect(rereadAgents, [liaison?.id, liaison?.outdated]);
  const activity = sessionActivity(all, connection?.list, inView, background), railActivity = withStarted(activity, all);
  const { pickable, archivedGroups, archivedCount, workspaceGroups, directoryRows, deletedRows, generalRows, agentRows, dutyRows, agentGroups, groupKeys, shownCount,
    filteredCount, agedCount } = groupSessions({ sessions: all, workspaces: registered, filter: sessionFilter, inUse, term, agents, activity });
  const listedPlace = (row: Session) => placed((row.agent && !row.fromStep ? row : starterOf(all, row)) ?? row);
  const sessionPlace = session && listedPlace(session);
  const railPlace = (row: Session) => { const starter = starterOf(all, row); return stepStarter(row) ?? (starter ? `由「${starter.title}」派出` : row.agent && placeLabel(row, registered)); };
  const archiveOpen = showArchived && archivedCount > 0;
  useEffect(() => { if (!archivedCount) setShowArchived(false); }, [archivedCount]);
  const sessionGroup = sessionPlace && groupKey(sessionPlace), followed = useRef<string>(undefined);
  if (sessionGroup !== agentsKey) followed.current = sessionGroup;
  const openGroup = expandedGroup === null || (expandedGroup && groupKeys.includes(expandedGroup)) ? expandedGroup
    : groupKeys.find(key => key === followed.current) || groupKeys[workspaceGroups.findIndex(group => group.rows.length)] || groupKeys[0];
  const agentsExpanded = Boolean(term) || !(clientState.agentsFolded ?? agentGroups.length === 0);
  const generalOpen = generalExpanded || Boolean(term);
  const workspacesOpen = workspacesExpanded || Boolean(term);
  const abilitiesOpen = !clientState.abilitiesFolded;
  const deletedOpen = !clientState.deletedWorkspacesFolded || Boolean(term);
  const station = hosts?.current?.name ?? appHostList?.find(row => row.current)?.name ?? stationLabel(origin);
  const localStation = hosts?.current ? hosts.current.local : origin === LOCAL_ORIGIN;
  const currentDirectory = session?.cwd ? directoryLabel(session.cwd) : undefined;
  const sessionWorkspace = sessionPlace?.workspace ?? undefined;
  const dataScope = useMemo(() => ({ workspace: sessionWorkspace }), [sessionWorkspace]);
  const workstationSettings = useWorkstationSettings(settingsScope, Boolean(connection));
  const sessionTitle = (id: string) => all.find(row => row.id === id)?.title;
  const debugVersions = { host: workstationSettings.bundleVersion, client: clientApp()?.version };
  const sessionDefaults = useWorkstationSessionDefaults(settingsScope, Boolean(settings) || agentsOpen);
  const managedConnections = useWorkstationConnections(settingsScope, Boolean(settings));
  const usersAccess = useUsersAccess(settingsScope, Boolean(connection) && Boolean(settings));
  const connections = managedConnections.rows;
  const signInLabel = hosts ? WORKSTATION_COPY.expiredAction : '登录主机';
  const dataConnectionAction = !restoring ? connection
    ? { label: '设置 Polyforge', run: () => openSettings('cells') }
    : { label: signInLabel, run: signIn } : undefined;
  const addWorkspaceAction = connection ? () => openWorkspaceAdd() : undefined;
  const connectPolyforgeHint = restoring ? '正在检查主机登录状态…' : '请先登录主机。';
  const dataBlocked = !connection ? connectPolyforgeHint : undefined;
  const teamUnreadLabel = !dataBlocked && teamUnread ? `${teamUnread} 条未读` : undefined;
  const jobLabels = {
    jobs: [runningJobs > 0 ? `${runningJobs} 个在跑` : '', attention.jobs > 0 ? `${attention.jobs} 件卡住了，等你` : ''].filter(Boolean).join('，') || undefined,
    queue: attention.queue > 0 ? `${attention.queue} 张等你核对、等你确认或没跑起来` : undefined,
  };
  const filesVisible = panelOpen && panel === 'files';
  const filePlaces: FilesWorkspace[] = !workspaceIndex ? [] : [...registered,
    ...[...all.filter(row => row.id === session?.id), ...all].filter(row => row.cwd && !matchWorkspace(registered, row.cwd))
      .map(row => {
        const path = directoryPath(row);
        return { id: row.id, name: session && directoryPath(session) === path ? '会话目录' : path, path };
      })];
  const filesHome = session && matchWorkspace(filePlaces, session.cwd);
  const fileRoots = [...filePlaces.filter(place => place.path === filesHome).slice(0, 1),
    ...registered.filter(place => !place.disabled && place.path !== filesHome)];
  const filesKey = JSON.stringify([connection?.key, session?.id]);
  const openInFilesPlace = useRef<{ connected: boolean; selected: number; panes: typeof panes; showFiles: () => void; readWorkspaces: () => void }>(undefined);
  openInFilesPlace.current = {
    connected: Boolean(connection), selected: layout.selected, panes, showFiles: () => { setMobileNav(false); setPanel('files'); },
    readWorkspaces: scopeWorkspaces.reload,
  };
  const openInFiles = useCallback<OpenInFiles>(async request => {
    const find = () => {
      const place = openInFilesPlace.current;
      if (!place?.connected) return undefined;
      for (const pane of place.panes) {
        const row = pane.tabs.find(item => item.id === pane.active);
        if (isSessionTab(row) && row.id === request.sessionId) return { pane: pane.id, row };
      }
    };
    const found = find();
    const result = await resolveOpenInFiles(request, found && { id: found.row.id, cwd: found.row.cwd }, probeSessionPath);
    if (!result.ok) return result;
    const place = openInFilesPlace.current;
    const now = find();
    if (!place || !now) return openInFilesFailure('no-session', request.path);
    if (now.pane !== place.selected) dispatchPanes({ type: 'select', pane: now.pane });
    place.showFiles();
    if (request.workspace) place.readWorkspaces();
    const root = request.workspace?.path ?? directoryPath(now.row);
    setFileReveal({ path: result.path ? `${root}/${result.path}` : root, kind: result.kind, line: targetLine(request.line),
      serial: ++revealSerial.current });
    return result;
  }, []);
  const readOnlySession = !session || session.archived || Boolean(sessionPlace?.deletedWorkspace);
  const referenceTarget = connection && session && !readOnlySession ? session : undefined;
  const findTicket = useTicketFinder(scopeWorkspaces);
  const showWorkItem = (focus: WorkItemFocus) => {
    setWorkItemFocus(focus);
    showWorkItems();
    if (viewport <= 1000) setPanel('closed', 'work-items');
  };
  const openWorkItem: OpenWorkItem | undefined = dataBlocked ? undefined : (wi, at) => showWorkItem({ ...at, wi });
  const sessionBindings = registered.find(item => item.path === sessionWorkspace)?.bindings;
  const openRef = useRef(openWorkItem);
  openRef.current = wi => openWorkItem?.(wi, sessionBindings?.find(({ projects }) => projects.includes(wi.split('#')[0]!)));
  const sessionRefs = useMemo(() => dataBlocked ? undefined : { open: (wi: string) => openRef.current?.(wi) }, [dataBlocked]);
  const openTask = dataBlocked ? undefined : (task: TaskRow) => showWorkItem({ task: task.id, profile: task.profile, project: task.project });
  const canCreate = Boolean(connection) && !creating && !harnessSetup.loading;

  useLayoutEffect(() => {
    const newSession = focusNewSession.current;
    focusNewSession.current = undefined;
    if (!onConversationPage || dialog || settings) return;
    if (newSession && newSession === session?.id) {
      const box = conversations.current?.querySelector<HTMLTextAreaElement>('[data-selected="true"] .session-composer textarea');
      box?.focus({ preventScroll: true });
      box?.setSelectionRange(box.value.length, box.value.length);
      if (box) box.scrollTop = box.scrollHeight;
    }
  }, [onConversationPage, session?.id, dialog, settings, layout.reveal]);

  useLayoutEffect(() => {
    const which = focusPanel.current;
    focusPanel.current = undefined;
    if (!which || panel !== which) return;
    const slot = document.getElementById('workstation-panels');
    const opener = document.activeElement;
    const reach = () => {
      const close = slot?.querySelector<HTMLElement>(':scope > aside:not([hidden]) > header button[aria-label^="关闭"]:not(.side-tab-close), '
        + ':scope > aside:not([hidden]) > .file-ide > .file-ide-main > header .side-tabs-collapse');
      close?.focus({ preventScroll: true });
      return Boolean(close);
    };
    if (reach() || !slot) return;
    const watch = new MutationObserver(() => { if (document.activeElement !== opener || reach()) watch.disconnect(); });
    watch.observe(slot, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [panel, jobsRevision]);

  useEffect(() => { if (filesVisible) setKeptFiles(filesKey); }, [filesVisible, filesKey]);

  useEffect(() => {
    // On the document, so Esc also works after a click left the focus on the page body.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !(event.target instanceof Element)) return;
      // Esc during IME composition cancels the composition, not the panel.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.target.closest('dialog, .shell-terminal-slot')) return;
      if (document.querySelector('[role="dialog"][popover]:popover-open')) return;
      if (mobileNav) closeMobileNav();
      else if (panelOpen && (viewport <= 1000 || event.target.closest('#workstation-panels, .shell-topbar'))) {
        event.preventDefault();
        closePanel();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  useBackLayer('drawer', mobileNav, () => {
    if (archiveOpen) setShowArchived(false);
    else if (navFromBack.current) return false;
    else closeMobileNav();
  });
  useBackLayer('terminal', terminalOpen && phone, closeTerminal);
  useBackLayer('panel', panelOpen && viewport <= 1000, closePanel);
  useBackLayer('page', !onConversationPage, () => setCenterPage('conversation'));
  useBackLayer('session', onConversationPage && viewport <= 760 && Boolean(session) && !mobileNav, () => {
    navFromBack.current = true;
    setMobileNav(true);
  });
  useBackLayer('session', isWebTab(shownTab) && !mobileNav, () => {
    const opener = webTabOpeners.current.get(shownTab!.id);
    if (!opener) return false;
    dispatchPanes({ type: 'close-tab', pane: selected!.id, id: shownTab!.id });
    const row = panes.flatMap(pane => pane.tabs).find(tab => tab.id === opener);
    if (row) dispatchPanes({ type: 'open', row });
  });

  function updateSessionComposer(key: string, id: string, update: (current: ComposerState) => ComposerState) {
    setComposers(current => {
      if (current?.key !== key) return current;
      const previous = current.sessions.get(id) ?? emptyComposer;
      const next = update(previous);
      if (next === previous) return current;
      const sessions = new Map(current.sessions);
      sessions.set(id, next);
      return { ...current, sessions };
    });
  }

  function moveDraft(from: string, to: string, sameConversation = false) {
    setComposers(current => {
      const sessions = current && movedDraft(current.sessions, from, to);
      return sessions ? { ...current, sessions } : current;
    });
    const pending = pendingOf(from);
    if (pending?.phase === 'failed') sendQueue().remove(from, pending.requestId);
    sendQueue().follow(from, to, sameConversation);
  }
  const handedOver = connection?.list.sessions;
  useEffect(() => {
    const follow = () => { for (const id of new Set([...composers?.sessions.keys() ?? [], ...sendQueue().all().map(({ session }) => session)])) {
      const next = heirOf(handedOver ?? [], id);
      const row = next !== id && handedOver!.find(row => row.id === id);
      if (row) moveDraft(id, next, latestStretchOf(handedOver!, row).id === next);
    } };
    follow();
    return sendQueue().subscribe(follow);
  }, [composers, handedOver]);

  function dropComposer(id: string) {
    setComposers(current => {
      if (!current?.sessions.has(id)) return current;
      const sessions = new Map(current.sessions);
      sessions.delete(id);
      return { ...current, sessions };
    });
  }

  function open(which: 'connect' | 'choose', pane = layout.selected) {
    setSettings(undefined);
    if (stationMenu.current) stationMenu.current.open = false;
    setMobileNav(false);
    setModalError('');
    if (which === 'connect') setPassword('');
    else dialogPane.current = pane;
    setDialog(which);
  }

  function openHostDialog() {
    setSettings(undefined);
    setMobileNav(false);
    setDialog('workstation');
  }

  function openWorkspaceAdd(path?: string) {
    setSettings(undefined);
    setMobileNav(false);
    setModalError('');
    setAddPath(path);
    setDialog('workspace-add');
  }

  function configureWorkspace(path: string) {
    openSettings('workspaces', { workspace: path, section: 'bindings' });
  }

  async function addedWorkspace(path: string, closed: boolean) {
    if (!connection || currentConnectionKey.current !== connection.key) return;
    if (!closed) {
      setExpandedGroup(workspaceKey(path));
      setWorkspacesExpanded(true);
    }
    await refresh(connection.key, true);
  }

  menuSettings.current = () => openSettings();
  function openSettings(page?: SettingsPage, target: SettingsTarget = {}) {
    setDialog(undefined);
    if (stationMenu.current) stationMenu.current.open = false;
    setMobileNav(false);
    setSettings({ ...target, page: page ?? (onPhone() ? undefined : clientStore.snapshot().settingsPage as SettingsPage | undefined ?? 'appearance') });
  }

  function closeMobileNav() {
    setMobileNav(false);
    mobileNavButton.current?.focus({ preventScroll: true });
  }

  function setPanel(value: Drawer, page = centerPage) {
    if (phoneShell()) {
      setPhonePanel(value);
      return;
    }
    clientStore.update({ [panelKeys[page]]: value });
  }

  function setTheme(value: ClientState['theme']) {
    clientStore.update({ theme: value });
  }

  function togglePanel(which: SidePanel) {
    setMobileNav(false);
    if (panelOpen && panel === which) {
      closePanel();
      return;
    }
    openPanel(which);
  }

  function openPanel(which: SidePanel) {
    if (which === 'jobs' || which === 'queue') setJobsRevision(revision => revision + 1);
    focusPanel.current = which;
    setPanel(which);
  }

  function closePanel() {
    if (panel === 'closed') return;
    toolButtons.current[panel]?.focus({ preventScroll: true });
    setPanel('closed');
  }

  function openTerminal() {
    setMobileNav(false);
    setTerminalOpen(true);
  }

  function toggleTerminal() {
    const fromDrawer = mobileNav;
    setMobileNav(false);
    if (fromDrawer || !terminalOpen) setTerminalOpen(true);
    else closeTerminal();
  }

  function closeTerminal() {
    if (!terminalOpen) return;
    setTerminalOpen(false);
    const button = terminalButton.current;
    if (button?.checkVisibility({ visibilityProperty: true })) button.focus({ preventScroll: true });
    else mobileNavButton.current?.focus({ preventScroll: true });
  }

  function resizeTerminal(height: number) {
    const share = terminalShareOf(height, shellRoom.room, shellRoom.topbar, phone);
    if (share === undefined) return;
    clientStore.update(phone ? { phoneTerminalShare: share } : { terminalShare: share });
  }

  const clearTerminalRequest = useCallback((serial: number) => {
    setTerminalRequest(current => current?.serial === serial ? undefined : current);
  }, []);

  function showMemory() {
    setMobileNav(false);
    setCenterPage('memory');
  }

  function showWorkItems() {
    setMobileNav(false);
    setCenterPage('work-items');
  }

  function showWorkflows() {
    setMobileNav(false);
    setCenterPage('workflows');
  }

  function showAgents() {
    setDialog(undefined);
    setMobileNav(false);
    setCenterPage('agents');
  }

  function showSkills() {
    setMobileNav(false);
    setCenterPage('skills');
  }

  function showAutomations() {
    setMobileNav(false);
    setCenterPage('automations');
  }

  const [dashboardAgent, setDashboardAgent] = useState<string>();

  function showDashboard(agent?: string) {
    setDashboardAgent(agent);
    if (agent) clientStore.update({ dashboardTab: 'agents' });
    setMobileNav(false);
    setCenterPage('aihub');
  }

  const dashboardLiveAgents = useMemo(
    () => countLiveAgentSessions(all, connection?.list.running ?? [], connection?.list.awaiting ?? []),
    [all, connection?.list.running, connection?.list.awaiting],
  );
  const dashboardWaitingSessions = useMemo(
    () => waitingDashboardSessions(all, connection?.list.awaiting ?? [], registered),
    [all, connection?.list.awaiting, registered],
  );

  function showPreview() {
    setMobileNav(false);
    setDialog('preview');
  }

  const [previewOrigin, setPreviewOrigin] = useState<string | null>();
  const webTabs = phone ? previewOrigin !== null : !!previewOrigin;

  function openWebTab(address: string, stay = false) {
    const row = webTab(address);
    if (!webTabs || !row) return;
    setCenterPage('conversation');
    if (session) webTabOpeners.current.set(row.id, session.id);
    dispatchPanes({ type: 'open', row });
    if (!stay) dispatchPanes({ type: 'web-page', id: row.id, path: row.path, reload: true });
  }

  function resizeSidebar(side: SidebarSide, width: number) {
    const value = side === 'left' ? clamp(176, width, 340) : clamp(rightSidebarMin, width, rightMax);
    clientStore.update(side === 'left' ? { leftSidebarWidth: value } : { rightSidebarWidth: value });
  }

  function toggleGroup(key: string) {
    if (!term) setExpandedGroup(openGroup === key ? null : key);
  }

  function revealInNavigation(row: Session) {
    const place = listedPlace(row);
    const key = groupKey(place);
    if (!key) setGeneralExpanded(true);
    else if (key !== agentsKey) setExpandedGroup(key);
    if (place.workspace || key === agentsKey) setWorkspacesExpanded(true);
    if (place.deletedWorkspace) clientStore.update({ deletedWorkspacesFolded: false });
  }

  function openSession(asked: Session, pane = layout.selected, text = '', letter?: HandedLetter) {
    const row = latestStretchOf(listed, asked);
    setLetterAt(undefined);
    setCenterPage('conversation');
    if (connection && (text || letter)) {
      updateSessionComposer(connection.key, row.id, current => ({ ...current, ...letter,
        ...(letter?.mentions && { mentions: letter.mentions.reduce(addMention, current.mentions ?? []) }), draft: draftWith(current.draft, text) }));
      focusNewSession.current = row.id;
    }
    revealInNavigation(row);
    dispatchPanes({ type: 'open', row, pane });
    setMobileNav(false);
  }

  async function refresh(key: string, workspacesChanged = false) {
    setJobsRevision(value => value + 1);
    void loadWorkspaces(key, workspacesChanged);
    await sessions.refreshList(key);
  }

  const [pulledRefresh, setPulledRefresh] = useState(false);
  const listPull = usePullRefresh(Boolean(connection) && !refreshing, () => {
    if (!connection) return;
    setPulledRefresh(true);
    void refresh(connection.key).finally(() => setPulledRefresh(false));
  });

  function contextCwd(pane: number) {
    const owner = panes.find(item => item.id === pane);
    const active = owner?.tabs.find(tab => tab.id === owner.active);
    const row = isSessionTab(active) ? active : undefined;
    const place = row && placed(row).workspace;
    return (place && !registered.some(item => item.disabled && item.path === place) && place) || root;
  }

  function continueSession(pane: number, draft: string) {
    if (!connection || !startHarness) return;
    setCenterPage('conversation');
    void startSession(root, { harness: startHarness }, (row, key) => {
      setGeneralExpanded(true);
      focusNewSession.current = row.id;
      dispatchPanes({ type: 'open', row, pane, fallbackToSelected: true });
      updateSessionComposer(key, row.id, current => ({ ...current, draft }));
    });
  }

  function newSession(pane = layout.selected, cwd = contextCwd(pane), draft?: string,
    first?: { harness: Harness; requested: HarnessPicks; agent?: undefined } | AgentStart & { harness?: undefined; requested?: undefined },
    opened?: (row: Session) => void, letter?: HandedLetter) {
    if (!connection || harnessSetup.loading) return;
    setCenterPage('conversation');
    setDialog(undefined);
    setMobileNav(false);
    if (viewport <= 1000 && (phoneShell() ? phonePanel : drawers.conversation ?? 'closed') !== 'closed') setPanel('closed', 'conversation');
    const harness = first?.harness ?? startHarness;
    if (!harness) {
      toast('没有可用的 Harness，请先在设置中安装');
      openSettings('models', { section: 'install' });
      return;
    }
    void startSession(cwd, first?.agent ? { agent: first.agent, project: first.project } : { harness }, (row, key, existing) => {
      if (first?.agent && first.opening && !existing) {
        sendQueue().add({ session: row.id, requestId: randomUuid(), text: first.opening, images: [], kind: 'prompt', state: 'held' });
      }
      if (draft || letter) updateSessionComposer(key, row.id, current => ({ ...current, ...letter, draft: draft ?? '' }));
      opened?.(row);
      revealInNavigation(row);
      focusNewSession.current = row.id;
      dispatchPanes({ type: 'open', row, pane, fallbackToSelected: true });
    }, first?.requested);
  }

  async function sessionFor(cwd: string, name: string, first?: { harness: Harness; requested: HarnessPicks }): Promise<Session | undefined> {
    const harness = first?.harness ?? startHarness;
    if (!harness) return void toast('没有可用的 Harness，请先在设置中安装');
    let made: Session | undefined;
    await startSession(cwd, { harness }, row => { made = row; }, first?.requested);
    if (made) await renameSession(made, name).catch(error => toast(`新会话没有改名：${errorText(error)}`, { tone: 'error' }));
    return made;
  }

  function switchHarness(previous: Session, pane: number, harness: Harness) {
    void startSession(previous.cwd, { harness }, (row, key) => {
      dispatchPanes({ type: 'replace', id: previous.id, row, pane });
      focusNewSession.current = row.id;
      moveDraft(previous.id, row.id);
      return deleteUnused(key, previous);
    }, undefined, previous.id);
  }

  return { restoring, layout, filter, setFilter, dialog, erasure, archiving, setShowArchived, settings, phone, clientState, clientStore,
    generalExpanded, setGeneralExpanded, workspacesExpanded, setWorkspacesExpanded, showFilter, setShowFilter, listError,
    refreshing, mobileNav, filterInput, connection, loadWorkspaces, onConversationPage, memoryOpen, workItemsOpen,
    workflowsOpen, agentsOpen, skillsOpen, automationsOpen, agentsClient, aihubOpen, railFolded, foldRail, railTitle, workspaceState, workspaceIndex, removedWorkspaceTitle, root,
    listed, selected, session, sessionPlace, filteredCount, agedCount, term, activity,
    archivedGroups, archivedCount, archiveOpen, directoryRows, deletedRows, generalRows, agentRows, dutyRows, agentGroups, workspaceGroups, openGroup, agentsExpanded, railActivity, railPlace,
    generalOpen, workspacesOpen, abilitiesOpen, deletedOpen, shownCount, workstationSettings, sessionTitle, dashboardAgent, dashboardLiveAgents, dashboardWaitingSessions,
    canCreate, open, openWorkspaceAdd, configureWorkspace, openSettings, showMemory, showWorkItems, showWorkflows,
    showAgents, showSkills, showAutomations, showDashboard, showPreview, setPreviewOrigin, webTabs, openWebTab, toggleGroup, openSession, renameSession,
    askArchive, setArchived, archiveSession, publishSession, pinSession, reload, pulledRefresh, listPull, newSession,
    sessionFor, transport, origin, hosts, connected, adoptWorkspaces,
    setSettings, setSettingsShown, theme, preferences, setJobsRevision, currentConnectionKey, harnessSetup, claude,
    all, sessionFilter, station, localStation, settingsScope, debugVersions, sessionDefaults,
    managedConnections, usersAccess, connections, setTheme, signOut, refresh, appHosts, appHostList, readAppHosts, password, setPassword, dispatchPanes,
    composers, teamUnread, creating, setDialog, nativeRemote, nativeSsh, nativeAvailable, scopeWorkspaces, erasingSession,
    erasing, removeWorktrees, setRemoveWorktrees, addPath, dialogPane, chatSendKey, paneMinWidth, compact,
    chatShowThinking, shownTheme, stateSettled, runningJobs, keptFiles, fileReveal, setFileReveal,
    shellRef, terminalButton, terminalOpen, terminalHeight, terminalMinHeight, terminalMaxHeight,
    openTerminal, toggleTerminal, closeTerminal, resizeTerminal, clearTerminalRequest,
    terminalRequest, setTerminalRequest, toolButtons, focusPanel, forkAttempts, busy, modalError, setMobileNav,
    mobileNavButton, viewport, workItemFocus, setWorkItemFocus, setDashboardAgent, letterAt, setLetterAt, runningJobFocus, setRunningJobFocus, navFromBack,
    setCenterPage, conversations, stationMenu, harnessOptions, startHarness, reportTeamUnread, panel, panelOpen, butlers,
    runPanel, confirming, attention, cards, cardProjects, leftWidth, rightMax, rightWidth, shellStyle, registered, placed, panes,
    groupLabel: (row: Session) => groupLabel(row, registered), placeLabel: (row: Session) => placeLabel(row, registered), narrow, erasingRunning, keptWorktrees, currentDirectory, dataScope, dataConnectionAction,
    addWorkspaceAction, dataBlocked, teamUnreadLabel, jobLabels, filesVisible, filePlaces, fileRoots, filesKey,
    openInFiles, referenceTarget, openWorkItem, findTicket, showWorkItem, sessionRefs, openTask, pickable,
    updateSessionComposer, moveDraft, openHostDialog, signIn, addedWorkspace, contextCwd, closeMobileNav, setPanel, openPanel, togglePanel, closePanel,
    previewOrigin, resizeSidebar, configure, closeConnect, readList, eraseSession, recordFork, forkFrom, handOver, continueSession,
    switchHarness, dispatchFromPanes, closing, closeBlank };
}
