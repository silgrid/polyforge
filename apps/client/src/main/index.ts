import {
  app, BaseWindow, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, powerSaveBlocker, session, shell, Tray,
  WebContentsView,
} from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ADD_WORKSTATION, CANCEL, FORCE_QUIT, LOCAL_AVAILABILITY, LOCAL_LAUNCHER_SEARCH, LOCAL_STARTING, OPEN_WORKSTATION, QUIT_LAUNCHER_SEARCH,
  QUIT_STATUS, START_LOCAL, STATUS, THEME, WORKSTATIONS, WORKSTATIONS_CHANGED,
} from '../launcher/bridge.ts';
import type { ConnectResult, LauncherWorkstation, LocalStartStep, QuitView } from '../launcher/bridge.ts';
import { androidDownloadUrl, CLIENT_APP_UPDATE, CLIENT_HOST_UPDATE, CLIENT_SETTINGS, CLIENT_UPDATE_CHANNEL, CLIENT_WORKSTATIONS, DEFAULT_UPDATE_CHANNEL,
  githubDeviceUrl, isUpdateChannel, releasesUrl } from '../shared/client-app-bridge.ts';
import type {
  ClientWorkstation, WorkstationChange, WorkstationDraft, WorkstationFailure, WorkstationId, WorkstationResult, WorkstationStatus,
} from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { draftIssue, issueFailure, keyIssue } from '../shared/workstation-install.ts';
import { APP_NAME, applicationMenu, nameApp } from './app-menu.ts';
import { quitFlow } from './app-quit.ts';
import type { HostMode } from './app-quit.ts';
import { readHostMode, readLoginItem } from './host-mode.ts';
import { menuBar, menuBarIcon } from './menu-bar.ts';
import type { MenuBarTray } from './menu-bar.ts';
import { createAppUpdate, watchAppUpdate } from './app-update.ts';
import { appRelease, channelChoices, channelOf, channelsFrom, effectiveChannel, readAppEdition, readChannelChoice, saveChannelChoice, webFetch } from './channel.ts';
import { allowsHostDownload, createHostDownloads } from './host-downloads.ts';
import { HostBase } from './host-base.ts';
import { darwinHostPaths } from './darwin-host.ts';
import { darwinLocalHost } from './darwin-host-app.ts';
import { readNativeHostCatalogue } from './native-host-catalogue.ts';
import { localSessionToken } from './local-auth.ts';
import { createStage } from './host-stage.ts';
import { hostCa, HostPartitions } from './host-trust.ts';
import type { HostNetwork, ProxyMode } from './host-trust.ts';
import type { Stage } from './host-stage.ts';
import { aihubSource } from './aihub-source.ts';
import { installerSource, latestInstallerSource } from './installer-source.ts';
import type { InstallerSource } from './installer-source.ts';
import { finishUpdate, LOCAL_UPDATE_PENDING, LOCAL_UPDATE_PHASE, LOCAL_UPDATE_RESULT } from './local-update.ts';
import type { LocalUpdatePhase, LocalUpdateResult } from '../shared/local-workstation-bridge.ts';
import { confirmLocalUpdate, TERMINALS_PATH } from './local-terminals.ts';
import { LocalWorkstation } from './local-workstation.ts';
import { registerLocalIpc, reloadSignedIn, signInLocal } from './local-ipc.ts';
import { REFUSED, registerRemoteInstall } from './remote-install.ts';
import { nativeSudoPrompt } from './native-sudo-prompt.ts';
import { readLocalDevBuild } from './native-local-build.ts';
import { authFailure, failureStatus, netCall, netRequest, probe, signIn, tlsMessage } from './remote-auth.ts';
import { NativeClientError } from '../shared/native-remote.ts';
import { isRemoteId, LOCAL_ID, RemoteWorkstations } from './remote-workstations.ts';
import type { RemoteRecord } from './remote-workstations.ts';
import { themeSourceCache } from './theme-source-cache.ts';
import {
  isThemeSource, isWindowCanvas, WINDOW_FULL_SCREEN, WINDOW_FULL_SCREEN_CHANGED, WINDOW_THEME_SOURCE, windowBackground, windowChrome,
  windowOptions,
} from './window-chrome.ts';
import type { ThemeSource } from './window-chrome.ts';
import { allowsAppNavigation, allowsPermission, isFeedbackIssuePage, isPageBlob, isPreviewPage, isTailscaleLoginPage, isWebTabFrame, previewExit, workstationOrigin } from './workstation-url.ts';

if (process.platform === 'darwin') {
  // Chromium keeps the key that encrypts its on-disk stores (cookies and the like) in the macOS keychain, as
  // "polyforge-client Safe Storage". An ad-hoc signed build has a new code identity each time, so every new package
  // asked for that keychain item again. Nothing this app keeps needs it: the host pages use memory-only partitions,
  // the launcher's default session keeps nothing, and the local host password and the remote host keys are 0600 files
  // in userData (local-auth.ts, remote-workstations.ts), the same trust boundary as the profile itself. With the mock
  // keychain Chromium uses a fixed key and never opens the keychain. Set before ready.
  app.commandLine.appendSwitch('use-mock-keychain');
  // macOS names the app after app.name in the app menu and the About panel; package.json's name is "polyforge-client".
  // userData was derived from that name before this script ran, and it holds the local host password, the theme
  // cache, the installed Kiri runtime with its limits and the remote hosts: pin it so the new name never moves them.
  nameApp(app);
}

const { fail: failText } = WORKSTATION_COPY;
const launcherPath = join(__dirname, '../renderer/index.html');
const launcherUrl = pathToFileURL(launcherPath).href;
const isolatedPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webviewTag: false,
  webSecurity: true,
  navigateOnDragDrop: false,
};
/**
 * 「打开原图」 in a host page's image zoom (renderer/ImageZoom.tsx): the image the page holds, as a blob of its origin, in
 * a window of its own that runs no script; that window opens and navigates nowhere (lockImageWindow).
 */
const imageWindow = { width: 1024, height: 768, title: '原图', autoHideMenuBar: true, webPreferences: { ...isolatedPreferences, javascript: false } };

function lockImageWindow(window: Electron.BrowserWindow, url: string) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => { if (event.url !== url) event.preventDefault(); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
}

/**
 * A host's preview (renderer preview-link.ts, PreviewDialog.tsx: a port's 新窗口 or a ⌘-click beside its 网页 tab) in
 * a window of its own: the host page's session, so its login reaches /preview/<port>/, and no preload, so
 * the dev server's page gets no bridge. It stays on that host name's /preview/ pages (its own origin's or its preview
 * origin's); a new window it asks for opens the same way. Where else it may go is previewExit's (B3): the host's own page
 * brings that host's app window to the front (`showHost`), a new window for another site opens in the system browser —
 * at most one a second, so a script that opens them in a loop opens one — and anything else is refused.
 */
function openPreview(origin: string, profile: Electron.Session, url: string, showHost: () => void) {
  const window = new BrowserWindow({ width: 1200, height: 800, title: '端口', autoHideMenuBar: true,
    webPreferences: { ...isolatedPreferences, session: profile } });
  const contents = window.webContents;
  let handedOut = 0;
  const leave = (next: string, how: 'navigate' | 'window') => {
    const where = previewExit(origin, next, how);
    if (where === 'host') showHost();
    if (where === 'browser' && Date.now() - handedOut >= 1_000) {
      handedOut = Date.now();
      void shell.openExternal(next);
    }
    return where;
  };
  contents.setWindowOpenHandler(({ url: next }) => {
    if (leave(next, 'window') === 'preview') openPreview(origin, profile, next, showHost);
    return { action: 'deny' };
  });
  contents.on('will-navigate', event => {
    if (leave(event.url, 'navigate') !== 'preview') event.preventDefault();
  });
  contents.on('will-redirect', event => { if (event.isMainFrame && !isPreviewPage(origin, event.url)) event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
  void window.loadURL(url);
}
const supportsLocal = app.isPackaged && process.platform === 'darwin' && process.arch === 'arm64';
const kiriBundled = supportsLocal && existsSync(join(process.resourcesPath, 'kiri'));
const darwinPaths = darwinHostPaths(app.getPath('home'));
// The native local host replaces Kiri once installed; a package without Kiri always runs it.
const darwinNative = supportsLocal && (!kiriBundled || existsSync(darwinPaths.current));
const bundledLocal = kiriBundled && !darwinNative;
const localLauncherUrl = `${launcherUrl}${LOCAL_LAUNCHER_SEARCH}`;
const quitLauncherUrl = `${launcherUrl}${QUIT_LAUNCHER_SEARCH}`;
const startupLauncherUrl = bundledLocal ? localLauncherUrl : launcherUrl;
const userData = app.getPath('userData');
/** This package's release (Resources/kiri/release.json): the version 「检查更新…」 compares and the installer it offers. */
const release = bundledLocal ? appRelease(process.resourcesPath) : undefined;
const channelFetch = webFetch((url, init) => net.fetch(url, init));
/** Whether this is a 开发版 app (channel.ts readAppEdition): it may pick 开发版, and the hosts it creates are 开发版 hosts. */
const appDev = bundledLocal && readAppEdition(userData, process.resourcesPath);
/** The user's 「更新频道」: every channel read below takes it at the moment it reads (effectiveChannel). */
let updateChannel = readChannelChoice(userData);
const currentChannel = () => channelOf(effectiveChannel(updateChannel, appDev));
/** The chosen channel and every steadier one: the app's own update and its release's installer are looked for there. */
const currentChannels = () => channelsFrom(effectiveChannel(updateChannel, appDev)).map(channelOf);
// This Mac's host image, downloaded from the channel (MACSPLIT, dev.31) through the system proxy like every channel read.
const hostBase = new HostBase({ dir: join(userData, 'host-base'), envelopeFetch: channelFetch, rangeFetch: (url, init) => net.fetch(url, init),
  channel: currentChannel });
const local = new LocalWorkstation(process.resourcesPath, userData, app.getPath('home'), supportsLocal, hostBase, appDev);
const remotes = new RemoteWorkstations(userData);
// Read once; a damaged list is set aside and the launcher says so.
const remotesLoaded = remotes.load().catch(error => {
  console.error('Cannot read the remote hosts:', error);
  return {} as { invalid?: string };
});
/**
 * A remote host's network settings by origin (host-trust.ts): an add or a new address under way first (its CA, if the
 * SSH install read one, counts during its sign-in check only), then the saved host. Nothing for this Mac's host, whose
 * owned partition is always direct (openLocalView).
 */
const pendingNetwork = new Map<string, HostNetwork>();
function hostNetwork(origin: string): HostNetwork {
  const pending = pendingNetwork.get(origin);
  if (pending) return pending;
  const row = remotes.list().find(item => item.origin === origin);
  return { proxy: row?.proxy ?? 'system', ...(row?.ca && { ca: row.ca }) };
}
const partitions = new HostPartitions(origin => hostNetwork(origin).proxy);
// First-paint cache only: the page's client-state holds the theme and re-sends it through setThemeSource on load.
const themeCache = themeSourceCache(userData);
/** The files panel's downloads (host-downloads.ts): progress on the window, the Dock's Downloads stack, a broken one said. */
const hostDownloads = createHostDownloads({
  downloads: () => app.getPath('downloads'),
  progress: fraction => { if (stage) stage.window.setProgressBar(fraction); },
  finished: path => app.dock?.downloadFinished(path),
  failed: message => void (stage ? dialog.showMessageBox(stage.window, { type: 'warning', message, buttons: ['好'] })
    : dialog.showMessageBox({ type: 'warning', message, buttons: ['好'] })),
});
/** A probe older than this is repeated in the background when a page or the launcher lists the hosts. */
const statusLifetime = 30_000;
const loadTimeout = 30_000;
/** How long a start that opens the last remote host waits before it shows the launcher with its progress. */
const quietOpen = 1_000;

/**
 * One page per host, every one in the app's one window (host-stage.ts) with the launcher's page. A page another one
 * replaces on screen is detached and kept: switching back is instant and the page keeps its drafts. A remote host's
 * page uses a memory-only partition of its origin, the local host's the owned partition.
 */
type HostView = {
  id: WorkstationId;
  origin: string;
  view: WebContentsView;
  contents: WebContents;
  /** The page's last theme choice, applied when the page is shown. */
  theme?: ThemeSource;
  /** The canvas the page gave with it (a palette it picked, such as 雾青), the window's background while it shows. */
  canvas?: string;
  /** Set while the page loads (hidden under the shown one, in `opening`): ends the load with a failure. */
  loading?: (message: string) => void;
  /** The main process closes it: its page's end is not a failure. */
  dropping?: boolean;
  /** The page can run its host's update itself (it has an onHostUpdateRequest listener): 「检查主机更新…」 for a remote host. */
  updates?: boolean;
  /** The page opens its own 设置 on the menu's 「设置…」 (it has an onSettingsRequest listener). */
  settings?: boolean;
  /** Its partition (partitionName): a remote host whose CA changed has another one now. */
  partition: string;
};
/** The pages that have loaded, shown or detached. A page joins once it has loaded (present). */
const hosts = new Map<WorkstationId, HostView>();
/** Pages still loading, hidden; the page they replace stays on screen until they are ready. */
const opening = new Map<WorkstationId, HostView>();
/** The host page on screen; undefined while the launcher is shown instead. */
let currentId: WorkstationId | undefined;
/** The app's one window: made by a start (startUp); closing it quits the app (app-quit.ts). */
let stage: Stage | undefined;
/** The launcher's page in that window: its own preload and the default session. */
let launcher: WebContentsView | undefined;
const statuses = new Map<WorkstationId, { status: WorkstationStatus; checkedAt: number }>();
const probes = new Map<WorkstationId, Promise<void>>();
/** One switch at a time: concurrent opens and adds are busy. */
let switching = false;
/**
 * Removing the shown remote host (removeShown) waits here for this Mac's host to show: settled by present, or with a
 * failure by whatever takes the window instead (another host, the launcher's reset or list, a failed local start, the
 * window closing, quitting). Undefined when no removal waits.
 */
let localSwitch: ((result: WorkstationResult) => void) | undefined;
let installer: { channel: string; source: Promise<InstallerSource | null> } | undefined;
let launcherPage: { url: string; ready: Promise<void> } | undefined;
let launcherReplaced = new AbortController();
function replaceLauncherScope() {
  launcherReplaced.abort();
  launcherReplaced = new AbortController();
}
// The outcome of the update that reloaded the local page; its next page load takes it (LOCAL_UPDATE_PENDING).
let pendingUpdate: { contents: WebContents; result: LocalUpdateResult } | undefined;
let quitting = false;

/** The app-supervised native local host (darwin-host-app.ts), on a Mac whose local host is native. */
let darwinLocal: ReturnType<typeof darwinLocalHost> | undefined;

/** The background mode's close left the app in the menu bar: the window's end does not stop this Mac's host. */
let keptInMenuBar = false;

// ---- The menu bar (background mode) ----

/** The menu bar's 16 pt template image, drawn at 2× (menu-bar.ts). */
function menuBarImage() {
  const { width, height, bitmap } = menuBarIcon(2);
  const image = nativeImage.createFromBitmap(bitmap, { width, height, scaleFactor: 2 });
  image.setTemplateImage(true);
  return image;
}

const bar = menuBar({
  createTray(): MenuBarTray {
    try {
      const tray = new Tray(menuBarImage());
      return {
        setMenu: items => tray.setContextMenu(Menu.buildFromTemplate(items)),
        setToolTip: text => tray.setToolTip(text),
        destroy: () => tray.destroy(),
      };
    } catch (error) {
      // No status area (a desktop without one): the window and the Dock still reach the host.
      console.error('Cannot show the menu bar item:', error);
      return { setMenu() {}, setToolTip() {}, destroy() {} };
    }
  },
  phase: () => local.phase,
  probe: () => local.probe(),
  open: () => openWindow(),
  stopAndQuit: () => appQuit.stopAndQuit(),
  quit: () => app.quit(),
});

function settleLocalSwitch(result: WorkstationResult) {
  const settle = localSwitch;
  localSwitch = undefined;
  settle?.(result);
}

/** The local switch failed: `message` says why, or the general sentence when the launcher shows the reason itself. */
function switchFailure(message = ''): WorkstationFailure {
  return { ok: false, code: 'load-failed', message: message || failText.switchFailed };
}

const alive = <W extends { isDestroyed(): boolean }>(window: W | undefined): window is W => !!window && !window.isDestroyed();
const currentHost = () => currentId === undefined ? undefined : hosts.get(currentId);
/** The local host's loaded page, shown or detached. */
const ownedHost = () => hosts.get(LOCAL_ID);

const allHosts = () => [...hosts.values(), ...opening.values()];

function untrack(host: HostView) {
  if (opening.get(host.id) === host) opening.delete(host.id);
  if (hosts.get(host.id) === host) {
    hosts.delete(host.id);
    if (currentId === host.id) currentId = undefined;
  }
  if (pendingUpdate?.contents === host.contents) pendingUpdate = undefined;
}

function appUpdateDialog(options: Electron.MessageBoxOptions) {
  const parent = stage?.window;
  return alive(parent) && parent.isVisible() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

/** Quitting while an image upgrade runs (remote-install.ts): 「镜像升级进行中，退出会中断升级」. */
async function confirmQuitDuringImageUpgrade(): Promise<boolean> {
  const text = WORKSTATION_COPY.image.quitRunning;
  const { response } = await appUpdateDialog({
    type: 'warning', message: text.message, detail: text.detail, buttons: [text.cancel, text.confirm], defaultId: 0, cancelId: 0,
  });
  return response === 1;
}

// The app's 「检查更新…」 (app-update.ts): the channel's signed mac manifest against this package's release.
const appUpdate = createAppUpdate(release, dirname(dirname(dirname(dirname(app.getPath('exe'))))), {
  fetch: channelFetch,
  async ask({ version, current, command }) {
    if (quitting) return 'later';
    const { response } = await appUpdateDialog({
      type: 'question', message: `Polyforge ${version} 可以安装了`,
      detail: `当前是 ${current}。安装会在终端里运行主页的安装命令：下载并核对新版本，退出 Polyforge（${quitMode() === 'background'
        ? `${TERM.local}继续在后台运行，新版本打开后接管它` : `${TERM.local}会先停止`}）后替换应用并重新打开。\n\n${command}`,
      buttons: ['稍后', '打开主页', '复制安装命令', '在终端中安装'], defaultId: 3, cancelId: 0,
    });
    return quitting ? 'later' : (['later', 'home', 'copy', 'install'] as const)[response] ?? 'later';
  },
  notice(message) {
    if (!quitting) void appUpdateDialog({ type: 'info', message }).catch(() => {});
  },
  copy(text) { clipboard.writeText(text); },
  openExternal(url) { void shell.openExternal(url); },
  async runInstall(script) {
    // Terminal opens a .command file and runs it; the installer quits this app itself once the download is verified.
    const folder = join(app.getPath('temp'), 'polyforge-install');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, 'install-polyforge.command');
    await writeFile(file, script, { mode: 0o700 });
    const failure = await shell.openPath(file);
    if (failure) throw new Error(failure);
  },
  changed() { refreshUpdateMenu(); },
}, currentChannels);
// The newer-version mark's app half (polyforge#313): one background watch for every host page, started when the app is
// ready (an app without a release has no check and no watch). The menu's 「检查更新…」 answers it too.
let appNews: ReturnType<typeof watchAppUpdate> | undefined;
async function checkApp() {
  const result = await appUpdate.check();
  if (result.status === 'latest') appNews?.set(null);
  else if (result.status === 'offered') appNews?.set(result.version);
  return result;
}

// ---- The host list ----

/** Every host as `viewer`'s page sees it: this Mac's (if bundled) first, then the remote ones in the order added. */
function workstationRows(viewer?: WorkstationId): ClientWorkstation[] {
  const rows: ClientWorkstation[] = bundledLocal || darwinLocal?.running ? [{
    id: LOCAL_ID, local: true, name: TERM.local, origin: LOCAL_ORIGIN, current: viewer === LOCAL_ID,
    status: local.running || darwinLocal?.running ? 'online' : 'unchecked',
  }] : [];
  for (const row of remotes.list()) {
    rows.push({
      id: row.id, local: false, name: row.name, origin: row.origin, current: viewer === row.id,
      status: statuses.get(row.id)?.status ?? 'unchecked', ...(row.install && { install: row.install }),
      proxy: row.proxy ?? 'system', ...(row.ca && { ca: { fingerprint: caFingerprint(row.ca) } }),
    });
  }
  return rows;
}

const fingerprints = new Map<string, string>();
/** A saved CA's SHA-256 fingerprint, read once per certificate. */
function caFingerprint(pem: string): string {
  let found = fingerprints.get(pem);
  if (found === undefined) {
    found = hostCa(pem)?.fingerprint ?? '';
    fingerprints.set(pem, found);
  }
  return found;
}

function launcherRows(): LauncherWorkstation[] {
  return workstationRows().map(({ id, local: own, name, origin, status }) => ({ id, local: own, name, origin, status }));
}

function onLauncherPage() {
  return !quitting && !!launcher && !launcher.webContents.isDestroyed() && launcher.webContents.getURL() === launcherPage?.url;
}

/** Sends the list to every host page (each with its own `current`) and to the launcher. */
function announce() {
  for (const host of allHosts()) {
    if (!host.contents.isDestroyed()) host.contents.send(CLIENT_WORKSTATIONS.changed, workstationRows(host.id));
  }
  if (onLauncherPage()) launcher!.webContents.send(WORKSTATIONS_CHANGED, launcherRows());
}

function setStatus(id: WorkstationId, status: WorkstationStatus) {
  const before = statuses.get(id)?.status;
  statuses.set(id, { status, checkedAt: Date.now() });
  if (before !== status) announce();
}

function noteResult(id: WorkstationId | undefined, result: WorkstationResult) {
  const status = result.ok ? 'online' : failureStatus(result.code);
  if (id && status) setStatus(id, status);
}

/**
 * A host page's partition: the local host's owned one; else a memory-only one per origin and, for a host whose internal
 * CA this app trusts, per CA too (host-trust.ts: a partition's CA is fixed for good, a new CA gets a new partition).
 * `ca`: the CA to name it by, by default the one the host has now (hostNetwork).
 */
function partitionName(origin: string, owned: boolean, ca = owned ? undefined : hostNetwork(origin).ca) {
  if (owned) return 'workstation-owned';
  return `workstation-${createHash('sha256').update(ca ? `${origin}\n${caFingerprint(ca)}` : origin).digest('hex')}`;
}

function workstationSession(origin: string, owned: boolean, ca = owned ? undefined : hostNetwork(origin).ca) {
  // Memory-only profiles keep login state out of the launcher and isolate hosts by origin, including port: cookies
  // ignore the port, so two hosts on one machine would otherwise share a login.
  const profile = session.fromPartition(partitionName(origin, owned, ca));
  // The host page's own origin may write and read the clipboard (HOST_PAGE_PERMISSIONS); every other request and check
  // is refused. The page still copies through execCommand where an older app refuses (renderer clipboard.ts).
  profile.setPermissionRequestHandler((_contents, permission, reply, details) =>
    reply(allowsPermission(origin, permission, details.requestingUrl)));
  profile.setPermissionCheckHandler((_contents, permission, requesting, details) =>
    allowsPermission(origin, permission, requesting, details.embeddingOrigin));
  // A remote host's partition: its verify proc with its CA at once, its proxy mode as saved (remoteSession waits for it).
  if (!owned) void partitions.prepare(profile, origin, ca);
  return profile;
}

/** `origin`'s remote host partition once its proxy mode applies: every request to a remote host starts here. */
async function remoteSession(origin: string) {
  const { ca } = hostNetwork(origin);
  const profile = workstationSession(origin, false, ca);
  await partitions.prepare(profile, origin, ca);
  return profile;
}

/** `origin`'s proxy mode changed: applied to its partition, whose connections reopen under it. */
function applyProxy(origin: string): Promise<void> {
  const { ca } = hostNetwork(origin);
  return partitions.changed(workstationSession(origin, false, ca), origin, ca)
    .catch(error => console.error('Cannot apply a host\'s proxy mode:', error));
}

function probeHost(row: RemoteRecord): Promise<void> {
  const running = probes.get(row.id);
  if (running) return running;
  const task = remoteSession(row.origin).then(profile => probe(netRequest(net, profile, row.origin))).then(status => {
    if (remotes.get(row.id)?.origin === row.origin) setStatus(row.id, status);
  }).finally(() => probes.delete(row.id));
  probes.set(row.id, task);
  return task;
}

/** Probes the remote hosts whose status is older than statusLifetime; results arrive through announce. */
function probeStale() {
  const now = Date.now();
  for (const row of remotes.list()) {
    if (now - (statuses.get(row.id)?.checkedAt ?? 0) > statusLifetime) void probeHost(row);
  }
}

/**
 * Signs `origin`'s partition in with `key`; `name` names the host in the failure sentences. A certificate this Mac
 * cannot verify says how this Mac gets the host's internal CA: by the saved host at that address and its SSH target.
 */
async function signInRemote(origin: string, name: string, key: string, reuse: boolean, signal?: AbortSignal) {
  const profile = await remoteSession(origin);
  const result = await signIn({
    request: netRequest(net, profile, origin, undefined, signal), name, key, reuse,
    hasCookie: async () => (await profile.cookies.get({ url: origin, name: 'pi_web_session' })).length > 0,
  });
  return result.ok || result.code !== 'tls' ? result : { ...result, message: await tlsFailureMessage(origin, name) };
}

/** A certificate failure's sentence for `origin` (remote-auth.ts tlsMessage): by the saved host at that address and its SSH target. */
async function tlsFailureMessage(origin: string, name: string) {
  const targets = await remoteInstall.targets().catch(() => ({}));
  return tlsMessage(name, origin, remotes.list(), targets);
}

// ---- Host pages ----

function refreshUpdateMenu() {
  const menu = Menu.getApplicationMenu();
  const check = menu?.getMenuItemById('update-workstation');
  const cancel = menu?.getMenuItemById('cancel-local-update');
  const client = menu?.getMenuItemById('update-mac-client');
  // The local host's update while its page is the one shown: that page shows the progress and outcome.
  const owned = currentId === LOCAL_ID && !!ownedHost() && local.running && !quitting;
  // A remote host's page updates its host itself (renderer host-update.ts), once it has said it can.
  const shown = currentHost();
  const remote = !!shown && shown.id !== LOCAL_ID && shown.updates === true && !quitting;
  if (check) check.enabled = (owned && !local.updating) || remote;
  if (cancel) cancel.enabled = owned && local.canCancelUpdate;
  if (client) {
    client.enabled = !quitting && !appUpdate.busy;
    client.label = appUpdate.busy ? '正在检查更新…' : '检查更新…';
  }
  syncMenuBar();
}

/** The shown host page's canvas: the window's background instead of the scheme's; none on the launcher. */
let windowCanvas: string | undefined;

function applyWindowBackground() {
  const dark = nativeTheme.shouldUseDarkColors;
  stage?.setBackground(windowBackground(dark, windowCanvas));
  if (launcher && !launcher.webContents.isDestroyed()) launcher.webContents.send(THEME, dark);
}

function applyTheme(theme: ThemeSource, canvas: string | undefined) {
  nativeTheme.themeSource = theme;
  windowCanvas = canvas;
  applyWindowBackground();
  try { themeCache.save(theme); }
  catch (error) { console.error('Cannot cache the theme for the next start:', error); }
}

/**
 * Closes a host page without the user's close semantics. Its webContents closes too: a BaseWindow does not close its
 * views' pages, and their 'destroyed' event ends the page's SSH installs (remote-install.ts).
 */
function dropHost(host: HostView) {
  untrack(host);
  host.dropping = true;
  host.loading?.(failText.loadFailed);
  if (stage) stage.close(host.view);
  else if (!host.contents.isDestroyed()) host.contents.close();
  refreshUpdateMenu();
}

/** Closes every host page (the app resets to the launcher, the window closes, the app quits). */
function closeHosts() {
  for (const host of allHosts()) dropHost(host);
  currentId = pendingUpdate = undefined;
  refreshUpdateMenu();
}

/**
 * The app's one window, made hidden with the launcher's page (not loaded yet) when there is none. The launcher and
 * every host page show in it, one at a time.
 */
function mainStage(): Stage {
  if (stage) return stage;
  // A window again after the background mode's close left only the menu bar.
  keptInMenuBar = false;
  void app.dock?.show();
  const window = new BaseWindow({
    width: 1280, height: 840, minWidth: 600, minHeight: 460, show: false,
    // macOS: an inset title bar whose traffic lights sit in the host pages' top rows (the preload's windowChrome) and
    // the launcher page's top strip.
    ...windowOptions(process.platform, nativeTheme.shouldUseDarkColors),
  });
  // A new window starts with the launcher's page, which has no canvas of its own.
  windowCanvas = undefined;
  const current = createStage(window, windowBackground(nativeTheme.shouldUseDarkColors));
  const view = new WebContentsView({ webPreferences: { ...isolatedPreferences, preload: join(__dirname, '../preload/index.js') } });
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  stage = current;
  launcher = view;
  if (windowChrome(process.platform)) {
    // Every page drops its traffic-light inset while macOS hides the buttons in full screen, the detached ones too.
    const notify = (fullScreen: boolean) => {
      for (const host of allHosts()) if (!host.contents.isDestroyed()) host.contents.send(WINDOW_FULL_SCREEN_CHANGED, fullScreen);
    };
    window.on('enter-full-screen', () => notify(true));
    window.on('leave-full-screen', () => notify(false));
  }
  // ⌘W or the red button, on a host page or the launcher: the app quits, as ⌘Q does, or in the background mode only the
  // window closes (app-quit.ts).
  window.on('close', event => appQuit.closeWindow(event));
  window.on('closed', () => {
    if (stage === current) replaceLauncherScope();
    settleLocalSwitch(switchFailure());
    closeHosts();
    current.close(view);
    if (stage === current) stage = launcher = launcherPage = undefined;
    if (keptInMenuBar) {
      app.dock?.hide();
      syncMenuBar();
      return;
    }
    void local.close()?.catch(error => console.error(error.message));
  });
  return current;
}

/** The launcher's page on screen in place of the host page: the host pages stay (detached), the local host runs on. */
function showLauncherPage() {
  currentId = undefined;
  if (windowCanvas !== undefined) {
    windowCanvas = undefined;
    applyWindowBackground();
  }
  mainStage().show(launcher!);
  refreshUpdateMenu();
}

/**
 * Shows `host`'s page in place of the page on screen, and the window. A loaded page joins `hosts` here, replacing
 * (and then closing) an older page of the same host.
 */
function present(host: HostView) {
  replaceLauncherScope();
  const replaced = hosts.get(host.id);
  if (opening.get(host.id) === host) {
    opening.delete(host.id);
    hosts.set(host.id, host);
  }
  currentId = host.id;
  settleLocalSwitch(host.id === LOCAL_ID ? { ok: true } : switchFailure(failText.switchInterrupted));
  if (host.theme && (host.theme !== nativeTheme.themeSource || host.canvas !== windowCanvas)) applyTheme(host.theme, host.canvas);
  const current = mainStage();
  current.show(host.view);
  current.window.show();
  if (replaced && replaced !== host) dropHost(replaced);
  refreshUpdateMenu();
  if (host.id !== LOCAL_ID) setStatus(host.id, 'online');
  announce();
  void remotes.saveLast(host.id).catch(error => console.error('Cannot record the last host:', error));
}

/**
 * A page failed after it had loaded. The local host's page on screen resets to the launcher and stops the local host;
 * any other page only closes (the launcher shows when it was on screen). A detached local page's host keeps running:
 * 「本机」 opens a new page on it (openLocal).
 */
function hostFailed(host: HostView, message: string) {
  if (hosts.get(host.id) !== host || quitting) return;
  const shown = currentId === host.id;
  if (host.id === LOCAL_ID && shown) {
    showSettings(message);
    return;
  }
  dropHost(host);
  if (shown) showLauncher(message);
}

/** A new page for the host, attached hidden under the shown one (stage) until it loads; in `opening` meanwhile. */
function createHostView(id: WorkstationId, origin: string): HostView {
  const current = mainStage();
  const view = new WebContentsView({
    // Every host page gets the Client App bridge; only the local entry gets the local update bridge.
    webPreferences: {
      ...isolatedPreferences, session: workstationSession(origin, id === LOCAL_ID), preload: join(__dirname, '../preload/local-workstation.js'),
    },
  });
  const contents = view.webContents;
  const host: HostView = { id, origin, view, contents, partition: partitionName(origin, id === LOCAL_ID) };
  const previous = opening.get(id);
  if (previous) dropHost(previous);
  opening.set(id, host);
  const fail = (message: string) => {
    if (host.loading) host.loading(message);
    else hostFailed(host, message);
  };
  /** This host's page at the front of the app window (a preview window's 「打开主机页面」): shown, else switched to. */
  const showHost = () => {
    if (currentId !== id) return void openHost(id, 'page');
    const stage = mainStage();
    stage.window.show();
    stage.window.focus();
  };

  contents.setWindowOpenHandler(({ url }) => {
    // An image of the page in a window of its own (imageWindow); the version popover links to the public release notes,
    // 设置 → GitHub to GitHub's device-code page, 设置 → 对外访问 to Tailscale's login site and 「下载安卓 App」 (设置 › 主机 ›
    // 手机) to the Android app's download page, 反馈 to isFeedbackIssuePage's two; nothing else leaves.
    if (isPageBlob(origin, url)) return { action: 'allow', overrideBrowserWindowOptions: imageWindow };
    // A dev server's preview on this host (/preview/<port>/): the browser has no login there, so it opens in the app.
    if (isPreviewPage(origin, url)) openPreview(origin, contents.session, url, showHost);
    if (url === releasesUrl || url === githubDeviceUrl || url === androidDownloadUrl || isTailscaleLoginPage(url) || isFeedbackIssuePage(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (window, { url }) => lockImageWindow(window, url));
  // A subframe of a host page goes only to the 网页 tab's pages on the host's preview origin (isWebTabFrame): another
  // origin than the page, whose window carries the app's bridges (preload), so a dev page never reaches them through
  // `parent`. A dev page's own frame of another site stays empty.
  contents.on('will-frame-navigate', event => {
    if (!(event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url))) event.preventDefault();
  });
  contents.on('will-redirect', event => {
    if (event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url)) return;
    event.preventDefault();
    if (event.isMainFrame && host.loading) fail('主机将页面重定向到了不允许的地址。');
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('context-menu', (_event, params) => {
    if (params.editFlags.canCopy && params.selectionText) {
      Menu.buildFromTemplate([{ role: 'copy', label: '复制' }]).popup({ window: current.window, ...(params.frame && { frame: params.frame }) });
    }
  });
  // A host page asks before it goes only while the files panel holds unsaved edits (renderer/file-edit.ts): Electron
  // shows no question of its own, so the app asks, and the page goes only when the owner chooses 离开.
  contents.on('will-prevent-unload', event => {
    const options = { type: 'warning' as const, buttons: ['离开', '留下'], defaultId: 1, cancelId: 1,
      message: '文件栏有未保存的改动', detail: '离开或刷新此页会丢掉这些改动。' };
    const choice = alive(current.window) ? dialog.showMessageBoxSync(current.window, options) : dialog.showMessageBoxSync(options);
    if (choice === 0) event.preventDefault();
  });
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame && !allowsAppNavigation(origin, url)) fail('主机导航到了不允许的地址。');
  });
  contents.on('did-navigate', (_event, url, status) => {
    // A new document: the old page's update listener went with it; the new page says so again.
    if (host.updates) {
      host.updates = false;
      refreshUpdateMenu();
    }
    if (!allowsAppNavigation(origin, url)) fail('主机导航到了不允许的地址。');
    else if (status >= 400) fail(`主机界面加载失败（HTTP ${status}）。`);
  });
  contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) fail(`主机界面加载失败（${description}）。`);
  });
  contents.on('render-process-gone', () => fail('主机页面已退出，请重新打开。'));
  // Its page ended without dropHost: the same bookkeeping.
  contents.once('destroyed', () => {
    if (host.dropping) return;
    untrack(host);
    host.loading?.(failText.loadFailed);
    refreshUpdateMenu();
  });
  current.stage(view);
  return host;
}

/** Loads the host's page (already signed in), within loadTimeout. */
function loadHost(host: HostView): Promise<WorkstationResult> {
  return new Promise(resolve => {
    let timer: NodeJS.Timeout | undefined;
    const settle = (result: WorkstationResult) => {
      if (!host.loading) return;
      host.loading = undefined;
      clearTimeout(timer);
      resolve(result);
    };
    host.loading = message => settle({ ok: false, code: 'load-failed', message });
    timer = setTimeout(() => settle({ ok: false, code: 'timeout', message: failText.loadTimeout }), loadTimeout);
    const failed = host.id === LOCAL_ID ? '无法打开本机界面。' : failText.loadFailed;
    host.contents.loadURL(`${host.origin}/app/`).then(
      () => settle(quitting || opening.get(host.id) !== host ? { ok: false, code: 'load-failed', message: failed } : { ok: true }),
      () => settle({ ok: false, code: 'load-failed', message: failed }),
    );
  });
}

function busyFailure(message: string = failText.busy): WorkstationFailure {
  return { ok: false, code: 'busy', message };
}

const notFound = (): WorkstationFailure => ({ ok: false, code: 'not-found', message: failText.notFound });

/** The local host blocks remote opens only while it starts, stops or updates. */
function localBlocks() {
  return local.busy && (!local.running || local.updating);
}

async function withSwitch<T extends object>(task: () => Promise<WorkstationResult<T>>): Promise<WorkstationResult<T>> {
  if (quitting || switching) return busyFailure(failText.switching);
  switching = true;
  try { return await task(); }
  finally { switching = false; }
}

/** Signs in with the saved key, loads a new page hidden and shows it; a failure leaves the shown page. */
async function openRemote(row: RemoteRecord): Promise<WorkstationResult> {
  if (localBlocks()) return busyFailure();
  const cached = hosts.get(row.id);
  // A page from before the host's CA changed lives in another partition: a new page replaces it (present).
  if (cached && cached.origin === row.origin && !cached.contents.isDestroyed() && cached.partition === partitionName(row.origin, false)) {
    present(cached);
    return { ok: true };
  }
  const key = await remotes.readKey(row.id).catch(() => undefined);
  if (key === undefined) return authFailure('key-rejected', row.name);
  const signedIn = await signInRemote(row.origin, row.name, key, true);
  noteResult(row.id, signedIn);
  if (!signedIn.ok) return signedIn;
  if (quitting || remotes.get(row.id)?.origin !== row.origin) return notFound();
  const host = createHostView(row.id, row.origin);
  const loaded = await loadHost(host);
  if (!loaded.ok) {
    dropHost(host);
    return loaded;
  }
  present(host);
  return { ok: true };
}

function openHost(id: WorkstationId, from: 'page' | 'launcher'): Promise<WorkstationResult> {
  if (id === LOCAL_ID) return openLocal(from);
  return withSwitch(async () => {
    const row = isRemoteId(id) ? remotes.get(id) : undefined;
    return row ? openRemote(row) : notFound();
  });
}

// ---- The local host ----

function localStep(step: LocalStartStep, detail?: string) {
  if (onLauncherPage()) launcher!.webContents.send(STATUS, LOCAL_STARTING, true, step, detail);
}

/**
 * A start found a stored host image below this app's lowest base level (kiri-pin.mjs MIN_BASE_LEVEL): ask before it
 * downloads the channel's and restarts on it (the same points as the page's 「升级镜像」).
 */
async function askImageUpgrade(current: number, lowest: number): Promise<boolean> {
  const answer = await appUpdateDialog({
    type: 'question', message: '本机镜像需要升级',
    detail: `本机镜像是 base level ${current}，这个版本的 Polyforge 需要 base level ${lowest} 或更高。升级会从分发频道下载新镜像并用它启动本机：` +
      '数据保留，失败会自动回到当前镜像；容器里自行用 apt 装的软件会丢失。',
    buttons: ['取消', '升级镜像'], defaultId: 1, cancelId: 0,
  });
  return answer.response === 1 && !quitting;
}

/** Opens a new page on the running local host; it signs in, loads and shows itself. Returns the page at once. */
function openLocalView(): HostView {
  const host = createHostView(LOCAL_ID, LOCAL_ORIGIN);
  const profile = host.contents.session;
  const wanted = () => !quitting && opening.get(LOCAL_ID) === host;
  void (async () => {
    await profile.setProxy({ mode: 'direct' });
    if (!wanted() || !await signInLocal(local, profile, wanted)) return;
    const loaded = await loadHost(host);
    if (!wanted()) return;
    if (loaded.ok) present(host);
    else showSettings(loaded.message);
  })().catch(() => { if (wanted()) showSettings('无法打开本机界面。'); });
  return host;
}

let imageNoticeShown = false;

/**
 * The local host runs the previous host image: this app's new one did not start and was rolled back ('reverted'), or it
 * failed before and stays held back ('held', host-image.json's rejected; workstation/kiri/start.mjs). Said once per run.
 */
function noteImageOutcome() {
  const outcome = local.imageOutcome;
  if ((outcome !== 'reverted' && outcome !== 'held') || imageNoticeShown || quitting) return;
  imageNoticeShown = true;
  void appUpdateDialog({ type: 'warning', ...WORKSTATION_COPY.localImage[outcome] }).catch(() => {});
}

async function startLocal(): Promise<ConnectResult> {
  try {
    if (!await local.start(localStep, askImageUpgrade)) return { error: '' };
    noteImageOutcome();
    localStep('interface');
    try {
      openLocalView();
    } catch {
      showSettings('无法打开本机界面。');
      return { error: '' };
    }
    announce();
    return {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : '无法启动本机。' };
  }
}

/**
 * open('local'): the running local host's page at once; otherwise a start. From a page the remote pages stay
 * detached and the launcher shows the start's progress (showLocalStart); from the launcher the start runs in place.
 */
async function openLocal(from: 'page' | 'launcher'): Promise<WorkstationResult> {
  if (darwinLocal?.running) return openNativeLocal();
  if (!bundledLocal) return notFound();
  if (switching || quitting) return busyFailure(failText.switching);
  const cached = hosts.get(LOCAL_ID);
  if (cached && !cached.contents.isDestroyed() && local.running && !local.updating) {
    present(cached);
    return { ok: true };
  }
  // Running without a page (its detached page failed, hostFailed): a new page, which shows itself once loaded.
  if (!cached && local.running && !local.updating) {
    if (!opening.has(LOCAL_ID)) openLocalView();
    return { ok: true };
  }
  if (local.busy) return busyFailure();
  if (from === 'page') {
    showLocalStart();
    return { ok: true };
  }
  const result = await startLocal();
  // An empty error has been shown already (the launcher's status) or needs none (the start was cancelled).
  return result.error ? { ok: false, code: 'load-failed', message: result.error } : { ok: true };
}

/** The native local host's page: signed in with its host key, the same login a remote host's page takes. */
async function openNativeLocal(): Promise<WorkstationResult> {
  if (switching || quitting || !darwinLocal) return busyFailure(failText.switching);
  const cached = hosts.get(LOCAL_ID);
  if (cached && !cached.contents.isDestroyed()) {
    present(cached);
    return { ok: true };
  }
  const host = createHostView(LOCAL_ID, LOCAL_ORIGIN);
  const profile = host.contents.session;
  try {
    await profile.setProxy({ mode: 'direct' });
    const value = await localSessionToken(await darwinLocal.hostKey());
    await profile.cookies.set({ url: LOCAL_ORIGIN, name: 'pi_web_session', value, path: '/', httpOnly: true, sameSite: 'strict' });
  } catch {
    dropHost(host);
    return switchFailure('本机主机还没有就绪，请稍后再试。');
  }
  const loaded = await loadHost(host);
  if (loaded.ok) present(host);
  return loaded;
}

// ---- The launcher ----

/** The launcher's page at `url` (made with the window): loaded unless it is the page there already. */
function loadLauncherPage(url: string) {
  mainStage();
  if (launcherPage?.url === url) return launcherPage;
  replaceLauncherScope();
  return launcherPage = { url, ready: launcher!.webContents.loadURL(url) };
}

/** The launcher with `message`, in place of the host page, after closing every host page and stopping the local host. */
function showSettings(message = '', url = launcherPage?.url ?? startupLauncherUrl) {
  settleLocalSwitch(switchFailure(message));
  if (quitting) return;
  const page = loadLauncherPage(url);
  // First the launcher on top, then the host pages close: no frame without a page.
  showLauncherPage();
  closeHosts();
  const notify = (text: string, busy = false) => {
    if (!quitting && launcherPage === page && launcher!.webContents.getURL() === page.url) launcher!.webContents.send(STATUS, text, busy);
  };
  const cleanup = local.close();
  const result = cleanup ? cleanup.then(() => message, (error: Error) => error.message).finally(syncMenuBar) : message;
  void page.ready.then(async () => {
    if (quitting || launcherPage !== page) return;
    if (cleanup) notify('正在等待本机清理…', true);
    stage!.window.show();
    notify(await result);
    announce();
  }).catch(error => console.error('Cannot load the launcher:', error));
}

/** The launcher's host list (menu 「切换主机」, a remote page that failed): host pages stay, the local host keeps running. */
function showLauncher(message = '') {
  settleLocalSwitch(switchFailure(message));
  if (quitting) return;
  const page = loadLauncherPage(launcherUrl);
  showLauncherPage();
  void page.ready.then(() => {
    if (quitting || launcherPage !== page) return;
    stage!.window.show();
    announce();
    if (message) launcher!.webContents.send(STATUS, message, false);
  }).catch(error => console.error('Cannot load the launcher:', error));
}

/** Starts the local host from a remote page: its page stays detached while the launcher shows the progress. */
function showLocalStart() {
  const page = loadLauncherPage(localLauncherUrl);
  showLauncherPage();
  void page.ready.then(() => {
    if (quitting || launcherPage !== page) return;
    stage!.window.show();
    void runLocalStart(page);
  }).catch(error => console.error('Cannot load the launcher:', error));
}

/** The launcher's local start: wait for an earlier local host to stop, then start it and open its page. */
async function runLocalStart(page: NonNullable<typeof launcherPage>) {
  const active = () => !quitting && launcherPage === page;
  const contents = launcher!.webContents;
  const cleanup = local.close();
  if (cleanup) {
    contents.send(STATUS, '正在等待本机清理…', true);
    try { await cleanup; }
    catch (error) {
      settleLocalSwitch(switchFailure((error as Error).message));
      if (active()) contents.send(STATUS, (error as Error).message, false);
      return;
    }
  }
  if (!active()) return;
  contents.send(STATUS, LOCAL_STARTING, true);
  const result = await startLocal();
  // Started: its page shows itself (present settles a waiting removal). An empty error was shown already or cancelled.
  if (result.error !== undefined) settleLocalSwitch(switchFailure(result.error));
  if (result.error && active() && !ownedHost() && !local.busy) {
    contents.send(STATUS, result.error, false);
  }
}

/** The window with the launcher's page at `url`, shown once the page has loaded unless `show` is false. */
function openLauncher(autoStart: boolean, url = startupLauncherUrl, show = true) {
  settleLocalSwitch(switchFailure());
  const page = loadLauncherPage(url);
  showLauncherPage();
  void page.ready.then(async () => {
    if (quitting || launcherPage !== page) return;
    if (show) stage!.window.show();
    if (autoStart && bundledLocal) await runLocalStart(page);
  }).catch(error => console.error('Cannot load the launcher:', error));
  return page;
}

/**
 * The window of a start, with the launcher's page in it. Only this Mac's host: start it. Several hosts: open the one
 * shown last; the window shows only once that page is on screen, or with the launcher when it takes a while or fails.
 * No host, or none recorded among several: the launcher's list.
 */
async function startUp() {
  const { invalid } = await remotesLoaded;
  const last = await remotes.readLast();
  if (quitting || stage) return;
  // This Mac's host ran on without a window (the background mode): its page again, never a new start.
  if (bundledLocal && local.busy) {
    const page = openLauncher(false, launcherUrl, false);
    await page.ready.catch(() => {});
    const result = await openLocal('launcher');
    if (!result.ok && !quitting && launcherPage === page) showLauncher(result.message);
    return;
  }
  const ids = [...(bundledLocal ? [LOCAL_ID] : []), ...remotes.list().map(row => row.id)];
  const target = last && ids.includes(last) ? last : ids.length === 1 ? ids[0] : undefined;
  if (target === LOCAL_ID) {
    openLauncher(true, localLauncherUrl);
    return;
  }
  const page = openLauncher(false, launcherUrl, !target);
  const { window } = stage!;
  const contents = launcher!.webContents;
  const active = () => !quitting && launcherPage === page;
  const tell = (message: string, busy = false) => { if (active()) contents.send(STATUS, message, busy); };
  await page.ready.catch(() => {});
  if (invalid) tell(WORKSTATION_COPY.launcher.invalidList(basename(invalid)));
  if (!target) return;
  const row = remotes.get(target)!;
  let done = false;
  const reveal = setTimeout(() => {
    if (done || !active() || currentId !== undefined) return;
    window.show();
    tell(WORKSTATION_COPY.menu.opening(row.name), true);
  }, quietOpen);
  const result = await openHost(target, 'launcher');
  done = true;
  clearTimeout(reveal);
  if (!active()) return;
  if (result.ok) {
    tell('');
    return;
  }
  window.show();
  announce();
  tell(result.message);
}

// ---- Quitting ----

/** The quit's box (the launcher's quit view) once it shows, and its latest state. */
let quitPage: typeof launcherPage;
let quitState: QuitView | undefined;

function sendQuitState() {
  const contents = launcher?.webContents;
  if (quitState && quitPage && contents && !contents.isDestroyed() && contents.getURL() === quitPage.url) contents.send(QUIT_STATUS, quitState);
}

/**
 * The box's state. The first one puts the launcher's quit view in the window in place of the host pages, which close
 * (a remote host's page only disconnects), and shows the window; each later one reaches that page.
 */
function showQuit(view: QuitView) {
  quitState = view;
  if (quitPage) return sendQuitState();
  const page = quitPage = loadLauncherPage(quitLauncherUrl);
  // First the box on top, then the host pages close: no frame without a page.
  showLauncherPage();
  closeHosts();
  void page.ready.then(() => {
    if (launcherPage !== page) return;
    stage?.window.show();
    sendQuitState();
  }).catch(error => console.error('Cannot load the quit view:', error));
}

/**
 * The run mode that applies to closing and quitting now (app-quit.ts): 'background' while this Mac's host runs, settled,
 * having started in the background mode; anything else quits as in the foreground.
 */
function quitMode(): HostMode {
  if (darwinLocal?.running) return 'background';
  return local.idle && local.mode === 'background' ? 'background' : 'foreground';
}

/** The menu bar item shows while this Mac's host (running, starting, updating, restarting) is in the background mode. */
function syncMenuBar() {
  bar.sync(!quitting && local.busy && local.mode === 'background');
}

/** The window again: shown when there is one, else a start that opens the running host's page (startUp). */
function openWindow() {
  const window = stage?.window;
  if (alive(window)) {
    window.show();
    window.focus();
    return;
  }
  void startUp();
}

/**
 * Opened at login in the background mode: this Mac's host starts with no window, the app in the menu bar. A start that
 * fails shows the launcher with the reason; a host that is not in the background mode after all opens its window.
 */
async function startQuietly() {
  app.dock?.hide();
  try {
    if (!await local.start(() => syncMenuBar(), askImageUpgrade)) return;
  } catch (error) {
    if (!quitting) showSettings(error instanceof Error ? error.message : '无法启动本机。', localLauncherUrl);
    return;
  }
  noteImageOutcome();
  refreshUpdateMenu();
  if (local.mode !== 'background') openWindow();
}

/**
 * The red button, ⌘W and ⌘Q (app-quit.ts): this Mac's host stops (kept, local.close()) behind 「正在保存本机现场…」, a
 * remote host's page only disconnects, then the app quits; in the background mode the red button and ⌘W leave the app in
 * the menu bar and ⌘Q quits leaving the host running. remote-install.ts's image upgrade question holds it first.
 */
const appQuit = quitFlow({
  mode: quitMode,
  held: () => remoteInstall.quitHeld(),
  begin(keep) {
    quitting = true;
    replaceLauncherScope();
    appNews?.stop();
    settleLocalSwitch(switchFailure());
    syncMenuBar();
    const remote = allHosts().some(host => host.id !== LOCAL_ID);
    // The native host stops with the app (the window's close only hides it); it refuses while a host operation runs.
    const native = darwinLocal?.quit().then(stopped => { if (!stopped) throw new Error('主机操作进行中，请等它完成后再退出。'); });
    return { stop: native ?? (keep ? undefined : local.close()), remote };
  },
  hide() { keptInMenuBar = true; },
  show: showQuit,
  quit: () => app.quit(),
  exit: () => app.exit(0),
  // app.exit() skips will-quit, whose cleanup is the copied host key leaving the clipboard (local-ipc.ts).
  cleanup: () => localIpc.clearHostKey(),
});

// ---- IPC: the launcher ----

function fromLauncher(event: IpcMainInvokeEvent) {
  const contents = launcher?.webContents;
  const frame = event.senderFrame;
  return !!contents && !contents.isDestroyed() && event.sender === contents && !!frame && frame === contents.mainFrame && frame.url === launcherPage?.url;
}

ipcMain.handle(LOCAL_AVAILABILITY, event => fromLauncher(event) ? local.unavailable() : '此页面无权启动本机。');
ipcMain.handle(START_LOCAL, event => quitting || !fromLauncher(event)
  ? { error: '此页面无权启动本机。' } : startLocal());
ipcMain.handle(CANCEL, event => { if (fromLauncher(event)) showSettings(); });
// The quit view's 「强制退出」: taken only while the box offers it (app-quit.ts forceQuit).
ipcMain.handle(FORCE_QUIT, event => { if (fromLauncher(event)) appQuit.forceQuit(); });
ipcMain.handle(WORKSTATIONS, async event => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  probeStale();
  return launcherRows();
});
ipcMain.handle(OPEN_WORKSTATION, async (event, id: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  return typeof id === 'string' ? openHost(id, 'launcher') : notFound();
});
ipcMain.handle(ADD_WORKSTATION, (event, input: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  const { name, origin, key } = (input ?? {}) as Record<string, unknown>;
  return addHost({ name, origin, key });
});

// ---- IPC: host pages ----

/** The host page whose main frame sent `event`, showing its own origin's app; undefined for anything else. */
function senderHost(event: IpcMainEvent | IpcMainInvokeEvent): HostView | undefined {
  if (quitting) return undefined;
  const frame = event.senderFrame;
  for (const host of allHosts()) {
    const { contents } = host;
    if (!contents.isDestroyed() && event.sender === contents && !!frame && frame === contents.mainFrame &&
        allowsAppNavigation(host.origin, frame.url)) return host;
  }
  return undefined;
}

/** A page request: any host page may read; only the shown one may switch, add, change or remove. */
function handlePage(channel: string, shownOnly: boolean, handler: (host: HostView, ...args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    const host = senderHost(event);
    if (!host || (shownOnly && currentHost() !== host)) throw new Error(REFUSED);
    await remotesLoaded;
    return handler(host, ...args);
  });
}

const text = (value: unknown) => typeof value === 'string' ? value : undefined;

/** A network setting the main process refuses (never from a page of this version). */
const networkFailure = (): WorkstationFailure => ({ ok: false, code: 'invalid', field: 'origin', message: WORKSTATION_COPY.err.network });

/**
 * Checks, signs in, saves and opens a new remote host; nothing stays saved when any step fails. `open: false` (the SSH
 * install whose built-in AIHub failed to start, remote-install.ts) saves it without switching to it. `ca` (the SSH
 * install or connect only, never a page): an HTTPS host's internal CA; the sign-in, the record and the page are those of
 * that origin and CA's partition, the only one that trusts it.
 */
function addHost(input: { name: unknown; origin: unknown; key: unknown; install?: unknown; ca?: unknown }, options?: { open?: boolean },
  signal?: AbortSignal) {
  return withSwitch<{ id: WorkstationId }>(async () => {
    await remotesLoaded;
    // The page may be another version: check everything again with the page's own rules.
    const draft = {
      name: text(input.name) ?? '', origin: text(input.origin) ?? '', key: text(input.key) ?? '',
      ...(input.install !== undefined && { install: input.install }),
    } as WorkstationDraft;
    const saved = remotes.list();
    const issue = draftIssue(draft, { names: saved.map(row => row.name), origins: saved.map(row => row.origin) });
    if (issue) return issueFailure(issue);
    if (localBlocks()) return busyFailure();
    const origin = workstationOrigin(draft.origin);
    const name = draft.name.trim();
    const ca = input.ca === undefined ? undefined : hostCa(input.ca)?.pem;
    if (input.ca !== undefined && (!ca || !origin.startsWith('https://'))) return networkFailure();
    // Signed in, then saved, in the partition of this origin and CA (workstationSession).
    if (ca) pendingNetwork.set(origin, { proxy: 'system', ca });
    try {
      // Always checks the key: a test before may have signed in with another one.
      const signedIn = await signInRemote(origin, name, draft.key, false, signal);
      // Abandoned by the page (abortAttempt): nothing is saved; once saving, it goes on.
      if (signal?.aborted) return cancelled();
      if (!signedIn.ok) return signedIn;
      const added = await remotes.add({ name, origin, key: draft.key, ...(draft.install && { install: draft.install }), ...(ca && { ca }) });
      if (!added.ok) return issueFailure(added);
      if (options?.open === false) {
        // Signed in just now; a new id has no status yet, so this announces the new row.
        setStatus(added.record.id, 'online');
        return { ok: true, id: added.record.id };
      }
      const opened = await openRemote(added.record);
      if (!opened.ok) {
        await remotes.remove(added.record.id).catch(error => console.error('Cannot undo an added host:', error));
        statuses.delete(added.record.id);
        announce();
        return opened;
      }
      return { ok: true, id: added.record.id };
    } finally {
      // Saved, the record holds the CA; else no page of this origin uses that partition unless the same CA comes again.
      if (ca) pendingNetwork.delete(origin);
    }
  });
}

/** Closes a removed or moved host's page and clears its partition and status; the host itself is untouched. */
function forget(row: RemoteRecord) {
  const cached = hosts.get(row.id);
  if (cached && cached.origin === row.origin) dropHost(cached);
  statuses.delete(row.id);
  const profile = workstationSession(row.origin, false, row.ca);
  void Promise.all([profile.clearStorageData(), profile.clearCache()])
    .catch(error => console.error('Cannot clear a removed host\'s data:', error));
}

/**
 * A saved host whose CA changed has its partition elsewhere now (partitionName): its page from the old one goes, and
 * the shown one opens again in the new one first (a failure leaves it as it is, and says why).
 */
async function movePage(id: WorkstationId): Promise<WorkstationResult> {
  const row = remotes.get(id);
  const page = hosts.get(id);
  if (!row || !page || page.contents.isDestroyed() || page.partition === partitionName(row.origin, false)) return { ok: true };
  if (currentId === id) return openRemote(row);
  dropHost(page);
  return { ok: true };
}

/**
 * A saved remote host's new name, address, key or proxy mode (a page's WorkstationChange). `trusted.ca` (the SSH
 * install or connect giving a saved HTTPS host a new key, or moving a saved HTTP host to the HTTPS address the installer
 * gave it; never a page): its internal CA for the address it will have, trusted from the sign-in check on. A new proxy
 * mode or CA applies to the host's partition at once: its page reconnects; a new address opens the shown page there.
 */
function updateHost(id: unknown, change: unknown, options: unknown, trusted?: { ca?: string }): Promise<WorkstationResult> {
  return withSwitch(async () => {
    const row = typeof id === 'string' ? remotes.get(id) : undefined;
    if (!row) return notFound();
    const { name, origin: address, key, proxy } = (change ?? {}) as Record<string, unknown>;
    if (proxy !== undefined && proxy !== 'system' && proxy !== 'direct') return networkFailure();
    const wanted: WorkstationChange = {
      ...(name !== undefined && { name: text(name) ?? '' }),
      ...(text(key) && { key: key as string }),
      ...(proxy !== undefined && { proxy: proxy as ProxyMode }),
    };
    let origin = row.origin;
    if (address !== undefined) {
      try { origin = workstationOrigin(address); }
      catch (error) { return { ok: false, code: 'invalid', field: 'origin', message: (error as Error).message }; }
    }
    const ca = trusted?.ca === undefined ? undefined : hostCa(trusted.ca)?.pem;
    if (trusted?.ca !== undefined && (!ca || !origin.startsWith('https://'))) return networkFailure();
    const moved = origin !== row.origin;
    if (wanted.key) {
      const issue = keyIssue(wanted.key);
      if (issue) return issueFailure(issue);
    }
    // The network settings the address will have once saved: during the check below they apply already.
    const network = { proxy: wanted.proxy ?? row.proxy ?? 'system', ...(ca ? { ca } : !moved && row.ca ? { ca: row.ca } : {}) };
    const checking = moved || Boolean(ca);
    if (checking) pendingNetwork.set(origin, network);
    try {
      if (moved || wanted.key) {
        // A new address or key counts only once the host accepts it.
        const key = wanted.key ?? await remotes.readKey(row.id).catch(() => undefined);
        if (!key) return authFailure('key-rejected', row.name);
        const checked = await signInRemote(origin, wanted.name?.trim() || row.name, key, false);
        if (!checked.ok) return checked;
      }
    } finally {
      if (checking) pendingNetwork.delete(origin);
    }
    const updated = await remotes.update(row.id, { ...wanted, ...(moved && { origin }), ...(ca && { ca }) });
    if (!updated.ok) return issueFailure(updated);
    // A new proxy mode: the host's page reconnects under it at once. A new CA: the page moves to its partition.
    if (!moved && wanted.proxy !== undefined && wanted.proxy !== (row.proxy ?? 'system')) await applyProxy(origin);
    if (!moved && ca) {
      const shifted = await movePage(row.id);
      if (!shifted.ok) return shifted;
    }
    if (moved) {
      const old = hosts.get(row.id);
      // The shown host moved: open it at its new address first, then the old page goes.
      if (old && currentId === row.id) {
        const opened = await openRemote(updated.record);
        if (!opened.ok) return opened;
      }
      forget(row);
    }
    if (moved || wanted.key) setStatus(row.id, 'online');
    announce();
    if ((options as { open?: unknown } | undefined)?.open === true && currentId !== row.id) return openRemote(updated.record);
    return { ok: true };
  });
}

/**
 * A saved HTTPS host's internal CA read again over SSH (RemoteInstall.fetchHostCa): saved, and the host moves to the
 * partition of that CA (movePage: the page shown opens again there); the old CA's partition is used no more.
 */
async function trustCa(id: WorkstationId, pem: string): Promise<WorkstationResult> {
  await remotesLoaded;
  const row = remotes.get(id);
  if (!row) return notFound();
  const ca = hostCa(pem)?.pem;
  if (!ca || !row.origin.startsWith('https://')) return networkFailure();
  const updated = await remotes.update(row.id, { ca });
  if (!updated.ok) return issueFailure(updated);
  announce();
  // After the answer has reached the page, which may be the one that goes (as signInAgain's reload).
  setTimeout(() => {
    void withSwitch(() => movePage(row.id)).then(moved => {
      if (!moved.ok) console.error(`Cannot open ${row.name} under its new CA: ${moved.message}`);
    });
  }, 100);
  return { ok: true };
}

async function signInAgain(host: HostView, options: unknown): Promise<WorkstationResult> {
  const { contents } = host;
  if (host.id === LOCAL_ID) {
    try {
      if (!local.running || !await signInLocal(local, contents.session, () => allHosts().includes(host))) return busyFailure();
    } catch {
      return { ok: false, code: 'unreachable', message: failText.offline(TERM.local) };
    }
  } else {
    const row = remotes.get(host.id);
    if (!row || row.origin !== host.origin) return notFound();
    const key = await remotes.readKey(row.id).catch(() => undefined);
    if (key === undefined) return authFailure('key-rejected', row.name);
    const result = await signInRemote(row.origin, row.name, key, true);
    noteResult(row.id, result);
    if (!result.ok) return result;
  }
  // `reload: false`: the page sends its request again with the new login itself.
  if ((options as { reload?: unknown } | undefined)?.reload === false) return { ok: true };
  // After the answer has reached the page: it learns the result, then reloads with the new login.
  setTimeout(() => { if (allHosts().includes(host) && !contents.isDestroyed()) contents.reloadIgnoringCache(); }, 100);
  return { ok: true };
}

/**
 * The installer of this package's release, from the channel's signed installer manifest (installer-source.ts); read
 * once, again after a failure.
 */
function installerSourceOnce(): Promise<InstallerSource | null> {
  const channels = currentChannels();
  const key = channels.map(channel => channel.name).join();
  if (installer?.channel === key) return installer.source;
  const entry = {
    channel: key,
    source: installerSource(channelFetch, release, channels).then(found => found && { ...found, ...(appDev && { dev: true as const }) }, error => {
      console.error('Cannot read the installer source:', error);
      if (installer === entry) installer = undefined;
      return null;
    }),
  };
  installer = entry;
  return entry.source;
}

/**
 * Shows this Mac's host in the window as 「本机」 in the host menu does (openLocal from a page) and settles once its page
 * is on screen; a failure leaves the window to whatever took it (see localSwitch).
 */
async function switchToLocal(): Promise<WorkstationResult> {
  if (localSwitch) return busyFailure(failText.switching);
  const shown = new Promise<WorkstationResult>(resolve => { localSwitch = resolve; });
  const started = await openLocal('page');
  if (!started.ok) settleLocalSwitch(started);
  return shown;
}

/**
 * 「移除」 on the shown remote host's own card: the window shows this Mac's host first, then the record, key and SSH
 * target go. Nothing is deleted unless this Mac's host is on screen. The removed host's page answers first, then closes
 * (forget): its one page in the one window (D24), so no other page of that host is left.
 */
async function removeShown(host: HostView, id: unknown): Promise<WorkstationResult> {
  const row = typeof id === 'string' && id === host.id ? remotes.get(id) : undefined;
  if (!row || row.origin !== host.origin) return notFound();
  // Nowhere to switch to first: another host is opened, and this one removed from 所有主机.
  if (!bundledLocal) return { ok: false, code: 'busy', message: failText.removeCurrent };
  const switched = await switchToLocal();
  if (!switched.ok) return { ...switched, message: failText.removeNoSwitch(row.name, switched.message) };
  if (remotes.get(row.id)?.origin !== row.origin || !await remotes.remove(row.id)) return notFound();
  statuses.delete(row.id);
  void remoteInstall.forget(row.id);
  announce();
  // After the answer has reached the page, as signInAgain's reload.
  setTimeout(() => forget(row), 100);
  return { ok: true };
}

// The SSH install (remote-install.ts) adds and re-keys hosts through addHost and updateHost, and moves a saved HTTP host
// to the HTTPS address the installer gave it (updateHost with its new origin and CA).
const remoteInstall = registerRemoteInstall({ ipc: ipcMain, app, userData, ready: remotesLoaded, quitting: () => quitting, confirmQuit: confirmQuitDuringImageUpgrade,
  sender: event => { const host = senderHost(event); return host && { shown: currentHost() === host }; },
  launcherSender: event => {
    if (!fromLauncher(event) || (launcherPage?.url !== launcherUrl && launcherPage?.url !== localLauncherUrl)) return;
    const window = stage?.window;
    return { shown: !!window && window.isVisible() && currentId === undefined && window.contentView.children.at(-1) === launcher };
  },
  ordinaryUninstallScope(event) {
    const parent = stage?.window, frame = event.senderFrame;
    const host = senderHost(event);
    if (!parent || !frame) return;
    return { parent, live: () => !quitting && !parent.isDestroyed() && parent.isVisible() && event.senderFrame === frame &&
      (host ? currentHost() === host && senderHost(event) === host : fromLauncher(event) && currentId === undefined) };
  },
  ordinarySetup: {
    async pickBuild(parent) {
      const chosen = await dialog.showOpenDialog(parent, { title: '选择受信任的本机开发包', properties: ['openFile'],
        filters: [{ name: 'Linux TAR', extensions: ['tar'] }],
        message: '仅选你信任的本机原始构建。请先把同一归档复制到安装账户的 ~/.polyforge/dev-builds/host/，不要改名。' });
      if (!chosen.canceled && chosen.filePaths[0]) return readLocalDevBuild(chosen.filePaths[0]);
    },
    origin(event) {
      const parent = stage?.window;
      const view = launcher;
      const page = launcherPage;
      const frame = event.senderFrame;
      if (!parent || !view || !frame || !page || !fromLauncher(event)) return;
      return { parent, contents: view.webContents, frame, localUrl: page.url, replaced: launcherReplaced.signal,
        shown: () => !quitting && stage?.window === parent && launcher === view && launcherPage === page &&
          currentId === undefined && !parent.isDestroyed() && parent.isVisible() && parent.contentView.children.at(-1) === view };
    },
    prompt: nativeSudoPrompt(options => new BrowserWindow(options), join(__dirname, '../renderer/sudo-prompt.html'),
      join(__dirname, '../preload/native-sudo-prompt.js')),
  }, installerSource: installerSourceOnce, latestInstallerSource: () => latestInstallerSource(channelFetch, currentChannel()), aihubSource: arch => aihubSource(channelFetch, arch, currentChannel()), saved: () => remotes.list(), addHost, updateHost: (id, change, options) => updateHost(id, { key: change.key, origin: change.origin }, options, { ca: change.ca }), trustCa, native: {
  clientVersion: (release ?? app.getVersion()).replace(/^v/, ''),
  async version(origin) {
    if (hostNetwork(origin).ca) throw new NativeClientError('该地址保存了自定义 CA；原生主机只使用系统信任，请先移除旧记录。');
    const answer = await netCall(net, session.fromPartition('native-version-probe'), origin, '/api/version', {
      method: 'GET', credentials: 'omit', timeout: 5000, maxBody: 4096,
    });
    if (answer.status === 401) throw new NativeClientError('主机版本接口要求认证，无法确认这是原生主机。若这是旧容器主机，请按升级指南手工切换到原生主机。');
    if (answer.status === 404) throw new NativeClientError('此 HTTPS 地址没有原生主机版本接口。若这是旧容器主机，请按升级指南手工切换到原生主机。');
    if (answer.status !== 200) throw new NativeClientError('Tailscale HTTPS 已响应，但主机版本接口不可用。');
    try { return JSON.parse(answer.body.toString('utf8')) as unknown; }
    catch { throw new NativeClientError('主机版本接口没有返回有效的声明。'); }
  },
  async confirm(target, input) {
    if (input.kind === 'uninstall') {
      const { response } = await appUpdateDialog({ type: 'warning', message: `卸载 ${target.user}@${target.host}:${target.port} 上的原生主机 ${input.version}？`,
        detail: target.user === 'root' ? '将停用并卸载主机服务。数据、工作空间、主机列表条目都保留；安装文件将留在 /opt/polyforge.uninstalled。只会关闭已核对属于该主机的 Serve 映射。' :
          '将停用主机服务并删除安装文件，保留状态、AIHub 数据、工作空间和主机列表条目。',
        buttons: ['返回', '卸载并保留数据'], defaultId: 0, cancelId: 0 });
      return response === 1;
    }
    const rollback = input.kind === 'rollback';
    const action = rollback ? '回滚' : input.kind === 'install' ? '安装' : '升级';
    const detail = rollback ? `若旧版不能读取现有数据，将恢复快照 ${input.previous.snapshot}，之后写入的数据会移入隔离区。`
      : target.user === 'root' ? '仅在你信任这台主机上的开发版文件时继续。初次安装以 root 运行主机。'
        : '仅在你信任此安装账户中的开发包时继续。升级会重启主机服务。';
    const { response } = await appUpdateDialog({ type: 'warning', message: `在 ${target.user}@${target.host}:${target.port} ${action}到 ${rollback ? input.previous.version : input.version}？`,
      detail, buttons: ['取消', action], defaultId: 0, cancelId: 0 });
    return response === 1;
  },
  async confirmRequest(target, request, operation) {
    const action = request === 'force' ? '强制继续' : '取消主机操作';
    const impact = request === 'force' ? '不再等待主机空闲；正在运行的工作可能中断。' : '仅在主机仍处于本次等待窗口时接受取消。';
    const { response } = await appUpdateDialog({ type: 'warning', message: `向 ${target.user}@${target.host}:${target.port} 请求${action}？`,
      detail: `操作 ${operation.id}（第 ${operation.attempt} 次尝试）。${impact}`,
      buttons: ['返回', action], defaultId: 0, cancelId: 0 });
    return response === 1;
  },
} });
handlePage(CLIENT_WORKSTATIONS.list, false, host => {
  probeStale();
  return workstationRows(host.id);
});
handlePage(CLIENT_WORKSTATIONS.refresh, false, async host => {
  await Promise.all(remotes.list().map(probeHost));
  return workstationRows(host.id);
});
handlePage(CLIENT_WORKSTATIONS.generateKey, false, () => randomBytes(32).toString('base64url'));
// 测试 and 添加 a page may abandon (its add dialog closed meanwhile), by the page's own attempt id: the requests to the
// host stop at once. Only the page that started one can abandon it.
const attempts = new Map<string, { host: HostView; abort: AbortController }>();
const cancelled = (): WorkstationFailure => ({ ok: false, code: 'cancelled', message: failText.cancelled });
async function withAttempt<T>(host: HostView, id: unknown, task: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  const attempt = typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id) && !attempts.has(id) ? id : undefined;
  if (!attempt) return task();
  const abort = new AbortController();
  attempts.set(attempt, { host, abort });
  try { return await task(abort.signal); }
  finally { if (attempts.get(attempt)?.abort === abort) attempts.delete(attempt); }
}
handlePage(CLIENT_WORKSTATIONS.abort, false, (host, id) => {
  const found = typeof id === 'string' ? attempts.get(id) : undefined;
  if (!found || found.host !== host) return;
  attempts.delete(id as string);
  found.abort.abort();
});
handlePage(CLIENT_WORKSTATIONS.test, false, (host, input) => withAttempt(host, (input as { attempt?: unknown } | null)?.attempt,
  signal => testHost(input, signal)));
async function testHost(input: unknown, signal?: AbortSignal): Promise<WorkstationResult> {
  const { origin: address, key: given, id } = (input ?? {}) as Record<string, unknown>;
  let origin: string;
  try { origin = workstationOrigin(address); }
  catch (error) { return { ok: false, code: 'invalid', field: 'origin', message: (error as Error).message }; }
  const saved = id === undefined ? undefined : typeof id === 'string' ? remotes.get(id) : undefined;
  if (id !== undefined && !saved) return notFound();
  let key = text(given) ?? '';
  if (key) {
    const issue = keyIssue(key);
    if (issue) return issueFailure(issue);
  } else {
    const stored = saved && await remotes.readKey(saved.id).catch(() => undefined);
    if (!stored) return issueFailure(keyIssue('')!);
    key = stored;
  }
  const result = await signInRemote(origin, saved?.name ?? new URL(origin).host, key, false, signal);
  if (signal?.aborted) return cancelled();
  noteResult(remotes.list().find(row => row.origin === origin)?.id, result);
  return result;
}
handlePage(CLIENT_WORKSTATIONS.add, true, (host, draft) => {
  const { name, origin, key, install, attempt } = (draft ?? {}) as Record<string, unknown>;
  return withAttempt(host, attempt, signal => addHost({ name, origin, key, install }, undefined, signal));
});
handlePage(CLIENT_WORKSTATIONS.open, true, (_host, id) => typeof id === 'string' ? openHost(id, 'page') : notFound());
handlePage(CLIENT_WORKSTATIONS.update, true, (_host, id, change, options) => updateHost(id, change, options));
handlePage(CLIENT_WORKSTATIONS.remove, true, async (_host, id): Promise<WorkstationResult> => {
  const row = typeof id === 'string' ? remotes.get(id) : undefined;
  if (!row) return notFound();
  if (row.id === currentId) return { ok: false, code: 'busy', message: failText.removeCurrent };
  if (!await remotes.remove(row.id)) return notFound();
  forget(row);
  void remoteInstall.forget(row.id);
  announce();
  return { ok: true };
});
handlePage(CLIENT_WORKSTATIONS.removeCurrent, true, (host, id) => removeShown(host, id));
// Any host page may sign its own host in again (a detached page can meet the expiry too); it reloads after unless asked not to.
handlePage(CLIENT_WORKSTATIONS.signInAgain, false, (host, options) => signInAgain(host, options));
handlePage(CLIENT_WORKSTATIONS.installerSource, false, () => installerSourceOnce());

ipcMain.on(WINDOW_THEME_SOURCE, (event, theme: unknown, canvas: unknown) => {
  const host = senderHost(event);
  if (!host || !isThemeSource(theme)) return;
  // Each host keeps its page's choice; only the shown page changes the app's theme. A hidden page that loads reports
  // its theme too, and must not recolour the window on screen.
  host.theme = theme;
  host.canvas = isWindowCanvas(canvas) ? canvas : undefined;
  if (currentHost() === host) applyTheme(theme, host.canvas);
});
// A host page has a 「检查主机更新…」 listener now, or none any more.
ipcMain.on(CLIENT_HOST_UPDATE.ready, (event, ready: unknown) => {
  const host = senderHost(event);
  if (!host) return;
  host.updates = ready === true;
  refreshUpdateMenu();
});
// A host page has a 「设置…」 listener now, or none any more.
ipcMain.on(CLIENT_SETTINGS.ready, (event, ready: unknown) => {
  const host = senderHost(event);
  if (host) host.settings = ready === true;
});
// Read-only and synchronous (the launcher preload reads it once per page); applyWindowBackground sends each change.
ipcMain.on(THEME, event => { event.returnValue = nativeTheme.shouldUseDarkColors; });
// Read-only and synchronous (the Mac preload reads it once per page): a host page learns its window's state.
ipcMain.on(WINDOW_FULL_SCREEN, event => {
  const window = stage?.window;
  event.returnValue = allHosts().some(host => host.contents === event.sender) && alive(window) && window.isFullScreen();
});
const localIpc = registerLocalIpc(local, () => {
  const owned = ownedHost();
  return quitting || currentId !== LOCAL_ID || !owned || !stage ? undefined : { contents: owned.contents, window: stage.window };
}, () => updateLocalWorkstation(), () => checkApp(), () => upgradeLocalImage(), () => refreshUpdateMenu());
// polyforgeClient.appUpdate (polyforge#313): any host page — a remote host's too, it is this Mac's app — reads the watch's
// answer and may run the menu's 「检查更新…」 (its own native dialog asks before anything is installed). Electron IPC of
// the Mac app, not a host or AIHub route: a step agent cannot reach it.
ipcMain.handle(CLIENT_APP_UPDATE.state, event => senderHost(event) ? appNews?.version ?? null : null);
ipcMain.handle(CLIENT_APP_UPDATE.check, async event => {
  if (!senderHost(event) || quitting || !appUpdate.available) return;
  await checkApp();
});
// polyforgeClient.updateChannel: any host page of this app reads and saves the app's channel. A new choice applies to the
// next read; the app's newer-version mark looks again at once.
// 开发版 is offered only in a 开发版 app.
const lookAgain = () => { if (appNews) void appUpdate.peek().then(version => appNews?.set(version ?? null)); };
ipcMain.handle(CLIENT_UPDATE_CHANNEL.get, event => senderHost(event)
  ? { channel: effectiveChannel(updateChannel, appDev), choices: channelChoices(appDev) }
  : { channel: DEFAULT_UPDATE_CHANNEL, choices: channelChoices(false) });
ipcMain.handle(CLIENT_UPDATE_CHANNEL.set, async (event, value: unknown) => {
  const host = senderHost(event);
  if (!host || quitting) return { ok: false, message: '无法保存更新频道。' };
  if (!isUpdateChannel(value)) return { ok: false, message: '更新频道的格式不对。' };
  if (!channelChoices(appDev).includes(value)) return { ok: false, message: '开发版频道只在开发版应用里提供。' };
  try { await saveChannelChoice(userData, value); }
  catch { return { ok: false, message: '无法保存更新频道，请检查磁盘空间后重试。' }; }
  updateChannel = value;
  lookAgain();
  return { ok: true };
});
// Synchronous, from the local page's preload on each load: the update outcome waiting for that page, once.
ipcMain.on(LOCAL_UPDATE_PENDING, event => {
  const pending = pendingUpdate;
  const contents = pending && !pending.contents.isDestroyed() ? pending.contents : undefined;
  const frame = event.senderFrame;
  const forLocal = !!pending && pending.contents === ownedHost()?.contents;
  const taken = !quitting && !!contents && forLocal && event.sender === contents && !!frame &&
    frame === contents.mainFrame && isLocalWorkstationEntry(frame.url);
  if (taken) pendingUpdate = undefined;
  event.returnValue = taken ? pending!.result : null;
});

async function updateLocalWorkstation() {
  const current = ownedHost();
  if (!current || !stage || currentId !== LOCAL_ID || quitting || !local.running || local.updating) return;
  const { contents } = current;
  const parent = stage.window;
  const tell = (channel: string, value: LocalUpdatePhase | LocalUpdateResult) => {
    if (!quitting && ownedHost() === current && !contents.isDestroyed()) contents.send(channel, value);
  };
  const result = await local.update((version, signal) => confirmLocalUpdate({
    version, signal,
    // The local page's partition holds its login (signInLocal).
    request: netRequest(net, contents.session, LOCAL_ORIGIN, TERMINALS_PATH),
    ask: async ({ message, detail, confirm }) => {
      const answer = await dialog.showMessageBox(parent, {
        type: 'question', message, detail, buttons: ['取消', confirm], defaultId: 0, cancelId: 0, signal,
      });
      return answer.response === 1 && current === ownedHost() && !quitting;
    },
    warn: message => console.error(message),
  }), phase => {
    refreshUpdateMenu();
    tell(LOCAL_UPDATE_PHASE, phase);
  });
  refreshUpdateMenu();
  if (quitting || current !== ownedHost()) return;
  const finish = finishUpdate(result);
  if (finish.action === 'recover') {
    showSettings(finish.message);
  } else if (finish.action === 'notify') {
    tell(LOCAL_UPDATE_RESULT, finish.result);
  } else {
    tell(LOCAL_UPDATE_PHASE, { step: 'reloading', text: '正在刷新主机界面…' });
    // The page keeps its view, partition and URL. Sign in again first: the restarted service may not keep the old
    // login, and its login answers only once the service is ready.
    try {
      await reloadSignedIn(local, contents, () => quitting || ownedHost() !== current || !local.running,
        () => { pendingUpdate = { contents, result: finish.result }; });
    } catch { showSettings('本机服务重启后无法登录。请重试。'); }
  }
}

/**
 * Settings → 主机 →「升级镜像」 on this Mac's own host (MACSPLIT; the page asked first): local.upgradeImage's steps and
 * outcome reach the page as an update's; a restart on the new image (or back on the previous one) signs the page in again
 * and reloads it with the outcome, as an update that switched does.
 */
async function upgradeLocalImage() {
  const current = ownedHost();
  if (!current || !stage || currentId !== LOCAL_ID || quitting || !local.running || local.updating) return;
  const { contents } = current;
  const tell = (channel: string, value: LocalUpdatePhase | LocalUpdateResult) => {
    if (!quitting && ownedHost() === current && !contents.isDestroyed()) contents.send(channel, value);
  };
  const result = await local.upgradeImage(phase => {
    refreshUpdateMenu();
    tell(LOCAL_UPDATE_PHASE, phase);
  });
  refreshUpdateMenu();
  if (quitting || current !== ownedHost()) return;
  const finish = finishUpdate(result);
  if (finish.action === 'recover') {
    showSettings(finish.message);
  } else if (finish.action === 'notify') {
    tell(LOCAL_UPDATE_RESULT, finish.result);
  } else {
    tell(LOCAL_UPDATE_PHASE, { step: 'reloading', text: '正在刷新主机界面…' });
    try {
      await reloadSignedIn(local, contents, () => quitting || ownedHost() !== current || !local.running,
        () => { pendingUpdate = { contents, result: finish.result }; });
    } catch { showSettings('本机重启后无法登录。请重试。'); }
  }
}

void app.whenReady().then(() => {
  if (supportsLocal && !app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', () => openWindow());
  // Shutting down or logging out stops this Mac's host in either mode, so its services end cleanly.
  powerMonitor.on('shutdown', (event?: { preventDefault(): void }) => {
    if (!local.busy) return;
    event?.preventDefault();
    appQuit.stopAndQuit();
  });
  powerMonitor.on('suspend', () => { local.cancelUpdate(); refreshUpdateMenu(); });
  // The Kiri VM slept with the Mac: the menu bar checks the host at once.
  powerMonitor.on('resume', () => bar.wake());
  if (appUpdate.available) {
    appNews = watchAppUpdate(() => appUpdate.peek(), version => {
      for (const host of allHosts()) if (!host.contents.isDestroyed()) host.contents.send(CLIENT_APP_UPDATE.changed, version);
    });
  }
  // Before any window exists, so the first frames of this start already have the last chosen theme's background.
  nativeTheme.themeSource = themeCache.initial;
  nativeTheme.on('updated', applyWindowBackground);
  app.on('session-created', profile => {
    // A host page's own session files (the files panel's 「下载」) and the images it holds (the image zoom's 「下载」) go
    // to the save panel; nothing else downloads.
    profile.on('will-download', (event, item, contents) => {
      const host = allHosts().find(view => view.contents === contents);
      if (host && allowsHostDownload(host.origin, item.getURLChain(), item.getMimeType())) hostDownloads.save(item);
      else event.preventDefault();
    });
  });
  if (process.platform === 'darwin') app.setAboutPanelOptions({ applicationName: APP_NAME });
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenu(process.platform, {
    ...(appUpdate.available && { checkClientUpdate: () => { if (!quitting) void checkApp(); } }),
    // ⌘,: the shown page's 设置; the launcher's host list where no page shows or the page cannot (an older one).
    openSettings: () => {
      const shown = currentHost();
      if (quitting) return;
      if (shown?.settings && !shown.contents.isDestroyed() && stage?.window.isVisible()) shown.contents.send(CLIENT_SETTINGS.request);
      else showLauncher();
    },
    // Back to the host list: the host pages stay and the local host keeps running.
    connectionSettings: () => showLauncher(),
    reloadWorkstation: () => {
      const shown = currentHost();
      if (shown && stage?.window.isVisible()) shown.contents.reloadIgnoringCache();
    },
    updateWorkstation: () => {
      const shown = currentHost();
      if (!shown || quitting) return;
      if (shown.id === LOCAL_ID) void updateLocalWorkstation().catch(() => {});
      else if (shown.updates && !shown.contents.isDestroyed()) shown.contents.send(CLIENT_HOST_UPDATE.request);
    },
    cancelLocalUpdate: () => {
      local.cancelUpdate();
      refreshUpdateMenu();
    },
  })));
  if (darwinNative) {
    let tray: Tray | undefined;
    try { tray = new Tray(menuBarImage()); } catch (error) { console.error('Cannot show the menu bar item:', error); }
    darwinLocal = darwinLocalHost({
      paths: darwinPaths,
      tray: { setMenu: items => tray?.setContextMenu(Menu.buildFromTemplate(items)), setToolTip: text => tray?.setToolTip(text) },
      notify: body => new Notification({ title: APP_NAME, body }).show(),
      confirm: async message => (await dialog.showMessageBox({ type: 'warning', message, buttons: ['取消', '退出'], defaultId: 0, cancelId: 0 })).response === 1,
      open: () => { if (darwinLocal?.running) void openLocal('launcher'); else openWindow(); },
      quitApp: () => app.quit(),
      login: app,
      blocker: powerSaveBlocker,
      fetch: url => net.fetch(url),
      async channel() {
        const found = await readNativeHostCatalogue((url, init) => net.fetch(url, init), {
          channel: effectiveChannel(updateChannel, appDev) === 'rc' ? 'rc' : 'release', platform: 'darwin/arm64', clientVersion: app.getVersion(),
        });
        return found ? { version: found.selection.version, sha256: found.sha256, source: { type: 'channel', url: found.url } } : undefined;
      },
    });
    void darwinLocal.boot().then(announce, error => console.error('Cannot start the local host:', error));
  }
  void (async () => {
    // Opened at login (macOS login item, offered only with the background mode): into the menu bar, no window. Without
    // that signal the start is the usual one.
    if (bundledLocal && readLoginItem(app)?.wasOpenedAtLogin && await readHostMode(userData) === 'background') await startQuietly();
    // Opened at login with the native host: it runs from the menu bar, no window.
    else if (!(darwinNative && readLoginItem(app)?.wasOpenedAtLogin)) await startUp();
  })();
  // The Dock with the window closed: a start again. A start's own window may still be hidden (quietOpen): left alone.
  app.on('activate', () => { if (!stage) void startUp(); });
});
app.on('before-quit', event => appQuit.beforeQuit(event));
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
