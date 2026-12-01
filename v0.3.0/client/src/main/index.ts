import { app, autoUpdater, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, powerMonitor, session, shell } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, Rectangle } from 'electron';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ADD_WORKSTATION, CANCEL, LOCAL_AVAILABILITY, LOCAL_LAUNCHER_SEARCH, LOCAL_STARTING, OPEN_WORKSTATION, START_LOCAL, STATUS, THEME,
  WORKSTATIONS, WORKSTATIONS_CHANGED,
} from '../launcher/bridge.ts';
import type { ConnectResult, LauncherWorkstation, LocalStartStep } from '../launcher/bridge.ts';
import { CLIENT_WORKSTATIONS, githubDeviceUrl, releasesUrl } from '../shared/client-app-bridge.ts';
import type {
  ClientWorkstation, WorkstationChange, WorkstationDraft, WorkstationFailure, WorkstationId, WorkstationResult, WorkstationStatus,
} from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, LOCAL_ORIGIN, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { draftIssue, issueFailure, keyIssue } from '../shared/workstation-install.ts';
import { APP_NAME, applicationMenu, nameApp } from './app-menu.ts';
import { createClientUpdater } from './client-updater.ts';
import { imageInstallerSource } from './installer-source.ts';
import type { InstallerSource } from './installer-source.ts';
import { KiriDeployments } from './kiri-deployments.ts';
import { finishUpdate, LOCAL_UPDATE_PENDING, LOCAL_UPDATE_PHASE, LOCAL_UPDATE_RESULT, retryUntil } from './local-update.ts';
import type { LocalUpdatePhase, LocalUpdateResult } from '../shared/local-workstation-bridge.ts';
import { confirmLocalUpdate, TERMINALS_PATH } from './local-terminals.ts';
import { LocalWorkstation } from './local-workstation.ts';
import { registerLocalIpc, signInLocal } from './local-ipc.ts';
import { registerRemoteInstall } from './remote-install.ts';
import { authFailure, failureStatus, netRequest, probe, signIn } from './remote-auth.ts';
import { isRemoteId, LOCAL_ID, RemoteWorkstations } from './remote-workstations.ts';
import type { RemoteRecord } from './remote-workstations.ts';
import { themeSourceCache } from './theme-source-cache.ts';
import {
  isThemeSource, WINDOW_FULL_SCREEN, WINDOW_FULL_SCREEN_CHANGED, WINDOW_THEME_SOURCE, windowBackground, windowChrome, windowOptions,
} from './window-chrome.ts';
import type { ThemeSource } from './window-chrome.ts';
import { allowsAppNavigation, workstationOrigin } from './workstation-url.ts';

if (process.platform === 'darwin') {
  // Chromium keeps the key that encrypts its on-disk stores (cookies and the like) in the macOS keychain, as
  // "polyforge-client Safe Storage". An ad-hoc signed build has a new code identity each time, so every new package
  // asked for that keychain item again. Nothing this app keeps needs it: the host windows use memory-only partitions,
  // the launcher's default session keeps nothing, and the local host password and the remote host keys are 0600 files
  // in userData (local-auth.ts, remote-workstations.ts), the same trust boundary as the profile itself. With the mock
  // keychain Chromium uses a fixed key and never opens the keychain. Set before ready.
  app.commandLine.appendSwitch('use-mock-keychain');
  // macOS names the app after app.name in the app menu and the About panel; package.json's name is "polyforge-client".
  // userData was derived from that name before this script ran, and it holds the local host password, the theme
  // cache, the Kiri deployment records and the remote hosts: pin it so the new name never moves them.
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
const supportsLocal = app.isPackaged && process.platform === 'darwin' && process.arch === 'arm64';
const bundledLocal = supportsLocal && existsSync(join(process.resourcesPath, 'kiri'));
const localLauncherUrl = `${launcherUrl}${LOCAL_LAUNCHER_SEARCH}`;
const startupLauncherUrl = bundledLocal ? localLauncherUrl : launcherUrl;
const userData = app.getPath('userData');
const local = new LocalWorkstation(process.resourcesPath, userData, app.getPath('home'), supportsLocal);
const remotes = new RemoteWorkstations(userData);
// Read once; a damaged list is set aside and the launcher says so.
const remotesLoaded = remotes.load().catch(error => {
  console.error('Cannot read the remote hosts:', error);
  return {} as { invalid?: string };
});
// First-paint cache only: the page's client-state holds the theme and re-sends it through setThemeSource on load.
const themeCache = themeSourceCache(userData);
/** A probe older than this is repeated in the background when a page or the launcher lists the hosts. */
const statusLifetime = 30_000;
const loadTimeout = 30_000;
/** How long a start that opens the last remote host waits before it shows the launcher with its progress. */
const quietOpen = 1_000;

/**
 * One window per host, kept hidden while another host is shown: switching back is instant and the page keeps its
 * drafts. A remote host's window uses a memory-only partition of its origin, the local host's the owned partition.
 */
type HostWindow = {
  id: WorkstationId;
  origin: string;
  window: BrowserWindow;
  /** The page's last theme choice, applied when the window is shown. */
  theme?: ThemeSource;
  /** Set while the window loads (hidden, in `opening`): ends the load with a failure. */
  loading?: (message: string) => void;
  /** The main process destroys it: its 'closed' event is not the user's. */
  dropping?: boolean;
};
/** The windows whose page has loaded, shown or hidden. A window joins once its page loads (commit). */
const hosts = new Map<WorkstationId, HostWindow>();
/** Windows still loading, hidden; the window they replace stays on screen until they are ready. */
const opening = new Map<WorkstationId, HostWindow>();
/** The local host's loaded window, shown or hidden (hosts.get(LOCAL_ID)), kept in step by commit and untrack. */
let ownedWindow: BrowserWindow | undefined;
/** The host window on screen; undefined while the launcher is shown instead. */
let currentId: WorkstationId | undefined;
/** Where the last shown host window was, so the next one takes its place. */
let placement: { bounds: Rectangle; maximized: boolean } | undefined;
const statuses = new Map<WorkstationId, { status: WorkstationStatus; checkedAt: number }>();
const probes = new Map<WorkstationId, Promise<void>>();
/** One switch at a time: concurrent opens and adds are busy. */
let switching = false;
let installer: Promise<InstallerSource | null> | undefined;
let launcher: BrowserWindow | undefined;
let launcherPage: { url: string; ready: Promise<void> } | undefined;
// The outcome of the update that reloaded or reopened the local window; its next page load takes it (LOCAL_UPDATE_PENDING).
let pendingUpdate: { window: BrowserWindow; result: LocalUpdateResult } | undefined;
let quitting = false;

const alive = (window: BrowserWindow | undefined): window is BrowserWindow => !!window && !window.isDestroyed();
const currentHost = () => currentId === undefined ? undefined : hosts.get(currentId);

const allHosts = () => [...hosts.values(), ...opening.values()];

function untrack(host: HostWindow) {
  if (opening.get(host.id) === host) opening.delete(host.id);
  if (hosts.get(host.id) === host) {
    hosts.delete(host.id);
    if (currentId === host.id) currentId = undefined;
  }
  if (pendingUpdate?.window === host.window) pendingUpdate = undefined;
  ownedWindow = hosts.get(LOCAL_ID)?.window;
}

function clientUpdateDialog(options: Electron.MessageBoxOptions) {
  const parent = [currentHost()?.window, launcher].find(window => alive(window) && window.isVisible());
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

const clientUpdater = createClientUpdater(autoUpdater, process.resourcesPath, supportsLocal, {
  notice(message) {
    if (!quitting) void clientUpdateDialog({ type: 'info', message }).catch(() => {});
  },
  async confirmInstall(version) {
    if (quitting) return false;
    const result = await clientUpdateDialog({
      type: 'question', message: version ? `Polyforge ${version} 已下载` : 'Polyforge 更新已下载',
      detail: '重启会关闭 Polyforge 和本机；选「稍后」则下次启动时安装。',
      buttons: ['稍后', '重启并安装'], defaultId: 1, cancelId: 0,
    });
    return result.response === 1 && !quitting;
  },
  async prepareRestart() {
    if (quitting || local.updating) throw new Error('本机正忙。');
    await local.close();
    if (quitting) throw new Error('Polyforge 正在退出。');
    quitting = true;
  },
  installFailed() { quitting = false; },
  changed() { refreshUpdateMenu(); },
});

// ---- The host list ----

/** Every host as `viewer`'s window sees it: this Mac's (if bundled) first, then the remote ones in the order added. */
function workstationRows(viewer?: WorkstationId): ClientWorkstation[] {
  const rows: ClientWorkstation[] = bundledLocal ? [{
    id: LOCAL_ID, local: true, name: TERM.local, origin: LOCAL_ORIGIN, current: viewer === LOCAL_ID,
    status: local.running ? 'online' : 'unchecked',
  }] : [];
  for (const row of remotes.list()) {
    rows.push({
      id: row.id, local: false, name: row.name, origin: row.origin, current: viewer === row.id,
      status: statuses.get(row.id)?.status ?? 'unchecked', ...(row.install && { install: row.install }),
    });
  }
  return rows;
}

function launcherRows(): LauncherWorkstation[] {
  return workstationRows().map(({ id, local: own, name, origin, status }) => ({ id, local: own, name, origin, status }));
}

function onLauncherPage() {
  return !quitting && alive(launcher) && !launcher.webContents.isDestroyed() && launcher.webContents.getURL() === launcherPage?.url;
}

/** Sends the list to every host page (each with its own `current`) and to the launcher. */
function announce() {
  for (const host of allHosts()) {
    const contents = alive(host.window) ? host.window.webContents : undefined;
    if (contents && !contents.isDestroyed()) contents.send(CLIENT_WORKSTATIONS.changed, workstationRows(host.id));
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

function workstationSession(origin: string, owned: boolean) {
  // Memory-only profiles keep login state out of the launcher and isolate hosts by origin, including port: cookies
  // ignore the port, so two hosts on one machine would otherwise share a login.
  const profile = session.fromPartition(owned ? 'workstation-owned' : `workstation-${createHash('sha256').update(origin).digest('hex')}`);
  profile.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  profile.setPermissionCheckHandler(() => false);
  return profile;
}

function probeHost(row: RemoteRecord): Promise<void> {
  const running = probes.get(row.id);
  if (running) return running;
  const task = probe(netRequest(net, workstationSession(row.origin, false), row.origin)).then(status => {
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

/** Signs `origin`'s partition in with `key`; `name` names the host in the failure sentences. */
function signInRemote(origin: string, name: string, key: string, reuse: boolean) {
  const profile = workstationSession(origin, false);
  return signIn({
    request: netRequest(net, profile, origin), name, key, reuse,
    hasCookie: async () => (await profile.cookies.get({ url: origin, name: 'pi_web_session' })).length > 0,
  });
}

// ---- Host windows ----

function refreshUpdateMenu() {
  const menu = Menu.getApplicationMenu();
  const check = menu?.getMenuItemById('update-local-workstation');
  const cancel = menu?.getMenuItemById('cancel-local-update');
  const client = menu?.getMenuItemById('update-mac-client');
  // Only while the local host's window is the one shown: its page shows the update's progress and outcome.
  const owned = currentId === LOCAL_ID && alive(ownedWindow) && local.running && !quitting;
  if (check) check.enabled = owned && !local.updating && !clientUpdater.busy;
  if (cancel) cancel.enabled = owned && local.canCancelUpdate;
  if (client) {
    client.enabled = !quitting && !local.updating && !clientUpdater.busy;
    client.label = clientUpdater.ready ? '安装已下载的更新…' : clientUpdater.busy ? '正在检查更新…' : '检查更新…';
  }
}

function applyWindowBackground() {
  const dark = nativeTheme.shouldUseDarkColors;
  for (const window of [launcher, ...allHosts().map(host => host.window)]) {
    if (alive(window)) window.setBackgroundColor(windowBackground(dark));
  }
  if (alive(launcher) && !launcher.webContents.isDestroyed()) launcher.webContents.send(THEME, dark);
}

function applyTheme(theme: ThemeSource) {
  nativeTheme.themeSource = theme;
  applyWindowBackground();
  try { themeCache.save(theme); }
  catch (error) { console.error('Cannot cache the theme for the next start:', error); }
}

/** Destroys a host window without the user's close semantics. */
function dropHost(host: HostWindow) {
  untrack(host);
  host.dropping = true;
  host.loading?.(failText.loadFailed);
  if (alive(host.window)) host.window.destroy();
  refreshUpdateMenu();
}

/** Destroys every host window (the user closed the shown one, or the app resets to the launcher). */
function closeHosts() {
  for (const host of allHosts()) dropHost(host);
  currentId = pendingUpdate = undefined;
  refreshUpdateMenu();
}

function rememberPlacement(window: BrowserWindow) {
  if (alive(window)) placement = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
}

/** Hides every host window; the launcher shows next. Nothing is destroyed and the local host keeps running. */
function hideHosts() {
  const shown = currentHost();
  if (shown) rememberPlacement(shown.window);
  currentId = undefined;
  for (const host of hosts.values()) if (alive(host.window) && host.window.isVisible()) host.window.hide();
  refreshUpdateMenu();
}

/**
 * Shows `host` in the last host window's place and hides every other window. A loaded window joins `hosts` here,
 * replacing (and then closing) an older window of the same host.
 */
function present(host: HostWindow) {
  const previous = currentHost();
  if (previous && previous !== host) rememberPlacement(previous.window);
  const replaced = hosts.get(host.id);
  if (opening.get(host.id) === host) {
    opening.delete(host.id);
    hosts.set(host.id, host);
    ownedWindow = hosts.get(LOCAL_ID)?.window;
  }
  if (placement && previous !== host) {
    if (placement.maximized) host.window.maximize();
    else {
      if (host.window.isMaximized()) host.window.unmaximize();
      host.window.setBounds(placement.bounds);
    }
  }
  currentId = host.id;
  if (host.theme && host.theme !== nativeTheme.themeSource) applyTheme(host.theme);
  host.window.show();
  for (const other of hosts.values()) if (other !== host && alive(other.window) && other.window.isVisible()) other.window.hide();
  if (alive(launcher)) launcher.hide();
  if (replaced && replaced !== host) dropHost(replaced);
  refreshUpdateMenu();
  if (host.id !== LOCAL_ID) setStatus(host.id, 'online');
  announce();
  void remotes.saveLast(host.id).catch(error => console.error('Cannot record the last host:', error));
}

/** A window's page failed after it had loaded: the local host resets to the launcher, a remote one closes. */
function hostFailed(host: HostWindow, message: string) {
  if (hosts.get(host.id) !== host || quitting) return;
  if (host.id === LOCAL_ID) {
    showSettings(message);
    return;
  }
  const shown = currentId === host.id;
  dropHost(host);
  if (shown) showLauncher(message);
}

function createHostWindow(id: WorkstationId, origin: string): HostWindow {
  const profile = workstationSession(origin, id === LOCAL_ID);
  const current = new BrowserWindow({
    width: 1280, height: 840, minWidth: 600, minHeight: 460, show: false,
    // macOS: an inset title bar whose traffic lights share the page's toolbar row (the preload's windowChrome).
    ...windowOptions(process.platform, nativeTheme.shouldUseDarkColors),
    // Every host page gets the Client App bridge; only the local entry gets the local update bridge.
    webPreferences: { ...isolatedPreferences, session: profile, preload: join(__dirname, '../preload/local-workstation.js') },
  });
  const host: HostWindow = { id, origin, window: current };
  const previous = opening.get(id);
  if (previous) dropHost(previous);
  opening.set(id, host);
  const contents = current.webContents;
  const fail = (message: string) => {
    if (host.loading) host.loading(message);
    else hostFailed(host, message);
  };

  contents.setWindowOpenHandler(({ url }) => {
    // The version popover links to the public release notes and 设置 → GitHub to GitHub's device-code page; nothing else
    // leaves the app.
    if (url === releasesUrl || url === githubDeviceUrl) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !allowsAppNavigation(origin, event.url)) event.preventDefault();
  });
  contents.on('will-redirect', event => {
    if (event.isMainFrame && allowsAppNavigation(origin, event.url)) return;
    event.preventDefault();
    if (event.isMainFrame && host.loading) fail('主机将页面重定向到了不允许的地址。');
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('context-menu', (_event, params) => {
    if (params.editFlags.canCopy && params.selectionText) {
      Menu.buildFromTemplate([{ role: 'copy', label: '复制' }]).popup({ window: current });
    }
  });
  contents.on('will-prevent-unload', event => event.preventDefault());
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame && !allowsAppNavigation(origin, url)) fail('主机导航到了不允许的地址。');
  });
  contents.on('did-navigate', (_event, url, status) => {
    if (!allowsAppNavigation(origin, url)) fail('主机导航到了不允许的地址。');
    else if (status >= 400) fail(`主机界面加载失败（HTTP ${status}）。`);
  });
  contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) fail(`主机界面加载失败（${description}）。`);
  });
  contents.on('render-process-gone', () => fail('主机页面已退出，请重新打开。'));
  current.on('page-title-updated', event => event.preventDefault());
  if (windowChrome(process.platform)) {
    // The page drops its traffic-light inset while macOS hides the buttons in full screen.
    const notify = (fullScreen: boolean) => { if (!contents.isDestroyed()) contents.send(WINDOW_FULL_SCREEN_CHANGED, fullScreen); };
    current.on('enter-full-screen', () => notify(true));
    current.on('leave-full-screen', () => notify(false));
  }
  current.on('closed', () => {
    if (host.dropping || (hosts.get(id) !== host && opening.get(id) !== host)) return;
    const shown = currentId === id && hosts.get(id) === host;
    untrack(host);
    host.loading?.(failText.loadFailed);
    // The user closed the shown host: every host window closes and the local host stops, as before.
    if (shown) showSettings();
    else refreshUpdateMenu();
  });
  return host;
}

/** Loads the host's page (already signed in), within loadTimeout. */
function loadHost(host: HostWindow): Promise<WorkstationResult> {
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
    host.window.loadURL(`${host.origin}/app/`).then(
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

/** Signs in with the saved key, loads the page in a new hidden window and shows it; a failure leaves the shown window. */
async function openRemote(row: RemoteRecord): Promise<WorkstationResult> {
  if (localBlocks()) return busyFailure();
  const cached = hosts.get(row.id);
  if (cached && cached.origin === row.origin && alive(cached.window)) {
    present(cached);
    return { ok: true };
  }
  const key = await remotes.readKey(row.id).catch(() => undefined);
  if (key === undefined) return authFailure('key-rejected', row.name);
  const signedIn = await signInRemote(row.origin, row.name, key, true);
  noteResult(row.id, signedIn);
  if (!signedIn.ok) return signedIn;
  if (quitting || remotes.get(row.id)?.origin !== row.origin) return notFound();
  const host = createHostWindow(row.id, row.origin);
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

function localStep(step: LocalStartStep) {
  if (onLauncherPage()) launcher!.webContents.send(STATUS, LOCAL_STARTING, true, step);
}

/** Opens a new window on the running local host; it signs in, loads and shows itself. Returns the window at once. */
function openLocalWindow(): HostWindow {
  const host = createHostWindow(LOCAL_ID, LOCAL_ORIGIN);
  const profile = host.window.webContents.session;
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

async function startLocal(): Promise<ConnectResult> {
  if (clientUpdater.installing) return { error: 'Polyforge 正在重启以安装更新。' };
  try {
    if (!await local.start(localStep)) return { error: '' };
    localStep('interface');
    try {
      openLocalWindow();
    } catch {
      showSettings('无法打开本机界面。');
      return { error: '' };
    }
    announce();
    return { origin: LOCAL_ORIGIN };
  } catch (error) {
    return { error: error instanceof Error ? error.message : '无法启动本机。' };
  }
}

/**
 * open('local'): the running local host's window at once; otherwise a start. From a page the remote windows stay
 * hidden and the launcher shows the start's progress (showLocalStart); from the launcher the start runs in place.
 */
async function openLocal(from: 'page' | 'launcher'): Promise<WorkstationResult> {
  if (!bundledLocal) return notFound();
  if (switching || quitting) return busyFailure(failText.switching);
  const cached = hosts.get(LOCAL_ID);
  if (cached && alive(cached.window) && local.running && !local.updating) {
    present(cached);
    return { ok: true };
  }
  if (local.busy) return busyFailure();
  if (from === 'page') {
    showLocalStart();
    return { ok: true };
  }
  const result = await startLocal();
  // An empty error has been shown already (the launcher's status) or needs none (the start was cancelled).
  return 'error' in result && result.error ? { ok: false, code: 'load-failed', message: result.error } : { ok: true };
}

// ---- The launcher ----

function loadLauncherPage(current: BrowserWindow, url: string) {
  if (launcherPage?.url === url) return launcherPage;
  return launcherPage = { url, ready: current.loadURL(url) };
}

/** The launcher with `message`, after closing every host window and stopping the local host. */
function showSettings(message = '', url = launcherPage?.url ?? startupLauncherUrl) {
  if (quitting) return;
  closeHosts();
  const current = launcher ?? openLauncher(false, url);
  const page = loadLauncherPage(current, url);
  const notify = (text: string, busy = false) => {
    if (!quitting && launcher === current && launcherPage === page && current.webContents.getURL() === page.url) {
      current.webContents.send(STATUS, text, busy);
    }
  };
  const cleanup = local.close();
  const result = cleanup ? cleanup.then(() => message, (error: Error) => error.message) : message;
  void page.ready.then(async () => {
    if (quitting || launcher !== current || launcherPage !== page) return;
    if (cleanup) notify('正在等待本机清理…', true);
    current.show();
    notify(await result);
    announce();
  }).catch(error => console.error('Cannot load the launcher:', error));
}

/** The launcher's host list (menu 「连接设置」, a remote page that failed): host windows hide, the local host keeps running. */
function showLauncher(message = '') {
  if (quitting) return;
  hideHosts();
  const current = launcher ?? openLauncher(false, launcherUrl);
  const page = loadLauncherPage(current, launcherUrl);
  void page.ready.then(() => {
    if (quitting || launcher !== current || launcherPage !== page) return;
    current.show();
    announce();
    if (message) current.webContents.send(STATUS, message, false);
  }).catch(error => console.error('Cannot load the launcher:', error));
}

/** Starts the local host from a remote page: the remote windows stay hidden while the launcher shows the progress. */
function showLocalStart() {
  hideHosts();
  const current = launcher ?? openLauncher(false, localLauncherUrl);
  const page = loadLauncherPage(current, localLauncherUrl);
  void page.ready.then(() => {
    if (quitting || launcher !== current || launcherPage !== page) return;
    current.show();
    void runLocalStart(current, page);
  }).catch(error => console.error('Cannot load the launcher:', error));
}

/** The launcher's local start: wait for an earlier local host to stop, then start it and open its window. */
async function runLocalStart(current: BrowserWindow, page: NonNullable<typeof launcherPage>) {
  const active = () => !quitting && launcher === current && launcherPage === page;
  const contents = current.webContents;
  const cleanup = local.close();
  if (cleanup) {
    contents.send(STATUS, '正在等待本机清理…', true);
    try { await cleanup; }
    catch (error) {
      if (active()) contents.send(STATUS, (error as Error).message, false);
      return;
    }
  }
  if (!active()) return;
  contents.send(STATUS, LOCAL_STARTING, true);
  const result = await startLocal();
  if ('error' in result && result.error && active() && !alive(ownedWindow) && !local.busy) {
    contents.send(STATUS, result.error, false);
  }
}

function openLauncher(autoStart: boolean, url = startupLauncherUrl, show = true) {
  const current = new BrowserWindow({
    width: 580, height: 490, minWidth: 360, minHeight: 420, show: false,
    // macOS: the inset title bar; the launcher page's top strip moves the window and keeps clear of the traffic lights.
    ...windowOptions(process.platform, nativeTheme.shouldUseDarkColors),
    webPreferences: { ...isolatedPreferences, preload: join(__dirname, '../preload/index.js') },
  });
  launcher = current;
  const contents = current.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  current.on('page-title-updated', event => event.preventDefault());
  current.on('closed', () => {
    launcher = undefined;
    launcherPage = undefined;
    closeHosts();
    void local.close()?.catch(error => console.error(error.message));
  });
  const page = loadLauncherPage(current, url);
  void page.ready.then(async () => {
    if (quitting || launcher !== current || launcherPage !== page) return;
    if (show) current.show();
    if (autoStart && bundledLocal) await runLocalStart(current, page);
  }).catch(error => console.error('Cannot load the launcher:', error));
  return current;
}

/**
 * The first window of a start. Only this Mac's host: start it. Several hosts: open the one shown last; the launcher
 * appears only when that takes a while or fails. No host, or none recorded among several: the launcher's list.
 */
async function startUp() {
  const { invalid } = await remotesLoaded;
  const last = await remotes.readLast();
  if (quitting || launcher || allHosts().length) return;
  const ids = [...(bundledLocal ? [LOCAL_ID] : []), ...remotes.list().map(row => row.id)];
  const target = last && ids.includes(last) ? last : ids.length === 1 ? ids[0] : undefined;
  if (target === LOCAL_ID) {
    openLauncher(true, localLauncherUrl);
    return;
  }
  const current = openLauncher(false, launcherUrl, !target);
  const page = launcherPage!;
  // A function, not a check inline: TypeScript would keep `launcher` narrowed to the undefined it was above.
  const active = () => !quitting && launcher === current && launcherPage === page;
  const tell = (message: string, busy = false) => { if (active()) current.webContents.send(STATUS, message, busy); };
  await page.ready.catch(() => {});
  if (invalid) tell(WORKSTATION_COPY.launcher.invalidList(basename(invalid)));
  if (!target) return;
  const row = remotes.get(target)!;
  let done = false;
  const reveal = setTimeout(() => {
    if (done || !active() || currentId !== undefined) return;
    current.show();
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
  current.show();
  announce();
  tell(result.message);
}

// ---- IPC: the launcher ----

function fromLauncher(event: IpcMainInvokeEvent) {
  const contents = launcher?.webContents;
  const frame = event.senderFrame;
  return !!contents && !contents.isDestroyed() && event.sender === contents && frame === contents.mainFrame && frame.url === launcherPage?.url;
}

const refused = '此页面无权管理主机。';
ipcMain.handle(LOCAL_AVAILABILITY, event => fromLauncher(event) ? local.unavailable() : '此页面无权启动本机。');
ipcMain.handle(START_LOCAL, event => quitting || !fromLauncher(event)
  ? { error: '此页面无权启动本机。' } : startLocal());
ipcMain.handle(CANCEL, event => { if (fromLauncher(event)) showSettings(); });
ipcMain.handle(WORKSTATIONS, async event => {
  if (quitting || !fromLauncher(event)) throw new Error(refused);
  await remotesLoaded;
  probeStale();
  return launcherRows();
});
ipcMain.handle(OPEN_WORKSTATION, async (event, id: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(refused);
  await remotesLoaded;
  return typeof id === 'string' ? openHost(id, 'launcher') : notFound();
});
ipcMain.handle(ADD_WORKSTATION, (event, input: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(refused);
  const { name, origin, key } = (input ?? {}) as Record<string, unknown>;
  return addHost({ name, origin, key });
});

// ---- IPC: host pages ----

/** The host window whose main frame sent `event`, showing its own origin's app; undefined for anything else. */
function senderHost(event: IpcMainEvent | IpcMainInvokeEvent): HostWindow | undefined {
  if (quitting) return undefined;
  const frame = event.senderFrame;
  for (const host of allHosts()) {
    if (!alive(host.window)) continue;
    const contents = host.window.webContents;
    if (!contents.isDestroyed() && event.sender === contents && !!frame && frame === contents.mainFrame &&
        allowsAppNavigation(host.origin, frame.url)) return host;
  }
  return undefined;
}

/** A page request: any host window may read; only the shown one may switch, add, change or remove. */
function handlePage(channel: string, shownOnly: boolean, handler: (host: HostWindow, ...args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    const host = senderHost(event);
    if (!host || (shownOnly && currentHost() !== host)) throw new Error(refused);
    await remotesLoaded;
    return handler(host, ...args);
  });
}

const text = (value: unknown) => typeof value === 'string' ? value : undefined;

/** Checks, signs in, saves and opens a new remote host; nothing stays saved when any step fails. */
function addHost(input: { name: unknown; origin: unknown; key: unknown; install?: unknown }) {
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
    // Always checks the key: a test before may have signed in with another one.
    const signedIn = await signInRemote(origin, name, draft.key, false);
    if (!signedIn.ok) return signedIn;
    const added = await remotes.add({ name, origin, key: draft.key, ...(draft.install && { install: draft.install }) });
    if (!added.ok) return issueFailure(added);
    const opened = await openRemote(added.record);
    if (!opened.ok) {
      await remotes.remove(added.record.id).catch(error => console.error('Cannot undo an added host:', error));
      statuses.delete(added.record.id);
      announce();
      return opened;
    }
    return { ok: true, id: added.record.id };
  });
}

/** Closes a removed or moved host's window and clears its partition and status; the host itself is untouched. */
function forget(row: RemoteRecord) {
  const cached = hosts.get(row.id);
  if (cached && cached.origin === row.origin) dropHost(cached);
  statuses.delete(row.id);
  const profile = workstationSession(row.origin, false);
  void Promise.all([profile.clearStorageData(), profile.clearCache()])
    .catch(error => console.error('Cannot clear a removed host\'s data:', error));
}

function updateHost(id: unknown, change: unknown, options: unknown): Promise<WorkstationResult> {
  return withSwitch(async () => {
    const row = typeof id === 'string' ? remotes.get(id) : undefined;
    if (!row) return notFound();
    const { name, origin: address, key } = (change ?? {}) as Record<string, unknown>;
    const wanted: WorkstationChange = {
      ...(name !== undefined && { name: text(name) ?? '' }),
      ...(text(key) && { key: key as string }),
    };
    let origin = row.origin;
    if (address !== undefined) {
      try { origin = workstationOrigin(address); }
      catch (error) { return { ok: false, code: 'invalid', field: 'origin', message: (error as Error).message }; }
    }
    const moved = origin !== row.origin;
    if (wanted.key) {
      const issue = keyIssue(wanted.key);
      if (issue) return issueFailure(issue);
    }
    if (moved || wanted.key) {
      // A new address or key counts only once the host accepts it.
      const key = wanted.key ?? await remotes.readKey(row.id).catch(() => undefined);
      if (!key) return authFailure('key-rejected', row.name);
      const checked = await signInRemote(origin, wanted.name?.trim() || row.name, key, false);
      if (!checked.ok) return checked;
    }
    const updated = await remotes.update(row.id, { ...wanted, ...(moved && { origin }) });
    if (!updated.ok) return issueFailure(updated);
    if (moved) {
      const old = hosts.get(row.id);
      // The shown host moved: open it at its new address first, then the old window goes.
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

async function signInAgain(host: HostWindow): Promise<WorkstationResult> {
  const contents = host.window.webContents;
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
  // After the answer has reached the page: it learns the result, then reloads with the new login.
  setTimeout(() => { if (allHosts().includes(host) && !contents.isDestroyed()) contents.reloadIgnoringCache(); }, 100);
  return { ok: true };
}

/**
 * The installer bundle on this Mac's own host image's channel, for that image's Bundle version: both read once from
 * the selected image archive, so a package without update-config.json offers it too.
 */
function installerSourceOnce(): Promise<InstallerSource | null> {
  installer ??= (async () => {
    if (!bundledLocal) return null;
    const { paths } = new KiriDeployments(join(process.resourcesPath, 'kiri'), userData).select();
    return imageInstallerSource(paths.archive);
  })().catch(error => {
    console.error('Cannot read the installer source:', error);
    installer = undefined;
    return null;
  });
  return installer;
}

// The SSH install (remote-install.ts) adds and re-keys hosts through addHost and updateHost.
const remoteInstall = registerRemoteInstall({ ipc: ipcMain, app, userData, ready: remotesLoaded, quitting: () => quitting, sender: event => { const host = senderHost(event); return host && { shown: currentHost() === host }; }, installerSource: installerSourceOnce, saved: () => remotes.list(), addHost, updateHost });
handlePage(CLIENT_WORKSTATIONS.list, false, host => {
  probeStale();
  return workstationRows(host.id);
});
handlePage(CLIENT_WORKSTATIONS.refresh, false, async host => {
  await Promise.all(remotes.list().map(probeHost));
  return workstationRows(host.id);
});
handlePage(CLIENT_WORKSTATIONS.generateKey, false, () => randomBytes(32).toString('base64url'));
handlePage(CLIENT_WORKSTATIONS.test, false, async (_host, input): Promise<WorkstationResult> => {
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
  const result = await signInRemote(origin, saved?.name ?? new URL(origin).host, key, false);
  noteResult(remotes.list().find(row => row.origin === origin)?.id, result);
  return result;
});
handlePage(CLIENT_WORKSTATIONS.add, true, (_host, draft) => {
  const { name, origin, key, install } = (draft ?? {}) as Record<string, unknown>;
  return addHost({ name, origin, key, install });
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
// Any host window may sign its own host in again (a hidden page can meet the expiry too); its page reloads after.
handlePage(CLIENT_WORKSTATIONS.signInAgain, false, host => signInAgain(host));
handlePage(CLIENT_WORKSTATIONS.installerSource, false, () => installerSourceOnce());

ipcMain.on(WINDOW_THEME_SOURCE, (event, theme: unknown) => {
  const host = senderHost(event);
  if (!host || !isThemeSource(theme)) return;
  // Each window keeps its page's choice; only the shown one changes the app's theme. A hidden page that loads reports
  // its theme too, and must not recolour the window on screen.
  host.theme = theme;
  if (currentHost() === host) applyTheme(theme);
});
// Read-only and synchronous (the launcher preload reads it once per page); applyWindowBackground sends each change.
ipcMain.on(THEME, event => { event.returnValue = nativeTheme.shouldUseDarkColors; });
// Read-only and synchronous (the Mac preload reads it once per page): each window learns only its own state.
ipcMain.on(WINDOW_FULL_SCREEN, event => {
  event.returnValue = BrowserWindow.fromWebContents(event.sender)?.isFullScreen() === true;
});
ipcMain.handle(UPDATE_LOCAL_WORKSTATION, event => {
  const current = ownedWindow;
  if (quitting || !local.running || currentId !== LOCAL_ID || !alive(current)) throw new Error('此页面无权更新本机。');
  const contents = current.webContents;
  const frame = event.senderFrame;
  if (event.sender !== contents || !frame || frame !== contents.mainFrame || !isLocalWorkstationEntry(frame.url)) {
    throw new Error('此页面无权更新本机。');
  }
  return updateLocalWorkstation();
});
registerLocalIpc(local, () => (quitting || currentId !== LOCAL_ID ? undefined : ownedWindow));
// Synchronous, from the local window's preload on each page load: the update outcome waiting for that page, once.
ipcMain.on(LOCAL_UPDATE_PENDING, event => {
  const pending = pendingUpdate;
  const contents = pending && alive(pending.window) ? pending.window.webContents : undefined;
  const frame = event.senderFrame;
  // The window an image update reopens is still loading (opening) when its page asks.
  const forLocal = !!pending && (pending.window === ownedWindow || pending.window === opening.get(LOCAL_ID)?.window);
  const taken = !quitting && !!contents && forLocal && event.sender === contents && !!frame &&
    frame === contents.mainFrame && isLocalWorkstationEntry(frame.url);
  if (taken) pendingUpdate = undefined;
  event.returnValue = taken ? pending!.result : null;
});

async function updateLocalWorkstation() {
  const current = ownedWindow;
  if (!alive(current) || currentId !== LOCAL_ID || quitting || !local.running || local.updating || clientUpdater.busy) return;
  const contents = current.webContents;
  const tell = (channel: string, value: LocalUpdatePhase | LocalUpdateResult) => {
    if (!quitting && ownedWindow === current && !contents.isDestroyed()) contents.send(channel, value);
  };
  const result = await local.update((version, signal, kind) => confirmLocalUpdate({
    version, kind, signal,
    // The local window's partition holds its login (signInLocal).
    request: netRequest(net, contents.session, LOCAL_ORIGIN, TERMINALS_PATH),
    ask: async ({ message, detail, confirm }) => {
      const answer = await dialog.showMessageBox(current, {
        type: 'question', message, detail, buttons: ['取消', confirm], defaultId: 0, cancelId: 0, signal,
      });
      return answer.response === 1 && current === ownedWindow && !quitting;
    },
    warn: message => console.error(message),
  }), phase => {
    refreshUpdateMenu();
    tell(LOCAL_UPDATE_PHASE, phase);
  });
  refreshUpdateMenu();
  if (quitting || current !== ownedWindow) return;
  const finish = finishUpdate(result);
  if (finish.action === 'recover') {
    showSettings(finish.message);
  } else if (finish.action === 'notify') {
    tell(LOCAL_UPDATE_RESULT, finish.result);
  } else if (finish.action === 'reopen') {
    let next: HostWindow;
    try { next = openLocalWindow(); }
    catch { showSettings(finish.result.message); return; }
    pendingUpdate = { window: next.window, result: finish.result };
  } else {
    tell(LOCAL_UPDATE_PHASE, { step: 'reloading', text: '正在刷新主机界面…' });
    // The page keeps its window, partition and URL. Sign in again first: the restarted service may not keep the old
    // login, and its login answers only once the service is ready.
    const stale = () => quitting || ownedWindow !== current || !local.running;
    try {
      if (!await retryUntil(() => signInLocal(local, contents.session, () => !stale()), stale) || stale()) return;
    } catch {
      showSettings('本机服务重启后无法登录。请重试。');
      return;
    }
    pendingUpdate = { window: current, result: finish.result };
    contents.reloadIgnoringCache();
  }
}

void app.whenReady().then(() => {
  if (supportsLocal && !app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', () => {
    const shown = currentHost()?.window;
    (alive(shown) && shown.isVisible() ? shown : launcher)?.focus();
  });
  powerMonitor.on('shutdown', (event?: { preventDefault(): void }) => {
    if (!local.busy) return;
    event?.preventDefault();
    app.quit();
  });
  powerMonitor.on('suspend', () => { local.cancelUpdate(); refreshUpdateMenu(); });
  // Before any window exists, so the first frames of this start already have the last chosen theme's background.
  nativeTheme.themeSource = themeCache.initial;
  nativeTheme.on('updated', applyWindowBackground);
  app.on('session-created', profile => {
    profile.on('will-download', event => event.preventDefault());
  });
  if (process.platform === 'darwin') app.setAboutPanelOptions({ applicationName: APP_NAME });
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenu(process.platform, {
    checkClientUpdate: () => { if (!quitting && !local.updating) clientUpdater.check(); },
    // Back to the host list: the host windows hide and the local host keeps running.
    connectionSettings: () => showLauncher(),
    reloadWorkstation: () => {
      const shown = currentHost()?.window;
      if (alive(shown) && shown.isVisible()) shown.webContents.reloadIgnoringCache();
    },
    updateLocalWorkstation: () => { void updateLocalWorkstation().catch(() => {}); },
    cancelLocalUpdate: () => {
      local.cancelUpdate();
      refreshUpdateMenu();
    },
  })));
  void startUp();
  app.on('activate', () => { if (!launcher && !allHosts().length) void startUp(); });
});
app.on('before-quit', event => {
  if (quitting) {
    if (local.close()) event.preventDefault();
    return;
  }
  quitting = true;
  const cleanup = local.close();
  if (!cleanup) return;
  event.preventDefault();
  closeHosts();
  if (alive(launcher) && launcher.webContents.getURL() === launcherPage?.url) {
    launcher.webContents.send(STATUS, '正在等待本机清理后退出…', true);
  }
  void cleanup.catch(error => console.error(error.message)).finally(() => app.quit());
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
