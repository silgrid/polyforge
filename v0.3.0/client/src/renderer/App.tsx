import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { CommandOutcomeUnknown, effectiveClaude, errorText, harnessLabel, runtimeCapability } from '../shared/contract.ts';
import type { AuthMode, Config, Connection, ForkAnchor, Harness, Session, Transport } from '../shared/contract.ts';
import { matchWorkspace } from '../shared/workspaces.ts';
import type { Workspace, WorkspaceIndex } from '../shared/workspaces.ts';
import { validWorkItem } from '../shared/jobs-wire.ts';
import { AIHubView, aiHubPath } from './AIHubView.tsx';
import type { BrowserTransport } from './browser-transport.ts';
import { call } from './transport.ts';
import { FileExplorer } from './FileExplorer.tsx';
import { JobsPane } from './JobsPane.tsx';
import { MemoryView } from './MemoryView.tsx';
import { WorkItemsView } from './WorkItemsView.tsx';
import { emptyComposer, SessionView, toggleReference } from './SessionView.tsx';
import type { ComposerState } from './SessionView.tsx';
import { forkUnknownText, SessionFork } from './SessionFork.tsx';
import type { ForkAttempt } from './SessionFork.tsx';
import { SettingsOnboarding, SettingsVersionPopover, SettingsView, useWorkstationSettings } from './SettingsView.tsx';
import { useWorkstationSessionDefaults } from './settings/workstation-settings-client.ts';
import { useWorkstationConnections } from './settings/workstation-connections-client.ts';
import type { SettingsEntry, SettingsWorkstationInput } from './SettingsView.tsx';
import { SidebarResize } from './SidebarResize.tsx';
import type { SidebarSide } from './SidebarResize.tsx';
import { SessionPanes } from './SessionPanes.tsx';
import { initialPaneLayout, listPanes, reducePanes, restorePaneLayout, savePaneLayout } from './pane-layout.ts';
import { applyDocumentPreferences, mergePreferences } from './shell-preferences.ts';
import { useClientState, withFileTree } from './client-state.ts';
import { filterSessions } from './session-filter.ts';
import { usePullRefresh } from './pull-refresh.ts';
import { WorkspaceAdd, WorkspaceInit, WorkspaceRemove, WorkspaceRename } from './WorkspaceAdd.tsx';
import type { ClientState, SidePanelChoice } from './client-state.ts';
import { TeamMessages } from './TeamMessages.tsx';
import type { TeamQuoteInsertion } from './TeamMessages.tsx';
import { WorkspaceShell } from './WorkspaceShell.tsx';
import { installationLabels, useHarnessSetup } from './useHarnessSetup.ts';
import { Button, Dialog, Field, setAppThemeSource, toast, useDocumentTheme } from './ui/index.ts';
import './app-shell.css';

// Only the transport that connects to a workstation other than the page's own (the test fixture)
// keeps the endpoints it may connect to; it needs them before any workstation is reachable.
const addressKey = 'polyforge.workstation.address';
const stationNamesKey = 'polyforge.workstation.names';

type CenterPage = 'conversation' | 'memory' | 'work-items';
type ShellDialog = 'connect' | 'choose' | 'workspace-add' | 'workspace-rename' | 'workspace-remove' | 'workspace-init';
/** The workspace index of one connection; `index` stays while a reread runs or fails. */
type WorkspaceRead = { key: string; index?: WorkspaceIndex; error?: string; loading: boolean };
/** A sidebar group: `w:<path>` a workspace, `d:<cwd>` an uninitialized directory. */
const workspaceKey = (path: string) => `w:${path}`;
const directoryKey = (cwd: string) => `d:${cwd}`;
// The workstation keeps each page's side panel choice under its own key.
const panelKeys = { conversation: 'conversationPanel', memory: 'memoryPanel', 'work-items': 'workItemsPanel' } as const satisfies
  Record<CenterPage, keyof ClientState>;

type Drawer = SidePanelChoice;
type SidePanel = Exclude<Drawer, 'closed'>;
const panelLabels = { jobs: '工单', messages: '团队消息', files: '文件', shell: 'Shell' } as const;
const panelIcons = { jobs: 'jobs', messages: 'message', files: 'folder', shell: 'terminal' } as const;
type ForkDialog = { key: string; id: string; source: string; pane: number };
const forkSource = (address: string, id: string) => JSON.stringify([address, id]);

const icons = {
  brand: 'M8 1.6 14 5v6l-6 3.4L2 11V5L8 1.6ZM2 5l6 3.5L14 5M8 8.5v5.9M5 3.3l6 3.5',
  station: 'M2 2.8h12v8.1H2zM8 11v2.2m-3 0h6',
  jobs: 'M4 5v6m2-2.7c3.2 0 5-1.7 5-3.3M4 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm0 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm7-9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
  folder: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8z',
  session: 'M2.4 2.8h11.2v8.1H6l-3.6 2.2V2.8Zm3 3.1h5.2M5.4 8h3.8',
  plus: 'M8 3.4v9.2M3.4 8h9.2',
  close: 'm4.5 4.5 7 7m0-7-7 7',
  chevron: 'm4.5 6.5 3.5 3 3.5-3',
  refresh: 'M13.3 6.4a5.5 5.5 0 1 0-.7 4.4m.7-7.4v3.2H10',
  settings: 'M2 4h12m-12 4h12M2 12h12M6 2.4v3.2m4 .8v3.2M5 10.4v3.2',
  menu: 'M2 4h12M2 8h12M2 12h12',
  message: 'M2.5 2.5h11v8H6l-3.5 3v-11Zm3 3h5m-5 2.5h3',
  terminal: 'M1.5 3h13v10h-13zM4 5.5 6.5 8 4 10.5M8.5 10.5h3',
  grid: 'M3 3h3.5v3.5H3zM9.5 3H13v3.5H9.5zM3 9.5h3.5V13H3zM9.5 9.5H13V13H9.5z',
  moon: 'M13.6 9.4A5.8 5.8 0 0 1 6.6 2.4a5.8 5.8 0 1 0 7 7Z',
  sun: 'M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.5 1.5m7 7L13 13M3 13l1.5-1.5m7-7L13 3',
  arrow: 'M2.5 8h10.8M9.5 4.5 13 8l-3.5 3.5',
  check: 'm3 8 3.5 3.5L13 5',
  search: 'M7 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm3-1 3 3',
  back: 'M13.5 8H2.7m3.8-3.5L3 8l3.5 3.5',
  link: 'm6.5 9.5 3-3M6 5.5l1.5-1.5a2.8 2.8 0 1 1 4 4L10 9.5m0 1L8.5 12a2.8 2.8 0 1 1-4-4L6 6.5',
  more: 'M3.6 8h.01M8 8h.01M12.4 8h.01',
  workspace: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8zM5 9h6',
};

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

function savedAddress() {
  try { return localStorage.getItem(addressKey) ?? ''; } catch { return ''; }
}

function savedStationNames(): Record<string, string> {
  try {
    const entries = JSON.parse(localStorage.getItem(stationNamesKey) ?? '{}');
    return Object.fromEntries(Object.entries(entries).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

function stationLabel(address: string) {
  try {
    const { hostname, host } = new URL(address);
    return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? '本机' : host;
  } catch { return address; }
}

function directoryLabel(path: string) {
  return path.split(/[/\\]+/).filter(Boolean).at(-1) || path;
}

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

/** A workspace's Cell·project labels, as pf maps them. */
function workspaceTags(workspace: Workspace | undefined, index: WorkspaceIndex | undefined) {
  if (!workspace || index?.unavailable) return '项目暂不可读';
  const tags = workspace.bindings.flatMap(binding => binding.projects.map(project => `${binding.profile}·${project}`));
  return tags.length ? tags.join(' ') : '未配置项目';
}

function GroupMenu({ label, items }: { label: string; items: { label: string; run: () => void }[] }) {
  const ref = useRef<HTMLDetailsElement>(null);
  return <details ref={ref} className="shell-group-menu" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  }} onKeyDown={event => {
    if (event.key === 'Escape' && event.currentTarget.open) {
      event.preventDefault();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }
  }}>
    <summary className="shell-button shell-icon-button" aria-label={label} title={label}><Icon name="more" /></summary>
    <div className="shell-group-popover" role="menu" aria-label={label}>
      {items.map(item => <button key={item.label} type="button" role="menuitem" className="shell-button" onClick={() => {
        if (ref.current) ref.current.open = false;
        item.run();
      }}>{item.label}</button>)}
    </div>
  </details>;
}

export function App({ transport }: { transport: Transport | BrowserTransport }) {
  if ('origin' in transport && transport.origin === window.location.origin && window.location.pathname === aiHubPath) {
    return <AIHubView />;
  }
  return <ClientApp transport={transport} />;
}

function ClientApp({ transport }: { transport: Transport | BrowserTransport }) {
  const browser = 'origin' in transport ? transport : undefined;
  const [connected, setConnection] = useState<Connection>();
  const [restoring, setRestoring] = useState(Boolean(browser));
  const [address, setAddress] = useState(() => browser?.origin ?? savedAddress());
  const [auth, setAuth] = useState<AuthMode>('cookie');
  const [password, setPassword] = useState('');
  const [layout, dispatchPanes] = useReducer(reducePanes, initialPaneLayout);
  const [composers, setComposers] = useState<{
    key: string; sessions: Map<string, ComposerState>; teamInsertion?: TeamQuoteInsertion;
  }>();
  const [teamUnread, setTeamUnread] = useState(0);
  const [created, setCreated] = useState<Session[]>([]);
  const createInFlight = useRef<symbol>(undefined);
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<ShellDialog>();
  const [workspaceRead, setWorkspaceRead] = useState<WorkspaceRead>();
  const workspaceRequest = useRef(0);
  // The data views' workspace signal (useScope): bumped when an operation changed the workspaces, their Cell projects or
  // a Cell's access, and when the workspace index read here changed. The views read again on it; none remounts.
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const workspaceSeen = useRef<{ key?: string; signature?: string }>({});
  const workspaceChanged = useRef(false);
  // The workspace a sidebar dialog acts on, and the directory the add dialog starts from.
  const [workspaceTarget, setWorkspaceTarget] = useState<{ path: string; name: string }>();
  const [addPath, setAddPath] = useState<string>();
  const [settingsWorkspace, setSettingsWorkspace] = useState<string>();
  const dialogPane = useRef(0);
  const [settings, setSettings] = useState<SettingsEntry>();
  const [onboarding, setOnboarding] = useState(false);
  const [versionOpen, setVersionOpen] = useState(false);
  const [clientState, clientStore] = useClientState();
  const { theme, chatFontSize, chatContentWidth, chatSendKey, paneMinWidth, compact } = clientState;
  const shownTheme = useDocumentTheme(theme);
  const preferences = { chatFontSize, chatContentWidth, chatSendKey, paneMinWidth, compact };
  // A workstation page stays hidden until its saved state is known, instead of showing the default theme first.
  const [stateSettled, setStateSettled] = useState(!browser);
  // The client app colours its window (and its next start) by the saved choice, once that is known.
  useEffect(() => { if (stateSettled) setAppThemeSource(theme); }, [stateSettled, theme]);
  const [stationNames, setStationNames] = useState(savedStationNames);
  // undefined follows the current session's group (else the first); null keeps every group collapsed.
  const [expandedGroup, setExpandedGroup] = useState<string | null>();
  const [generalExpanded, setGeneralExpanded] = useState(true);
  const restoredView = useRef<string>(undefined);
  const [runningJobs, setRunningJobs] = useState<number>();
  const [jobsRevision, setJobsRevision] = useState(0);
  const [keptFiles, setKeptFiles] = useState<string>();
  const toolButtons = useRef<Partial<Record<SidePanel, HTMLButtonElement>>>({});
  const focusPanel = useRef<SidePanel>(undefined);
  const [showFilter, setShowFilter] = useState(false);
  const [forkDialog, setForkDialog] = useState<ForkDialog>();
  const [forkAttempts, setForkAttempts] = useState(() => new Map<string, ForkAttempt>());
  const currentForkDialog = useRef<ForkDialog>(undefined);
  const currentConnectionKey = useRef<string>(undefined);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState('');
  const [listError, setListError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const mobileNavButton = useRef<HTMLButtonElement>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [workItemFocus, setWorkItemFocus] = useState<{ wi: string }>();
  const [runningJobFocus, setRunningJobFocus] = useState<{ wi: string } | undefined>(() => {
    if (browser?.origin !== window.location.origin || window.location.pathname !== '/app/') return undefined;
    const values = new URLSearchParams(window.location.search).getAll('work-item');
    return values.length === 1 && validWorkItem(values[0]) ? { wi: values[0] } : undefined;
  });
  // A work-item link opens the jobs panel for this visit without changing the saved choice.
  const [linkedPanel, setLinkedPanel] = useState<Drawer | undefined>(() => runningJobFocus ? 'jobs' : undefined);
  // Each center page remembers its own side panel; an unset page uses its default (see `panel`).
  const drawers: Partial<Record<CenterPage, Drawer>> = {
    conversation: linkedPanel ?? clientState.conversationPanel, memory: clientState.memoryPanel, 'work-items': clientState.workItemsPanel,
  };
  const [centerPage, setCenterPage] = useState<CenterPage>('conversation');
  const conversations = useRef<HTMLDivElement>(null);
  const focusConversation = useRef(false);
  const focusNewSession = useRef<string>(undefined);
  const request = useRef(0);
  const stationMenu = useRef<HTMLDetailsElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const connectInFlight = useRef(false);

  const closeForkDialog = useCallback(() => {
    currentForkDialog.current = undefined;
    setForkDialog(undefined);
  }, []);

  const clearConnection = useCallback(() => {
    ++request.current;
    currentConnectionKey.current = undefined;
    clientStore.detach();
    closeForkDialog();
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
    ++workspaceRequest.current;
    setWorkspaceRead(undefined);
    setWorkspaceTarget(undefined);
    restoredView.current = undefined;
    setRunningJobs(undefined);
    setListError('');
    setRefreshing(false);
  }, [closeForkDialog, clientStore]);

  const expireConnection = useCallback((key: string) => {
    if (currentConnectionKey.current !== key) return;
    clearConnection();
    setDialog(undefined);
    setSettings(undefined);
    setBusy(false);
    setListError('工作站认证已过期，请重新连接。');
  }, [clearConnection]);

  const harnessSetup = useHarnessSetup(transport, connected?.key, expireConnection);
  const claude = connected && effectiveClaude(connected.claude, harnessSetup.rows);
  const connection = connected && claude && claude !== connected.claude ? { ...connected, claude } : connected;
  const installationBlock = (id: Harness) => {
    if (harnessSetup.pending?.includes(id)) return installationLabels.installing;
    if (harnessSetup.installErrors?.[id]) return installationLabels.failed;
    const row = harnessSetup.rows?.find(row => row.id === id);
    return row && row.state !== 'ready' ? installationLabels[row.state] : undefined;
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
    try {
      const index = await call(transport, 'workspaces', { key });
      if (workspaceRequest.current !== revision) return;
      setWorkspaceRead({ key, index, loading: false });
      takeWorkspaces(key, index, workspaceChanged.current);
    } catch (error) {
      if (workspaceRequest.current !== revision) return;
      setWorkspaceRead(current => ({ key, index: keep(current), error: errorText(error), loading: false }));
      takeWorkspaces(key, undefined, workspaceChanged.current);
    }
  }, [transport, takeWorkspaces]);

  useEffect(() => {
    if (connected?.key) void loadWorkspaces(connected.key);
  }, [connected?.key, loadWorkspaces]);

  useEffect(() => {
    if (!browser) return;
    let current = true;
    // The saved state loads next to the login check: an existing login brings it back before
    // the shell shows, and without one the page shows its defaults until the user signs in.
    const loaded = clientStore.load().finally(() => { if (current) setStateSettled(true); });
    void Promise.all([browser.resume(), loaded]).then(([result]) => {
      if (current && result) activateConnection(result);
    }).catch(error => {
      if (current) setListError(errorText(error));
    }).finally(() => {
      if (current) setRestoring(false);
    });
    return () => { current = false; };
  }, [browser, activateConnection, clientStore]);

  useEffect(() => {
    const update = () => setViewport(window.innerWidth);
    window.addEventListener('resize', update);
    update();
    return () => window.removeEventListener('resize', update);
  }, []);

  useLayoutEffect(() => {
    applyDocumentPreferences(preferences);
  }, [chatFontSize, chatContentWidth]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // The untouched first pane has nothing to remember, so opening the page writes nothing.
    if (connection && restoredView.current === connection.key && layout !== initialPaneLayout) {
      clientStore.update({ paneLayout: savePaneLayout(layout) });
    }
  }, [layout, connection?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const key = connection?.key;
    if (!key) return;
    let active = true;
    // The top bar counts what the jobs panel lists as running or waiting for an answer, from one light read.
    const read = () => void call(transport, 'runningJobs', { key }).then(
      count => { if (active) setRunningJobs(count ?? undefined); },
      () => { if (active) setRunningJobs(undefined); },
    );
    read();
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') read(); }, 60_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [connection?.key, transport, jobsRevision]);

  useEffect(() => {
    if (viewport > 760) setMobileNav(false);
  }, [viewport]);

  useEffect(() => {
    if (showFilter) filterInput.current?.focus();
  }, [showFilter]);

  const onConversationPage = centerPage === 'conversation';
  const memoryOpen = centerPage === 'memory';
  const workItemsOpen = centerPage === 'work-items';
  const conversationPanel = drawers.conversation ?? (viewport > 1000 ? 'jobs' : 'closed');
  // Until the memory page gets its own choice it keeps a wide non-jobs panel from the conversation page.
  const panel: Drawer = onConversationPage ? conversationPanel
    : memoryOpen ? drawers.memory ?? (viewport > 1000 && conversationPanel !== 'jobs' ? conversationPanel : 'closed')
      : drawers['work-items'] ?? 'closed';
  const panelOpen = panel !== 'closed';
  const { leftSidebarWidth, rightSidebarWidth } = clientState;
  const leftWidth = leftSidebarWidth === undefined ? clamp(184, viewport * .16, 224) : clamp(176, leftSidebarWidth, 340);
  const rightMax = clamp(280, viewport - leftWidth - 5 - 340, 720);
  const rightWidth = rightSidebarWidth === undefined ? clamp(300, viewport * .27, 460) : clamp(280, rightSidebarWidth, rightMax);
  const shellStyle = { '--shell-rail-width': `${leftWidth}px`, '--shell-panel-width': `${rightWidth}px` } as CSSProperties;
  const workspaceState = connection && workspaceRead?.key === connection.key ? workspaceRead : undefined;
  const workspaceIndex = workspaceState?.index;
  const registered = workspaceIndex?.workspaces ?? [];
  // The workstation root: general conversations run there (GET /api/sessions defaultCwd).
  const root = connection?.list.defaultCwd || workspaceIndex?.root || '/workspace';
  const listed = connection?.list.sessions ?? [];
  const sessionsById = new Map(listed.map(row => [row.id, row]));
  /** The list places a session; a row it has not listed yet is placed by the same rule (wave2 plan §1). */
  const placed = (row: Session): Session => {
    const known = sessionsById.get(row.id);
    return known ? { ...row, workspace: known.workspace, general: known.general }
      : { ...row, workspace: matchWorkspace(registered, row.cwd) ?? null, general: row.cwd === root };
  };
  const all = [...created.filter(row => !sessionsById.has(row.id)).map(placed), ...listed];
  const panes = listPanes(layout.tree);
  const selected = panes.find(pane => pane.id === layout.selected);
  const session = selected?.tabs.find(row => row.id === selected.active);
  const sessionPlace = session && placed(session);
  const stationAddress = connection?.address ?? browser?.origin;
  const running = new Set(connection?.list.running);
  const awaiting = new Set(connection?.list.awaiting);
  const groupKey = (row: Session) => row.workspace ? workspaceKey(row.workspace) : row.general ? '' : directoryKey(row.cwd);
  const workspaceName = (path: string) => registered.find(item => item.path === path)?.name ?? directoryLabel(path);
  const groupLabel = (row: Session) => row.workspace ? workspaceName(row.workspace) : row.general ? '普通对话' : directoryLabel(row.cwd);
  // Sessions in use stay listed whatever the filter says.
  const inUse = new Set([...panes.flatMap(pane => pane.tabs.map(tab => tab.id)), ...running, ...awaiting]);
  const sessionFilter = { rules: clientState.sessionHideRules, showFiltered: clientState.showFilteredSessions, days: clientState.sessionRecentDays };
  const { visible, filtered: filteredCount, aged: agedCount } = filterSessions(all, sessionFilter, inUse);
  const term = filter.trim().toLowerCase();
  const workspaceRows = new Map<string, Session[]>(registered.map(item => [item.path, []]));
  const directoryRows = new Map<string, Session[]>();
  const generalRows: Session[] = [];
  for (const row of visible) {
    const text = `${row.title} ${row.cwd} ${groupLabel(row)} ${harnessLabel(row.harness)}`.toLowerCase();
    if (term && !text.includes(term)) continue;
    if (row.general) { generalRows.push(row); continue; }
    const rows = row.workspace ? workspaceRows : directoryRows;
    const key = row.workspace ?? row.cwd;
    const group = rows.get(key);
    if (group) group.push(row);
    else rows.set(key, [row]);
  }
  // A search shows only the groups it matches; otherwise every registered workspace is listed.
  const workspaceGroups = [...workspaceRows].filter(([, rows]) => !term || rows.length)
    .map(([path, rows]) => ({ path, rows, workspace: registered.find(item => item.path === path) }));
  const groupKeys = [...workspaceGroups.map(group => workspaceKey(group.path)), ...[...directoryRows.keys()].map(directoryKey)];
  const openGroup = expandedGroup !== undefined ? expandedGroup
    : (sessionPlace && groupKey(sessionPlace)) || groupKeys[workspaceGroups.findIndex(group => group.rows.length)] || groupKeys[0];
  const generalOpen = generalExpanded || Boolean(term);
  const shownCount = generalRows.length + [...directoryRows.values(), ...workspaceGroups.map(group => group.rows)]
    .reduce((count, rows) => count + rows.length, 0);
  const station = stationAddress ? stationNames[stationAddress] || stationLabel(stationAddress) : '选择工作站';
  const knownStations = [...new Set([savedAddress(), ...Object.keys(stationNames)])]
    .filter(item => item && item !== stationAddress && !browser);
  const currentDirectory = session?.cwd ? directoryLabel(session.cwd) : undefined;
  const sessionWorkspace = sessionPlace?.workspace ?? undefined;
  // The data views start from the current session's workspace; without one their ScopePicker falls back to the
  // workspace it keeps in the client state (`dataWorkspace`, read and written only there), then the first.
  const dataScope = useMemo(() => ({ workspace: sessionWorkspace }), [sessionWorkspace]);
  const isLocalBrowser = browser?.origin === window.location.origin;
  const settingsScope = isLocalBrowser && connection?.address === browser?.origin ? connection?.key : undefined;
  const workstationSettings = useWorkstationSettings(settingsScope, Boolean(settings || versionOpen));
  const sessionDefaults = useWorkstationSessionDefaults(settingsScope, Boolean(settings));
  const managedConnections = useWorkstationConnections(settingsScope, Boolean(settings));
  const managedProviders = new Set(managedConnections.rows?.filter(row => row.harness === 'pi').map(row => `pi:${row.id}`));
  const connections = managedConnections.rows
    ? [...managedConnections.rows, ...(workstationSettings.connections ?? []).filter(row => !managedProviders.has(row.id))]
    : workstationSettings.connections;
  const polyforgeConnectionAction = isLocalBrowser && !restoring ? connection
    ? { label: '设置 Polyforge', run: () => openSettings('cells') }
    : { label: '登录工作站', run: () => open('connect') } : undefined;
  // The data pages' 「尚未添加工作空间」 empty state opens the same dialog as the sidebar's 「+」.
  const addWorkspaceAction = connection ? () => openWorkspaceDialog('workspace-add') : undefined;
  const connectPolyforgeHint = restoring ? '正在检查工作站登录状态…' : '先登录工作站，再通过 Cell 连接 Polyforge。';
  const workItemsBlocked = !isLocalBrowser || (connection && connection.address !== browser?.origin)
    ? '请通过工作站的浏览器页面查看工单。'
    : !connection ? connectPolyforgeHint : undefined;
  const memoryBlocked = !isLocalBrowser ? '请通过工作站的浏览器页面查看记忆。'
    : !connection ? connectPolyforgeHint
      : connection.address !== browser?.origin ? '记忆只能通过当前工作站页面读取。' : undefined;
  const teamBlocked = !isLocalBrowser ? '请通过工作站的浏览器页面查看团队消息。'
    : !connection ? (restoring ? '正在检查工作站登录状态…' : '登录工作站后即可查看团队消息。')
      : connection.address !== browser?.origin ? '团队消息只能通过当前工作站页面读取。' : undefined;
  const teamUnreadLabel = !teamBlocked && teamUnread ? `${teamUnread} 条未读` : undefined;
  const runningJobsLabel = runningJobs ? `${runningJobs} 个工单进行中` : undefined;
  const filesVisible = panelOpen && panel === 'files';
  const filesKey = JSON.stringify([connection?.key, layout.selected, session?.id, session?.cwd]);
  const quoteTarget = connection && session && !session.archived && onConversationPage
    && !runtimeCapability(session.harness, connection.claude) ? session : undefined;
  const referenceTarget = connection && session && !session.archived ? session : undefined;
  const openWorkItem = workItemsBlocked ? undefined : (wi: string) => { setWorkItemFocus({ wi }); showWorkItems(); };
  const canCreate = Boolean(connection) && !creating && !harnessSetup.loading;

  useLayoutEffect(() => {
    const newSession = focusNewSession.current;
    focusNewSession.current = undefined;
    if (!onConversationPage || dialog || settings) return;
    if (newSession && newSession === session?.id) {
      conversations.current?.querySelector<HTMLElement>('[data-selected="true"] .session-composer > textarea')
        ?.focus({ preventScroll: true });
    } else if (focusConversation.current) {
      conversations.current?.querySelector<HTMLElement>(
        '[data-selected="true"] [aria-selected="true"], [data-selected="true"] .pane-empty-choose',
      )?.focus({ preventScroll: true });
    }
    focusConversation.current = false;
  }, [onConversationPage, session?.id, dialog, settings, layout.reveal]);

  useLayoutEffect(() => {
    const which = focusPanel.current;
    focusPanel.current = undefined;
    if (!which || panel !== which) return;
    document.getElementById('workstation-panels')
      ?.querySelector<HTMLElement>(':scope > aside:not([hidden]) > header button[aria-label^="关闭"]')?.focus({ preventScroll: true });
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

  function quoteTeamMessage(text: string) {
    if (teamBlocked || !connection || !quoteTarget || currentConnectionKey.current !== connection.key) return;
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

  /** `address` is the workstation to connect to; `pane` the one the session picker opens a session in. */
  function open(which: 'connect' | 'choose', address?: string, pane = layout.selected) {
    closeForkDialog();
    setSettings(undefined);
    if (stationMenu.current) stationMenu.current.open = false;
    setMobileNav(false);
    setModalError('');
    if (which === 'connect') {
      setPassword('');
      setAddress(browser?.origin ?? address ?? connection?.address ?? savedAddress());
    } else dialogPane.current = pane;
    setDialog(which);
  }

  function openWorkspaceDialog(which: Extract<ShellDialog, `workspace-${string}`>, workspace?: Pick<Workspace, 'path' | 'name'>, path?: string) {
    closeForkDialog();
    setSettings(undefined);
    setMobileNav(false);
    setModalError('');
    setWorkspaceTarget(workspace && { path: workspace.path, name: workspace.name });
    setAddPath(path);
    setDialog(which);
  }

  function configureWorkspace(path: string) {
    setSettingsWorkspace(path);
    openSettings('workspaces');
  }

  async function addedWorkspace(path: string) {
    if (!connection) return;
    setExpandedGroup(workspaceKey(path));
    await refresh(connection.key, true);
  }

  function openSettings(page: SettingsEntry) {
    closeForkDialog();
    setDialog(undefined);
    if (stationMenu.current) stationMenu.current.open = false;
    setMobileNav(false);
    if (page === 'workstation-add') setAddress(browser?.origin ?? '');
    setSettings(page);
  }

  function closeMobileNav() {
    setMobileNav(false);
    mobileNavButton.current?.focus({ preventScroll: true });
  }

  function setPanel(value: Drawer, page = centerPage) {
    if (page === 'conversation') setLinkedPanel(undefined);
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

  function returnToConversation() {
    focusConversation.current = true;
    setCenterPage('conversation');
  }

  function resizeSidebar(side: SidebarSide, width: number) {
    const value = side === 'left' ? clamp(176, width, 340) : clamp(280, width, rightMax);
    clientStore.update(side === 'left' ? { leftSidebarWidth: value } : { rightSidebarWidth: value });
  }

  function toggleGroup(key: string) {
    setExpandedGroup(openGroup === key ? null : key);
  }

  function revealInNavigation(row: Session) {
    const key = groupKey(placed(row));
    if (key) setExpandedGroup(key);
    else setGeneralExpanded(true);
  }

  function openSession(row: Session, pane = layout.selected) {
    closeForkDialog();
    revealInNavigation(row);
    dispatchPanes({ type: 'open', row, pane });
    setCenterPage('conversation');
    setMobileNav(false);
  }

  async function connectWorkstation(config: Config, name?: string) {
    if (connectInFlight.current || restoring) throw new Error('工作站正在连接，请稍候。');
    connectInFlight.current = true;
    setBusy(true);
    clearConnection();
    try {
      await call(transport, 'disconnect', null);
      const result = await call(transport, 'connect', browser
        ? { address: browser.origin, auth: 'cookie', password: config.password }
        : config);
      // Both transports only reach the workstation that serves this page, which also keeps its UI state.
      await clientStore.load();
      activateConnection(result);
      setAddress(result.address);
      if (!browser) {
        // Keep endpoints and display names only. Authentication belongs to the transport.
        const names = { ...stationNames, [result.address]: name?.trim() || stationNames[result.address] || stationLabel(result.address) };
        const previousAddress = savedAddress();
        if (previousAddress && !Object.hasOwn(names, previousAddress)) names[previousAddress] = stationLabel(previousAddress);
        setStationNames(names);
        try {
          localStorage.setItem(addressKey, result.address);
          localStorage.setItem(stationNamesKey, JSON.stringify(names));
        } catch { /* storage is optional */ }
      }
    } finally {
      connectInFlight.current = false;
      setBusy(false);
    }
  }

  async function configure() {
    if (busy) return;
    setModalError('');
    try {
      await connectWorkstation({ address, auth, password });
      setDialog(undefined);
    } catch (error) { setModalError(errorText(error)); }
    finally { setPassword(''); }
  }

  async function connectFromSettings(input: SettingsWorkstationInput) {
    await connectWorkstation({ address: input.address, auth: input.auth, password: input.password }, input.name);
    setSettings(undefined);
  }

  async function disconnect() {
    if (browser) {
      setBusy(true);
      setModalError('');
      try { await browser.signOut(); }
      catch (error) { setModalError(errorText(error)); return; }
      finally { setBusy(false); }
      setPassword('');
      clearConnection();
      setDialog(undefined);
      return;
    }
    clearConnection();
    setDialog(undefined);
    const revision = request.current;
    try { await call(transport, 'disconnect', null); }
    catch (error) { if (request.current === revision) setListError(errorText(error)); }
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
      const byId = new Map(result.sessions.map(row => [row.id, row]));
      setConnection(current => current?.key === key ? { ...current, list: result } : current);
      setCreated(current => current.filter(item => !byId.has(item.id)));
      dispatchPanes({ type: 'refresh', rows: byId });
    } catch (error) { if (request.current === revision) setListError(errorText(error)); }
    finally { if (request.current === revision) setRefreshing(false); }
  }

  // The session list refreshes by pulling past its top (wheel, trackpad or touch); the station menu keeps a button for it.
  // Only a pulled refresh shows the running line: the refreshes after a reply or a workspace change stay quiet.
  const [pulledRefresh, setPulledRefresh] = useState(false);
  const listPull = usePullRefresh(Boolean(connection) && !refreshing, () => {
    if (!connection) return;
    setPulledRefresh(true);
    void refresh(connection.key).finally(() => setPulledRefresh(false));
  });

  function openForkDialog(session: Session, pane: number) {
    if (!connection) return;
    const scope = { key: connection.key, id: session.id, source: forkSource(connection.address, session.id), pane };
    currentForkDialog.current = scope;
    setForkDialog(scope);
  }

  function recordFork(source: string, attempt?: ForkAttempt) {
    setForkAttempts(current => {
      const next = new Map(current);
      if (attempt) next.set(source, attempt);
      else next.delete(source);
      return next;
    });
  }

  async function fork(scope: ForkDialog, anchor: ForkAnchor) {
    if (currentForkDialog.current !== scope || forkAttempts.has(scope.source)) return;
    recordFork(scope.source, { phase: 'submitting', anchor });
    let row: Session;
    try {
      // A rejected IPC call can also lose a reply after the POST was sent.
      const reply = await transport.call('fork', { key: scope.key, id: scope.id, entryId: anchor.entryId }).catch(cause => {
        throw new CommandOutcomeUnknown(forkUnknownText, { cause });
      });
      if (!reply.ok) {
        if (reply.outcomeUnknown) throw new CommandOutcomeUnknown(reply.error);
        throw new Error(reply.error);
      }
      row = reply.value;
    } catch (error) {
      if (error instanceof CommandOutcomeUnknown) {
        recordFork(scope.source, { phase: 'unknown', anchor });
        return;
      }
      recordFork(scope.source);
      throw error;
    }
    recordFork(scope.source);
    if (currentConnectionKey.current !== scope.key) return;
    setCreated(current => [row, ...current.filter(item => item.id !== row.id)]);
    if (currentForkDialog.current !== scope) return;
    openSession(row, scope.pane);
    setFilter('');
    void refresh(scope.key);
  }

  /** A new session's directory: the workspace of the pane's session, else the workstation root (design panes.js 'new-session'). */
  function contextCwd(pane: number) {
    const owner = panes.find(item => item.id === pane);
    const row = owner?.tabs.find(tab => tab.id === owner.active);
    return (row && placed(row).workspace) || root;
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
  function newSession(pane = layout.selected, cwd = contextCwd(pane)) {
    if (!connection || harnessSetup.loading) return;
    setDialog(undefined);
    setCenterPage('conversation');
    setMobileNav(false);
    if (viewport <= 1000 && drawers.conversation && drawers.conversation !== 'closed') setPanel('closed', 'conversation');
    if (!startHarness) {
      toast(`没有可用的 Harness：Pi ${piBlock}，Claude Code ${harnessOptions[1].blocked}。请先在设置中安装。`);
      openSettings('models');
      return;
    }
    void startSession(cwd, startHarness, row => {
      if (cwd === root) setGeneralExpanded(true);
      else setExpandedGroup(groupKey(placed(row)));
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
        sessions.set(row.id, { ...composer, sending: false, sendUnknown: null });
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
      if (currentConnectionKey.current === key) toast(`切换前的空会话未能删除，仍列在侧栏：${errorText(error)}`);
    }
  }

  function renderSessionRows(rows: Session[]) {
    return rows.map(row => <button key={row.id} className="shell-button shell-session-row"
      aria-current={onConversationPage && row.id === session?.id ? 'true' : undefined} title={row.title}
      aria-label={`${row.title} ${harnessLabel(row.harness)}${row.archived ? ' · 已归档' : ''}`} onClick={() => openSession(row)}>
      <Icon name="session" /><span className="shell-session-title">{row.title}</span>
      <small>{row.harness === 'pi' ? 'pi' : harnessLabel(row.harness)}{row.archived ? ' · 已归档' : ''}</small>
      {awaiting.has(row.id) ? <span className="shell-activity" data-awaiting title="等待答复" />
        : running.has(row.id) ? <span className="shell-activity" title="运行中" /> : null}
    </button>);
  }

  return <div className="app-shell" data-compact={compact || undefined}
    data-state-pending={!stateSettled || undefined} style={shellStyle}>
    <aside id="session-navigation" className={`shell-rail ${mobileNav ? 'is-open' : ''}`} aria-label="会话导航">
      <SettingsVersionPopover icon={<span className="shell-brand-mark"><Icon name="brand" /></span>}
        open={versionOpen} scope={settingsScope} bundleVersion={workstationSettings.bundleVersion}
        bundlePreviousVersion={workstationSettings.bundlePreviousVersion} loading={workstationSettings.settingsLoading}
        onCheck={workstationSettings.checkComponents} onOpenChange={setVersionOpen} />
      <div className="shell-rail-links">
        <button className="shell-button" aria-label="工单入口" aria-current={workItemsOpen ? 'page' : undefined}
          onClick={showWorkItems}><Icon name="jobs" />工单</button>
        <button className="shell-button shell-memory-nav" aria-current={memoryOpen ? 'page' : undefined}
          onClick={showMemory}><Icon name="folder" />记忆</button>
      </div>
      <div className="shell-projects-heading"><span>工作空间</span>
        <button className="shell-button shell-icon-button shell-filter-toggle" aria-label="筛选会话" aria-expanded={showFilter} disabled={!connection}
          onClick={() => { if (showFilter) setFilter(''); setShowFilter(!showFilter); }}><Icon name="search" /></button>
        <button className="shell-button shell-icon-button" aria-label="添加工作空间" title="在工作站根目录下添加工作空间" disabled={!connection}
          onClick={() => openWorkspaceDialog('workspace-add')}><Icon name="plus" /></button>
      </div>
      {showFilter && <label className="shell-filter"><Icon name="search" /><input ref={filterInput} aria-label="筛选会话" placeholder="筛选会话"
        value={filter} onChange={event => setFilter(event.target.value)} disabled={!connection} /></label>}
      <div className="shell-session-list" aria-label="会话列表" {...listPull.handlers}>
        <div className="shell-pull" aria-hidden="true" data-refreshing={pulledRefresh || undefined}
          style={{ '--pull': pulledRefresh ? 1 : listPull.pull } as CSSProperties}>
          <span className="shell-pull-bar" /><small>{pulledRefresh ? '正在刷新…' : '继续下拉刷新'}</small>
        </div>
        <span className="shell-visually-hidden" role="status">{pulledRefresh ? '正在刷新会话列表' : ''}</span>
        {listError && <p className="shell-list-note" role="alert">{listError}</p>}
        {connection?.list.stationIssue && <p className="shell-list-note shell-station-issue" role="note">{connection.list.stationIssue}</p>}
        {workspaceState?.error && <div className="shell-list-note" role="alert">无法读取工作空间：{workspaceState.error}
          <button type="button" className="shell-button shell-inline-action" disabled={workspaceState.loading}
            onClick={() => connection && void loadWorkspaces(connection.key)}>重试</button></div>}
        <section className="shell-workspace-groups" aria-label="工作空间">
          {workspaceGroups.map(({ path, rows, workspace }) => {
            const key = workspaceKey(path);
            const expanded = Boolean(term) || key === openGroup;
            const name = workspace?.name ?? directoryLabel(path);
            return <section className="shell-directory shell-workspace" key={key}>
              <div className="shell-directory-head">
                <button type="button" className="shell-button shell-directory-toggle" aria-expanded={expanded}
                  data-current={onConversationPage && sessionPlace?.workspace === path} title={path} onClick={() => toggleGroup(key)}>
                  <Icon name={expanded ? 'chevron' : 'arrow'} /><span className="shell-workspace-label"><span>{name}</span>
                    <small className="shell-workspace-tags">{workspaceTags(workspace, workspaceIndex)}</small></span><small>{rows.length}</small>
                </button>
                <button className="shell-button shell-icon-button" aria-label={`在 ${name} 新建会话`} disabled={!canCreate}
                  onClick={() => newSession(layout.selected, path)}><Icon name="plus" /></button>
                {workspace && <GroupMenu label={`${name} 工作空间菜单`} items={[
                  { label: '重命名', run: () => openWorkspaceDialog('workspace-rename', workspace) },
                  { label: '配置项目', run: () => configureWorkspace(path) },
                  { label: '重新初始化', run: () => openWorkspaceDialog('workspace-init', workspace) },
                  { label: '移除', run: () => openWorkspaceDialog('workspace-remove', workspace) },
                ]} />}
              </div>
              {expanded && <div className="shell-directory-rows">{rows.length ? renderSessionRows(rows)
                : <p className="shell-list-note shell-group-empty">暂无会话</p>}</div>}
            </section>;
          })}
          {connection && !term && !workspaceGroups.length && workspaceIndex &&
            <p className="shell-list-note shell-group-empty">无工作空间，点 + 添加</p>}
        </section>
        <section className="shell-directory shell-general-group">
          <div className="shell-directory-head">
            <button className="shell-button shell-directory-toggle" aria-expanded={generalOpen}
              onClick={() => setGeneralExpanded(!generalExpanded)}><Icon name={generalOpen ? 'chevron' : 'arrow'} /><span>普通对话</span></button>
            <button className="shell-button shell-icon-button" aria-label="新建普通对话" title="在工作站根目录中创建会话"
              disabled={!canCreate} onClick={() => newSession(layout.selected, root)}><Icon name="plus" /></button>
          </div>
          {generalOpen && <div className="shell-general-rows">{renderSessionRows(generalRows)}
            {connection && !term && !generalRows.length && <p className="shell-list-note shell-group-empty">暂无普通对话</p>}</div>}
        </section>
        {directoryRows.size > 0 && <section className="shell-directory-section" aria-label="未初始化目录">
          <h2 className="shell-section-heading">未初始化目录</h2>
          {[...directoryRows].map(([cwd, rows]) => {
            const key = directoryKey(cwd);
            const expanded = Boolean(term) || key === openGroup;
            return <section className="shell-directory" key={key}>
              <div className="shell-directory-head">
                <button type="button" className="shell-button shell-directory-toggle" aria-expanded={expanded}
                  data-current={onConversationPage && sessionPlace && groupKey(sessionPlace) === key} title={cwd} onClick={() => toggleGroup(key)}>
                  <Icon name={expanded ? 'chevron' : 'arrow'} /><span>{directoryLabel(cwd)}</span><small>{rows.length}</small>
                </button>
                <button className="shell-button shell-icon-button" aria-label={`将 ${cwd} 添加为工作空间`} title="添加为工作空间"
                  disabled={!connection} onClick={() => openWorkspaceDialog('workspace-add', undefined, cwd)}><Icon name="workspace" /></button>
              </div>
              {expanded && <div className="shell-directory-rows">{renderSessionRows(rows)}</div>}
            </section>;
          })}
        </section>}
        {connection && (filteredCount > 0 || agedCount > 0) && <div className="shell-filter-note">
          {filteredCount > 0 && <label><input type="checkbox" checked={clientState.showFilteredSessions}
            onChange={event => clientStore.update({ showFilteredSessions: event.target.checked })} />显示已过滤的 {filteredCount} 个会话</label>}
          {agedCount > 0 && <p>另有 {agedCount} 个会话早于 {clientState.sessionRecentDays} 天，未列出</p>}
        </div>}
        {/* An empty workstation needs no line of its own: each group already says it is empty. */}
        {!shownCount && !workspaceGroups.length && (term || !connection) && <p className="shell-list-note">{connection ? '没有匹配的会话'
          : restoring ? '正在连接工作站…' : '尚未连接工作站'}</p>}
      </div>
      <div className="shell-rail-footer">
        <button className="shell-button" onClick={() => openSettings('general')}><Icon name="settings" />设置</button>
        {isLocalBrowser ? <a className="shell-button shell-footer-destination" href={aiHubPath}>
          <Icon name="grid" />aihub</a> : <span className="shell-footer-destination" title="请在工作站浏览器页面打开 AIHub"><Icon name="grid" />aihub</span>}
      </div>
    </aside>
    <SidebarResize side="left" width={leftWidth} min={176} max={340} onResize={width => resizeSidebar('left', width)} />
    <header className="shell-topbar">
      <button ref={mobileNavButton} className="shell-button shell-icon-button shell-mobile-nav" aria-label="会话导航" aria-expanded={mobileNav}
        aria-controls="session-navigation" onClick={() => setMobileNav(!mobileNav)}><Icon name="menu" /></button>
      <details ref={stationMenu} className="shell-station-menu" onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }} onKeyDown={event => {
        if (event.key === 'Escape' && event.currentTarget.open) {
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }
      }}>
        <summary className="shell-button" title={stationAddress}><Icon name="station" /><span>{station}</span><Icon name="chevron" /></summary>
        <div className="shell-station-popover">
          {stationAddress && <button className="shell-button shell-station-option" aria-current="true" disabled={restoring}
            onClick={() => open('connect')}>
            <Icon name="station" /><span><strong>{station}</strong><small>{station === '本机' ? '这台设备' : stationAddress}</small></span><Icon name="check" />
          </button>}
          {knownStations.map(endpoint => <button key={endpoint} className="shell-button shell-station-option" disabled={restoring}
            onClick={() => open('connect', endpoint)}>
            <Icon name="station" /><span><strong>{stationNames[endpoint] || stationLabel(endpoint)}</strong><small>{endpoint}</small></span>
          </button>)}
          <div className="shell-station-footer">
            {stationAddress && <button className="shell-button" disabled={restoring} onClick={() => open('connect')}>
              <Icon name="settings" />{browser ? '工作站认证' : '编辑当前连接'}
            </button>}
            {!browser && <button className="shell-button" disabled={restoring} onClick={() => openSettings('workstation-add')}>
              <Icon name="plus" />添加远程工作站
            </button>}
            {connection && <button className="shell-button shell-station-refresh" disabled={refreshing}
              onClick={() => {
                if (stationMenu.current) stationMenu.current.open = false;
                stationMenu.current?.querySelector('summary')?.focus();
                void refresh(connection.key);
              }}><Icon name="refresh" />刷新会话列表</button>}
          </div>
        </div>
      </details>
      <nav aria-label="面包屑" className="shell-crumbs">
        <span>Polyforge</span><span aria-hidden="true">/</span>
        <span aria-current="page">{workItemsOpen ? '工单' : memoryOpen ? '记忆' : '会话'}</span>
      </nav>
      <div className="shell-top-tools" role="group" aria-label="工作区工具">
        {(['jobs', 'messages', 'files', 'shell'] as const).map(which =>
          <button key={which} ref={node => { toolButtons.current[which] = node ?? undefined; }}
            className="shell-button shell-icon-button shell-side-tool" title={panelLabels[which]} aria-label={panelLabels[which]}
            aria-description={which === 'messages' ? teamUnreadLabel : which === 'jobs' ? runningJobsLabel : undefined}
            aria-expanded={panelOpen && panel === which}
            aria-controls="workstation-panels" onClick={() => togglePanel(which)}><Icon name={panelIcons[which]} />
            {which === 'messages' && teamUnreadLabel && <span className="team-messages-tool-unread" title={teamUnreadLabel} aria-hidden="true">
              {teamUnread > 99 ? '99+' : teamUnread}</span>}
            {which === 'jobs' && runningJobs ? <span className="shell-tool-count" title={runningJobsLabel} aria-hidden="true">
              {runningJobs > 99 ? '99+' : runningJobs}</span> : null}
          </button>)}
        {/* Flips the theme shown now; the choice it saves replaces 「跟随系统」 until Settings picks it again. */}
        <button className="shell-button shell-icon-button shell-theme" aria-label={shownTheme === 'light' ? '切换深色主题' : '切换浅色主题'}
          title={shownTheme === 'light' ? '切换深色主题' : '切换浅色主题'} onClick={() => setTheme(shownTheme === 'light' ? 'dark' : 'light')}>
          <Icon name={shownTheme === 'light' ? 'moon' : 'sun'} />
        </button>
      </div>
    </header>
    <div className="shell-main">
      <div className="shell-center" inert={mobileNav || (viewport <= 1000 && panelOpen)}>
        <div ref={conversations} className="shell-conversations" data-page-open={!onConversationPage} inert={!onConversationPage}>
          <SessionPanes layout={layout} dispatch={dispatchPanes} connected={Boolean(connection)} narrow={viewport <= 700}
            minPaneWidth={Number(preferences.paneMinWidth)} icon={Icon}
            onOpen={openSession} onAdd={pane => panes.length === 1 ? newSession(pane) : open('choose', undefined, pane)}
            renderContent={(pane, row) => connection && row ? <SessionView key={`${connection.key}:${row.id}`} transport={transport} session={row}
              connection={connection} sendKey={preferences.chatSendKey} onSettled={() => void refresh(connection.key)}
              onFork={() => openForkDialog(row, pane.id)} forkPhase={forkAttempts.get(forkSource(connection.address, row.id))?.phase}
              composer={composers?.sessions.get(row.id) ?? emptyComposer}
              updateComposer={update => updateSessionComposer(connection.key, row.id, update)}
              location={{ project: placed(row).general ? undefined : groupLabel(placed(row)), workstation: station }}
              harnessChoice={placed(row).workspace || placed(row).general ? {
                current: row.harness === 'claude' ? 'claude' : 'pi', options: harnessOptions, busy: creating,
                choose: harness => switchHarness(row, pane.id, harness), onManage: () => openSettings('models'),
              } : undefined}
              onManageConnections={() => openSettings('models')} />
              : <main className="shell-empty" data-split={panes.length > 1}>
                <span className="shell-empty-icon"><Icon name={connection ? 'session' : 'station'} /></span>
                <h1>{connection ? (panes.length > 1 ? '在此窗格打开会话' : '选择会话') : '连接工作站'}</h1>
                {panes.length === 1 && (restoring ? <p role="status">正在检查工作站登录状态…</p> : <p>{connection
                  ? '从左侧打开已有会话，或在当前工作站新建会话。'
                  : browser ? '登录后即可查看此工作站的会话。' : '填写工作站的 HTTPS 地址并认证，连接后即可查看工作站会话。'}</p>)}
                <Button kind="primary" size="small" className="pane-empty-choose" icon={<Icon name={connection ? 'plus' : 'settings'} />}
                  disabled={restoring || (connection && panes.length === 1 && !canCreate)}
                  onClick={() => !connection ? open('connect') : panes.length > 1 ? open('choose', undefined, pane.id) : newSession(pane.id)}>
                  {connection ? (panes.length > 1 ? '选择会话' : '新建会话') : '设置工作站'}
                </Button>
              </main>} />
        </div>
        {memoryOpen && <MemoryView key={connection?.key} icon={Icon} blocked={memoryBlocked} onBack={returnToConversation}
          connectionAction={polyforgeConnectionAction} onAddWorkspace={addWorkspaceAction} target={referenceTarget?.title} scope={dataScope}
          workspaceRevision={workspaceRevision}
          sessionWorkspace={referenceTarget ? placed(referenceTarget).workspace ?? undefined : undefined}
          referencedIds={referenceTarget ? (composers?.sessions.get(referenceTarget.id) ?? emptyComposer).references.map(item => item.id) : undefined}
          truncatedIds={referenceTarget ? (composers?.sessions.get(referenceTarget.id) ?? emptyComposer).references.flatMap(item => item.truncated ? [item.id] : []) : undefined}
          onToggleReference={memory => {
            if (memoryBlocked || !connection || !referenceTarget) return;
            updateSessionComposer(connection.key, referenceTarget.id, current => toggleReference(current, memory));
          }} />}
        {workItemsOpen && <div className="shell-center-page">
          <WorkItemsView key={connection?.key} blocked={workItemsBlocked} onBack={returnToConversation} scope={dataScope}
            workspaceRevision={workspaceRevision}
            connectionAction={polyforgeConnectionAction} onAddWorkspace={addWorkspaceAction} focusRequest={workItemFocus}
            onFocusDone={() => setWorkItemFocus(undefined)} onOpenRunning={wi => {
            setRunningJobFocus({ wi });
            setCenterPage('conversation');
            setPanel('jobs', 'conversation');
          }} />
        </div>}
      </div>
      <div id="workstation-panels" className="shell-panel-slot" hidden={!panelOpen} inert={mobileNav}>
        {panelOpen && <SidebarResize side="right" width={rightWidth} min={280} max={rightMax} onResize={width => resizeSidebar('right', width)} />}
        <JobsPane key={connection ? `jobs:${connection.key}` : 'jobs:disconnected'} transport={transport}
          connectionKey={connection?.key} open={panelOpen && panel === 'jobs'} focusRequest={runningJobFocus} onClose={closePanel}
          workspaceRevision={workspaceRevision}
          modelScope={settingsScope}
          onOpenWorkItem={openWorkItem} icon={<Icon name="jobs" />} closeIcon={<Icon name="close" />} />
        {(filesVisible || keptFiles === filesKey) && <FileExplorer key={filesKey} hidden={!filesVisible}
          session={connection && session ? { id: session.id, cwd: session.cwd, label: currentDirectory || '会话目录' } : undefined}
          expanded={session && clientState.fileTrees[session.id]} onExpandedChange={paths => {
            if (session) clientStore.update({ fileTrees: withFileTree(clientStore.snapshot().fileTrees, session.id, paths) });
          }}
          icon={Icon} onClose={closePanel} onInsert={reference => {
            if (!connection || !session) return;
            updateSessionComposer(connection.key, session.id, current => ({
              ...current, draft: `${current.draft}${current.draft && !/\s$/.test(current.draft) ? ' ' : ''}${reference} `,
            }));
          }} />}
        <TeamMessages key={JSON.stringify(['messages', connection?.key, connection?.address])}
          open={panelOpen && panel === 'messages'} blocked={teamBlocked} icon={Icon} scope={dataScope} workspaceRevision={workspaceRevision}
          onClose={closePanel} onUnread={reportTeamUnread}
          contactsWidth={clientState.contactsWidth} onContactsWidth={width => clientStore.update({ contactsWidth: width })}
          quoteTarget={quoteTarget?.title} insertion={composers?.teamInsertion} onQuote={quoteTeamMessage} onOpenWorkItem={openWorkItem} />
        {panelOpen && panel === 'shell' && <WorkspaceShell key={JSON.stringify([connection?.key, layout.selected, session?.id])}
          session={browser && connection && session ? { id: session.id, cwd: session.cwd } : undefined}
          station={station} onClose={closePanel} />}
      </div>
    </div>
    {mobileNav && <button className="shell-nav-scrim" aria-label="关闭会话导航" onClick={closeMobileNav} />}
    <SettingsView {...workstationSettings} open={Boolean(settings)} harnessSetup={harnessSetup}
      onAddCell={connection && workstationSettings.onAddCell && (async input => {
        await workstationSettings.onAddCell?.(input);
        void loadWorkspaces(connection.key, true);
      })}
      onRotateCellKey={connection && workstationSettings.onRotateCellKey && (async input => {
        const result = await workstationSettings.onRotateCellKey!(input);
        void loadWorkspaces(connection.key, true);
        return result;
      })}
      onRemoveCell={connection && workstationSettings.onRemoveCell && (async input => {
        await workstationSettings.onRemoveCell?.(input);
        void loadWorkspaces(connection.key, true);
      })}
      harnessDefaults={sessionDefaults.harnessDefaults ?? workstationSettings.harnessDefaults}
      sessionDefaultsRead={{ loading: sessionDefaults.sessionDefaultsLoading, error: sessionDefaults.sessionDefaultsError }}
      onChangeHarnessDefault={sessionDefaults.onChangeHarnessDefault}
      connections={connections}
      modelConnectionsError={managedConnections.error}
      onAddConnection={managedConnections.onAddConnection}
      onEditConnection={managedConnections.onEditConnection}
      onTestConnection={managedConnections.onTestConnection}
      onAddModel={managedConnections.onAddModel}
      onSetModelMetadata={managedConnections.onSetModelMetadata}
      onSetModelEnabled={managedConnections.onSetModelEnabled}
      onSetProviderKey={managedConnections.onSetProviderKey}
      onOpenOnboarding={() => { setSettings(undefined); setOnboarding(true); }}
      settingsLoading={workstationSettings.settingsLoading || sessionDefaults.sessionDefaultsLoading}
      settingsError={workstationSettings.settingsError ?? sessionDefaults.sessionDefaultsError ?? managedConnections.error}
      onRefreshSettings={settingsScope ? () => {
        workstationSettings.onRefreshSettings?.();
        sessionDefaults.onRefreshSessionDefaults?.();
        managedConnections.refresh();
      } : undefined}
      onClose={() => { if (!connectInFlight.current) setSettings(undefined); }} initialPage={settings}
      workstation={stationAddress ? { id: connection?.key ?? stationAddress, name: station, address: stationAddress,
        connected: Boolean(connection), local: station === '本机', claude: connection?.claude } : undefined}
      workstationAddress={browser?.origin ?? (settings === 'workstation-add' ? address : undefined)} allowWorkstationAddressChange={!browser}
      claudeLoginEnabled={Boolean(browser && connection)} onConnectWorkstation={connectFromSettings}
      workflowTiers={clientState.workflowTiers}
      onSuggestWorkflowTier={(key, tier) => clientStore.update({ workflowTiers: { ...clientStore.snapshot().workflowTiers, [key]: tier } })}
      preferences={{ theme, ...preferences }} onChangePreferences={patch => {
        if (patch.notifications !== undefined) throw new Error('通知提醒尚未接入。');
        if (patch.theme) setTheme(patch.theme);
        clientStore.update(mergePreferences(preferences, patch));
      }}
      sessionFilter={{ hideRules: clientState.sessionHideRules, showFiltered: clientState.showFilteredSessions, recentDays: clientState.sessionRecentDays }}
      onChangeSessionFilter={patch => clientStore.update({
        ...(patch.hideRules && { sessionHideRules: patch.hideRules }),
        ...(patch.showFiltered !== undefined && { showFilteredSessions: patch.showFiltered }),
        ...(patch.recentDays !== undefined && { sessionRecentDays: patch.recentDays }),
      })}
      workspaces={workspaceIndex} workspacesRead={workspaceState && { loading: workspaceState.loading, error: workspaceState.error }}
      focusWorkspace={settingsWorkspace}
      onRefreshWorkspaces={connection ? () => void loadWorkspaces(connection.key) : undefined}
      onLoadProjects={connection ? profile => call(transport, 'workspaceProjects', { key: connection.key, profile }) : undefined}
      onBindWorkspace={connection ? async input => {
        const result = await call(transport, 'bindWorkspace', { key: connection.key, ...input });
        if (result.kind === 'saved') {
          void loadWorkspaces(connection.key, true);
          setJobsRevision(value => value + 1);
        }
        return result;
      } : undefined}
      onRegisterWorkspace={connection ? async path => {
        const result = await call(transport, 'addWorkspace', { key: connection.key, path });
        void refresh(connection.key, true);
        return result;
      } : undefined}
      onInitWorkspace={connection ? async (path, profile) => {
        const result = await call(transport, 'initWorkspace', { key: connection.key, path, profile });
        if (result.ok) void loadWorkspaces(connection.key, true);
        return result;
      } : undefined} />
    <SettingsOnboarding open={onboarding} onClose={() => setOnboarding(false)}
      progress={{ workstation: Boolean(connection), session: all.length > 0 }}
      onOpenWorkstation={() => openSettings('workstation')} onManageConnections={() => openSettings('models')}
      onNewSession={canCreate ? () => newSession() : undefined} />
    {forkDialog && <SessionFork transport={transport} connectionKey={forkDialog.key} id={forkDialog.id}
      attempt={forkAttempts.get(forkDialog.source)} submit={anchor => fork(forkDialog, anchor)}
      forget={() => recordFork(forkDialog.source)} onClose={closeForkDialog} />}
    {dialog === 'connect' && <Dialog title="工作站设置" onClose={() => { if (!busy) { setPassword(''); setDialog(undefined); } }}
      onSubmit={() => void configure()} footer={<>
        {connection && <Button disabled={busy} onClick={() => void disconnect()}>{browser ? '退出工作站' : '断开连接'}</Button>}
        <Button kind="primary" type="submit" disabled={busy}>{busy ? '连接中…' : '连接'}</Button>
      </>}>
      <Field label="工作站地址"><input name="address" required={!browser} readOnly={Boolean(browser)} value={address}
        onChange={event => setAddress(event.target.value)} placeholder="https://workstation.example.com" /></Field>
      {!browser && <Field label="认证"><select value={auth} onChange={event => { setAuth(event.target.value as AuthMode); setPassword(''); }}>
        <option value="cookie">Pi Web Cookie</option><option value="basic">HTTP Basic（pi）</option><option value="none">无认证</option>
      </select></Field>}
      {(browser || auth !== 'none') && <Field label={browser ? '工作站密码' : 'Pi Web 密码'}><input name="password" type="password"
        autoComplete="current-password" required data-autofocus={browser ? '' : undefined} value={password}
        onChange={event => setPassword(event.target.value)} /></Field>}
      {modalError && <p className="desktop-form-error" role="alert">{modalError}</p>}
    </Dialog>}
    {dialog === 'choose' && connection && <Dialog title="在当前窗格打开会话" onClose={() => setDialog(undefined)}
      footer={<Button kind="primary" disabled={!canCreate} onClick={() => newSession(dialogPane.current)}>新建会话</Button>}>
      <div className="pane-session-picker">
        {all.length ? all.map(row => {
          const owner = panes.findIndex(pane => pane.tabs.some(tab => tab.id === row.id));
          return <button type="button" className="shell-button" key={row.id} onClick={() => {
            openSession(row, dialogPane.current);
            setDialog(undefined);
          }}><Icon name="session" /><span><strong>{row.title}</strong><small>{groupLabel(row)} · {harnessLabel(row.harness)}
            {owner >= 0 && panes[owner].id !== dialogPane.current ? ` · 已在窗格 ${owner + 1} 打开` : ''}</small></span><Icon name="arrow" /></button>;
        }) : <p className="muted">工作站暂无会话。</p>}
      </div>
    </Dialog>}
    {dialog === 'workspace-add' && connection && <WorkspaceAdd key="workspace-add" transport={transport} connectionKey={connection.key}
      root={root} initialPath={addPath} onAdded={workspace => void addedWorkspace(workspace.path)}
      onChanged={() => void loadWorkspaces(connection.key, true)} onClose={() => setDialog(undefined)} />}
    {dialog === 'workspace-rename' && connection && workspaceTarget && <WorkspaceRename key="workspace-rename" transport={transport}
      connectionKey={connection.key} workspace={workspaceTarget} onClose={() => setDialog(undefined)}
      onRenamed={index => {
        ++workspaceRequest.current;
        setWorkspaceRead({ key: connection.key, index, loading: false });
        takeWorkspaces(connection.key, index, true);
        setDialog(undefined);
      }} />}
    {dialog === 'workspace-remove' && connection && workspaceTarget && <WorkspaceRemove key="workspace-remove" transport={transport}
      connectionKey={connection.key} workspace={workspaceTarget} onClose={() => setDialog(undefined)}
      onConfigure={() => configureWorkspace(workspaceTarget.path)}
      onRemoved={() => { setDialog(undefined); void refresh(connection.key, true); }} />}
    {dialog === 'workspace-init' && connection && workspaceTarget && <WorkspaceInit key="workspace-init" transport={transport}
      connectionKey={connection.key} path={workspaceTarget.path}
      profiles={registered.find(item => item.path === workspaceTarget.path)?.bindings.map(binding => binding.profile) ?? []}
      onInitialized={() => void loadWorkspaces(connection.key, true)} onClose={() => setDialog(undefined)} />}
  </div>;
}
