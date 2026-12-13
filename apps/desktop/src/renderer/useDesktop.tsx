import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { matchWorkspace } from '../../../../packages/contract/src/index.ts';
import type { Workspace, WorkspaceIndex } from '../../../../packages/contract/src/index.ts';
import { CommandOutcomeUnknown, effectiveClaude, errorText, harnessLabel, harnessUsable, HostUnavailable, runtimeCapability } from '../../../../packages/contract/src/index.ts';
import type { Connection, Harness, Session, SessionList, SubagentWorktreeState, TaskRow } from '../../../../packages/contract/src/index.ts';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { BrowserTransport } from './browser-transport.ts';
import { clientApp, remoteInstallBridge, useClientWorkstations } from './client-workstations.ts';
import type { NativeSetupSsh } from '../shared/native-remote-bridge.ts';
import { phoneHosts } from './app-hosts.ts';
import { call } from '@polyforge/ui/kit/browser';
import { useAfterOutage } from '@polyforge/ui/kit/browser';
import { connectionLost, placeError } from '@polyforge/ui/kit/browser';
import { butlerCount, useButlers } from './RunPane.tsx';
import type { WorkItemFocus } from './WorkItemsView.tsx';
import { emptyComposer, forkUnknownText } from '@polyforge/ui/session/pane';
import type { ComposerState, ForkAttempt } from '@polyforge/ui/session/pane';
import { useWorkstationSettings } from './SettingsView.tsx';
import { useWorkstationSessionDefaults } from '@polyforge/ui/kit/state';
import { useUpdateNews } from './update-watch.ts';
import { useUsersAccess } from '@polyforge/ui/kit/state';
import { useWorkstationConnections } from '@polyforge/ui/settings/read';
import type { SettingsPage, SettingsPlace, SettingsTarget } from './SettingsView.tsx';
import { rightSidebarMax, rightSidebarMin, shownRightSidebarWidth } from '@polyforge/ui/kit/browser';
import { openInFilesFailure, probeSessionPath, resolveOpenInFiles, targetLine } from '@polyforge/ui/kit/browser';
import type { FileReveal, FilesWorkspace, OpenInFiles } from '@polyforge/ui/kit/browser';
import type { SidebarSide } from '@polyforge/ui/kit/components';
import { initialPaneLayout, isSessionTab, listPanes, reducePanes, restorePaneLayout, savePaneLayout, webTab, webTabId } from '@polyforge/ui/session/model';
import { usePoll } from '@polyforge/ui/kit/browser';
import { useRunningJobs } from '@polyforge/ui/execution';
import { applyDocumentPreferences, terminalPreferences } from '@polyforge/ui/kit/state';
import { useHighDpi } from '@polyforge/ui/kit/browser';
import { useClientState } from '@polyforge/ui/kit/state';
import { filterSessions } from '@polyforge/ui/kit/browser';
import { usePullRefresh } from '@polyforge/ui/kit/browser';
import type { ClientState, SidePanelChoice } from '@polyforge/ui/kit/state';
import { hostBackground, onHostBackground } from '@polyforge/ui/kit/browser';
import { backgroundSessions, sessionActivity, sessionsInView, unread } from '@polyforge/ui/session/model';
import type { TeamQuoteInsertion } from '@polyforge/ui/messaging';
import { installationLabels, useHarnessSetup } from '@polyforge/ui/kit/browser';
import { invalidateSessionOptions } from '@polyforge/ui/kit/browser';
import { onPhone, phoneShell, useBackLayer, usePhone } from '@polyforge/ui/kit/browser';
import { setAppThemeSource, toast, useConfirmAction, useDocumentTheme } from '@polyforge/ui/kit/components';
import { sendQueue } from '@polyforge/ui/session/model';
const autoSignInKey = 'polyforge.signInAgain';
/** How often the sidebar reads the session list while the page is visible. */
const listPollMs = 5_000;
/**
 * The sidebar's workspace read goes again after these waits when it got no answer from the host service (HostUnavailable:
 * a proxy's 502 while the host restarts, a dropped connection), and says so only after the last.
 */
const workspaceRetryMs = [1_000, 2_000, 4_000];

type CenterPage = 'conversation' | 'memory' | 'work-items' | 'workflows' | 'aihub';
type ShellDialog = 'connect' | 'choose' | 'workstation' | 'native-remote' | 'workspace-add' | 'preview';
/**
 * The workspace index of one connection; `index` stays while a reread runs or fails. `lost`: the last read got no answer
 * (the connection bar says so); it goes again once the connection is back.
 */
type WorkspaceRead = { key: string; index?: WorkspaceIndex; error?: string; lost?: true; loading: boolean };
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

/** The drafts whose opening text was put in their conversation's composer: once each, so text the owner cleared stays cleared. */
const openingShown = new Set<string>();

export { workspaceKey, directoryKey, deletedKey, deskTools, phoneTools, panelLabels, panelIcons, directoryLabel, workspaceTags, openingShown };

export function useDesktop({ transport, live }: { transport: BrowserTransport; live: boolean }) {
  const { origin } = transport;
  // The Mac app's hosts; a browser and an older app have none and sign in with the host password.
  const hosts = useClientWorkstations();
  // A phone app's saved hosts for the top bar's host menu; none in a browser, a Mac app
  // or an older phone app, which switches hosts in its own host list only (AND2).
  const [appHosts] = useState(() => phoneShell() ? phoneHosts() : undefined);
  const [connected, setConnection] = useState<Connection>();
  const [restoring, setRestoring] = useState(true);
  const [password, setPassword] = useState('');
  const [layout, dispatchPanes] = useReducer(reducePanes, initialPaneLayout);
  const [composers, setComposers] = useState<{
    key: string; sessions: Map<string, ComposerState>; teamInsertion?: TeamQuoteInsertion;
  }>();
  const [teamUnread, setTeamUnread] = useState(0);
  // Every session's background work as the host's frames report it, for the sidebar's and the tabs' marks.
  const hostWork = useSyncExternalStore(onHostBackground, hostBackground);
  const [created, setCreated] = useState<Session[]>([]);
  const createInFlight = useRef<symbol>(undefined);
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<ShellDialog>();
  const nativeRemote = clientApp()?.nativeRemote;
  const [nativeSsh] = useState<NativeSetupSsh | undefined>(() => {
    const remote = remoteInstallBridge();
    return remote && {
      identity: () => remote.identity(), close: id => remote.close(id),
      connect: input => remote.connect({ ...input, user: input.user ?? 'root', auth: { method: 'key' } }),
    };
  });
  const [nativeAvailable, setNativeAvailable] = useState(false);
  useEffect(() => {
    let active = true;
    void nativeRemote?.available().then(available => { if (active) setNativeAvailable(available); }, () => {});
    return () => { active = false; };
  }, [nativeRemote]);
  const [workspaceRead, setWorkspaceRead] = useState<WorkspaceRead>();
  const workspaceRequest = useRef(0);
  // The data views' workspace signal (useScope): bumped when an operation changed the workspaces, their Cell projects or
  // a Cell's access, and when the workspace index read here changed. The views read again on it; none remounts.
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const workspaceSeen = useRef<{ key?: string; signature?: string }>({});
  const workspaceChanged = useRef(false);
  // The workspace a sidebar dialog acts on, and the directory the add dialog starts from.
  // A session the owner chose to delete for good — from its 「⋯」 menu, or a deleted workspace's read-only one from its
  // 「×」 — (its confirmation), and the 已归档 list in the sidebar.
  // 「删除会话」 asks first; a refusal stays in its dialog (ui/ConfirmAction.tsx).
  const erasure = useConfirmAction<Session>();
  const erasingSession = erasure.subject;
  const erasing = erasure.busy;
  // The worktrees its Pi sub-agents kept, listed in the confirmation, and whether they go with it.
  const [erasingWorktrees, setErasingWorktrees] = useState<{ id: string; rows: readonly SubagentWorktreeState[] }>();
  const [removeWorktrees, setRemoveWorktrees] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [addPath, setAddPath] = useState<string>();
  /** The workspace 添加工作空间 added over 设置: shown there once the add dialog closes. */
  const addedFromSettings = useRef<string>(undefined);
  const dialogPane = useRef(0);
  /** Where 设置 is open; closed while undefined. */
  const [settings, setSettings] = useState<SettingsPlace>();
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
  const [runningJobs, setRunningJobs] = useState<number>();
  const [jobsRevision, setJobsRevision] = useState(0);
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
  const [forkAttempts, setForkAttempts] = useState(() => new Map<string, ForkAttempt>());
  const currentConnectionKey = useRef<string>(undefined);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState('');
  const [listError, setListError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const mobileNavButton = useRef<HTMLButtonElement>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [workItemFocus, setWorkItemFocus] = useState<WorkItemFocus>();
  // The work item the jobs panel shows next (工单's running job), until it did.
  const [runningJobFocus, setRunningJobFocus] = useState<{ wi: string }>();
  // A phone app's side panel, for this visit only: the desktop's saved choices stay as they are (plan-android §4).
  const [phonePanel, setPhonePanel] = useState<Drawer>('closed');
  // The drawer a back press opened from a conversation: the next back press leaves the app instead of closing it.
  const navFromBack = useRef(false);
  // Each center page remembers its own side panel; an unset page uses its default (see `panel`).
  const drawers: Partial<Record<CenterPage, Drawer>> = {
    conversation: clientState.conversationPanel, memory: clientState.memoryPanel, 'work-items': clientState.workItemsPanel,
    workflows: clientState.workflowsPanel, aihub: clientState.dashboardPanel,
  };
  const [centerPage, setCenterPage] = useState<CenterPage>('conversation');
  const conversations = useRef<HTMLDivElement>(null);
  const focusNewSession = useRef<string>(undefined);
  const request = useRef(0);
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

  const clearConnection = useCallback(() => {
    ++request.current;
    currentConnectionKey.current = undefined;
    clientStore.detach();
    setConnection(undefined);
    dispatchPanes({ type: 'reset' });
    setComposers(undefined);
    setTeamUnread(0);
    setCreated([]);
    createInFlight.current = undefined;
    setCreating(false);
    setFilter('');
    setExpandedGroup(undefined);
    setGeneralExpanded(true);
    setWorkspacesExpanded(true);
    ++workspaceRequest.current;
    setWorkspaceRead(undefined);
    restoredView.current = undefined;
    setRunningJobs(undefined);
    setListError('');
    setRefreshing(false);
    setShowArchived(false);
    erasure.cancel();
  }, [clientStore]); // eslint-disable-line react-hooks/exhaustive-deps

  const expireConnection = useCallback((key: string) => {
    if (currentConnectionKey.current !== key) return;
    clearConnection();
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
  const connection = connected && claude && claude !== connected.claude ? { ...connected, claude } : connected;
  const installationBlock = (id: Harness) => {
    if (harnessSetup.pending?.includes(id)) return installationLabels.installing;
    if (harnessSetup.installErrors?.[id]) return installationLabels.failed;
    const row = harnessSetup.rows?.find(row => row.id === id);
    // An update runs beside the installed Harness (the host reports it as installing): sessions still start.
    return row && !harnessUsable(row) ? installationLabels[row.state] : undefined;
  };
  const piBlock = installationBlock('pi');
  const claudeBlock = installationBlock('claude');
  const claudeDisabled = Boolean(claudeBlock || connection?.claude !== 'available');
  /** The Harness a new session starts with: pi, else Claude Code when only it can run. */
  const startHarness: Harness | undefined = !piBlock ? 'pi' : !claudeDisabled ? 'claude' : undefined;
  const harnessOptions = [
    { id: 'pi', label: 'pi', blocked: piBlock },
    { id: 'claude', label: harnessLabel('claude'), blocked: claudeBlock ?? (claudeDisabled ? '不可用' : undefined) },
  ] as const;

  const activateConnection = useCallback((result: Connection) => {
    currentConnectionKey.current = result.key;
    setConnection(result);
    setComposers({ key: result.key, sessions: new Map() });
    setTeamUnread(0);
    // Reopen the last panes and tabs of this workstation; sessions that are gone are skipped.
    const restored = restorePaneLayout(clientStore.snapshot().paneLayout, new Map(result.list.sessions.map(row => [row.id, row])));
    if (restored) dispatchPanes({ type: 'restore', layout: restored });
    restoredView.current = result.key;
  }, [clientStore]);

  const reportTeamUnread = useCallback((count: number) => {
    if (currentConnectionKey.current === connection?.key) setTeamUnread(count);
  }, [connection?.key]);

  /**
   * Takes a workspace index of connection `key`. The data views hear of it when it differs from the last one of the same
   * connection (their first read is their own) or when `changed` says an operation changed what they read.
   */
  const takeWorkspaces = useCallback((key: string, index: WorkspaceIndex | undefined, changed: boolean) => {
    const signature = index && JSON.stringify(index);
    const seen = workspaceSeen.current;
    if (signature !== undefined) workspaceSeen.current = { key, signature };
    workspaceChanged.current = false;
    if (changed || (signature !== undefined && seen.key === key && seen.signature !== signature)) setWorkspaceRevision(value => value + 1);
  }, []);

  /**
   * Reads the workspace index; `changed` after an operation that changed the workspaces or a Cell. A later read that
   * supersedes this one still carries the change.
   */
  const loadWorkspaces = useCallback(async (key: string, changed = false) => {
    const revision = ++workspaceRequest.current;
    if (changed) workspaceChanged.current = true;
    const keep = (current?: WorkspaceRead) => current?.key === key ? current.index : undefined;
    setWorkspaceRead(current => ({ key, index: keep(current), loading: true }));
    for (let attempt = 0; ; attempt++) {
      try {
        const index = await call(transport, 'workspaces', { key });
        if (workspaceRequest.current !== revision) return;
        setWorkspaceRead({ key, index, loading: false });
        takeWorkspaces(key, index, workspaceChanged.current);
        return;
      } catch (error) {
        if (workspaceRequest.current !== revision) return;
        if (error instanceof HostUnavailable && attempt < workspaceRetryMs.length) {
          // A newer read or another connection (clearConnection) moves the revision on and ends this one.
          await new Promise(resolve => window.setTimeout(resolve, workspaceRetryMs[attempt]));
          if (workspaceRequest.current !== revision) return;
          continue;
        }
        const lost = connectionLost(error);
        setWorkspaceRead(current => ({ key, index: keep(current), ...(lost ? { lost: true as const } : { error: errorText(error) }), loading: false }));
        takeWorkspaces(key, undefined, workspaceChanged.current);
        return;
      }
    }
  }, [transport, takeWorkspaces]);

  useEffect(() => {
    if (connected?.key) void loadWorkspaces(connected.key);
  }, [connected?.key, loadWorkspaces]);
  const workspacesLost = workspaceRead?.lost ? workspaceRead.key : undefined;
  const workspaceOutage = useAfterOutage();
  useEffect(() => { if (workspacesLost) workspaceOutage.lost(); }, [workspacesLost, workspaceOutage.lost]);
  useEffect(() => {
    if (workspacesLost && workspacesLost === connected?.key) void loadWorkspaces(workspacesLost);
  }, [workspaceOutage.again]);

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

  const readRunning = async (signal: AbortSignal) => {
    const key = connection?.key;
    if (!key) return;
    const count = await call(transport, 'runningJobs', { key }).catch(() => undefined);
    if (!signal.aborted) setRunningJobs(count ?? undefined);
  };
  useRunningJobs(live && !!connection, readRunning, jobsRevision);
  usePoll(signal => !live && readRunning(signal), !live && connection?.key ? 60_000 : undefined, [live, connection?.key, transport, jobsRevision]);

  useEffect(() => {
    if (viewport > 760) setMobileNav(false);
  }, [viewport]);

  useEffect(() => {
    if (showFilter) filterInput.current?.focus();
  }, [showFilter]);

  const onConversationPage = centerPage === 'conversation';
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
  // The butlers' questions and stopped butlers count on the 运行态 button; the panel's tabs show the same read.
  const butlers = useButlers(!live && Boolean(connection), panelOpen && panel === 'jobs');
  const [pendingCount, setPendingCount] = useState(0);
  const attention = connection ? live ? pendingCount : butlerCount(butlers) : 0;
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
  const workspaceState = connection && workspaceRead?.key === connection.key ? workspaceRead : undefined;
  const workspaceIndex = workspaceState?.index;
  const removedWorkspaceLabel = '已注销';
  const removedWorkspaceTitle = `${removedWorkspaceLabel}的工作空间`;
  const registered = workspaceIndex?.workspaces ?? [];
  const runWorkspaces = useMemo(() => registered.filter(item => !item.disabled).map(item => item.path), [registered]);

  // The workstation root: general conversations run there (GET /api/sessions defaultCwd).
  const root = connection?.list.defaultCwd || workspaceIndex?.root || '/workspace';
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
  const panes = listPanes(layout.tree);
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
  // A session shown in a pane on the conversation page is in view: its messages are seen as they arrive (pi-web's
  // selected session is never marked unread). The sidebar's rows and the panes' tabs read one mark per session id.
  const narrow = viewport <= 700;
  const inView = sessionsInView(panes, { page: onConversationPage, narrow: narrow || phone, selected: layout.selected });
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
  // Deleting a running session stops it first (pi-web): its confirmation says so.
  const erasingRunning = Boolean(erasingSession && (running.has(erasingSession.id) || awaiting.has(erasingSession.id)));
  // A host that cannot list them leaves the confirmation as it was: nothing removed.
  const erasingKey = erasingSession && erasingSession.harness === 'pi' && connection ? connection.key : undefined;
  useEffect(() => {
    setRemoveWorktrees(false);
    if (!erasingSession || !erasingKey) return;
    let live = true;
    const { id } = erasingSession;
    call(transport, 'sessionWorktrees', { key: erasingKey, id }).then(rows => { if (live) setErasingWorktrees({ id, rows }); }, () => undefined);
    return () => { live = false; };
  }, [erasingSession, erasingKey, transport]);
  const keptWorktrees = erasingSession && erasingWorktrees?.id === erasingSession.id ? erasingWorktrees.rows : [];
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
  // The Mac app's name for this host (its list), else 本机 or the host and port.
  const station = hosts?.current?.name ?? stationLabel(origin);
  const localStation = hosts?.current ? hosts.current.local : origin === LOCAL_ORIGIN;
  const currentDirectory = session?.cwd ? directoryLabel(session.cwd) : undefined;
  const sessionWorkspace = sessionPlace?.workspace ?? undefined;
  // The data views start from the current session's workspace; without one their ScopePicker falls back to the
  // workspace it keeps in the client state (`dataWorkspace`, read and written only there), then the first.
  const dataScope = useMemo(() => ({ workspace: sessionWorkspace }), [sessionWorkspace]);
  const settingsScope = connection?.key;
  // One settings snapshot per connection, read on connecting: the brand's host version and the settings dialog share it
  // (the dialog no longer reads again when it opens); writes, a version check and the dialog's refresh buttons renew it.
  const workstationSettings = useWorkstationSettings(settingsScope, Boolean(connection));
  // The brand's newer-version mark (update-watch.ts): in the Mac app, the app's own newer release.
  const updateNews = useUpdateNews();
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
  // The data pages' 「尚未添加工作空间」 empty state opens the same dialog as the sidebar's 「+」.
  // Adding a workspace is a desktop's: a phone's empty state says so instead.
  const addWorkspaceAction = connection && !phone ? () => openWorkspaceAdd() : undefined;
  const connectPolyforgeHint = restoring ? '正在检查主机登录状态…' : '请先登录主机。';
  // The data pages and panels (工单, 记忆, 团队消息) need a signed-in host.
  const dataBlocked = !connection ? connectPolyforgeHint : undefined;
  const teamUnreadLabel = !dataBlocked && teamUnread ? `${teamUnread} 条未读` : undefined;
  const runningJobsLabel = [runningJobs ? `${runningJobs} 个工单进行中` : '', attention ? `${attention} 件待你处理` : '']
    .filter(Boolean).join('，') || undefined;
  const filesVisible = panelOpen && panel === 'files';
  const filesWorkspace = session && fileWorkspace?.sessionId === session.id ? fileWorkspace : undefined;
  // What the files panel reads: the session's directory, or that workspace's folder by its place id.
  const filesPlace = filesWorkspace?.id ?? session?.id;
  const filesKey = JSON.stringify([connection?.key, layout.selected, session?.id, session?.cwd, filesWorkspace?.id]);
  // 「在文件浏览器里打开」 (open-in-files.ts, lanes/D29/FILEIDE/interface.md): the page's one entry, the same function for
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
  // A deleted workspace's session is read-only, as an archived one: nothing is quoted or referenced into it.
  const readOnlySession = !session || session.archived || Boolean(sessionPlace?.deletedWorkspace);
  const quoteTarget = connection && session && !readOnlySession && onConversationPage
    && !runtimeCapability(session.harness, connection.claude) ? session : undefined;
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
      // A draft it opens with (在会话里建) is continued at its end.
      box?.setSelectionRange(box.value.length, box.value.length);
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
  // 已归档 list first), an overlaid side panel, a detail's 「返回列表」, a data page, then a conversation opens the
  // session list, from which the next press leaves the app.
  useBackLayer('drawer', mobileNav, () => {
    if (archiveOpen) setShowArchived(false);
    else if (navFromBack.current) return false;
    else closeMobileNav();
  });
  useBackLayer('panel', panelOpen && viewport <= 1000, closePanel);
  useBackLayer('page', !onConversationPage, () => setCenterPage('conversation'));
  useBackLayer('session', onConversationPage && viewport <= 760 && Boolean(session) && !mobileNav, () => {
    navFromBack.current = true;
    setMobileNav(true);
  });

  function quoteTeamMessage(text: string) {
    if (dataBlocked || !connection || !quoteTarget || currentConnectionKey.current !== connection.key) return;
    const receipt = Symbol();
    setComposers(current => {
      if (current?.key !== connection.key) return current;
      const previous = current.sessions.get(quoteTarget.id) ?? emptyComposer;
      const separator = !previous.draft || previous.draft.endsWith('\n\n') ? '' : previous.draft.endsWith('\n') ? '\n' : '\n\n';
      const draft = previous.draft + separator + text;
      const teamInsertion = { receipt, inserted: draft.length <= 100_000 };
      if (!teamInsertion.inserted) return { ...current, teamInsertion };
      const sessions = new Map(current.sessions);
      sessions.set(quoteTarget.id, { ...previous, draft });
      return { ...current, sessions, teamInsertion };
    });
    return receipt;
  }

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

  /** 添加工作空间; `path` a directory it opens on. From 设置 (`over`) it opens over the dialog, which then shows the new one. */
  function openWorkspaceAdd(path?: string, over = false) {
    if (!over) setSettings(undefined);
    setMobileNav(false);
    setModalError('');
    setAddPath(path);
    addedFromSettings.current = undefined;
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
    if (which === 'jobs') setJobsRevision(revision => revision + 1);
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
   * The host's preview origin, as the rail's 端口 reads it with the port list (PreviewDialog.tsx): 网页 tabs load a dev
   * page there, another origin than this page, so they open on a desktop — a browser or the Mac app, whose bridges sit
   * on this page's window — when the host names one, never on a phone (web-tab-context.ts).
   */
  const [previewOrigin, setPreviewOrigin] = useState<string | null>();
  const webTabs = !phone && !!previewOrigin;

  /**
   * 端口 (desktop only): a dev server's page in a 网页 tab (WebTab.tsx) — the port's open tab, else
   * a new one in the selected pane. A path (a reply's link) moves that tab's page there; none keeps where it is.
   */
  function openWebTab(port: number, path?: string) {
    if (!webTabs) return;
    dispatchPanes({ type: 'open', row: webTab(port, path) });
    if (path !== undefined) dispatchPanes({ type: 'web-page', id: webTabId(port), path });
    setCenterPage('conversation');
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

  function openSession(row: Session, pane = layout.selected) {
    revealInNavigation(row);
    dispatchPanes({ type: 'open', row, pane });
    setCenterPage('conversation');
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
    setSettings(undefined);
  }

  /** Reads the session list and the workspaces again; `workspacesChanged` after an operation that changed the workspaces. */
  async function refresh(key: string, workspacesChanged = false) {
    const revision = ++request.current;
    setRefreshing(true);
    setListError('');
    setJobsRevision(value => value + 1);
    void loadWorkspaces(key, workspacesChanged);
    try {
      const result = await call(transport, 'list', { key });
      if (request.current !== revision) return;
      takeList(key, result);
    } catch (error) { if (request.current === revision) setListError(placeError(error)); }
    finally { if (request.current === revision) setRefreshing(false); }
  }

  /** A session list read of connection `key`: the sidebar, the rows not listed yet and the open tabs follow it. */
  function takeList(key: string, result: SessionList) {
    const byId = new Map(result.sessions.map(row => [row.id, row]));
    setConnection(current => current?.key === key ? { ...current, list: result } : current);
    setCreated(current => current.filter(item => !byId.has(item.id)));
    dispatchPanes({ type: 'refresh', rows: byId });
  }

  // Like pi-web's running poll (2.5 s), the sidebar reads the session list every 5 s while the page is visible, and at
  // once when it shows again: a run another window started, its end and new messages show without a refresh. A session
  // shown on this page reads it at once when it starts or stops running or waiting for an answer (SessionView
  // onActivity), so a short reply's spinner shows too. A read that changed nothing changes nothing; a refresh started
  // meanwhile wins.
  const latestList = useRef<SessionList>(undefined);
  latestList.current = connection?.list;
  const takeListRef = useRef(takeList);
  takeListRef.current = takeList;
  async function readList(key: string, signal?: AbortSignal) {
    const revision = request.current;
    try {
      const result = await call(transport, 'list', { key });
      if (signal?.aborted || request.current !== revision || currentConnectionKey.current !== key) return;
      // The list reads again: a refresh's failure (the network, a host restarting) no longer stands.
      setListError('');
      if (JSON.stringify(result) !== JSON.stringify(latestList.current)) takeListRef.current(key, result);
    } catch { /* the next read or a refresh tries again */ }
  }
  usePoll(async signal => {
    if (connection?.key) await readList(connection.key, signal);
  }, connection?.key ? listPollMs : undefined, [connection?.key, transport], false);

  /** Changes one listed session in place (its name, its archive mark, how far it was seen); its open tabs follow. */
  function patchSession(key: string, id: string, change: Partial<Session>) {
    const update = (row: Session) => row.id === id ? { ...row, ...change } : row;
    setConnection(current => current?.key === key
      ? { ...current, list: { ...current.list, sessions: current.list.sessions.map(update) } } : current);
    setCreated(current => current.map(update));
    const tab = panes.flatMap(pane => pane.tabs).find(row => row.id === id && isSessionTab(row));
    if (isSessionTab(tab) && !('seenAt' in change)) dispatchPanes({ type: 'refresh', rows: new Map([[id, update(tab)]]) });
  }

  // The messages of a session in view are seen: the host records how far (`seenAt`), so the green dot stays off on
  // every page of this login, and a later message in a session out of view turns it on.
  const seenSent = useRef(new Map<string, number>());
  const inViewKey = [...inView].join(' ');
  useEffect(() => {
    if (!connection) return;
    const { key } = connection;
    for (const row of connection.list.sessions) {
      if (!inView.has(row.id) || !unread(row)) continue;
      const at = row.lastMessageAt!;
      if ((seenSent.current.get(row.id) ?? 0) >= at) continue;
      seenSent.current.set(row.id, at);
      patchSession(key, row.id, { seenAt: at });
      // A refused or lost write is tried again when a later list read still shows the row unread.
      void call(transport, 'markSessionSeen', { key, id: row.id, at }).catch(() => {
        if (seenSent.current.get(row.id) === at) seenSent.current.delete(row.id);
      });
    }
  }, [connection?.key, connection?.list, inViewKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 重命名 in place: the name the host lists shows at once; a refusal stays under the field (inline.tsx). */
  async function renameSession(row: Session, name: string) {
    if (!connection) return;
    const key = connection.key;
    const title = await call(transport, 'renameSession', { key, id: row.id, name });
    if (currentConnectionKey.current === key) patchSession(key, row.id, { title });
  }

  /** 归档 (`archived`) or 恢复 a session; an open tab stays open, read only while archived. */
  async function archiveSession(row: Session, archived: boolean) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'archiveSession', { key, id: row.id, archived });
      if (currentConnectionKey.current === key) patchSession(key, row.id, { archived });
    } catch (error) {
      if (currentConnectionKey.current === key) toast(`${archived ? '归档' : '恢复'}会话失败：${errorText(error)}`, { tone: 'error' });
    }
  }

  /** Deletes a session for good after its confirmation: its tabs close and it leaves the lists. */
  async function eraseSession(row: Session) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'deleteSessionWithHistory', { key, id: row.id, ...(removeWorktrees && keptWorktrees.length ? { removeWorktrees: true } : {}) });
    } catch (error) {
      // Another host is shown by now: its page says nothing of this one's refusal.
      if (currentConnectionKey.current !== key) return;
      throw error;
    }
    if (currentConnectionKey.current !== key) return;
    for (const pane of panes) if (pane.tabs.some(tab => tab.id === row.id)) dispatchPanes({ type: 'close-tab', pane: pane.id, id: row.id });
    setCreated(current => current.filter(item => item.id !== row.id));
    setConnection(current => current?.key === key
      ? { ...current, list: { ...current.list, sessions: current.list.sessions.filter(item => item.id !== row.id) } } : current);
  }

  // The session list refreshes by pulling past its top (wheel, trackpad or touch).
  // Only a pulled refresh shows the running line: the refreshes after a reply or a workspace change stay quiet.
  const [pulledRefresh, setPulledRefresh] = useState(false);
  const listPull = usePullRefresh(Boolean(connection) && !refreshing, () => {
    if (!connection) return;
    setPulledRefresh(true);
    void refresh(connection.key).finally(() => setPulledRefresh(false));
  });

  function recordFork(source: string, attempt?: ForkAttempt) {
    setForkAttempts(current => {
      const next = new Map(current);
      if (attempt) next.set(source, attempt);
      else next.delete(source);
      return next;
    });
  }

  /** 「新会话」 from a user message: a new session holding the history before it, opened in a new tab of the same pane. */
  async function forkFrom(session: Session, pane: number, entryId: string) {
    if (!connection) return;
    const key = connection.key;
    const source = session.id;
    if (forkAttempts.has(source)) return;
    recordFork(source, { phase: 'submitting', entryId });
    let row: Session;
    try {
      // A rejected IPC call can also lose a reply after the POST was sent.
      const reply = await transport.call('fork', { key, id: session.id, entryId }).catch(cause => {
        throw new CommandOutcomeUnknown(forkUnknownText, { cause });
      });
      if (!reply.ok) {
        if (reply.outcome === 'unknown') throw new CommandOutcomeUnknown(reply.error);
        throw new Error(reply.error);
      }
      row = reply.value;
    } catch (error) {
      if (error instanceof CommandOutcomeUnknown) {
        recordFork(source, { phase: 'unknown', entryId });
        return;
      }
      recordFork(source);
      throw error;
    }
    recordFork(source);
    if (currentConnectionKey.current !== key) return;
    setCreated(current => [row, ...current.filter(item => item.id !== row.id)]);
    openSession(row, pane);
    setFilter('');
    void refresh(key);
  }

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
  function continueSession(pane: number, draft: string) {
    if (!connection || !startHarness) return;
    setCenterPage('conversation');
    void startSession(root, startHarness, (row, key) => {
      setGeneralExpanded(true);
      focusNewSession.current = row.id;
      dispatchPanes({ type: 'open', row, pane, fallbackToSelected: true });
      updateSessionComposer(key, row.id, current => ({ ...current, draft }));
    });
  }

  /**
   * Starts a session of `harness` in `cwd`. The workstation creates a session when asked (POST /api/agent/new), so its
   * first message can only go to that session's Harness. The next session can start once this one is placed; the list
   * is read again when `run`'s follow-up (which never throws) is done.
   */
  async function startSession(cwd: string, harness: Harness, run: (row: Session, key: string) => void | Promise<void>) {
    if (!connection || createInFlight.current) return;
    const key = connection.key;
    const attempt = Symbol();
    createInFlight.current = attempt;
    setCreating(true);
    let followUp: void | Promise<void>;
    try {
      const row = { ...await call(transport, 'create', { key, cwd, harness }), title: cwd === root ? '新对话' : '新会话' };
      if (currentConnectionKey.current !== key) return;
      setCreated(current => [row, ...current]);
      followUp = run(row, key);
      setFilter('');
    } catch (error) {
      if (currentConnectionKey.current === key) toast(`新建会话失败：${errorText(error)}`, { tone: 'error' });
      return;
    } finally {
      if (createInFlight.current === attempt) {
        createInFlight.current = undefined;
        setCreating(false);
      }
    }
    await followUp;
    if (currentConnectionKey.current === key) void refresh(key);
  }

  /** Design: 「+」 opens a new session tab at once; its Harness can change in the composer until the first message. */
  function newSession(pane = layout.selected, cwd = contextCwd(pane), draft?: string) {
    if (!connection || harnessSetup.loading) return;
    setDialog(undefined);
    setCenterPage('conversation');
    setMobileNav(false);
    if (viewport <= 1000 && drawers.conversation && drawers.conversation !== 'closed') setPanel('closed', 'conversation');
    if (!startHarness) {
      toast('没有可用的 Harness，请先在设置中安装');
      openSettings('models', { section: 'install' });
      return;
    }
    void startSession(cwd, startHarness, (row, key) => {
      if (draft) updateSessionComposer(key, row.id, current => ({ ...current, draft }));
      if (cwd === root) setGeneralExpanded(true);
      else setExpandedGroup(groupKey(placed(row)));
      if (placed(row).workspace) setWorkspacesExpanded(true);
      focusNewSession.current = row.id;
      dispatchPanes({ type: 'open', row, pane, fallbackToSelected: true });
    });
  }

  /**
   * Moves an unstarted session's tab and draft to a new session of `harness`, then deletes the left one, which nobody
   * used. A failed delete leaves the new session as it is; the left one stays listed as 「新会话」 and a toast says so.
   */
  function switchHarness(previous: Session, pane: number, harness: Harness) {
    void startSession(previous.cwd, harness, (row, key) => {
      dispatchPanes({ type: 'replace', id: previous.id, row, pane });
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

  /** Deletes a session nobody used. It leaves the lists at once; the next list read shows it again if it stayed. */
  async function deleteUnused(key: string, session: Session) {
    setCreated(current => current.filter(item => item.id !== session.id));
    setConnection(current => current?.key === key
      ? { ...current, list: { ...current.list, sessions: current.list.sessions.filter(item => item.id !== session.id) } } : current);
    try {
      await call(transport, 'deleteSession', { key, id: session.id });
    } catch (error) {
      if (currentConnectionKey.current === key) toast(`空会话删除失败：${errorText(error)}`);
    }
  }

  /**
   * The sidebar's rows (SessionRows.tsx): `readOnly` rows (a deleted workspace's history) have no 「⋯」 menu, archived
   * ones (the 已归档 list) offer 恢复. Archiving and deleting wait until the session stops (pi-web hides archive then).
   */

  return { restoring, layout, filter, setFilter, dialog, erasure, setShowArchived, settings, phone, clientState, clientStore,
    generalExpanded, setGeneralExpanded, workspacesExpanded, setWorkspacesExpanded, showFilter, setShowFilter, listError,
    refreshing, mobileNav, filterInput, connection, loadWorkspaces, onConversationPage, memoryOpen, workItemsOpen,
    workflowsOpen, aihubOpen, railFolded, foldRail, railTitle, workspaceState, workspaceIndex, removedWorkspaceTitle, root,
    listed, hidden, selected, session, sessionPlace, running, awaiting, groupKey, filteredCount, agedCount, term, activity,
    archivedGroups, archivedCount, archiveOpen, directoryRows, deletedRows, generalRows, workspaceGroups, openGroup,
    generalOpen, workspacesOpen, polyforgeOpen, deletedOpen, shownCount, workstationSettings, updateNews, sessionTitle,
    canCreate, open, openWorkspaceAdd, configureWorkspace, openSettings, showMemory, showWorkItems, showWorkflows,
    showDashboard, showPreview, setPreviewOrigin, webTabs, openWebTab, toggleGroup, openSession, renameSession,
    archiveSession, pulledRefresh, listPull, newSession, transport, origin, hosts, connected, setWorkspaceRead,
    workspaceRequest, setSettings, theme, preferences, setJobsRevision, currentConnectionKey, harnessSetup, claude,
    takeWorkspaces, all, sessionFilter, station, localStation, settingsScope, debugVersions, sessionDefaults,
    managedConnections, usersAccess, connections, setTheme, signOut, refresh, appHosts, password, setPassword, dispatchPanes,
    composers, teamUnread, creating, setDialog, nativeRemote, nativeSsh, nativeAvailable, workspaceRevision, erasingSession,
    erasing, removeWorktrees, setRemoveWorktrees, addPath, addedFromSettings, dialogPane, chatSendKey, paneMinWidth, compact,
    chatShowThinking, shownTheme, stateSettled, runningJobs, keptFiles, fileReveal, setFileReveal, terminalRequest,
    setTerminalRequest, setFileWorkspace, toolButtons, focusPanel, forkAttempts, busy, modalError, setMobileNav,
    mobileNavButton, viewport, workItemFocus, setWorkItemFocus, runningJobFocus, setRunningJobFocus, navFromBack,
    setCenterPage, conversations, request, stationMenu, harnessOptions, reportTeamUnread, panel, panelOpen, butlers,
    attention, setPendingCount, leftWidth, rightMax, rightWidth, shellStyle, removedWorkspaceLabel, registered, runWorkspaces, placed, panes,
    groupLabel, narrow, erasingRunning, keptWorktrees, currentDirectory, sessionWorkspace, dataScope, dataConnectionAction,
    addWorkspaceAction, dataBlocked, teamUnreadLabel, runningJobsLabel, filesVisible, filesWorkspace, filesPlace, filesKey,
    openInFiles, quoteTarget, referenceTarget, openWorkItem, sessionRefs, openTask, pickable, quoteTeamMessage,
    updateSessionComposer, openHostDialog, signIn, addedWorkspace, closeMobileNav, setPanel, togglePanel, closePanel,
    previewOrigin, resizeSidebar, configure, closeConnect, readList, eraseSession, recordFork, forkFrom, continueSession,
    switchHarness };
}
