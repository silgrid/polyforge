import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { matchWorkspace } from '@polyforge/shared';
import type { Workspace, WorkspaceIndex } from '@polyforge/shared';
import { CommandOutcomeUnknown, effectiveClaude, errorText, harnessLabel, harnessUsable, HostUnavailable, runtimeCapability } from '../shared/contract.ts';
import type { Connection, Harness, Session, SessionList, SubagentWorktreeState, TaskRow, Transport, WorkspaceMode } from '../shared/contract.ts';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import type { BrowserTransport } from './browser-transport.ts';
import { clientApp, remoteInstallBridge, useClientWorkstations } from './client-workstations.ts';
import type { NativeSetupSsh } from '../shared/native-remote-bridge.ts';
import { WorkstationMenu } from './WorkstationMenu.tsx';
import { phoneHosts } from './app-hosts.ts';
// The lazily loaded views' stylesheets where their imports were (scripts/vite-lazy-styles.mjs); the views are below Icon.
import './lazy-styles.ts?of=./settings/WorkstationDialog.tsx';
import { call } from './transport.ts';
import { useAfterOutage } from './after-outage.ts';
import { connectionLost, placeError } from './host-login.ts';
import './lazy-styles.ts?of=./FileExplorer.tsx';
import { butlerCount, RunPane, useButlers } from './RunPane.tsx';
import { HostMemoryNotice } from './HostMemoryNotice.tsx';
import './lazy-styles.ts?of=./dashboard/DashboardView.tsx';
import './lazy-styles.ts?of=./MemoryView.tsx';
import './lazy-styles.ts?of=./WorkItemsView.tsx';
import './lazy-styles.ts?of=./WorkflowsView.tsx';
import './lazy-styles.ts?of=./debug/DebugPanel.tsx';
import type { WorkItemFocus } from './WorkItemsView.tsx';
import { emptyComposer, forkUnknownText, SessionPanel, SessionView, toggleReference } from './SessionView.tsx';
import type { ComposerState, ForkAttempt } from './SessionView.tsx';
import { SettingsView, useWorkstationSettings } from './SettingsView.tsx';
import { checkComponents, useWorkstationSessionDefaults } from './settings/workstation-settings-client.ts';
import { useBundleWatch, useUpdateNews } from './update-watch.ts';
import { BrandVersion, newsDescription } from './BrandVersion.tsx';
import { SettingsVersionPopover } from './settings/SettingsVersionPopover.tsx';
import { useUsersAccess } from './settings/users-client.ts';
import { useWorkstationConnections } from './settings/workstation-connections-client.ts';
import type { SettingsPage, SettingsPlace, SettingsTarget } from './SettingsView.tsx';
import { SidebarResize } from './SidebarResize.tsx';
import { rightSidebarMax, rightSidebarMin, shownRightSidebarWidth } from './sidebar-width.ts';
import { OpenInFilesContext, openInFilesFailure, probeSessionPath, resolveOpenInFiles, targetLine } from './open-in-files.ts';
import type { FileReveal, FilesWorkspace, OpenInFiles } from './open-in-files.ts';
import type { SidebarSide } from './SidebarResize.tsx';
import { NewSessionMenu, SessionPicker } from './PanePicker.tsx';
import { SessionPanes } from './SessionPanes.tsx';
import { initialPaneLayout, isSessionTab, listPanes, pageTab, reducePanes, restorePaneLayout, savePaneLayout, webTab, webTabId } from './pane-layout.ts';
import type { PageKind, PageTab, Pane } from './pane-layout.ts';
import { usePoll } from './poll.ts';
import { applyDocumentPreferences, mergePreferences, terminalPreferences } from './shell-preferences.ts';
import { useHighDpi } from './screen-density.ts';
import { useClientState, withFileTabs, withFileTree } from './client-state.ts';
import { filterSessions } from './session-filter.ts';
import { usePullRefresh } from './pull-refresh.ts';
import { NativeWorkspaceAdd, topFolder, WorkspaceAdd } from './WorkspaceAdd.tsx';
import { PortsButton, PortsPopover, PreviewDialog } from './PreviewDialog.tsx';
import { OpenWebTabContext, PreviewOriginContext } from './web-tab-context.ts';
import { WorkRefs } from './SafeSessionMarkdown.tsx';
import type { ClientState, SidePanelChoice } from './client-state.ts';
import { RailMenu, SessionRow } from './SessionRows.tsx';
import { exportWorkspace } from './migration/migration-api.ts';
import type { StartedSession } from './migration/migration-api.ts';
import './lazy-styles.ts?of=./migration/MigrationPanel.tsx';
import './lazy-styles.ts?of=./rebuild/RebuildPanel.tsx';
import { hostBackground, onHostBackground } from '../shared/background-store.ts';
import { backgroundSessions, sessionActivity, sessionsInView, unread } from './session-activity.ts';
import { TeamMessages } from './TeamMessages.tsx';
import type { TeamQuoteInsertion } from './TeamMessages.tsx';
import { WorkspaceShell } from './WorkspaceShell.tsx';
import { lazyView, loadCopy, LoadDialog, LoadState } from './lazy-view.tsx';
import { installationLabels, useHarnessSetup } from './useHarnessSetup.ts';
import { invalidateSessionOptions } from './useSessionOptions.ts';
import { localBridge } from './LocalUpdateStatus.tsx';
import { onPhone, phoneShell, useBackLayer, usePhone } from './mobile-shell.ts';
import { Button, ConfirmActionDialog, Dialog, ErrorDetail, Field, setAppThemeSource, toast, useConfirmAction, useDocumentTheme } from './ui/index.ts';
import { ThemeMenu } from './ThemeMenu.tsx';
import { RailFlyout } from './RailFlyout.tsx';
import { BackIcon } from './ui/icons.tsx';
import './pull-refresh.css';
import './app-shell.css';
// The app icon at 30 px (owner 12-05, 25 px and 20% more): the small master (apps/brand, owner 2026-12-04: 32 px or less draws the stem and ring only),
// through the tab icon, its byte copy apps/brand/generate.mjs writes inside the client (the release's desktop smoke
// builds a copy of apps/client alone); inlined by Vite as a data: URL (index.html's img-src allows it).
import brandMark from './pwa/favicon.svg';
import { sendQueue } from './send-queue.ts';
import { FeedbackProvider } from './feedback/FeedbackDialog.tsx';

// When the page last asked the Mac app to sign it in again by itself; a login that fails at once stops the loop.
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
/** A group of 已删除的工作空间: the sessions of one deleted workspace, by its name. */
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

const icons = {
  station: 'M2 2.8h12v8.1H2zM8 11v2.2m-3 0h6',
  bug: 'M5.5 6.6a2.5 2.5 0 0 1 5 0v3.6a2.5 2.5 0 0 1-5 0ZM5.5 8.4H2.8m10.4 0h-2.7m-5 2.4-2 1.5m7-1.5 2 1.5M5.7 5.4 3.9 4m6.4 1.4L12.1 4M6.6 4.3 5.9 2.6m3.5 1.7.7-1.7',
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
  // 跟随系统 in the theme menu: a circle, its right half hatched (「自动」).
  auto: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Zm0 0v11m2-10.6v10.2m2-8.4v6.6',
  // 雾青: a drop.
  mist: 'M8 2.2c2.4 2.9 4 5 4 7a4 4 0 0 1-8 0c0-2 1.6-4.1 4-7Z',
  sun: 'M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.5 1.5m7 7L13 13M3 13l1.5-1.5m7-7L13 3',
  arrow: 'M2.5 8h10.8M9.5 4.5 13 8l-3.5 3.5',
  check: 'm3 8 3.5 3.5L13 5',
  search: 'M7 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm3-1 3 3',
  link: 'm6.5 9.5 3-3M6 5.5l1.5-1.5a2.8 2.8 0 1 1 4 4L10 9.5m0 1L8.5 12a2.8 2.8 0 1 1-4-4L6 6.5',
  more: 'M3.6 8h.01M8 8h.01M12.4 8h.01',
  workspace: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8zM5 9h6',
  archive: 'M2 3h12v3H2zM3 6v7h10V6M6.5 8.5h3',
  // Two steps and the one after them: a lane's DAG.
  flow: 'M2 3h3.5v3H2zM10.5 3H14v3h-3.5zM6.2 10h3.6v3H6.2zM5.5 4.5h5M3.8 6v1.8c0 .7.5 1.2 1.2 1.2H8v1M12.2 6v1.8c0 .7-.5 1.2-1.2 1.2H8',
  // Two boxes and the arrow between them: 数据迁移.
  // A window and the arrow out of it: 端口, a dev server's page in a new tab.
  preview: 'M9 2.5h4.5V7m0-4.5-6 6M12 9.5v4H2.5V4h4',
  // A window with its left column and an arrow out of it or into it: 收起侧栏, 展开侧栏.
  railFold: 'M2 2.5h12v11H2zM6 2.5v11M11 6 9 8l2 2',
  railUnfold: 'M2 2.5h12v11H2zM6 2.5v11M9 6l2 2-2 2',
};

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

// The pages, panels and dialogs the first screen does not show: each a chunk fetched when it first renders
// (lazy-view.tsx), its stand-in in its place meanwhile. The conversations, the composer and the session list stay in the
// main script; so do the panels mounted with it (工单, 团队消息, the 终端's frame: its xterm is WorkspaceShell's own chunk).
const pageState = (what: string) => (_props: unknown, failed: boolean) => <LoadState className="lazy-load-state" what={what} failed={failed} />;
const MemoryView = lazyView(() => import('./MemoryView.tsx').then(module => module.MemoryView),
  (_props, failed) => <div className="shell-center-page"><LoadState className="lazy-load-state" what="记忆" failed={failed} /></div>);
const WorkItemsView = lazyView(() => import('./WorkItemsView.tsx').then(module => module.WorkItemsView), pageState('工单'));
const WorkflowsView = lazyView(() => import('./WorkflowsView.tsx').then(module => module.WorkflowsView), pageState('工作流'));
const DashboardView = lazyView(() => import('./dashboard/DashboardView.tsx').then(module => module.DashboardView), pageState('AIHub 大盘'));
const MigrationPanel = lazyView(() => import('./migration/MigrationPanel.tsx').then(module => module.MigrationPanel), pageState('数据迁移'));
const RebuildPanel = lazyView(() => import('./rebuild/RebuildPanel.tsx').then(module => module.RebuildPanel), pageState('重建环境'));
const FileExplorer = lazyView(() => import('./FileExplorer.tsx').then(module => module.FileExplorer),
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

/** The drafts whose opening text was put in their conversation's composer: once each, so text the owner cleared stays cleared. */
const openingShown = new Set<string>();

/** The page of the host that serves it, signed in with the browser's login cookie (browser-transport.ts). */
export function App({ transport }: { transport: BrowserTransport }) {
  const { origin } = transport;
  // The Mac app's hosts; a browser and an older app have none and sign in with the host password.
  const hosts = useClientWorkstations();
  // A phone app's saved hosts for the top bar's host menu (app-hosts.ts, owner 12-05 「乙」); none in a browser, a Mac app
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
  const [workspaceHost, setWorkspaceHost] = useState<{ key: string; mode?: WorkspaceMode; error?: string }>();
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
  // The worktrees its Pi sub-agents kept, listed in the confirmation, and whether they go with it (owner 12-02: unchecked).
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
    setWorkspaceHost(undefined);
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
    void call(transport, 'workspaceMode', { key }).then(mode => {
      if (currentConnectionKey.current === key && workspaceRequest.current === revision) setWorkspaceHost({ key, mode });
    }, failure => {
      if (currentConnectionKey.current === key && workspaceRequest.current === revision) setWorkspaceHost({ key, error: errorText(failure) });
    });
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

  // The top bar counts what the jobs panel lists as running or waiting for an answer, from one light read: at once, then
  // every minute while the page is visible.
  usePoll(async signal => {
    const key = connection?.key;
    if (!key) return;
    const count = await call(transport, 'runningJobs', { key }).catch(() => undefined);
    if (!signal.aborted) setRunningJobs(count ?? undefined);
  }, connection?.key ? 60_000 : undefined, [connection?.key, transport, jobsRevision]);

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
  const butlers = useButlers(Boolean(connection), panelOpen && panel === 'jobs');
  const attention = connection ? butlerCount(butlers) : 0;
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
  const workspaceMode = workspaceHost?.key === connection?.key ? workspaceHost?.mode : undefined;
  const workspaceModeError = workspaceHost?.key === connection?.key ? workspaceHost?.error : undefined;
  const removedWorkspaceLabel = workspaceMode === 'native' ? '已注销' : workspaceMode === 'kiri' ? '已删除' : '已移除';
  const removedWorkspaceTitle = `${removedWorkspaceLabel}的工作空间`;
  const registered = workspaceIndex?.workspaces ?? [];
  const runWorkspaces = useMemo(() => registered.filter(item => !item.disabled).map(item => item.path), [registered]);
  // Page tabs restored (or opened) without their workspace's name take the sidebar's; a name already right changes nothing.
  useEffect(() => {
    if (!workspaceIndex) return;
    dispatchPanes({ type: 'page-names', names: new Map(workspaceIndex.workspaces.map(item => [item.path, item.name])) });
  }, [workspaceIndex, layout.tree]);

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
  // A host that cannot list them (before dev.26, or the read failed) leaves the confirmation as it was: nothing removed.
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
  // 已删除的工作空间: read-only history, one group per deleted workspace name.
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
  // 已删除的工作空间 folds like 工作空间, its fold kept in the host's page state so a reload keeps it (polyforge#330).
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
  // The brand's newer-version mark (update-watch.ts, polyforge#313): the Bundle checked in the background while connected,
  // and in the Mac app the app's own newer release.
  useBundleWatch(connection && workstationSettings.bundleVersion ? checkComponents : undefined, workstationSettings.bundleVersion);
  const updateNews = useUpdateNews(workstationSettings.bundleVersion);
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
  // Adding a workspace is a desktop's (polyforge#318): a phone's empty state says so instead.
  const addWorkspaceAction = connection && workspaceMode && !phone ? () => openWorkspaceAdd() : undefined;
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

  // Its projects: the workspace's 项目绑定 (its tab on a desktop, dev.31 SETLAYOUT).
  function configureWorkspace(path: string) {
    openSettings('workspaces', { workspace: path, section: 'bindings' });
  }

  /** `closed`: added after its dialog closed, so the sidebar lists it without opening its group (owner 12-03). */
  /** `importData`: 「从旧环境导入数据」 was checked: the new workspace's migration page opens (unless the dialog was closed first). */
  /**
   * `bound`: it was bound to projects (and not importing): 重建环境 opens on it behind the dialog, which keeps its own
   * result (pf init, projects not linked); its 完成 then shows the page that brings the repositories and their tools.
   */
  async function addedWorkspace(path: string, closed: boolean, importData: boolean, bound = false) {
    if (!connection || currentConnectionKey.current !== connection.key) return;
    if (!closed) {
      setExpandedGroup(workspaceKey(path));
      setWorkspacesExpanded(true);
    }
    await refresh(connection.key, true);
    if (importData && !closed) {
      setDialog(undefined);
      showMigration(path);
    } else if (bound && !closed) {
      showRebuild(path);
    }
  }

  /**
   * Opens 设置 at `page` and where on it (settings/types.ts SettingsTarget: a host that refused its saved key is
   * `{ host, focus: 'key' }`, the rail's 「需要先更新镜像」 is 此主机 at `{ section: 'image' }`). Without a page, on the
   * page shown last (S17, kept in the client state), else the first; a phone (the phone apps too, since dev.30) on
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
   * 端口 (PORTS, polyforge#308; desktop only): a dev server's page in a 网页 tab (WebTab.tsx) — the port's open tab, else
   * a new one in the selected pane. A path (a reply's link) moves that tab's page there; none keeps where it is.
   */
  function openWebTab(port: number, path?: string) {
    if (!webTabs) return;
    dispatchPanes({ type: 'open', row: webTab(port, path) });
    if (path !== undefined) dispatchPanes({ type: 'web-page', id: webTabId(port), path });
    setCenterPage('conversation');
  }

  /**
   * A page tab of a workspace in the selected pane, or the open one brought forward: opening it again never starts it
   * over (its page's own 「重新开始」 does).
   */
  function showPage(page: PageKind, workspace: string) {
    setMobileNav(false);
    dispatchPanes({ type: 'open', row: pageTab(page, workspace, workspaceName(workspace)) });
    setCenterPage('conversation');
  }

  /** 数据迁移 into a workspace on this host: its 「⋯ → 导入」, or one 添加工作空间 just made with 「从旧环境导入数据」. */
  const showMigration = (workspace: string) => showPage('migration', workspace);
  /** 重建环境 of a workspace: its repositories' declared environment, checked against this host and rebuilt. */
  const showRebuild = (workspace: string) => showPage('rebuild', workspace);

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

  /** A session the host started for 「导出」 or 数据迁移's 「导入」: listed at once (as listed, when it is) and opened in the selected pane. */
  function openStarted(session: StartedSession, workspace: string) {
    if (!connection) return;
    const row: Session = sessionsById.get(session.id) ?? { ...session, archived: false, workspace, general: false };
    setCreated(current => [row, ...current.filter(item => item.id !== row.id)]);
    openSession(row);
    void refresh(connection.key);
  }

  async function exportFrom(workspace: Workspace) {
    try { openStarted(await exportWorkspace(workspace.path), workspace.path); }
    catch (error) { toast(`未能开始导出：${errorText(error)}`, { tone: 'error' }); }
  }

  /**
   * 数据迁移's import conversation, beside its tab, which stays: in another pane when the layout is split (both in view),
   * else a new tab right after it. A layout is never split for it.
   */
  function openImport(session: StartedSession, tab: PageTab, owner: Pane) {
    if (!connection) return;
    const row: Session = sessionsById.get(session.id) ?? { ...session, archived: false, workspace: session.cwd, general: false };
    setCreated(current => [row, ...current.filter(item => item.id !== row.id)]);
    revealInNavigation(row);
    const other = phone ? undefined : panes.find(pane => pane.id !== owner.id);
    dispatchPanes(other ? { type: 'open', row, pane: other.id } : { type: 'open', row, pane: owner.id, after: tab.id });
    setCenterPage('conversation');
    setMobileNav(false);
    void refresh(connection.key);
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
   * 主机设置's ×, Esc: it closes at any time (owner 12-03). A sign-in under way only reads, so it stops with it: its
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
  function renderSessionRows(rows: Session[], readOnly = false) {
    return rows.map(row => {
      const busy = running.has(row.id) || awaiting.has(row.id) ? '会话运行中，停止后才能归档。' : undefined;
      return <SessionRow key={row.id} row={row} icon={Icon} current={onConversationPage && row.id === session?.id} activity={activity(row.id)}
        onOpen={() => openSession(row)} actions={readOnly ? { kind: 'none' } : row.archived
          ? { kind: 'archived', onRestore: () => void archiveSession(row, false) }
          : { kind: 'listed', busy, onRename: name => renameSession(row, name), onArchive: () => void archiveSession(row, true),
            onDelete: () => erasure.ask(row) }} />;
    });
  }

  const pageLinks = <>
    <button className="shell-button" aria-label="工单入口" aria-current={workItemsOpen ? 'page' : undefined}
      onClick={showWorkItems}><Icon name="jobs" /><span className="shell-rail-label">工单</span></button>
    <button className="shell-button shell-memory-nav" aria-current={memoryOpen ? 'page' : undefined}
      onClick={showMemory}><Icon name="folder" /><span className="shell-rail-label">记忆</span></button>
    <button className="shell-button shell-workflows-nav" aria-current={workflowsOpen ? 'page' : undefined}
      onClick={showWorkflows}><Icon name="flow" /><span className="shell-rail-label">工作流</span></button>
    <button className="shell-button shell-aihub-nav" aria-current={aihubOpen ? 'page' : undefined}
      onClick={showDashboard}><Icon name="grid" /><span className="shell-rail-label">AIHub</span></button>
  </>;
  const workspaceTools = <>
    <button className="shell-button shell-icon-button shell-filter-toggle" aria-label="筛选会话" aria-expanded={showFilter} disabled={!connection}
      onClick={() => { if (showFilter) setFilter(''); setShowFilter(!showFilter); }}><Icon name="search" /></button>
    {/* Managing workspaces (add, 「⋯」, 添加为工作空间) is a desktop's: a phone does not render it. */}
    {!phone && <button className="shell-button shell-icon-button" aria-label="添加工作空间" title={workspaceMode === 'kiri' ? '在主机根目录下添加工作空间' : '添加工作空间'}
      disabled={!connection || !workspaceMode}
      onClick={() => openWorkspaceAdd()}><Icon name="plus" /></button>}
  </>;
  const filterField = <label className="shell-filter"><Icon name="search" /><input ref={filterInput} aria-label="筛选会话" placeholder="筛选会话"
    value={filter} onChange={event => setFilter(event.target.value)} disabled={!connection} /></label>;
  const workspaceGroupsView = <section className="shell-workspace-groups" aria-label="工作空间">
    {workspaceGroups.map(({ path, rows, workspace }) => {
      const key = workspaceKey(path);
      const expanded = Boolean(term) || key === openGroup;
      const name = workspace?.name ?? directoryLabel(path);
      return <section className="shell-directory shell-workspace" key={key}>
        <div className="shell-directory-head">
          <button type="button" className="shell-button shell-directory-toggle" aria-expanded={expanded}
            data-current={onConversationPage && sessionPlace?.workspace === path} title={path} onClick={() => toggleGroup(key)}>
            <Icon name="folder" /><span className="shell-workspace-label"><span className="shell-workspace-name">{name}</span>
              <small className="shell-workspace-tags">{workspaceTags(workspace, workspaceIndex)}</small></span>
            <small className="shell-group-count">{rows.length}</small>
          </button>
          {/* 重命名, 停用 and 重新初始化 are 设置 › 工作空间's rows: the menu opens 设置 at them. */}
          {workspace && !phone && <RailMenu icon={Icon} label={`${name} 工作空间菜单`} items={[
            { label: '重命名', run: () => openSettings('workspaces', { workspace: path, focus: 'name' }) },
            { label: '配置项目', run: () => configureWorkspace(path) },
            { label: '重新初始化', run: () => openSettings('workspaces', { workspace: path, section: 'maintenance' }) },
            { label: '停用', run: () => openSettings('workspaces', { workspace: path, focus: 'enabled' }) },
            { label: '导入', run: () => showMigration(path) },
            { label: '导出', run: () => void exportFrom(workspace) },
            { label: '重建环境', run: () => showRebuild(path) },
          ]} />}
          <button className="shell-button shell-icon-button" aria-label={`在 ${name} 新建会话`} disabled={!canCreate}
            onClick={() => newSession(layout.selected, path)}><Icon name="plus" /></button>
        </div>
        {expanded && <div className="shell-directory-rows">{rows.length ? renderSessionRows(rows)
          : <p className="shell-list-note shell-group-empty">暂无会话</p>}</div>}
  </section>;
    })}
    {connection && !term && !workspaceGroups.length && workspaceIndex &&
      <p className="shell-list-note shell-group-empty">暂无工作空间</p>}
  </section>;
  const generalNew = <button className="shell-button shell-icon-button" aria-label="新建对话" title="在主机根目录中创建会话"
    disabled={!canCreate} onClick={() => newSession(layout.selected, root)}><Icon name="plus" /></button>;
  const generalRowsView = <div className="shell-directory-rows shell-general-rows">{renderSessionRows(generalRows)}
    {connection && !term && !generalRows.length && <p className="shell-list-note shell-group-empty">暂无对话</p>}</div>;
  // 反馈: every entry below (session, work item, 设置, an error's or a failed step's card) opens one dialog, through the host.
  return <FeedbackProvider enabled={Boolean(connection)}
    // The Mac app's own version, else the host's page, which is the Bundle's.
    clientVersion={debugVersions.client ?? (workstationSettings.bundleVersion && `${workstationSettings.bundleVersion} (page${phone ? ', phone' : ''})`)}>
  <div className="app-shell" data-compact={compact || undefined} data-phone={phone || undefined}
    data-foot={onConversationPage || panelOpen ? 'surface' : undefined}
    data-rail-folded={railFolded || undefined} data-state-pending={!stateSettled || undefined} style={shellStyle}>
    <aside id="session-navigation" className={`shell-rail ${mobileNav ? 'is-open' : ''}`} aria-label="会话导航">
      {/* The brand names the host's Bundle version (the Bundle layer of the two-layer update, owner 2026-12-03), marked
          「· B ↑」 when a newer one is known (BrandVersion.tsx); a click checks and applies the online Bundle update. A
          Bundle that needs a newer image sends the user to 设置 › 主机 › 此主机. */}
      <div className="shell-brand">{connection
        ? <SettingsVersionPopover bundleVersion={workstationSettings.bundleVersion} bundlePreviousVersion={workstationSettings.bundlePreviousVersion}
          loading={workstationSettings.settingsLoading} onCheck={workstationSettings.checkComponents} fromMenu
          onOpenImage={() => openSettings('workstation', { section: 'image' })} trigger={{ className: 'shell-brand-button',
            label: workstationSettings.bundleVersion ? `Bundle 版本 ${workstationSettings.bundleVersion}` : 'Bundle 版本',
            title: railTitle(workstationSettings.bundleVersion ? `Polyforge ${workstationSettings.bundleVersion}` : 'Polyforge'),
            description: newsDescription(updateNews),
            children: <><img className="shell-brand-mark" src={brandMark} alt="" draggable={false} />
              <div className="shell-brand-text">Polyforge{workstationSettings.bundleVersion &&
                <BrandVersion installed={workstationSettings.bundleVersion} news={updateNews} />}</div></> }} />
        : <><img className="shell-brand-mark" src={brandMark} alt="" draggable={false} /><div>Polyforge</div></>}</div>
      {/* The folded strip's three cards (a desktop's only): each opens its flyout beside the strip. */}
      {railFolded && <div className="shell-fold-strip">
        <RailFlyout label="polyforge" icon={<Icon name="grid" />}>{close => <>
          <div className="shell-flyout-head"><span>polyforge</span></div>
          <div className="shell-rail-links" onClick={close}>{pageLinks}</div></>}</RailFlyout>
        <RailFlyout label="工作空间" icon={<Icon name="workspace" />}>{() => <>
          <div className="shell-flyout-head"><span>工作空间</span>{workspaceTools}</div>
          {showFilter && filterField}
          <div className="shell-flyout-list">{workspaceGroupsView}</div></>}</RailFlyout>
        <RailFlyout label="对话" icon={<Icon name="session" />}>{() => <>
          <div className="shell-flyout-head"><span>对话</span>{generalNew}</div>
          <div className="shell-flyout-list">{generalRowsView}</div></>}</RailFlyout>
      </div>}
      {/* polyforge: the four pages, one card beside 工作空间 and 对话; its fold is kept with the host's interface state. */}
      <section className="shell-fold-section shell-polyforge-card" aria-label="polyforge">
        <div className="shell-projects-heading">
          <button type="button" className="shell-button shell-section-toggle" aria-expanded={polyforgeOpen}
            onClick={() => clientStore.update({ polyforgeFolded: polyforgeOpen })}><Icon name={polyforgeOpen ? 'chevron' : 'arrow'} /><span>polyforge</span></button>
        </div>
        {polyforgeOpen && <div className="shell-rail-links">{pageLinks}</div>}
      </section>
      <div className="shell-projects-heading">
        <button type="button" className="shell-button shell-section-toggle" aria-expanded={workspacesOpen}
          onClick={() => setWorkspacesExpanded(!workspacesExpanded)}><Icon name={workspacesOpen ? 'chevron' : 'arrow'} /><span>工作空间</span></button>
        {workspaceTools}
      </div>
      {showFilter && !railFolded && filterField}
      <div className="shell-session-list" aria-label="会话列表" {...listPull.handlers}>
        {/* The list's rows in one block, so the foot below can sit on the list's last line (.shell-list-foot). */}
        <div className="shell-list-main">
        <div className="shell-pull" aria-hidden="true" data-refreshing={pulledRefresh || undefined}
          style={{ '--pull': pulledRefresh ? 1 : listPull.pull } as CSSProperties}>
          <span className="shell-pull-bar" /><small>{pulledRefresh ? '正在刷新…' : '继续下拉刷新'}</small>
        </div>
        <span className="shell-visually-hidden" role="status">{pulledRefresh ? '正在刷新会话列表' : ''}</span>
        {listError && <p className="shell-list-note" role="alert">{listError}</p>}
        {/* Compat for an older Mac app or image (stationIssue): delete at the v0.3.0 release (owner 2026-12-02, Q1). */}
        {connection?.list.stationIssue && <p className="shell-list-note shell-station-issue" role="note">{connection.list.stationIssue}</p>}
        {workspaceModeError && <div className="shell-list-note" role="alert">无法确认工作空间操作方式：{workspaceModeError}
          <button type="button" className="shell-button shell-inline-action" onClick={() => connection && void loadWorkspaces(connection.key)}>重试</button></div>}
        {workspaceState?.error && <div className="shell-list-note" role="alert">无法读取工作空间：{workspaceState.error}
          <button type="button" className="shell-button shell-inline-action" disabled={workspaceState.loading}
            onClick={() => connection && void loadWorkspaces(connection.key)}>重试</button></div>}
        {/* 已归档 (pi-web's archive view): it takes the list's place, one group per place, each row with 恢复. */}
        {archiveOpen ? <section className="shell-archive" aria-label="已归档的会话">
          <div className="shell-archive-head">
            <button type="button" className="shell-button" onClick={() => setShowArchived(false)}><BackIcon strokeWidth={1.25} />返回</button>
            <h2 className="shell-section-heading">已归档 {archivedCount}</h2>
          </div>
          {archivedGroups.map(({ key, label, rows }) => <section key={key} className="shell-archive-group" aria-label={label}>
            <h3 className="shell-section-heading">{label}</h3>
            <div className="shell-directory-rows">{renderSessionRows(rows)}</div>
          </section>)}
          {!archivedGroups.length && <p className="shell-list-note">没有匹配的已归档会话</p>}
        </section> : <>
        {workspacesOpen && workspaceGroupsView}
        <section className="shell-directory shell-general-group">
          <div className="shell-directory-head">
            <button className="shell-button shell-directory-toggle" aria-expanded={generalOpen}
              onClick={() => setGeneralExpanded(!generalExpanded)}><Icon name={generalOpen ? 'chevron' : 'arrow'} /><span>对话</span></button>
            {generalNew}
          </div>
          {generalOpen && generalRowsView}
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
                  <span>{directoryLabel(cwd)}</span><small className="shell-group-count">{rows.length}</small>
                </button>
                {/* Only a first-level folder of the root can be a workspace. */}
                {(workspaceMode === 'native' || (workspaceMode === 'kiri' && topFolder(root, cwd))) && !phone && <button className="shell-button shell-icon-button" aria-label={`将 ${cwd} 添加为工作空间`}
                  title="添加为工作空间" disabled={!connection} onClick={() => openWorkspaceAdd(cwd)}>
                  <Icon name="workspace" /></button>}
              </div>
              {expanded && <div className="shell-directory-rows">{renderSessionRows(rows)}</div>}
            </section>;
          })}
        </section>}
        {/* An empty workstation needs no line of its own: each group already says it is empty. */}
        {!shownCount && !workspaceGroups.length && (term || !connection) && <p className="shell-list-note">{connection ? '没有匹配的会话'
          : restoring ? '正在连接主机…' : '未连接主机'}</p>}
        </>}
        </div>
        {/* At the list's foot (owner 12-06, polyforge#330): 已删除的工作空间, a deleted workspace's sessions as read-only
            history to view, copy, continue in a new session, or delete one by one, folded as 工作空间 is; then the note on
            the sessions the sidebar filter leaves out. */}
        {!archiveOpen && (deletedRows.size > 0 || (connection && (filteredCount > 0 || agedCount > 0))) && <div className="shell-list-foot">
        {deletedRows.size > 0 && <section className="shell-directory-section shell-deleted-section" aria-label={removedWorkspaceTitle}>
          <div className="shell-projects-heading">
            <button type="button" className="shell-button shell-section-toggle" aria-expanded={deletedOpen}
              onClick={() => clientStore.update({ deletedWorkspacesFolded: !clientState.deletedWorkspacesFolded })}><Icon name={deletedOpen ? 'chevron' : 'arrow'} /><span>{removedWorkspaceTitle}</span></button>
          </div>
          {deletedOpen && [...deletedRows].map(([name, rows]) => {
            const key = deletedKey(name);
            const expanded = Boolean(term) || key === openGroup;
            return <section className="shell-directory" key={key}>
              <div className="shell-directory-head">
                <button type="button" className="shell-button shell-directory-toggle" aria-expanded={expanded}
                  data-current={onConversationPage && sessionPlace && groupKey(sessionPlace) === key} title={`${name}（已删除，会话只读）`}
                  onClick={() => toggleGroup(key)}>
                  <span>{name}</span><small className="shell-group-count">{rows.length}</small>
                </button>
              </div>
              {expanded && <div className="shell-directory-rows">{rows.map(row => <div className="shell-deleted-row" key={row.id}>
                {renderSessionRows([row], true)}
                <button type="button" className="shell-button shell-icon-button" aria-label={`删除会话 ${row.title}`} title="删除会话"
                  disabled={!connection} onClick={() => erasure.ask(row)}><Icon name="close" /></button>
              </div>)}</div>}
            </section>;
          })}
        </section>}
        {connection && (filteredCount > 0 || agedCount > 0) && <div className="shell-filter-note">
          {filteredCount > 0 && <label><input type="checkbox" checked={clientState.showFilteredSessions}
            onChange={event => clientStore.update({ showFilteredSessions: event.target.checked })} />显示已过滤的 {filteredCount} 个会话</label>}
          {agedCount > 0 && <p>{agedCount} 个会话早于 {clientState.sessionRecentDays} 天未列出</p>}
        </div>}
        </div>}
      </div>
      {connection && archivedCount > 0 && !archiveOpen && <button type="button" className="shell-button shell-archive-toggle"
        onClick={() => setShowArchived(true)}><Icon name="archive" />已归档 {archivedCount}</button>}
      {/* The foot is icons only, together at its right end, so it stays one line at the narrowest rail and in the
          folded strip. */}
      <div className="shell-rail-footer">
        <button type="button" className="shell-button shell-icon-button" aria-label="设置" title="设置" onClick={() => openSettings()}><Icon name="settings" /></button>
        {/* 端口 (PreviewDialog.tsx; 预览 among the page links before rc.1, polyforge#313): the dev servers listening
            inside the host, opened through its /preview/<port>/ — on a desktop a popover above, a row in a 网页 tab
            (PORTS polyforge#308); on a phone a dialog, a row in a page of its own. */}
        {phone ? <PortsButton key={connection?.key ?? 'disconnected'} disabled={!connection} onClick={showPreview} icon={<Icon name="preview" />} />
          : <PortsPopover key={connection?.key ?? 'disconnected'} disabled={!connection} sessionTitle={sessionTitle}
            onOpen={webTabs ? port => openWebTab(port) : undefined} onOrigin={setPreviewOrigin} icon={<Icon name="preview" />} />}
        {!phone && <button type="button" className="shell-button shell-icon-button shell-rail-fold" aria-label={railFolded ? '展开侧栏' : '收起侧栏'}
          title={railFolded ? '展开侧栏' : '收起侧栏'} aria-controls="session-navigation" onClick={() => foldRail(!railFolded)}>
          <Icon name={railFolded ? 'railUnfold' : 'railFold'} /></button>}
      </div>
    </aside>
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
            renderPage={(pane, tab, shown) => <div className="pane-page" hidden={!shown}>{tab.page === 'migration'
              ? <MigrationPanel key={`${connection?.key ?? 'disconnected'}:${tab.id}`} localStation={localStation}
                root={workspaceIndex?.root ?? root} hostRoot={workspaceIndex?.hostRoot ?? null}
                workspace={tab.workspace} name={workspaceName(tab.workspace)} visible={shown && onConversationPage} blocked={dataBlocked}
                onOpenSession={started => openImport(started, tab, pane)} />
              : <RebuildPanel key={`${connection?.key ?? 'disconnected'}:${tab.id}`} workspace={tab.workspace}
                name={workspaceName(tab.workspace)} visible={shown && onConversationPage} />}</div>}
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
              onToolEnd={tool => { if (tool.toolName.startsWith('wf_')) onChange(); }} onSettled={onChange} />}</AuthorChat> : undefined} />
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
          resources={{ local: localStation, onAdjust: clientApp() ? () => openSettings('workstation', { section: 'resources' }) : undefined }} />}
        {/* Keyed by the connection only: another panel, a collapsed panel or another session leaves its terminal running. */}
        <WorkspaceShell key={connection ? `shell:${connection.key}` : 'shell:disconnected'} hidden={!(panelOpen && panel === 'shell')}
          session={connection && session ? { id: session.id, cwd: session.cwd } : undefined}
          transport={transport} connection={connection?.key} station={station} onClose={closePanel} preferences={terminalPreferences(clientState)}
          theme={shownTheme} request={terminalRequest} />
      </div>
    </div></OpenInFilesContext.Provider>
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
      onSetCellServer={connection && workstationSettings.onSetCellServer && (async input => {
        const result = await workstationSettings.onSetCellServer!(input);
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
      onRemoveConnection={managedConnections.onRemoveConnection}
      onTestConnection={managedConnections.onTestConnection}
      onSetModels={managedConnections.onSetModels}
      onProbeModels={managedConnections.onProbeModels}
      onSetModelMetadata={managedConnections.onSetModelMetadata}
      onSetModelEnabled={managedConnections.onSetModelEnabled}
      onSetProviderKey={managedConnections.onSetProviderKey}
      onboarding={{ workstation: Boolean(connection), session: all.length > 0,
        // A model connection with a model to use (Pi's catalog lists every Pi provider's), or Claude Code signed in.
        connection: Boolean(connections?.some(row => row.models?.length) || workstationSettings.harnessCatalogs?.pi?.length)
          || connection?.claude === 'available' }}
      onNewSession={canCreate ? () => { setSettings(undefined); newSession(); } : undefined}
      settingsLoading={workstationSettings.settingsLoading || sessionDefaults.sessionDefaultsLoading}
      settingsError={workstationSettings.settingsError ?? sessionDefaults.sessionDefaultsError ?? managedConnections.error}
      onRefreshSettings={settingsScope ? () => {
        workstationSettings.onRefreshSettings?.();
        sessionDefaults.onRefreshSessionDefaults?.();
        managedConnections.refresh();
      } : undefined}
      onClose={() => setSettings(undefined)} place={settings} onNavigate={page => clientStore.update({ settingsPage: page })}
      debugPanel={active => <DebugPanel variant="page" active={active} titleOf={sessionTitle} versions={debugVersions} />}
      workstation={{ id: connection?.key ?? origin, name: station, address: origin, connected: Boolean(connection), local: localStation }}
      aihubQuarantineSeen={clientState.aihubQuarantineSeen} onSeeAihubQuarantine={name => clientStore.save({ aihubQuarantineSeen: name })}
      claudeLoginEnabled={Boolean(connection)}
      // Only a browser signs out: the Mac app signs each of its hosts in by itself.
      onSignOut={connection && !localBridge() && !clientApp() ? signOut : undefined}
      // A preference's ✓ in 设置 waits for the host to store it; one it did not store says why (clientStore.save). Only
      // the keys a change names are saved: two changes in one tick (two sliders coming to rest as 设置 closes) both stay.
      preferences={{ theme, ...preferences }} onChangePreferences={patch => {
        if (patch.theme) setTheme(patch.theme);
        const next = mergePreferences(preferences, patch);
        return clientStore.save(Object.fromEntries(Object.keys(patch).filter(key => key in next)
          .map(key => [key, next[key as keyof typeof next]])) as Partial<typeof next>);
      }}
      sessionFilter={{ hideRules: clientState.sessionHideRules, showFiltered: clientState.showFilteredSessions, recentDays: clientState.sessionRecentDays }}
      onChangeSessionFilter={patch => clientStore.save({
        ...(patch.hideRules && { sessionHideRules: patch.hideRules }),
        ...(patch.showFiltered !== undefined && { showFilteredSessions: patch.showFiltered }),
        ...(patch.recentDays !== undefined && { sessionRecentDays: patch.recentDays }),
      })}
      workspaces={workspaceIndex} workspacesRead={workspaceState && { loading: workspaceState.loading, error: workspaceState.error }}
      onRefreshWorkspaces={connection ? () => void loadWorkspaces(connection.key) : undefined}
      workspaceMode={workspaceMode} workspaceModeError={workspaceModeError}
      onAddWorkspace={connection && workspaceMode ? () => openWorkspaceAdd(undefined, true) : undefined}
      onChooseWorkspacePath={workspaceMode === 'native' ? path => openWorkspaceAdd(path, true) : undefined}
      usersAccess={usersAccess}
      onLoadProjects={connection ? profile => call(transport, 'workspaceProjects', { key: connection.key, profile }) : undefined}
      onBindWorkspace={connection ? async input => {
        const result = await call(transport, 'bindWorkspace', { key: connection.key, ...input });
        if (result.kind === 'saved') {
          void loadWorkspaces(connection.key, true);
          setJobsRevision(value => value + 1);
        }
        return result;
      } : undefined}
      onRegisterWorkspace={connection && workspaceMode === 'kiri' ? async name => {
        const result = await call(transport, 'addWorkspace', { key: connection.key, name, create: false, bindings: [] });
        void refresh(connection.key, true);
        return result;
      } : undefined}
      onInitWorkspace={connection ? async (path, profile) => {
        const result = await call(transport, 'initWorkspace', { key: connection.key, path, profile });
        if (result.ok) void loadWorkspaces(connection.key, true);
        return result;
      } : undefined}
      onRenameWorkspace={connection ? async (path, name) => {
        const index = await call(transport, 'renameWorkspace', { key: connection.key, path, name });
        ++workspaceRequest.current;
        setWorkspaceRead({ key: connection.key, index, loading: false });
        takeWorkspaces(connection.key, index, true);
      } : undefined}
      onSetWorkspaceDisabled={connection ? async (path, disabled) => {
        const index = await call(transport, 'setWorkspaceDisabled', { key: connection.key, path, disabled });
        ++workspaceRequest.current;
        setWorkspaceRead({ key: connection.key, index, loading: false });
        takeWorkspaces(connection.key, index, true);
      } : undefined}
      onDeregisterWorkspace={connection && workspaceMode === 'native' ? async path => {
        try { return await call(transport, 'deregisterWorkspace', { key: connection.key, path }); }
        finally { if (currentConnectionKey.current === connection.key) void refresh(connection.key, true); }
      } : undefined}
      onWorkspaceDeletePlan={connection && workspaceMode === 'kiri' ? (path, signal) => transport.workspaceDeletePlan(connection.key, signal, path) : undefined}
      onDeleteWorkspace={connection && workspaceMode === 'kiri' ? async input => {
        const result = await call(transport, 'deleteWorkspace', { key: connection.key, ...input });
        // The sessions now read as the deleted workspace's history.
        void refresh(connection.key, true);
        return result;
      } : undefined} />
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
    {dialog === 'workspace-add' && connection && workspaceMode && (() => {
      const onClose = () => {
        setDialog(undefined);
        // Added from 设置: 工作空间 shows the new workspace once this dialog closes.
        const added = addedFromSettings.current;
        addedFromSettings.current = undefined;
        if (added && settings) setSettings({ page: 'workspaces', workspace: added });
      };
      const onAdded = (workspace: Workspace, closed: boolean, importData = false) => {
        if (currentConnectionKey.current !== connection.key) return;
        const bound = workspaceMode === 'kiri' && !importData && !settings && workspace.bindings.length > 0;
        void addedWorkspace(workspace.path, closed, importData, bound);
        if (importData && !closed) setSettings(undefined);
        else if (!closed && settings) addedFromSettings.current = workspace.path;
      };
      const props = { transport, connectionKey: connection.key, initialPath: addPath, onClose, onAdded };
      return workspaceMode === 'native'
        ? <NativeWorkspaceAdd key={connection.key} {...props} onUnknown={() => {
          if (currentConnectionKey.current === connection.key) void refresh(connection.key, true);
        }} />
        : <WorkspaceAdd key={connection.key} root={root} {...props} />;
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
