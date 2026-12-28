import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { candidateHarnesses, harnessFacts, matchWorkspace } from '@polyforge/contract';
import type { Workspace, WorkspaceIndex } from '@polyforge/contract';
import { effectiveClaude, effectiveHarness, errorText, harnessLabel, harnessUsable } from '@polyforge/contract';
import type { Connection, Harness, HarnessPicks, Session, TaskRow } from '@polyforge/contract';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { BrowserTransport } from './browser-transport.ts';
import { clientApp, nativeSetupSsh, remoteInstallBridge, useClientWorkstations } from './client-workstations.ts';
import type { NativeSetupSsh } from '../shared/native-remote-bridge.ts';
import type { AppHost } from '../shared/client-app-bridge.ts';
import { phoneHosts } from './app-hosts.ts';
import { call } from '@polyforge/ui/kit/browser';
import { groupRunCards, useButlers, useCards, type RunPaneFocus } from '@polyforge/ui/execution';
import type { WorkItemFocus } from '@polyforge/ui/workitem';
import { emptyComposer } from '@polyforge/ui/session/pane';
import type { ComposerState } from '@polyforge/ui/session/pane';
import { useSessionList } from '@polyforge/ui/session/list';
import { useWorkspaceRead } from '@polyforge/ui/workspace';
import type { ScopeWorkspaces } from '@polyforge/ui/kit/components';
import { useWorkstationSettings } from './SettingsView.tsx';
import { reloadPlace, useReloadPlace } from './reload-place.ts';
import type { CenterPage } from './reload-place.ts';
import { useWorkstationSessionDefaults } from '@polyforge/ui/settings/read';
import { useUsersAccess } from '@polyforge/ui/hub';
import { useWorkstationConnections } from '@polyforge/ui/settings/read';
import type { SettingsPage, SettingsPlace, SettingsTarget } from '@polyforge/ui/settings';
import { rightSidebarMax, rightSidebarMin, shownRightSidebarWidth } from '@polyforge/ui/kit/browser';
import { openInFilesFailure, probeSessionPath, resolveOpenInFiles, targetLine } from '@polyforge/ui/kit/browser';
import type { FileReveal, FilesWorkspace, OpenInFiles } from '@polyforge/ui/kit/browser';
import type { SidebarSide } from '@polyforge/ui/kit/components';
import { draftWith, initialPaneLayout, isSessionTab, isWebTab, listPanes, reducePanes, restorePaneLayout, savePaneLayout, webTab } from '@polyforge/ui/session/model';
import { applyDocumentPreferences, terminalPreferences } from '@polyforge/ui/kit/state';
import { useHighDpi } from '@polyforge/ui/kit/browser';
import { useClientState } from '@polyforge/ui/kit/state';
import { filterSessions } from '@polyforge/ui/kit/browser';
import { usePullRefresh } from '@polyforge/ui/kit/browser';
import type { ClientState, SidePanelChoice } from '@polyforge/ui/kit/state';
import { hostBackground, onHostBackground } from '@polyforge/ui/kit/browser';
import { backgroundSessions, sessionActivity, sessionsInView } from '@polyforge/ui/session/model';
import { installationLabels, useHarnessSetup } from '@polyforge/ui/settings';
import { invalidateSessionOptions } from '@polyforge/ui/kit/browser';
import { sessionReplaced } from '@polyforge/ui/messaging';
import { onPhone, phoneShell, useBackLayer, usePhone } from '@polyforge/ui/kit/browser';
import { setAppThemeSource, toast, useDocumentTheme } from '@polyforge/ui/kit/components';
import { sendQueue } from '@polyforge/ui/session/model';
const autoSignInKey = 'polyforge.signInAgain';

type ShellDialog = 'connect' | 'choose' | 'workstation' | 'workspace-add' | 'preview';
/** A sidebar group: `w:<path>` a workspace, `d:<cwd>` an uninitialized directory. */
const workspaceKey = (path: string) => `w:${path}`;
/** A group of 已注销的工作空间: the sessions of one deleted workspace, by its name. */
const deletedKey = (name: string) => `x:${name}`;
const directoryKey = (cwd: string) => `d:${cwd}`;
// The workstation keeps each page's side panel choice under its own key.
const panelKeys = { conversation: 'conversationPanel', memory: 'memoryPanel', 'work-items': 'workItemsPanel', workflows: 'workflowsPanel',
  aihub: 'dashboardPanel' } as const satisfies
  Record<CenterPage, keyof ClientState>;

type Drawer = SidePanelChoice;
type SidePanel = Exclude<Drawer, 'closed'>;
const panelLabels = { jobs: '运行态', messages: '团队消息', files: '文件', shell: '终端', debug: '调试' } as const;
const panelIcons = { jobs: 'jobs', messages: 'message', files: 'folder', shell: 'terminal', debug: 'bug' } as const;
/** The side panels' top bar icons: 调试 is a desktop's only (a phone's is 设置 › 主机 › 调试). */
const deskTools: readonly SidePanel[] = ['jobs', 'messages', 'files', 'shell', 'debug'];
const phoneTools: readonly SidePanel[] = ['jobs', 'messages', 'files', 'shell'];

function stationLabel(origin: string) {
  if (origin === LOCAL_ORIGIN) return TERM.local;
  try { return new URL(origin).host; } catch { return origin; }
}

/** At most one automatic sign-in a minute per tab, so a login the host drops at once cannot reload the page forever. */
function autoSignInAllowed() {
  try {
    if (Date.now() - Number(sessionStorage.getItem(autoSignInKey)) < 60_000) return false;
    sessionStorage.setItem(autoSignInKey, String(Date.now()));
    return true;
  } catch { return false; }
}

function directoryLabel(path: string) {
  return path.split(/[/\\]+/).filter(Boolean).at(-1) || path;
}

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

// The rail folded to its strip of icons is this device's choice, as a window's layout is, so it stays out of the host's
// client state that every device shares.
const railFoldKey = 'polyforge.rail-collapsed';
/** The folded rail's width: the brand's icon and a 28 px button with the rail's 8 px padding either side. */
const railFoldedWidth = 52;

function storedRailFold(): boolean {
  try { return globalThis.localStorage?.getItem(railFoldKey) === '1'; } catch { return false; }
}

function storeRailFold(folded: boolean): void {
  try {
    if (folded) globalThis.localStorage?.setItem(railFoldKey, '1');
    else globalThis.localStorage?.removeItem(railFoldKey);
  } catch { /* storage denied: this page only */ }
}

/** A workspace's Cell·project labels, as pf maps them. */
function workspaceTags(workspace: Workspace | undefined, index: WorkspaceIndex | undefined) {
  if (!workspace || index?.unavailable) return '项目暂不可读';
  const tags = workspace.bindings.flatMap(binding => binding.projects.map(project => `${binding.profile}·${project}`));
  return tags.length ? tags.join(' ') : '未配置项目';
}


export { workspaceKey, directoryKey, deletedKey, deskTools, phoneTools, panelLabels, panelIcons, directoryLabel, workspaceTags };

export function useDesktop({ transport }: { transport: BrowserTransport }) {
  const { origin } = transport;
  // The Mac app's hosts; a browser and an older app have none and sign in with the host password.
  const hosts = useClientWorkstations();
  // A phone app's saved hosts for the top bar's host menu; none in a browser, a Mac app
  // or an older phone app, which switches hosts in its own host list only (AND2).
  const [appHosts] = useState(() => phoneShell() ? phoneHosts() : undefined);
  // The one list the page reads names from: this host's in the top bar, over the composer and in 设置.
  const [appHostList, setAppHostList] = useState<AppHost[]>();
  const readAppHosts = useCallback(() => void appHosts?.list().then(setAppHostList, () => undefined), [appHosts]);
  const [connected, setConnection] = useState<Connection>();
  const [restoring, setRestoring] = useState(true);
  const [password, setPassword] = useState('');
  const [layout, dispatchPanes] = useReducer(reducePanes, initialPaneLayout);
  const [composers, setComposers] = useState<{
    key: string; sessions: Map<string, ComposerState>;
  }>();
  const [teamUnread, setTeamUnread] = useState(0);
  // Every session's background work as the host's frames report it, for the sidebar's and the tabs' marks.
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
  // The workspace index read of the connection, and the data views' workspace signal (useScope): bumped when an
  // operation changed the workspaces, their Cell projects or a Cell's access, and when that read changed. The views
  // read again on it; none remounts. (ui/workspace)
  const workspaces = useWorkspaceRead(transport, connected?.key);
  const loadWorkspaces = workspaces.load;
  const adoptWorkspaces = workspaces.adopt;
  // The workspace a sidebar dialog acts on, and the directory the add dialog starts from.
  const [showArchived, setShowArchived] = useState(false);
  const [addPath, setAddPath] = useState<string>();
  const dialogPane = useRef(0);
  /** Where 设置 is open; closed while undefined. */
  const [settings, setSettings] = useState<SettingsPlace | undefined>(reloadPlace?.settings);
  const [settingsShown, setSettingsShown] = useState(settings?.page);
  const phone = usePhone();
  const [clientState, clientStore] = useClientState();
  const { theme, chatFontSize, uiFontSizeStandard, uiFontSizeHighDpi, chatContentWidth, chatSendKey, paneMinWidth, compact, chatShowThinking } = clientState;
  const highDpi = useHighDpi();
  const shownTheme = useDocumentTheme(theme);
  const preferences = {
    chatFontSize, uiFontSizeStandard, uiFontSizeHighDpi, chatContentWidth, chatSendKey, paneMinWidth, compact, chatShowThinking,
    ...terminalPreferences(clientState),
  };
  // A workstation page stays hidden until its saved state is known, instead of showing the default theme first.
  const [stateSettled, setStateSettled] = useState(false);
  // The client app colours its window (and its next start) by the saved choice, once that is known.
  useEffect(() => { if (stateSettled) setAppThemeSource(theme); }, [stateSettled, theme]);
  // undefined follows the current session's group (else the first); null keeps every group collapsed.
  const [expandedGroup, setExpandedGroup] = useState<string | null>();
  const [generalExpanded, setGeneralExpanded] = useState(true);
  // 工作空间 folds every workspace group at once, kept the way 对话's fold is (per connection, opened by a session in it).
  const [workspacesExpanded, setWorkspacesExpanded] = useState(true);
  const [railFoldChosen, setRailFoldChosen] = useState(storedRailFold);
  const restoredView = useRef<string>(undefined);
  const [jobsRevision, setJobsRevision] = useState(0);
  const [jobsOpened, setJobsOpened] = useState(0);
  const [keptFiles, setKeptFiles] = useState<string>();
  // 「在文件浏览器里打开」's last request for the files panel (open-in-files.ts), until the panel applied it.
  const [fileReveal, setFileReveal] = useState<FileReveal>();
  // 「在终端打开」 from the file tree: the terminal panel opens a new terminal there.
  const [terminalRequest, setTerminalRequest] = useState<{ at: { id: string; cwd: string; path?: string }; serial: number }>();
  // The files panel shows another registered workspace's folder while this session is selected (FILELINK2): where the
  // session's file link was found. A session directory's open or 「回到会话目录」 ends it; another session shows its own.
  const [fileWorkspace, setFileWorkspace] = useState<FilesWorkspace & { sessionId: string }>();
  const revealSerial = useRef(0);
  const toolButtons = useRef<Partial<Record<SidePanel, HTMLButtonElement>>>({});
  const focusPanel = useRef<SidePanel>(undefined);
  const [showFilter, setShowFilter] = useState(false);
  const currentConnectionKey = useRef<string>(undefined);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState('');
  const [mobileNav, setMobileNav] = useState(false);
  const mobileNavButton = useRef<HTMLButtonElement>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [workItemFocus, setWorkItemFocus] = useState<WorkItemFocus>();
  // The work item card the jobs panel shows next; until it did.
  const [runningJobFocus, setRunningJobFocus] = useState<RunPaneFocus>();
  // A phone app's side panel, for this visit only: the desktop's saved choices stay as they are (plan-android §4).
  const [phonePanel, setPhonePanel] = useState<Drawer>('closed');
  // The drawer a back press opened from a conversation: the next back press leaves the app instead of closing it.
  const navFromBack = useRef(false);
  // Which session's link opened a 网页 tab, by the tab's id: where a back press goes.
  const webTabOpeners = useRef(new Map<string, string>());
  // Each center page remembers its own side panel; an unset page uses its default (see `panel`).
  const drawers: Partial<Record<CenterPage, Drawer>> = {
    conversation: clientState.conversationPanel, memory: clientState.memoryPanel, 'work-items': clientState.workItemsPanel,
    workflows: clientState.workflowsPanel, aihub: clientState.dashboardPanel,
  };
  const [centerPage, setCenterPageState] = useState<CenterPage>(reloadPlace?.page ?? 'conversation');
  useReloadPlace({ page: centerPage, ...(settings && { settings: { page: settingsShown } }) });
  async function setCenterPage(next: CenterPage) { setCenterPageState(next); return true; }
  const conversations = useRef<HTMLDivElement>(null);
  const focusNewSession = useRef<string>(undefined);
  const stationMenu = useRef<HTMLDetailsElement>(null);
  const autoSignIn = useRef<() => void>(undefined);
  // The Mac app menu's 「设置…」 (⌘,, S5) opens 设置 on its last page; the ref follows each render's openSettings.
  const menuSettings = useRef<() => void>(undefined);
  useEffect(() => {
    const subscribe = clientApp()?.onSettingsRequest;
    if (typeof subscribe !== 'function') return;
    return subscribe(() => menuSettings.current?.());
  }, []);
  const filterInput = useRef<HTMLInputElement>(null);
  // The password sign-in under way (connectWorkstation); 主机设置's ×/Esc drops it (closeConnect).
  const connectInFlight = useRef<symbol>(undefined);

  // The session list's own state (ui/session): the 5 s poll, a new session, the deletes with their confirmation,
  // archiving and the fork attempts. The list itself is the connection's; every change writes back through
  // `patchConnection`, and a fork or a new session ends in the shell's own refresh.
  const patchConnection = useCallback((key: string, update: (current: Connection) => Connection) => {
    setConnection(current => current?.key === key ? update(current) : current);
  }, []);
  const panes = listPanes(layout.tree);
  const onConversationPage = centerPage === 'conversation';
  const narrow = viewport <= 700;
  const inView = sessionsInView(panes, { page: onConversationPage, narrow: narrow || phone, selected: layout.selected });
  // The workstation root: general conversations run there (GET /api/sessions defaultCwd).
  const root = connected?.list.defaultCwd || workspaces.state?.index?.root || '/workspace';
  const sessions = useSessionList({
    transport, connection: connected, panes, inView, root, dispatchPanes, patchConnection, refresh,
    currentConnectionKey,
    onForked: (row, pane) => { openSession(row, pane); setFilter(''); },
    onCreated: () => setFilter(''),
    onErased: id => setComposers(current => {
      if (!current?.sessions.has(id)) return current;
      const sessions = new Map(current.sessions);
      sessions.delete(id);
      return { ...current, sessions };
    }),
  });
  const { created, creating, listError, setListError, refreshing, forkAttempts, erasure, erasingSession, erasing, erasingRunning,
    keptWorktrees, removeWorktrees, setRemoveWorktrees, readList, renameSession, archiving, askArchive, setArchived,
    archiveSession, publishSession, eraseSession, recordFork, forkFrom, startSession, deleteUnused } = sessions;

  const clearConnection = useCallback(() => {
    sessions.reset();
    currentConnectionKey.current = undefined;
    clientStore.detach();
    setConnection(undefined);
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
  }, [clientStore]); // eslint-disable-line react-hooks/exhaustive-deps

  const expireConnection = useCallback((key: string) => {
    if (currentConnectionKey.current !== key) return;
    clearConnection();
    // The Mac app loads the page again once signed in: a draft kept here would only hold that load.
    if (autoSignIn.current) setComposers(undefined);
    setDialog(undefined);
    setSettings(undefined);
    setBusy(false);
    // The Mac app signs in again with the saved key by itself: no password dialog.
    setListError(autoSignIn.current ? WORKSTATION_COPY.expired : '主机认证已过期，请重新连接。');
    autoSignIn.current?.();
  }, [clearConnection]);

  const harnessSetup = useHarnessSetup(transport, connected?.key, expireConnection);
  // Closing the settings brings every open session's harness, model and Effort options up to date.
  const settingsOpen = Boolean(settings);
  const wasSettingsOpen = useRef(settingsOpen);
  useEffect(() => {
    if (wasSettingsOpen.current && !settingsOpen) {
      invalidateSessionOptions();
      harnessSetup.refresh?.();
    }
    wasSettingsOpen.current = settingsOpen;
  }, [settingsOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const claude = connected && effectiveClaude(connected.claude, harnessSetup.rows);
  const antigravity = connected && effectiveHarness('antigravity', 'unknown', harnessSetup.rows ?? connected.harnesses);
  const harnesses = harnessSetup.rows;
  const connection = connected && ((claude && claude !== connected.claude) || (harnesses && harnesses !== connected.harnesses))
    ? { ...connected, ...(claude ? { claude } : {}), ...(harnesses ? { harnesses } : {}) } : connected;
  const installationBlock = (id: Harness) => {
    if (harnessSetup.pending?.includes(id)) return installationLabels.installing;
    if (harnessSetup.installErrors?.[id]) return installationLabels.failed;
    const row = harnessSetup.rows?.find(row => row.id === id);
    // An update runs beside the installed Harness (the host reports it as installing): sessions still start.
    return row && !harnessUsable(row) ? installationLabels[row.state] : undefined;
  };
  const harnessBlocks: Readonly<Record<Harness, string | undefined>> = {
    pi: installationBlock('pi'),
    claude: installationBlock('claude'),
    antigravity: installationBlock('antigravity'),
  };
  const claudeDisabled = Boolean(harnessBlocks.claude || connection?.claude !== 'available');
  const agyDisabled = Boolean(harnessBlocks.antigravity || antigravity !== 'available');
  /** The Harness a new session starts with: pi, else Claude Code, else Antigravity when only it can run. */
  const startHarness: Harness | undefined = !harnessBlocks.pi ? 'pi' : !claudeDisabled ? 'claude' : !agyDisabled ? 'antigravity' : undefined;
  const harnessOptions = candidateHarnesses.map(id => ({
    id, label: harnessFacts[id].pickerName,
    blocked: harnessBlocks[id] ?? (id === 'claude' && claudeDisabled ? '不可用' : id === 'antigravity' && agyDisabled ? '不可用' : undefined),
  }));

  const activateConnection = useCallback((result: Connection) => {
    currentConnectionKey.current = result.key;
    setConnection(result);
    // This page's one host again: what was typed before the login was lost is still there.
    setComposers(current => ({ key: result.key, sessions: current?.sessions ?? new Map() }));
    setTeamUnread(0);
    // Reopen the last panes and tabs of this workstation; sessions that are gone are skipped.
    const restored = restorePaneLayout(clientStore.snapshot().paneLayout, new Map(result.list.sessions.map(row => [row.id, row])));
    if (restored) dispatchPanes({ type: 'restore', layout: restored });
    restoredView.current = result.key;
  }, [clientStore]);

  const reportTeamUnread = useCallback((count: number) => {
    if (currentConnectionKey.current === connection?.key) setTeamUnread(count);
  }, [connection?.key]);

  useEffect(() => {
    let current = true;
    // The saved state loads next to the login check: an existing login brings it back before
    // the shell shows, and without one the page shows its defaults until the user signs in.
    const loaded = clientStore.load().finally(() => { if (current) setStateSettled(true); });
    void Promise.all([transport.resume(), loaded]).then(([result]) => {
      if (!current) return;
      if (result) activateConnection(result);
      // The Mac app shows a host signed in; a page without its login lost it meanwhile.
      else autoSignIn.current?.();
    }).catch(error => {
      if (current) setListError(errorText(error));
    }).finally(() => {
      if (current) setRestoring(false);
    });
    return () => { current = false; };
  }, [transport, activateConnection, clientStore]);

  // Read when the page opens and when the app's own host list, where a host is renamed, gives the page back. The app only
  // hides the page's container meanwhile, so the return is no visibilitychange, focus or pageshow; the page's height
  // changes, as the list and the page leave room for the navigation bar differently (measured on Android 15, WebView 128).
  // The visual viewport's resize: the window's own is also sent after each keyboard slide (mobile-shell.ts), which must
  // not render the page.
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
    applyDocumentPreferences(preferences, highDpi);
  }, [chatFontSize, uiFontSizeStandard, uiFontSizeHighDpi, highDpi, chatContentWidth]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // The untouched first pane has nothing to remember, so opening the page writes nothing.
    if (connection && restoredView.current === connection.key && layout !== initialPaneLayout) {
      clientStore.update({ paneLayout: savePaneLayout(layout) });
    }
  }, [layout, connection?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (viewport > 760) setMobileNav(false);
  }, [viewport]);

  useEffect(() => {
    if (showFilter) filterInput.current?.focus();
  }, [showFilter]);

  const memoryOpen = centerPage === 'memory';
  const workItemsOpen = centerPage === 'work-items';
  const workflowsOpen = centerPage === 'workflows';
  const aihubOpen = centerPage === 'aihub';
  const conversationPanel = drawers.conversation ?? (viewport > 1000 ? 'jobs' : 'closed');
  // Until the memory page gets its own choice it keeps a wide non-jobs panel from the conversation page.
  const savedPanel: Drawer = onConversationPage ? conversationPanel
    : memoryOpen ? drawers.memory ?? (viewport > 1000 && conversationPanel !== 'jobs' ? conversationPanel : 'closed')
      : workItemsOpen ? drawers['work-items'] ?? 'closed' : workflowsOpen ? drawers.workflows ?? 'closed'
        : drawers.aihub ?? 'closed';
  // 调试 saved on a desktop is no panel at a phone's width (a phone's 调试 is a settings page).
  const panel = phoneShell() ? phonePanel : phone && savedPanel === 'debug' ? 'closed' : savedPanel;
  const panelOpen = panel !== 'closed';
  // The butlers' questions count on the 运行态 button; the panel's project tabs show the same read.
  const butlers = useButlers(Boolean(connection));
  const { leftSidebarWidth, rightSidebarWidth } = clientState;
  const leftWidth = leftSidebarWidth === undefined ? clamp(184, viewport * .16, 224) : clamp(176, leftSidebarWidth, 340);
  // Folding is a desktop's, where the rail sits beside the page; a phone's drawer and a narrow window's are never folded.
  const railFolded = railFoldChosen && !phone && viewport > 760;
  const railWidth = railFolded ? railFoldedWidth : leftWidth;
  const rightMax = rightSidebarMax(viewport, railWidth);
  const rightWidth = shownRightSidebarWidth(viewport, railWidth, rightSidebarWidth);
  const shellStyle = { '--shell-rail-width': `${railWidth}px`, '--shell-panel-width': `${rightWidth}px` } as CSSProperties;
  const foldRail = (folded: boolean) => {
    setRailFoldChosen(folded);
    storeRailFold(folded);
  };
  /** A rail link's tooltip: only folded, where its name is not shown. */
  const railTitle = (name: string) => railFolded ? name : undefined;
  const workspaceState = workspaces.state;
  const workspaceIndex = workspaceState?.index;
  /** What the data views pick their workspace and project from: the shell's own read. */
  const scopeWorkspaces: ScopeWorkspaces = { index: workspaceIndex, error: workspaceState?.error, revision: workspaces.revision,
    reload: () => { if (connection) void loadWorkspaces(connection.key); } };
  // Opening a data page reads the workspaces again: a binding may have changed elsewhere.
  useEffect(() => { if (memoryOpen || workItemsOpen || workflowsOpen) scopeWorkspaces.reload(); }, [centerPage]); // eslint-disable-line react-hooks/exhaustive-deps
  const removedWorkspaceLabel = '已注销';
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
  // One read feeds the 运行态 button and the panel; it is shared by both and refreshed by events and a timer.
  const cards = useCards(transport, connection?.key, panelOpen && panel === 'jobs', cardProjects, jobsRevision);
  const grouped = useMemo(() => groupRunCards(cards.rows, butlers.view?.rows), [cards.rows, butlers.view]);
  const runningJobs = grouped.running.length;
  const attention = connection ? grouped.waiting.length + grouped.queueAsks : 0;

  const listed = connection?.list.sessions ?? [];
  const sessionsById = new Map(listed.map(row => [row.id, row]));
  // The connection bar's 「N 条待发送」 opens the session whose message waits longest (send-queue.ts reveal).
  const openListed = useRef<(id: string) => void>(() => undefined);
  openListed.current = id => {
    const row = sessionsById.get(id);
    if (row) openSession(row);
  };
  useEffect(() => sendQueue().onReveal(id => openListed.current(id)), []);
  /** The list places a session; a row it has not listed yet is placed by the same rule (wave2 plan §1). */
  const placed = (row: Session): Session => {
    const known = sessionsById.get(row.id);
    return known ? { ...row, workspace: known.workspace, general: known.general, deletedWorkspace: known.deletedWorkspace }
      : { ...row, workspace: matchWorkspace(registered, row.cwd) ?? null, general: row.cwd === root };
  };
  // A disabled workspace (停用) and its sessions leave the sidebar and the pickers; a tab already open stays.
  const disabledPaths = new Set(registered.filter(item => item.disabled).map(item => item.path));
  const hidden = (row: Session) => Boolean(row.workspace && disabledPaths.has(row.workspace));
  const all = [...created.filter(row => !sessionsById.has(row.id)).map(placed), ...listed];
  const selected = panes.find(pane => pane.id === layout.selected);
  // The selected pane's session; a 网页 tab (WebTab.tsx) or a page tab shows none, so the session panels show nothing for it.
  const shownTab = selected?.tabs.find(row => row.id === selected.active);
  const session = isSessionTab(shownTab) ? shownTab : undefined;
  const sessionPlace = session && placed(session);
  const running = new Set(connection?.list.running);
  const awaiting = new Set(connection?.list.awaiting);
  const groupKey = (row: Session) => row.workspace ? workspaceKey(row.workspace) : row.general ? ''
    : row.deletedWorkspace ? deletedKey(row.deletedWorkspace) : directoryKey(row.cwd);
  const workspaceName = (path: string) => registered.find(item => item.path === path)?.name ?? directoryLabel(path);
  const groupLabel = (row: Session) => row.workspace ? workspaceName(row.workspace) : row.general ? '对话'
    : row.deletedWorkspace ? `${row.deletedWorkspace}（${removedWorkspaceLabel}）` : directoryLabel(row.cwd);
  // Sessions in use stay listed whatever the filter says.
  const inUse = new Set([...panes.flatMap(pane => pane.tabs.map(tab => tab.id)), ...running, ...awaiting]);
  const sessionFilter = { rules: clientState.sessionHideRules, showFiltered: clientState.showFilteredSessions, days: clientState.sessionRecentDays };
  // An archived session leaves every group for the 已归档 list, before any filter (pi-web's archive).
  const { visible, filtered: filteredCount, aged: agedCount } = filterSessions(all.filter(row => !row.archived), sessionFilter, inUse);
  const term = filter.trim().toLowerCase();
  const matches = (row: Session) => !term || `${row.title} ${row.cwd} ${groupLabel(row)} ${harnessLabel(row.harness)}`.toLowerCase().includes(term);
  // A session shown in a pane on the conversation page is in view: its messages are seen as they arrive (the list
  // state's selected session is never marked unread). The sidebar's rows and the panes' tabs read one mark per session id.
  const activity = sessionActivity(all, connection?.list, inView, backgroundSessions(connection?.list, hostWork));
  // Every group lists the latest message first (pi-web's order): `lastMessageAt`, which is the creation time for a session
  // without messages; a session this page created and the host has not listed yet is the newest. Ties keep the host's order.
  const latest = (row: Session) => row.lastMessageAt ?? Number.MAX_SAFE_INTEGER;
  const byLatest = (rows: Session[]) => rows.sort((a, b) => latest(b) - latest(a));
  // 已归档: one group per place (workspace, 对话, directory) — two places may share a name —, sorted the same way,
  // groups by their latest.
  const archivedGroups = [...Map.groupBy(all.filter(row => row.archived && !hidden(placed(row)) && matches(row)), row => groupKey(row))]
    .map(([key, rows]) => ({ key, label: groupLabel(rows[0]), rows: byLatest(rows) }))
    .sort((a, b) => latest(b.rows[0]) - latest(a.rows[0]));
  const archivedCount = all.filter(row => row.archived && !hidden(placed(row))).length;
  const archiveOpen = showArchived && archivedCount > 0;
  // With the last archived session restored or gone the list comes back, and the next archive does not reopen it.
  useEffect(() => { if (!archivedCount) setShowArchived(false); }, [archivedCount]);
  const workspaceRows = new Map<string, Session[]>(registered.filter(item => !item.disabled).map(item => [item.path, []]));
  const directoryRows = new Map<string, Session[]>();
  // 已注销的工作空间: read-only history, one group per deleted workspace name.
  const deletedRows = new Map<string, Session[]>();
  const generalRows: Session[] = [];
  for (const row of byLatest([...visible])) {
    if (hidden(row) || !matches(row)) continue;
    if (row.general) { generalRows.push(row); continue; }
    const rows = row.workspace ? workspaceRows : row.deletedWorkspace ? deletedRows : directoryRows;
    const key = row.workspace ?? row.deletedWorkspace ?? row.cwd;
    const group = rows.get(key);
    if (group) group.push(row);
    else rows.set(key, [row]);
  }
  // A search shows only the groups it matches; otherwise every registered workspace is listed.
  const workspaceGroups = [...workspaceRows].filter(([, rows]) => !term || rows.length)
    .map(([path, rows]) => ({ path, rows, workspace: registered.find(item => item.path === path) }));
  const groupKeys = [...workspaceGroups.map(group => workspaceKey(group.path)), ...[...directoryRows.keys()].map(directoryKey),
    ...[...deletedRows.keys()].map(deletedKey)];
  const openGroup = expandedGroup !== undefined ? expandedGroup
    : (sessionPlace && groupKey(sessionPlace)) || groupKeys[workspaceGroups.findIndex(group => group.rows.length)] || groupKeys[0];
  const generalOpen = generalExpanded || Boolean(term);
  const workspacesOpen = workspacesExpanded || Boolean(term);
  const polyforgeOpen = !clientState.polyforgeFolded;
  // 已注销的工作空间 folds like 工作空间, its fold kept in the host's page state so a reload keeps it.
  const deletedOpen = !clientState.deletedWorkspacesFolded || Boolean(term);
  const shownCount = generalRows.length + [...directoryRows.values(), ...deletedRows.values(), ...workspaceGroups.map(group => group.rows)]
    .reduce((count, rows) => count + rows.length, 0);
  // The Mac or phone app's name for this host (its list), else 本机 or the host and port.
  const station = hosts?.current?.name ?? appHostList?.find(row => row.current)?.name ?? stationLabel(origin);
  const localStation = hosts?.current ? hosts.current.local : origin === LOCAL_ORIGIN;
  const currentDirectory = session?.cwd ? directoryLabel(session.cwd) : undefined;
  const sessionWorkspace = sessionPlace?.workspace ?? undefined;
  // The data views start from the current session's workspace; without one their ScopePicker falls back to the
  // workspace it keeps in the client state (`dataWorkspace`, read and written only there), then the first.
  const dataScope = useMemo(() => ({ workspace: sessionWorkspace }), [sessionWorkspace]);
  const settingsScope = connection?.key;
  // One settings snapshot per connection, read on connecting: the brand's host version and the settings dialog share it
  // (the dialog reads it again only when opened after a write); writes, a version check and the dialog's refresh buttons renew it.
  const workstationSettings = useWorkstationSettings(settingsScope, Boolean(connection));
  // The 调试 panel's: a session's sidebar title (on the screen only), and the versions the page already read — the host's
  // Bundle (this settings read) and a phone app's own (its bridge); none is requested for it.
  const sessionTitle = (id: string) => all.find(row => row.id === id)?.title;
  const debugVersions = { host: workstationSettings.bundleVersion, client: clientApp()?.version };
  const sessionDefaults = useWorkstationSessionDefaults(settingsScope, Boolean(settings));
  const managedConnections = useWorkstationConnections(settingsScope, Boolean(settings));
  // AIHub › 用户 shows for an AIHub admin: who the host's key is on each AIHub, read while the dialog is open.
  const usersAccess = useUsersAccess(settingsScope, Boolean(connection) && Boolean(settings));
  const connections = managedConnections.rows;
  // Signing in: the Mac app signs in again with the saved key; a browser asks for the host password.
  const signInLabel = hosts ? WORKSTATION_COPY.expiredAction : '登录主机';
  // The data pages' 「设置 Polyforge」 (AIHub › 连接), or signing in.
  const dataConnectionAction = !restoring ? connection
    ? { label: '设置 Polyforge', run: () => openSettings('cells') }
    : { label: signInLabel, run: signIn } : undefined;
  // The data pages' 「暂无工作空间」 empty state opens the same dialog as the sidebar's 「+」.
  const addWorkspaceAction = connection ? () => openWorkspaceAdd() : undefined;
  const connectPolyforgeHint = restoring ? '正在检查主机登录状态…' : '请先登录主机。';
  // The data pages and panels (工单, 记忆, 团队消息) need a signed-in host.
  const dataBlocked = !connection ? connectPolyforgeHint : undefined;
  const teamUnreadLabel = !dataBlocked && teamUnread ? `${teamUnread} 条未读` : undefined;
  const runningJobsLabel = [runningJobs > 0 ? `${runningJobs} 个工单进行中` : '', attention > 0 ? `${attention} 件待你处理` : '']
    .filter(Boolean).join('，') || undefined;
  const filesVisible = panelOpen && panel === 'files';
  const filesWorkspace = session && fileWorkspace?.sessionId === session.id ? fileWorkspace : undefined;
  // What the files panel reads: the session's directory, or that workspace's folder by its place id.
  const filesPlace = filesWorkspace?.id ?? session?.id;
  const filesKey = JSON.stringify([connection?.key, layout.selected, session?.id, session?.cwd, filesWorkspace?.id]);
  // 「在文件浏览器里打开」 (open-in-files.ts): the page's one entry, the same function for
  // the App's life (a link renderer may keep it); it reads the panes of the latest render.
  const openInFilesPlace = useRef<{ connected: boolean; selected: number; panes: typeof panes; showFiles: () => void }>(undefined);
  openInFilesPlace.current = {
    connected: Boolean(connection), selected: layout.selected, panes, showFiles: () => { setMobileNav(false); setPanel('files'); },
  };
  const openInFiles = useCallback<OpenInFiles>(async request => {
    // The session must be a pane's shown tab: the files panel follows the selected pane's session.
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
    // The pane may have moved on while the host answered.
    const place = openInFilesPlace.current;
    const now = find();
    if (!place || !now) return openInFilesFailure('no-session', request.path);
    if (now.pane !== place.selected) dispatchPanes({ type: 'select', pane: now.pane });
    place.showFiles();
    setFileWorkspace(request.workspace && { ...request.workspace, sessionId: request.sessionId });
    setFileReveal({ place: request.workspace?.id ?? request.sessionId, path: result.path, kind: result.kind, line: targetLine(request.line),
      serial: ++revealSerial.current });
    return result;
  }, []);
  // A deleted workspace's session is read-only, as an archived one: nothing is referenced into it.
  const readOnlySession = !session || session.archived || Boolean(sessionPlace?.deletedWorkspace);
  const referenceTarget = connection && session && !readOnlySession ? session : undefined;
  const openWorkItem = dataBlocked ? undefined : (wi: string) => { setWorkItemFocus({ wi }); showWorkItems(); };
  // A reply's `project#N` opens that work item on the work page, as a team message's link does.
  const openRef = useRef(openWorkItem);
  openRef.current = openWorkItem;
  const sessionRefs = useMemo(() => dataBlocked ? undefined : { open: (wi: string) => openRef.current?.(wi) }, [dataBlocked]);
  const openTask = dataBlocked ? undefined : (task: TaskRow) => { setWorkItemFocus({ task: task.id, profile: task.profile }); showWorkItems(); };
  const canCreate = Boolean(connection) && !creating && !harnessSetup.loading;
  /** The sessions 「在当前窗格打开会话」 offers. */
  const pickable = all.filter(row => !row.archived && !hidden(placed(row)));

  useLayoutEffect(() => {
    const newSession = focusNewSession.current;
    focusNewSession.current = undefined;
    if (!onConversationPage || dialog || settings) return;
    if (newSession && newSession === session?.id) {
      const box = conversations.current?.querySelector<HTMLTextAreaElement>('[data-selected="true"] .session-composer textarea');
      box?.focus({ preventScroll: true });
      // A draft it opens with (在会话里建) is continued at its end, on screen however long it is.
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
      // The files panel's split keeps its header beside the tree (FileExplorer.tsx).
      const close = slot?.querySelector<HTMLElement>(':scope > aside:not([hidden]) > header button[aria-label^="关闭"]:not(.side-tab-close), '
        + ':scope > aside:not([hidden]) > .file-ide > .file-ide-main > header .side-tabs-collapse');
      close?.focus({ preventScroll: true });
      return Boolean(close);
    };
    if (reach() || !slot) return;
    // A panel still fetching its code (文件, lazy-view.tsx) takes the focus once it shows, unless the focus moved meanwhile.
    const watch = new MutationObserver(() => { if (document.activeElement !== opener || reach()) watch.disconnect(); });
    watch.observe(slot, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [panel]);

  // The file tree stays mounted while its panel is collapsed, as long as the selected session is the same.
  useEffect(() => { if (filesVisible) setKeptFiles(filesKey); }, [filesVisible, filesKey]);

  useEffect(() => {
    // On the document, so Esc also works after a click left the focus on the page body.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !(event.target instanceof Element)) return;
      // Esc during IME composition cancels the composition, not the panel.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.target.closest('dialog, .xterm')) return;
      if (mobileNav) closeMobileNav();
      // A wide layout keeps Esc for the conversation unless focus is in the panel or the top bar.
      else if (panelOpen && (viewport <= 1000 || event.target.closest('#workstation-panels, .shell-topbar'))) {
        event.preventDefault();
        closePanel();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  // A phone app's back gesture (mobile-shell.ts handleBack), after the dialogs, popovers and menus: the drawer (its
  // 已归档 list first), an overlaid side panel, a detail's 「返回列表」, a data page, a 网页 tab a link opened, then a
  // conversation opens the session list, from which the next press leaves the app.
  useBackLayer('drawer', mobileNav, () => {
    if (archiveOpen) setShowArchived(false);
    else if (navFromBack.current) return false;
    else closeMobileNav();
  });
  useBackLayer('panel', panelOpen && viewport <= 1000, closePanel);
  useBackLayer('page', !onConversationPage, () => { void setCenterPage('conversation'); return true; });
  useBackLayer('session', onConversationPage && viewport <= 760 && Boolean(session) && !mobileNav, () => {
    navFromBack.current = true;
    setMobileNav(true);
  });
  // Back to the session the link was in; its tab closed meanwhile, the tab beside shows.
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

  /** `pane`: the one the session picker opens a session in. */
  function open(which: 'connect' | 'choose', pane = layout.selected) {
    setSettings(undefined);
    if (stationMenu.current) stationMenu.current.open = false;
    setMobileNav(false);
    setModalError('');
    if (which === 'connect') setPassword('');
    else dialogPane.current = pane;
    setDialog(which);
  }

  /** 「添加远程主机」. */
  function openHostDialog() {
    setSettings(undefined);
    setMobileNav(false);
    setDialog('workstation');
  }

  /** The Mac app signs this page's host in again with its saved key (the page reloads); a browser asks for the password. */
  function signIn() {
    if (hosts) void signInAgain();
    else open('connect');
  }

  async function signInAgain() {
    if (!hosts) return;
    const result = await hosts.signInAgain();
    if (!result || result.ok) return;
    toast(result.message, { tone: 'error', durationMs: 8000 });
    if (result.code !== 'key-rejected') return;
    // At page load the list may still be on its way.
    const shown = hosts.current ?? (await hosts.bridge.list().catch(() => [])).find(row => row.current);
    if (shown && !shown.local) openSettings('workstation', { host: shown.id, focus: 'key' });
  }
  // A lost login (an expiry, or a page that loads without one) signs in again by itself, at most once a minute.
  autoSignIn.current = hosts ? () => { if (autoSignInAllowed()) void signInAgain(); } : undefined;

  /** 添加工作空间; `path` a directory it opens on. */
  function openWorkspaceAdd(path?: string) {
    setSettings(undefined);
    setMobileNav(false);
    setModalError('');
    setAddPath(path);
    setDialog('workspace-add');
  }

  // Its projects: the workspace's 项目绑定.
  function configureWorkspace(path: string) {
    openSettings('workspaces', { workspace: path, section: 'bindings' });
  }

  /** `closed`: added after its dialog closed, so the sidebar lists it without opening its group. */
  async function addedWorkspace(path: string, closed: boolean) {
    if (!connection || currentConnectionKey.current !== connection.key) return;
    if (!closed) {
      setExpandedGroup(workspaceKey(path));
      setWorkspacesExpanded(true);
    }
    await refresh(connection.key, true);
  }

  /**
   * Opens 设置 at `page` and where on it (settings/types.ts SettingsTarget: a host that refused its saved key is
   * `{ host, focus: 'key' }`, the rail's 「需要先更新镜像」 is 此主机 at `{ section: 'image' }`). Without a page, on the
   * page shown last (S17, kept in the client state), else the first; a phone (the phone apps too) on
   * 设置's list.
   */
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
    if (which === 'jobs') {
      setJobsRevision(revision => revision + 1);
      setJobsOpened(count => count + 1);
    }
    focusPanel.current = which;
    setPanel(which);
  }

  function closePanel() {
    if (panel === 'closed') return;
    toolButtons.current[panel]?.focus({ preventScroll: true });
    setPanel('closed');
  }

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

  function showDashboard() {
    setMobileNav(false);
    setCenterPage('aihub');
  }

  function showPreview() {
    setMobileNav(false);
    setDialog('preview');
  }

  /**
   * The host's preview origin, as the rail's 端口 reads it with the port list (PreviewDialog.tsx): 网页 tabs load their
   * page there, another origin than this page, whose window has the apps' bridges, so they open when the host names one
   * (web-tab-context.ts). The iPhone app frames the host's own origin only: there is none in it. On a phone a tab opens
   * before the origin is read too, and waits for it: a page of its own would be a browser's, without the login.
   */
  const [readOrigin, setPreviewOrigin] = useState<string | null>();
  const previewOrigin = phoneShell() === 'ios' ? null : readOrigin;
  const webTabs = phone ? previewOrigin !== null : !!previewOrigin;

  /**
   * A dev server's page or a static one in a 网页 tab (web-tab-context.ts OpenWebTab). `stay`: an open tab keeps the
   * page it is on (a row of 端口, which names the port alone).
   */
  async function openWebTab(address: string, stay = false) {
    const row = webTab(address);
    if (!webTabs || !row || !(await setCenterPage('conversation'))) return;
    if (session) webTabOpeners.current.set(row.id, session.id);
    dispatchPanes({ type: 'open', row });
    if (!stay) dispatchPanes({ type: 'web-page', id: row.id, path: row.path, reload: true });
  }

  function resizeSidebar(side: SidebarSide, width: number) {
    const value = side === 'left' ? clamp(176, width, 340) : clamp(rightSidebarMin, width, rightMax);
    clientStore.update(side === 'left' ? { leftSidebarWidth: value } : { rightSidebarWidth: value });
  }

  function toggleGroup(key: string) {
    setExpandedGroup(openGroup === key ? null : key);
  }

  function revealInNavigation(row: Session) {
    const place = placed(row);
    const key = groupKey(place);
    if (key) setExpandedGroup(key);
    else setGeneralExpanded(true);
    if (place.workspace) setWorkspacesExpanded(true);
    if (place.deletedWorkspace) clientStore.update({ deletedWorkspacesFolded: false });
  }

  /** `text`: goes after what the session's message box holds, which takes the focus. */
  async function openSession(row: Session, pane = layout.selected, text?: string) {
    if (!(await setCenterPage('conversation'))) return;
    if (connection && text) {
      updateSessionComposer(connection.key, row.id, current => ({ ...current, draft: draftWith(current.draft, text) }));
      focusNewSession.current = row.id;
    }
    revealInNavigation(row);
    dispatchPanes({ type: 'open', row, pane });
    setMobileNav(false);
  }

  /**
   * A browser's sign-in with the host password; the host that serves this page also keeps its UI state. False when
   * 主机设置 was closed meanwhile: closeConnect dropped the sign-in, and nothing of it is kept.
   */
  async function connectWorkstation(secret: string) {
    if (connectInFlight.current || restoring) throw new Error('主机正在连接，请稍候。');
    const attempt = Symbol('connect');
    const dropped = () => connectInFlight.current !== attempt;
    connectInFlight.current = attempt;
    setBusy(true);
    clearConnection();
    try {
      await call(transport, 'disconnect', null);
      if (dropped()) return false;
      const result = await call(transport, 'connect', { address: origin, auth: 'cookie', password: secret });
      if (dropped()) return false;
      await clientStore.load();
      if (dropped()) return false;
      activateConnection(result);
      return true;
    } catch (error) {
      if (dropped()) return false;
      throw error;
    } finally {
      if (!dropped()) {
        connectInFlight.current = undefined;
        setBusy(false);
      }
    }
  }

  async function configure() {
    if (busy) return;
    setModalError('');
    // A sign-in dropped by closeConnect leaves the field alone: it may hold what was typed into 主机设置 since.
    let kept = true;
    try {
      kept = await connectWorkstation(password);
      if (kept) setDialog(undefined);
    } catch (error) { setModalError(errorText(error)); }
    finally { if (kept) setPassword(''); }
  }

  /**
   * 主机设置's ×, Esc: it closes at any time. A sign-in under way only reads, so it stops with it: its
   * requests abort, and a connection it made meanwhile closes.
   */
  function closeConnect() {
    setPassword('');
    setDialog(undefined);
    if (!connectInFlight.current) return;
    connectInFlight.current = undefined;
    setBusy(false);
    clientStore.detach();
    void call(transport, 'disconnect', null).catch(() => undefined);
  }

  /** Settings → 主机's 「退出登录」: a refused sign-out throws, so Settings says why and the connection stays. */
  async function signOut() {
    await transport.signOut();
    clearConnection();
    setComposers(undefined);
    setSettings(undefined);
  }

  /** Reads the session list and the workspaces again; `workspacesChanged` after an operation that changed the workspaces. */
  async function refresh(key: string, workspacesChanged = false) {
    setJobsRevision(value => value + 1);
    void loadWorkspaces(key, workspacesChanged);
    await sessions.refreshList(key);
  }

  // The session list refreshes by pulling past its top (wheel, trackpad or touch).
  // Only a pulled refresh shows the running line: the refreshes after a reply or a workspace change stay quiet.
  const [pulledRefresh, setPulledRefresh] = useState(false);
  const listPull = usePullRefresh(Boolean(connection) && !refreshing, () => {
    if (!connection) return;
    setPulledRefresh(true);
    void refresh(connection.key).finally(() => setPulledRefresh(false));
  });

  /** A new session's directory: the workspace of the pane's session, else the workstation root (design panes.js 'new-session'). */
  function contextCwd(pane: number) {
    const owner = panes.find(item => item.id === pane);
    const active = owner?.tabs.find(tab => tab.id === owner.active);
    const row = isSessionTab(active) ? active : undefined;
    const place = row && placed(row).workspace;
    // A disabled workspace takes no new session: the root does.
    return (place && !disabledPaths.has(place) && place) || root;
  }

  /** 「另起新会话继续」 of a read-only session: a general conversation in the same pane, its draft carrying the gist. */
  async function continueSession(pane: number, draft: string) {
    if (!connection || !startHarness || !(await setCenterPage('conversation'))) return;
    void startSession(root, startHarness, (row, key) => {
      setGeneralExpanded(true);
      focusNewSession.current = row.id;
      dispatchPanes({ type: 'open', row, pane, fallbackToSelected: true });
      updateSessionComposer(key, row.id, current => ({ ...current, draft }));
    });
  }

  /**
   * Design: 「+」 opens a new session tab at once; its Harness can change in the composer until the first message.
   * `first`: the Harness and model it starts with, else this host's usual Harness. `opened` hears of the session.
   */
  async function newSession(pane = layout.selected, cwd = contextCwd(pane), draft?: string, first?: { harness: Harness; requested: HarnessPicks },
    opened?: (row: Session) => void) {
    if (!connection || harnessSetup.loading || !(await setCenterPage('conversation'))) return;
    setDialog(undefined);
    setMobileNav(false);
    if (viewport <= 1000 && (phoneShell() ? phonePanel : drawers.conversation ?? 'closed') !== 'closed') setPanel('closed', 'conversation');
    const harness = first?.harness ?? startHarness;
    if (!harness) {
      toast('没有可用的 Harness，请先在设置中安装');
      openSettings('models', { section: 'install' });
      return;
    }
    void startSession(cwd, harness, (row, key) => {
      if (draft) updateSessionComposer(key, row.id, current => ({ ...current, draft }));
      opened?.(row);
      if (cwd === root) setGeneralExpanded(true);
      else setExpandedGroup(groupKey(placed(row)));
      if (placed(row).workspace) setWorkspacesExpanded(true);
      focusNewSession.current = row.id;
      dispatchPanes({ type: 'open', row, pane, fallbackToSelected: true });
    }, first?.requested);
  }

  /** A new session called `name` for something handed to it: no pane opens it. A failure to start one is told in a toast. */
  async function sessionFor(cwd: string, name: string, first?: { harness: Harness; requested: HarnessPicks }): Promise<Session | undefined> {
    const harness = first?.harness ?? startHarness;
    if (!harness) return void toast('没有可用的 Harness，请先在设置中安装');
    let made: Session | undefined;
    await startSession(cwd, harness, row => { made = row; }, first?.requested);
    // Under another name it does as well.
    if (made) await renameSession(made, name).catch(error => toast(`新会话没有改名：${errorText(error)}`, { tone: 'error' }));
    return made;
  }

  /**
   * Moves an unstarted session's tab and draft to a new session of `harness`, then deletes the left one, which nobody
   * used. A failed delete leaves the new session as it is; the left one stays listed as 「新会话」 and a toast says so.
   */
  function switchHarness(previous: Session, pane: number, harness: Harness) {
    void startSession(previous.cwd, harness, (row, key) => {
      dispatchPanes({ type: 'replace', id: previous.id, row, pane });
      sessionReplaced(previous.id, row.id);
      focusNewSession.current = row.id;
      setComposers(current => {
        const composer = current?.key === key ? current.sessions.get(previous.id) : undefined;
        if (!current || !composer) return current;
        const sessions = new Map(current.sessions);
        sessions.delete(previous.id);
        sessions.set(row.id, { ...composer, pending: undefined });
        return { ...current, sessions };
      });
      return deleteUnused(key, previous);
    });
  }

  /**
   * The sidebar's rows (SessionRows.tsx): `readOnly` rows (a deleted workspace's history) have no 「⋯」 menu, archived
   * ones (the 已归档 list) offer 恢复. Archiving and deleting a running session stop it first.
   */

  return { restoring, layout, filter, setFilter, dialog, erasure, archiving, setShowArchived, settings, phone, clientState, clientStore,
    generalExpanded, setGeneralExpanded, workspacesExpanded, setWorkspacesExpanded, showFilter, setShowFilter, listError,
    refreshing, mobileNav, filterInput, connection, loadWorkspaces, onConversationPage, memoryOpen, workItemsOpen,
    workflowsOpen, aihubOpen, railFolded, foldRail, railTitle, workspaceState, workspaceIndex, removedWorkspaceTitle, root,
    listed, hidden, selected, session, sessionPlace, groupKey, filteredCount, agedCount, term, activity,
    archivedGroups, archivedCount, archiveOpen, directoryRows, deletedRows, generalRows, workspaceGroups, openGroup,
    generalOpen, workspacesOpen, polyforgeOpen, deletedOpen, shownCount, workstationSettings, sessionTitle,
    canCreate, open, openWorkspaceAdd, configureWorkspace, openSettings, showMemory, showWorkItems, showWorkflows,
    showDashboard, showPreview, setPreviewOrigin, webTabs, openWebTab, toggleGroup, openSession, renameSession,
    askArchive, setArchived, archiveSession, publishSession, pulledRefresh, listPull, newSession,
    sessionFor, transport, origin, hosts, connected, adoptWorkspaces,
    setSettings, setSettingsShown, theme, preferences, setJobsRevision, currentConnectionKey, harnessSetup, claude,
    all, sessionFilter, station, localStation, settingsScope, debugVersions, sessionDefaults,
    managedConnections, usersAccess, connections, setTheme, signOut, refresh, appHosts, appHostList, readAppHosts, password, setPassword, dispatchPanes,
    composers, teamUnread, creating, setDialog, nativeRemote, nativeSsh, nativeAvailable, scopeWorkspaces, erasingSession,
    erasing, removeWorktrees, setRemoveWorktrees, addPath, dialogPane, chatSendKey, paneMinWidth, compact,
    chatShowThinking, shownTheme, stateSettled, runningJobs, keptFiles, fileReveal, setFileReveal, terminalRequest,
    setTerminalRequest, setFileWorkspace, toolButtons, focusPanel, forkAttempts, busy, modalError, setMobileNav,
    mobileNavButton, viewport, workItemFocus, setWorkItemFocus, runningJobFocus, setRunningJobFocus, navFromBack,
    setCenterPage, conversations, stationMenu, harnessOptions, reportTeamUnread, panel, panelOpen, butlers,
    jobsOpened, attention, cards, leftWidth, rightMax, rightWidth, shellStyle, removedWorkspaceLabel, registered, placed, panes,
    groupLabel, narrow, erasingRunning, keptWorktrees, currentDirectory, dataScope, dataConnectionAction,
    addWorkspaceAction, dataBlocked, teamUnreadLabel, runningJobsLabel, filesVisible, filesWorkspace, filesPlace, filesKey,
    openInFiles, referenceTarget, openWorkItem, sessionRefs, openTask, pickable,
    updateSessionComposer, openHostDialog, signIn, addedWorkspace, closeMobileNav, setPanel, togglePanel, closePanel,
    previewOrigin, resizeSidebar, configure, closeConnect, readList, eraseSession, recordFork, forkFrom, continueSession,
    switchHarness };
}
