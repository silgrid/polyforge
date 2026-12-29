import {
  app, BaseWindow, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, powerSaveBlocker, session, shell, Tray,
  WebContentsView,
} from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ABORT_WORKSTATION, ADD_WORKSTATION, EDIT_WORKSTATION, FORCE_QUIT, IMPORT_OFFER, LOCAL_HOST, LOCAL_OP, MANAGE_WORKSTATION, OPEN_WORKSTATION,
  QUIT_LAUNCHER_SEARCH, QUIT_STATUS, REMOVE_WORKSTATION, STATUS, TEST_WORKSTATION, THEME, WORKSTATIONS, WORKSTATIONS_CHANGED, WORKSTATIONS_REFRESH,
} from '../launcher/bridge.ts';
import type { LauncherWorkstation, LocalOpView, QuitView } from '../launcher/bridge.ts';
import { CLIENT_APP_UPDATE, CLIENT_SETTINGS, CLIENT_UPDATE_CHANNEL, CLIENT_WORKSTATIONS } from '../shared/client-app-bridge.ts';
import { channelsFrom, DEFAULT_UPDATE_CHANNEL, isDevVersion, isUpdateChannel } from '@polyforge/contract';
import type {
  ClientWorkstation, SshTarget, WorkstationChange, WorkstationDraft, WorkstationFailure, WorkstationId, WorkstationResult,
} from '../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { pageName, TERM } from '@polyforge/ui/kit/state';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { channelOf, isHostOpOwnerAlive, parseHostCert, parseHostOpState, webFetch } from '@polyforge/host';
import { draftIssue, issueFailure, keyIssue } from '../shared/workstation-install.ts';
import { appDisplayName, applicationMenu, nameApp } from './app-menu.ts';
import { quitFlow } from './app-quit.ts';
import type { HostMode } from './app-quit.ts';
import { readLoginItem } from './host-mode.ts';
import { menuBarIcon } from './menu-bar.ts';
import { discardApp, prepareApp, replaceApp } from './app-replace.ts';
import { createAppUpdate, updateFailed, watchAppUpdate } from './app-update.ts';
import { appRelease, channelChoices, readChannelChoice, saveChannelChoice, selectedChannel } from './channel.ts';
import { allowsHostDownload, createHostDownloads } from './host-downloads.ts';
import { cleanupInterruptedOp, darwinHostPaths, stationLogExcerpt } from './darwin-host.ts';
import { darwinLocalHost } from './darwin-host-app.ts';
import { readNativeHostCatalogue } from './native-host-catalogue.ts';
import { signInLocalHost } from './local-auth.ts';
import { createAttempts } from './attempts.ts';
import { createStage } from './host-stage.ts';
import { createHostStatus } from './host-status.ts';
import { HostPartitions } from './host-proxy.ts';
import type { ProxyMode } from './host-proxy.ts';
import { certSha256 } from './host-trust.ts';
import { probeServerCertificate } from './certificate-probe.ts';
import { certExpiryMonth } from '../shared/cert-expiry.ts';
import type { Stage } from './host-stage.ts';
import { aihubSource } from './aihub-source.ts';
import { REFUSED, registerRemoteInstall } from './remote-install.ts';
import { DEV_CLIENT_NAME, importFromPolyforge, importOffer, skipImport } from './import-polyforge.ts';
import { registerLinuxSandbox } from './linux-sandbox.ts';
import { authFailure, netCall, netRequest, signIn } from './remote-auth.ts';
import { classifyVersionAnswer, connectionReportAfterProbe, hostVersionIssue } from './offline-reason.ts';
import { nativeConfirm } from './native-confirm.ts';
import { NATIVE_MIN_HOST, NativeClientError } from './native-remote.ts';
import { isRemoteId, LOCAL_ID, RemoteWorkstations } from './remote-workstations.ts';
import type { RemoteRecord } from './remote-workstations.ts';
import { themeSourceCache } from './theme-source-cache.ts';
import {
  isThemeSource, isWindowCanvas, WINDOW_FULL_SCREEN, WINDOW_FULL_SCREEN_CHANGED, WINDOW_GLASS_RAIL, WINDOW_THEME_SOURCE, windowBackground,
  windowChrome, windowOptions,
} from '../shared/window-chrome.ts';
import type { ThemeSource } from '../shared/window-chrome.ts';
import { createPreviewWindows, oncePerSecond } from './preview-windows.ts';
import { allowsAppNavigation, allowsPermission, isExternalWebPage, isPageBlob, isPreviewPage, isTailscaleLoginPage, isWebTabFrame, previewExit, workstationOrigin } from './workstation-url.ts';

if (process.platform === 'darwin') {
  // An ad-hoc signed build has a new code identity each time and would ask for the keychain item again. Set before ready.
  app.commandLine.appendSwitch('use-mock-keychain');
  nameApp(app);
}

const appName = appDisplayName(app.getName());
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
const imageWindow = { width: 1024, height: 768, title: '原图', autoHideMenuBar: true, webPreferences: { ...isolatedPreferences, javascript: false } };

function lockImageWindow(window: Electron.BrowserWindow, url: string) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => { if (event.url !== url) event.preventDefault(); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
}

const previewWindows = createPreviewWindows();
const previewOrigins = new WeakMap<WebContents, string>();
const openInBrowser = oncePerSecond(url => void shell.openExternal(url));

function openPreview(origin: string, profile: Electron.Session, url: string, showHost: () => void) {
  const window = new BrowserWindow({ width: 1200, height: 800, title: '网页', autoHideMenuBar: true,
    webPreferences: { ...isolatedPreferences, session: profile } });
  const contents = window.webContents;
  previewOrigins.set(contents, origin);
  const leave = (next: string, how: 'navigate' | 'window') => {
    const where = previewExit(origin, next, how);
    if (where === 'host') showHost();
    if (where === 'browser') openInBrowser(next);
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
  // Electron reports no title that stays the same.
  let shown = '';
  contents.on('did-navigate-in-page', (_event, address, isMainFrame) => { if (isMainFrame) shown = address; });
  contents.on('did-navigate', (_event, address) => {
    if (address !== shown) window.setTitle(pageName(URL.parse(address)?.pathname ?? '') ?? '网页');
    shown = address;
  });
  void window.loadURL(url);
  return window;
}
const supportsLocal = app.isPackaged && process.platform === 'darwin' && process.arch === 'arm64';
const darwinPaths = darwinHostPaths(app.getPath('home'));
const quitLauncherUrl = `${launcherUrl}${QUIT_LAUNCHER_SEARCH}`;
const userData = app.getPath('userData');
const packageRelease = appRelease(process.resourcesPath);
const release = process.platform === 'darwin' ? packageRelease : undefined;
const clientVersion = (packageRelease ?? app.getVersion()).replace(/^v/, '');
const webRequest: typeof fetch = (url, init) => net.fetch(String(url), init);
const channelFetch = webFetch(webRequest);
const devClient = packageRelease !== undefined && isDevVersion(packageRelease);
if (process.platform === 'win32') app.setAppUserModelId(devClient ? 'dev.polyforge.client.dev' : 'dev.polyforge.client');
let updateChannel = readChannelChoice(userData);
const currentChannelName = () => selectedChannel(devClient, updateChannel);
const currentChannel = () => channelOf(currentChannelName());
const currentChannels = () => channelsFrom(currentChannelName()).map(channelOf);
const remotes = new RemoteWorkstations(userData);
const remotesLoaded = remotes.load().catch(error => {
  console.error('Cannot read the remote hosts:', error);
  return {} as { invalid?: string };
});
function hostProxy(origin: string): ProxyMode {
  return remotes.list().find(item => item.origin === origin)?.proxy ?? 'system';
}
const partitions = new HostPartitions(hostProxy);

const themeCache = themeSourceCache(userData);
const hostDownloads = createHostDownloads({
  downloads: () => app.getPath('downloads'),
  progress: fraction => { if (stage) stage.window.setProgressBar(fraction); },
  finished: path => app.dock?.downloadFinished(path),
  failed: message => void (stage ? dialog.showMessageBox(stage.window, { type: 'warning', message, buttons: ['好'] })
    : dialog.showMessageBox({ type: 'warning', message, buttons: ['好'] })),
});
const loadTimeout = 30_000;
const quietOpen = 1_000;

type HostView = {
  id: WorkstationId;
  origin: string;
  view: WebContentsView;
  contents: WebContents;
  theme?: ThemeSource;
  canvas?: string;
  loading?: (message: string) => void;
  dropping?: boolean;
  settings?: boolean;
  partition: string;
};
const hosts = new Map<WorkstationId, HostView>();
const opening = new Map<WorkstationId, HostView>();
let currentId: WorkstationId | undefined;
let stage: Stage | undefined;
let launcher: WebContentsView | undefined;
const { statuses, setStatus, noteResult, probeHost, probeStale } = createHostStatus({
  remotes, announce, request: async row => netRequest(net, await remoteSession(row.origin, row.cert), row.origin),
});
let switching = false;
let launcherPage: { url: string; ready: Promise<void> } | undefined;
let quitting = false;

let darwinLocal: ReturnType<typeof darwinLocalHost> | undefined;

let keptInMenuBar = false;

function menuBarImage() {
  const { width, height, bitmap } = menuBarIcon(2);
  const image = nativeImage.createFromBitmap(bitmap, { width, height, scaleFactor: 2 });
  image.setTemplateImage(true);
  return image;
}

function switchFailure(message = ''): WorkstationFailure {
  return { ok: false, code: 'load-failed', message: message || failText.switchFailed };
}

const alive = <W extends { isDestroyed(): boolean }>(window: W | undefined): window is W => !!window && !window.isDestroyed();
const currentHost = () => currentId === undefined ? undefined : hosts.get(currentId);

const allHosts = () => [...hosts.values(), ...opening.values()];

function untrack(host: HostView) {
  if (opening.get(host.id) === host) opening.delete(host.id);
  if (hosts.get(host.id) === host) {
    hosts.delete(host.id);
    if (currentId === host.id) currentId = undefined;
  }
}

function appUpdateDialog(options: Electron.MessageBoxOptions) {
  const parent = stage?.window;
  return alive(parent) && parent.isVisible() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

const appBundle = dirname(dirname(dirname(app.getPath('exe'))));
let replacing = false;
const appUpdate = createAppUpdate(release, {
  fetch: channelFetch,
  async ask({ version, current }) {
    if (quitting) return false;
    const { response } = await appUpdateDialog({
      type: 'question', message: `Polyforge ${version} 可以安装了`,
      detail: `当前是 ${current}。点「更新」后在后台下载，准备好就退出 Polyforge，换成新版本并自动打开；本机主机会跟着重启。`,
      buttons: ['稍后', '更新'], defaultId: 1, cancelId: 0,
    });
    return response === 1 && !quitting;
  },
  notice(message) {
    if (!quitting) void appUpdateDialog({ type: 'info', message }).catch(() => {});
  },
  show(view) {
    darwinLocal?.showAppUpdate(view);
    if (stage) stage.window.setProgressBar(!view ? -1 : view !== 'preparing' && view.total ? view.received / view.total : 2);
  },
  prepare: (download, signal, show) => prepareApp(appBundle, download, { request: webRequest, signal, show }),
  pause: async () => await darwinLocal?.pauseForUpdate() ?? true,
  discard: () => discardApp(appBundle),
  quit() {
    replacing = true;
    app.quit();
  },
  async hostOffer() { return (await darwinLocal?.updateOffer())?.version; },
  changed() { refreshUpdateMenu(); },
}, currentChannels);
let appNews: ReturnType<typeof watchAppUpdate> | undefined;
async function checkApp() {
  const result = await appUpdate.check();
  if (result.status === 'latest') appNews?.set(null);
  else if (result.status === 'offered') appNews?.set(result.version);
  return result;
}

function certView(cert: string | undefined): { fingerprint256: string; validTo?: string } | undefined {
  if (cert === undefined) return undefined;
  const parsed = parseHostCert(cert);
  if (!parsed) return undefined;
  const validTo = certExpiryMonth(parsed.pem);
  return { fingerprint256: parsed.fingerprint256, ...(validTo !== undefined && { validTo }) };
}

function workstationRows(viewer?: WorkstationId): ClientWorkstation[] {
  const rows: ClientWorkstation[] = supportsLocal ? [{
    id: LOCAL_ID, local: true, name: TERM.local, origin: LOCAL_ORIGIN, current: viewer === LOCAL_ID,
    status: darwinLocal?.running ? 'online' : 'offline',
    localPhase: darwinLocal?.unfinished ? 'unfinished' : existsSync(darwinPaths.current) ? darwinLocal?.running ? 'running' : 'stopped' : 'absent',
  }] : [];
  for (const row of remotes.list()) {
    const saved = statuses.get(row.id);
    const cert = certView(row.cert);
    rows.push({
      id: row.id, local: false, name: row.name, origin: row.origin, current: viewer === row.id,
      status: saved?.status ?? 'unchecked',
      ...(saved?.reason && { offlineReason: saved.reason }),
      ...(cert && { certificate: cert }),
      proxy: row.proxy ?? 'system',
    });
  }
  return rows;
}

function launcherRows(): LauncherWorkstation[] {
  return workstationRows().map(({ current: _current, ...row }) => row);
}

function onLauncherPage() {
  return !quitting && !!launcher && !launcher.webContents.isDestroyed() && launcher.webContents.getURL() === launcherPage?.url;
}

function launcherForeground() {
  const window = stage?.window;
  return !!window && !window.isDestroyed() && window.isVisible() && window.isFocused() &&
    currentId === undefined && window.contentView.children.at(-1) === launcher;
}

const localKinds = new Set(['install', 'upgrade', 'rollback', 'uninstall']);
function localHostInterrupted(): LocalOpView | null {
  if (!existsSync(darwinPaths.hostOp)) return null;
  try {
    const state = parseHostOpState(readFileSync(darwinPaths.hostOp, 'utf8'));
    if (state.phase === 'stuck' || isHostOpOwnerAlive(state) || !localKinds.has(state.kind)) return null;
    const kind = state.kind as NonNullable<LocalOpView['interrupted']>['kind'];
    const info = { id: state.id, kind, step: state.step, startedAt: state.startedAt,
      ...(state.from !== undefined && { from: state.from }), ...(state.to !== undefined && { to: state.to }),
      resumable: true };
    return { kind, startedAt: state.startedAt, step: state.step, interrupted: info };
  } catch { return null; }
}

function announce() {
  for (const host of allHosts()) {
    if (!host.contents.isDestroyed()) host.contents.send(CLIENT_WORKSTATIONS.changed, workstationRows(host.id));
  }
  if (onLauncherPage()) {
    launcher!.webContents.send(WORKSTATIONS_CHANGED, launcherRows());
    const view = darwinLocal?.op() ?? localHostInterrupted();
    launcher!.webContents.send(LOCAL_OP, view ?? null);
    if (view?.done === 'committed' && view.kind === 'install' && launcherForeground()) void openHost(LOCAL_ID);
    if (view?.done === 'committed') darwinLocal?.clearOp();
  }
}

function partitionName(origin: string, owned: boolean, cert?: string) {
  if (owned) return 'workstation-owned';
  return `workstation-${createHash('sha256').update(origin).digest('hex')}${cert !== undefined ? `-${certSha256(cert)}` : ''}`;
}

function workstationSession(origin: string, owned: boolean, cert?: string) {
  // Cookies ignore the port, so two hosts on one machine would share a login: one partition per origin.
  const profile = session.fromPartition(partitionName(origin, owned, cert));
  profile.setPermissionRequestHandler((_contents, permission, reply, details) =>
    reply(allowsPermission(origin, permission, details.requestingUrl)));
  profile.setPermissionCheckHandler((_contents, permission, requesting, details) =>
    allowsPermission(origin, permission, requesting, details.embeddingOrigin));
  if (!owned) void partitions.prepare(profile, origin, cert);
  return profile;
}

async function remoteSession(origin: string, cert?: string) {
  const profile = workstationSession(origin, false, cert);
  await partitions.prepare(profile, origin, cert);
  return profile;
}

function applyProxy(origin: string, cert?: string): Promise<void> {
  return partitions.changed(workstationSession(origin, false, cert), origin, cert)
    .catch(error => console.error('Cannot apply a host\'s proxy mode:', error));
}

async function signInRemote(origin: string, name: string, key: string, reuse: boolean, signal?: AbortSignal, cert?: string) {
  const profile = await remoteSession(origin, cert);
  const result = await signIn({
    request: netRequest(net, profile, origin, undefined, signal), name, key, reuse,
    hasCookie: async () => (await profile.cookies.get({ url: origin, name: 'pi_web_session' })).length > 0,
  });
  if (!result.ok && result.code === 'tls') {
    const certificate = await probeServerCertificate(origin);
    if (certificate) return { ...result, certificate };
  }
  return result;
}

function refreshUpdateMenu() {
  const menu = Menu.getApplicationMenu();
  const client = menu?.getMenuItemById('update-mac-client');
  if (client) {
    client.enabled = !quitting && !appUpdate.busy;
    client.label = appUpdate.updating ? '正在更新…' : appUpdate.busy ? '正在检查更新…' : '检查更新…';
  }
}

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

function dropHost(host: HostView) {
  untrack(host);
  host.dropping = true;
  host.loading?.(failText.loadFailed);
  if (stage) stage.close(host.view);
  else if (!host.contents.isDestroyed()) host.contents.close();
  refreshUpdateMenu();
}

function closeHosts() {
  for (const host of allHosts()) dropHost(host);
  currentId = undefined;
  refreshUpdateMenu();
}

function mainStage(): Stage {
  if (stage) return stage;
  keptInMenuBar = false;
  void app.dock?.show();
  const window = new BaseWindow({
    width: 1280, height: 840, minWidth: 600, minHeight: 460, show: false,
    ...windowOptions(process.platform, nativeTheme.shouldUseDarkColors, appName),
  });
  windowCanvas = undefined;
  const current = createStage(window, windowBackground(nativeTheme.shouldUseDarkColors), process.platform);
  const view = new WebContentsView({ webPreferences: { ...isolatedPreferences, preload: join(__dirname, '../preload/index.js') } });
  const contents = view.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    if (isTailscaleLoginPage(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  stage = current;
  launcher = view;
  if (windowChrome(process.platform)) {
    const notify = (fullScreen: boolean) => {
      for (const host of allHosts()) if (!host.contents.isDestroyed()) host.contents.send(WINDOW_FULL_SCREEN_CHANGED, fullScreen);
    };
    window.on('enter-full-screen', () => notify(true));
    window.on('leave-full-screen', () => notify(false));
  }
  window.on('close', event => appQuit.closeWindow(event));
  window.on('closed', () => {
    closeHosts();
    current.close(view);
    if (stage === current) stage = launcher = launcherPage = undefined;
    if (keptInMenuBar) app.dock?.hide();
  });
  return current;
}

function showLauncherPage() {
  currentId = undefined;
  if (windowCanvas !== undefined) {
    windowCanvas = undefined;
    applyWindowBackground();
  }
  mainStage().show(launcher!);
  refreshUpdateMenu();
}

function present(host: HostView) {
  const replaced = hosts.get(host.id);
  if (opening.get(host.id) === host) {
    opening.delete(host.id);
    hosts.set(host.id, host);
  }
  currentId = host.id;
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

function hostFailed(host: HostView, message: string) {
  if (hosts.get(host.id) !== host || quitting) return;
  const shown = currentId === host.id;
  dropHost(host);
  if (shown) showLauncher(message);
}

function createHostView(id: WorkstationId, origin: string, cert?: string): HostView {
  const current = mainStage();
  const view = new WebContentsView({
    webPreferences: {
      ...isolatedPreferences, session: workstationSession(origin, id === LOCAL_ID, cert), preload: join(__dirname, '../preload/local-workstation.js'),
    },
  });
  const contents = view.webContents;
  const host: HostView = { id, origin, view, contents, partition: partitionName(origin, id === LOCAL_ID, cert) };
  const previous = opening.get(id);
  if (previous) dropHost(previous);
  opening.set(id, host);
  const fail = (message: string) => {
    if (host.loading) host.loading(message);
    else hostFailed(host, message);
  };
  const showHost = () => {
    if (currentId !== id) return void openHost(id, { recover: false });
    const stage = mainStage();
    stage.window.show();
    stage.window.focus();
  };

  contents.setWindowOpenHandler(({ url }) => {
    if (isPageBlob(origin, url)) return { action: 'allow', overrideBrowserWindowOptions: imageWindow };
    if (isPreviewPage(origin, url)) previewWindows.open(origin, url, () => openPreview(origin, contents.session, url, showHost));
    else if (isExternalWebPage(origin, url)) openInBrowser(url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (window, { url }) => lockImageWindow(window, url));
  // On the page's own origin a dev page in a frame would reach the app's bridges through `parent`.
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
  // Electron shows no question of its own when the page asks to be kept.
  contents.on('will-prevent-unload', event => {
    const options = { type: 'warning' as const, buttons: ['离开', '留下'], defaultId: 1, cancelId: 1,
      message: '离开或刷新此页？', detail: '还没发出或没保存的内容会丢，正在回复的工作流会话会断开。' };
    const choice = alive(current.window) ? dialog.showMessageBoxSync(current.window, options) : dialog.showMessageBoxSync(options);
    if (choice === 0) event.preventDefault();
  });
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
  contents.once('destroyed', () => {
    if (host.dropping) return;
    untrack(host);
    host.loading?.(failText.loadFailed);
    refreshUpdateMenu();
  });
  current.stage(view);
  return host;
}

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

async function withSwitch<T extends object>(task: () => Promise<WorkstationResult<T>>): Promise<WorkstationResult<T>> {
  if (quitting || switching) return busyFailure(failText.switching);
  switching = true;
  try { return await task(); }
  finally { switching = false; }
}

async function versionProbe(origin: string, cert: string | undefined) {
  const profile = workstationSession(origin, false, cert);
  await partitions.prepare(profile, origin, cert);
  const answer = await netCall(net, profile, origin, '/api/version', {
    method: 'GET', credentials: 'omit', timeout: 5000, maxBody: 4096,
  });
  return classifyVersionAnswer(answer.status, answer.body.toString('utf8'));
}

async function hostVersionAnswer(row: RemoteRecord): Promise<{ info: unknown } | null> {
  try {
    const answer = await versionProbe(row.origin, row.cert);
    if (answer.kind === 'unavailable' || answer.kind === 'unauthorized') return null;
    return answer.kind === 'declaration' ? { info: answer.info } : { info: undefined };
  } catch { return null; }
}

async function openRemote(row: RemoteRecord, options: { recover?: boolean } = {}): Promise<WorkstationResult> {
  const cached = hosts.get(row.id);
  if (cached && cached.origin === row.origin && !cached.contents.isDestroyed() && cached.partition === partitionName(row.origin, false, row.cert)) {
    present(cached);
    return { ok: true };
  }
  const key = await remotes.readKey(row.id).catch(() => undefined);
  if (key === undefined) return authFailure('key-rejected', row.name);
  let signedIn: WorkstationResult = await signInRemote(row.origin, row.name, key, true, undefined, row.cert);
  noteResult(row.id, signedIn, row.cert !== undefined);
  if (!signedIn.ok && options.recover !== false && (signedIn.code === 'unreachable' || signedIn.code === 'timeout')) {
    const recovery = await remoteInstall.recoverSaved(row.id);
    if (recovery.ok) {
      if (recovery.outcome.kind === 'started') {
        signedIn = await signInRemote(row.origin, row.name, key, true, undefined, row.cert);
        noteResult(row.id, signedIn, row.cert !== undefined);
      } else if (recovery.outcome.kind !== 'unknown-status') {
        const failed: WorkstationFailure = { ok: false,
          code: recovery.outcome.kind === 'not-installed' ? 'not-workstation' : 'unreachable', message: recovery.outcome.message };
        noteResult(row.id, failed, row.cert !== undefined);
        return failed;
      }
    }
  }
  if (!signedIn.ok) {
    if (signedIn.code === 'key-rejected') setStatus(row.id, 'offline', 'auth-expired');
    return signedIn;
  }
  const answered = await hostVersionAnswer(row);
  const issue = answered && hostVersionIssue(answered.info, clientVersion, NATIVE_MIN_HOST);
  if (issue) {
    const words = WORKSTATION_COPY.offline.version;
    setStatus(row.id, 'offline', 'incompatible');
    return switchFailure(issue.issue === 'invalid' ? words.invalid
      : issue.issue === 'host-outdated' ? words.host(issue.need) : words.client(issue.need));
  }
  if (quitting || remotes.get(row.id)?.origin !== row.origin) return notFound();
  const host = createHostView(row.id, row.origin, row.cert);
  const loaded = await loadHost(host);
  if (!loaded.ok) {
    dropHost(host);
    return loaded;
  }
  present(host);
  return { ok: true };
}

async function openHost(id: WorkstationId, options: { recover?: boolean } = {}): Promise<WorkstationResult> {
  if (id === LOCAL_ID) return openNativeLocal();
  const row = isRemoteId(id) ? remotes.get(id) : undefined;
  if (!row) return notFound();
  return withSwitch(() => openRemote(row, options));
}

async function openNativeLocal(): Promise<WorkstationResult> {
  if (!darwinLocal?.running) {
    announce();
    return { ok: false, code: 'not-found', message: WORKSTATION_COPY.localHost.notRunning };
  }
  if (switching || quitting) return busyFailure(failText.switching);
  const cached = hosts.get(LOCAL_ID);
  if (cached && !cached.contents.isDestroyed()) {
    present(cached);
    return { ok: true };
  }
  const host = createHostView(LOCAL_ID, LOCAL_ORIGIN);
  const signedIn = await signInLocalHost({ running: () => !!darwinLocal?.running, hostKey: () => darwinLocal!.hostKey(),
    session: () => host.contents.session });
  if (!signedIn.ok) {
    dropHost(host);
    const log = signedIn.code === 'unreachable' ? stationLogExcerpt(darwinPaths) : '';
    return { ...signedIn, ...(log && { log }) };
  }
  const loaded = await loadHost(host);
  if (loaded.ok) present(host);
  return loaded;
}

function loadLauncherPage(url: string) {
  mainStage();
  if (launcherPage?.url === url) return launcherPage;
  return launcherPage = { url, ready: launcher!.webContents.loadURL(url) };
}

function showLauncher(message = '') {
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

function openLauncher(show: boolean) {
  const page = loadLauncherPage(launcherUrl);
  showLauncherPage();
  void page.ready.then(() => {
    if (quitting || launcherPage !== page) return;
    if (show) stage!.window.show();
  }).catch(error => console.error('Cannot load the launcher:', error));
  return page;
}

async function startUp() {
  const { invalid } = await remotesLoaded;
  const last = await remotes.readLast();
  if (quitting || stage) return;
  const ids = remotes.list().map(row => row.id);
  const target = last && ids.includes(last) ? last : ids.length === 1 ? ids[0] : undefined;
  const page = openLauncher(!target);
  const { window } = stage!;
  const contents = launcher!.webContents;
  const active = () => !quitting && launcherPage === page;
  const tell = (message: string, busy = false) => { if (active()) contents.send(STATUS, message, busy); };
  await page.ready.catch(() => {});
  if (invalid) tell(WORKSTATION_COPY.launcher.invalidList(basename(invalid)));
  if (!target) {
    announce();
    return;
  }
  const row = remotes.get(target)!;
  let done = false;
  const reveal = setTimeout(() => {
    if (done || !active() || currentId !== undefined) return;
    window.show();
    tell(WORKSTATION_COPY.menu.opening(row.name), true);
  }, quietOpen);
  await probeHost(row);
  if (statuses.get(row.id)?.status !== 'online') {
    done = true;
    clearTimeout(reveal);
    if (!active()) return;
    window.show();
    announce();
    tell('');
    return;
  }
  const result = await openHost(target, { recover: false });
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

let quitPage: typeof launcherPage;
let quitState: QuitView | undefined;

function sendQuitState() {
  const contents = launcher?.webContents;
  if (quitState && quitPage && contents && !contents.isDestroyed() && contents.getURL() === quitPage.url) contents.send(QUIT_STATUS, quitState);
}

function showQuit(view: QuitView) {
  quitState = view;
  if (quitPage) return sendQuitState();
  const page = quitPage = loadLauncherPage(quitLauncherUrl);
  // The box on top first, then the host pages close: no frame without a page.
  showLauncherPage();
  closeHosts();
  void page.ready.then(() => {
    if (launcherPage !== page) return;
    stage?.window.show();
    sendQuitState();
  }).catch(error => console.error('Cannot load the quit view:', error));
}

function quitMode(): HostMode {
  return darwinLocal?.running ? 'background' : 'foreground';
}

function openWindow() {
  const window = stage?.window;
  if (alive(window)) {
    window.show();
    window.focus();
    return;
  }
  void startUp();
}

const appQuit = quitFlow({
  mode: quitMode,
  begin() {
    quitting = true;
    appNews?.stop();
    appUpdate.cancel();
    const remote = allHosts().some(host => host.id !== LOCAL_ID);
    const stop = darwinLocal?.quit().then(stopped => { if (!stopped) throw new Error('主机操作进行中，请等它完成后再退出。'); });
    return { stop, remote };
  },
  hide() { keptInMenuBar = true; },
  show: showQuit,
  quit: () => app.quit(),
  exit: () => app.exit(0),
});

function fromLauncher(event: IpcMainInvokeEvent) {
  const contents = launcher?.webContents;
  const frame = event.senderFrame;
  return !!contents && !contents.isDestroyed() && event.sender === contents && !!frame && frame === contents.mainFrame && frame.url === launcherPage?.url;
}

ipcMain.handle(FORCE_QUIT, event => { if (fromLauncher(event)) appQuit.forceQuit(); });
ipcMain.handle(WORKSTATIONS, async event => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  probeStale();
  return launcherRows();
});
ipcMain.handle(WORKSTATIONS_REFRESH, async event => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  await Promise.all(remotes.list().map(probeHost));
  return launcherRows();
});
ipcMain.handle(OPEN_WORKSTATION, async (event, id: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  return typeof id === 'string' ? openHost(id) : notFound();
});
const launcherAttempts = createAttempts<'launcher'>();
ipcMain.handle(ADD_WORKSTATION, (event, input: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  const { name, origin, key, cert, attempt } = (input ?? {}) as Record<string, unknown>;
  return launcherAttempts.run('launcher', attempt, signal => addHost({ name, origin, key, cert }, signal));
});
ipcMain.handle(TEST_WORKSTATION.invoke, (event, input: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  const { origin, key, cert, attempt } = (input ?? {}) as Record<string, unknown>;
  return launcherAttempts.run('launcher', attempt, signal => testHost({ origin, key, cert }, signal));
});
ipcMain.handle(ABORT_WORKSTATION.invoke, (event, attempt: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  launcherAttempts.abandon('launcher', attempt);
});
ipcMain.handle(EDIT_WORKSTATION.invoke, async (event, id: unknown, change: unknown) => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  return updateHost(id, change, undefined);
});
async function localHostAction(action: unknown, local: NonNullable<typeof darwinLocal>): Promise<WorkstationResult> {
  if (action === 'install') {
    local.actions.install();
    return { ok: true };
  }
  if (action === 'start') {
    if (existsSync(darwinPaths.hostOp)) {
      let alive = true;
      try { alive = isHostOpOwnerAlive(parseHostOpState(readFileSync(darwinPaths.hostOp, 'utf8'))); } catch { alive = true; }
      if (alive) return { ok: false, code: 'busy', message: failText.busy };
      announce();
      return { ok: false, code: 'busy', message: WORKSTATION_COPY.localHost.startInterrupted };
    }
    await local.supervise();
    announce();
    return { ok: true };
  }
  if (action === 'resume') {
    if (!local.actions.resume()) return { ok: false, code: 'busy', message: WORKSTATION_COPY.localHost.cannotResume };
    announce();
    return { ok: true };
  }
  if (action === 'clean') {
    try { cleanupInterruptedOp(darwinPaths); }
    catch (error) { return { ok: false, code: 'busy', message: error instanceof Error ? error.message : WORKSTATION_COPY.manage.failed }; }
    announce();
    return { ok: true };
  }
  return notFound();
}

ipcMain.handle(LOCAL_HOST.action, async (event, action: unknown): Promise<WorkstationResult> => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  if (!darwinLocal) return notFound();
  return localHostAction(action, darwinLocal);
});
async function localActionFromPage(action: unknown): Promise<WorkstationResult> {
  if (!darwinLocal || (action !== 'install' && action !== 'start')) return notFound();
  const tell = (message: string, busy = false) => { if (onLauncherPage()) launcher!.webContents.send(STATUS, message, busy); };
  showLauncher();
  await launcherPage?.ready.catch(() => {});
  if (action === 'start') tell(WORKSTATION_COPY.launcher.starting, true);
  const result = await localHostAction(action, darwinLocal).catch((error: unknown): WorkstationFailure => {
    console.error('Cannot run the local host action:', error);
    return { ok: false, code: 'load-failed', message: WORKSTATION_COPY.localHost.actionFailed };
  });
  tell(result.ok ? '' : result.message);
  return { ok: true };
}
ipcMain.handle(REMOVE_WORKSTATION.invoke, async (event, id: unknown): Promise<WorkstationResult> => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  const row = typeof id === 'string' ? remotes.get(id) : undefined;
  if (!row) return notFound();
  const settings = WORKSTATION_COPY.settings;
  const ask = { type: 'warning' as const, message: settings.removeTitle(row.name), detail: settings.removeBody.join(' '),
    buttons: ['取消', settings.removeConfirm], defaultId: 0, cancelId: 0 };
  const answer = await (stage ? dialog.showMessageBox(stage.window, ask) : dialog.showMessageBox(ask));
  return answer.response === 1 ? removeSaved(id) : { ok: true };
});
ipcMain.handle(MANAGE_WORKSTATION.invoke, async (event, id: unknown): Promise<SshTarget | null> => {
  if (quitting || !fromLauncher(event)) throw new Error(REFUSED);
  await remotesLoaded;
  if (typeof id !== 'string' || !remotes.get(id)) return null;
  return (await remoteInstall.targets())[id] ?? null;
});
const importOptions = () => ({ appData: app.getPath('appData'), userData, appName });
ipcMain.handle(IMPORT_OFFER.status, async event => {
  if (!fromLauncher(event) || appName !== DEV_CLIENT_NAME) return { available: false };
  return importOffer(importOptions());
});
ipcMain.handle(IMPORT_OFFER.run, async event => {
  if (quitting || !fromLauncher(event) || appName !== DEV_CLIENT_NAME) throw new Error(REFUSED);
  const result = await importFromPolyforge({ appData: app.getPath('appData'), userData });
  if (result.ok) { await remotes.load(); announce(); }
  return result;
});
ipcMain.handle(IMPORT_OFFER.skip, async event => {
  if (quitting || !fromLauncher(event) || appName !== DEV_CLIENT_NAME) throw new Error(REFUSED);
  await skipImport(userData);
});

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

function handlePage(channel: string, shownOnly: boolean, handler: (host: HostView, ...args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    const host = senderHost(event);
    if (!host || (shownOnly && currentHost() !== host)) throw new Error(REFUSED);
    await remotesLoaded;
    return handler(host, ...args);
  });
}

const text = (value: unknown) => typeof value === 'string' ? value : undefined;

const networkFailure = (): WorkstationFailure => ({ ok: false, code: 'invalid', field: 'origin', message: WORKSTATION_COPY.err.network });

function addHost(input: { name: unknown; origin: unknown; key: unknown; cert?: unknown }, signal?: AbortSignal) {
  return withSwitch<{ id: WorkstationId }>(async () => {
    await remotesLoaded;
    const draft: WorkstationDraft = { name: text(input.name) ?? '', origin: text(input.origin) ?? '', key: text(input.key) ?? '' };
    const cert = text(input.cert);
    if (cert !== undefined && !parseHostCert(cert)) return networkFailure();
    const saved = remotes.list();
    const issue = draftIssue(draft, { names: saved.map(row => row.name), origins: saved.map(row => row.origin) });
    if (issue) return issueFailure(issue);
    const origin = workstationOrigin(draft.origin);
    const name = draft.name.trim();
    const signedIn = await signInRemote(origin, name, draft.key, false, signal, cert);
    if (signal?.aborted) return cancelled();
    if (!signedIn.ok) return signedIn;
    const added = await remotes.add({ name, origin, key: draft.key, ...(cert !== undefined && { cert }) });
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

function forget(row: RemoteRecord) {
  const cached = hosts.get(row.id);
  if (cached && cached.origin === row.origin && cached.partition === partitionName(row.origin, false, row.cert)) dropHost(cached);
  statuses.delete(row.id);
  const profile = workstationSession(row.origin, false, row.cert);
  void Promise.all([profile.clearStorageData(), profile.clearCache()])
    .catch(error => console.error('Cannot clear a removed host\'s data:', error));
}

async function removeSaved(id: unknown): Promise<WorkstationResult> {
  const row = typeof id === 'string' ? remotes.get(id) : undefined;
  if (!row) return notFound();
  if (row.id === currentId) return { ok: false, code: 'busy', message: failText.removeCurrent };
  if (!await remotes.remove(row.id)) return notFound();
  forget(row);
  void remoteInstall.forget(row.id);
  announce();
  return { ok: true };
}

function replaceHost(input: { id: unknown; origin: unknown; key: unknown; cert?: unknown }, signal?: AbortSignal): Promise<WorkstationResult<{ id: WorkstationId }>> {
  return withSwitch(async () => {
    await remotesLoaded;
    const row = typeof input.id === 'string' ? remotes.get(input.id) : undefined;
    if (!row) return notFound();
    const origin = text(input.origin) ?? '';
    const key = text(input.key) ?? '';
    const cert = text(input.cert);
    if (cert !== undefined && !parseHostCert(cert)) return networkFailure();
    const keyProblem = keyIssue(key);
    if (keyProblem) return issueFailure(keyProblem);
    const checked = await signInRemote(origin, row.name, key, false, signal, cert);
    if (signal?.aborted) return cancelled();
    if (!checked.ok) return checked;
    const updated = await remotes.update(row.id, { origin, key, ...(cert !== undefined && { cert }) });
    if (!updated.ok) return issueFailure(updated);
    setStatus(row.id, 'online');
    announce();
    const opened = await openRemote(updated.record);
    if (!opened.ok) return opened;
    return { ok: true, id: row.id };
  });
}

function updateHost(id: unknown, change: unknown, options: unknown): Promise<WorkstationResult> {
  return withSwitch(async () => {
    const row = typeof id === 'string' ? remotes.get(id) : undefined;
    if (!row) return notFound();
    const { name, origin: address, key, proxy, cert: certificate } = (change ?? {}) as Record<string, unknown>;
    if (proxy !== undefined && proxy !== 'system' && proxy !== 'direct') return networkFailure();
    const cert = text(certificate);
    if (cert !== undefined && !parseHostCert(cert)) return networkFailure();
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
    const moved = origin !== row.origin;
    if (wanted.key) {
      const issue = keyIssue(wanted.key);
      if (issue) return issueFailure(issue);
    }
    if (moved || wanted.key) {
      const key = wanted.key ?? await remotes.readKey(row.id).catch(() => undefined);
      if (!key) return authFailure('key-rejected', row.name);
      const checked = await signInRemote(origin, wanted.name?.trim() || row.name, key, false, undefined, cert ?? row.cert);
      if (!checked.ok) return checked;
    }
    const updated = await remotes.update(row.id, { ...wanted, ...(moved && { origin }), ...(cert !== undefined && { cert }) });
    if (!updated.ok) return issueFailure(updated);
    if (!moved && wanted.proxy !== undefined && wanted.proxy !== (row.proxy ?? 'system')) await applyProxy(origin, row.cert);
    if (moved) {
      const old = hosts.get(row.id);
      // Open the host at its new address first, then close the old page.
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

async function signInAgain(host: HostView, options: unknown): Promise<WorkstationResult> {
  const { contents } = host;
  if (host.id === LOCAL_ID) {
    if (!darwinLocal?.running) return { ok: false, code: 'not-found', message: WORKSTATION_COPY.localHost.notRunning };
    const result = await signInLocalHost({ running: () => !!darwinLocal?.running, hostKey: () => darwinLocal!.hostKey(),
      session: () => contents.session });
    if (!result.ok) return result;
    if ((options as { reload?: unknown } | undefined)?.reload === false) return { ok: true };
    setTimeout(() => { if (allHosts().includes(host) && !contents.isDestroyed()) contents.reloadIgnoringCache(); }, 100);
    return { ok: true };
  }
  const row = remotes.get(host.id);
  if (!row || row.origin !== host.origin) return notFound();
  const key = await remotes.readKey(row.id).catch(() => undefined);
  if (key === undefined) return authFailure('key-rejected', row.name);
  const result = await signInRemote(row.origin, row.name, key, true, undefined, row.cert);
  noteResult(row.id, result, row.cert !== undefined);
  if (!result.ok) return result;
  if ((options as { reload?: unknown } | undefined)?.reload === false) return { ok: true };
  setTimeout(() => { if (allHosts().includes(host) && !contents.isDestroyed()) contents.reloadIgnoringCache(); }, 100);
  return { ok: true };
}

async function applyReaddressed(id: WorkstationId, record: { origin: string; cert?: string }): Promise<void> {
  const row = remotes.get(id);
  if (!row) return;
  const updated = await remotes.update(id, { origin: record.origin, ...(record.cert !== undefined && { cert: record.cert }) });
  if (!updated.ok) {
    if (updated.code === 'duplicate') {
      await appUpdateDialog({ type: 'warning',
        message: '新地址已被另一条已保存主机使用；请先删除那一行，再重新修改对外地址。' }).catch(() => {});
      return;
    }
    throw new NativeClientError(updated.message);
  }
  if (currentId === id) await openRemote(updated.record, { recover: false }).catch(error => console.error('Cannot reopen a readdressed host:', error));
  forget(row);
  announce();
}

const remoteInstall = registerRemoteInstall({ ipc: ipcMain, app, userData, ready: remotesLoaded, quitting: () => quitting,
  sender: event => { const host = senderHost(event); return host && { shown: currentHost() === host, id: host.id }; },
  launcherSender: event => {
    if (!fromLauncher(event) || launcherPage?.url !== launcherUrl) return;
    const window = stage?.window;
    return { shown: !!window && window.isVisible() && currentId === undefined && window.contentView.children.at(-1) === launcher };
  },
  aihubSource: arch => aihubSource(channelFetch, arch, currentChannel()), saved: () => remotes.list(), addHost, replaceHost,
  readdressed: applyReaddressed,
  native: {
  clientVersion,
  catalogue: platform => readNativeHostCatalogue((url, init) => net.fetch(url, init), {
    channel: currentChannelName(), platform, clientVersion }),
  async version(origin, cert) {
    const answer = await versionProbe(origin, cert);
    if (answer.kind === 'unauthorized') throw new NativeClientError('主机版本接口要求认证，无法确认这是原生主机。');
    if (answer.kind === 'missing-endpoint') throw new NativeClientError('此 HTTPS 地址没有原生主机版本接口。');
    if (answer.kind === 'unavailable') throw new NativeClientError('HTTPS 已响应，但主机版本接口不可用。');
    if (answer.kind === 'declaration') return answer.info;
    throw new NativeClientError('主机版本接口没有返回有效的声明。');
  },
  ...nativeConfirm(appUpdateDialog),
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
const attempts = createAttempts<HostView>();
const cancelled = (): WorkstationFailure => ({ ok: false, code: 'cancelled', message: failText.cancelled });
handlePage(CLIENT_WORKSTATIONS.abort, false, (host, id) => attempts.abandon(host, id));
handlePage(CLIENT_WORKSTATIONS.test, false, (host, input) => attempts.run(host, (input as { attempt?: unknown } | null)?.attempt,
  signal => testHost(input, signal)));
async function testHost(input: unknown, signal?: AbortSignal): Promise<WorkstationResult> {
  const { origin: address, key: given, id, cert: givenCert } = (input ?? {}) as Record<string, unknown>;
  let origin: string;
  try { origin = workstationOrigin(address); }
  catch (error) { return { ok: false, code: 'invalid', field: 'origin', message: (error as Error).message }; }
  const cert = text(givenCert);
  if (cert !== undefined && !parseHostCert(cert)) return networkFailure();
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
  const result = await signInRemote(origin, saved?.name ?? new URL(origin).host, key, false, signal, cert ?? saved?.cert);
  if (signal?.aborted) return cancelled();
  const noted = remotes.list().find(row => row.origin === origin);
  noteResult(noted?.id, result, noted?.cert !== undefined);
  return result;
}
handlePage(CLIENT_WORKSTATIONS.add, true, (host, draft) => {
  const { name, origin, key, cert, attempt } = (draft ?? {}) as Record<string, unknown>;
  return attempts.run(host, attempt, signal => addHost({ name, origin, key, cert }, signal));
});
handlePage(CLIENT_WORKSTATIONS.open, true, (_host, id) => typeof id === 'string' ? openHost(id) : notFound());
handlePage(CLIENT_WORKSTATIONS.localAction, true, (_host, action) => localActionFromPage(action));
handlePage(CLIENT_WORKSTATIONS.update, true, (_host, id, change, options) => updateHost(id, change, options));
handlePage(CLIENT_WORKSTATIONS.remove, true, (_host, id) => removeSaved(id));
handlePage(CLIENT_WORKSTATIONS.signInAgain, false, (host, options) => signInAgain(host, options));

ipcMain.on(CLIENT_WORKSTATIONS.reportConnection, (event, down: unknown) => {
  const host = senderHost(event);
  if (!host || host.id === LOCAL_ID) return;
  const row = remotes.get(host.id);
  if (!row) return;
  if (down === true) {
    void probeHost(row).then(reachable => {
      if (!remotes.get(row.id) || remotes.get(row.id)?.origin !== row.origin) return;
      const update = connectionReportAfterProbe(reachable, statuses.get(row.id));
      if (update) setStatus(row.id, update.status, update.reason);
    });
  } else if (down === false && statuses.get(row.id)?.reason === 'disconnected') {
    setStatus(row.id, 'online');
  }
});
ipcMain.on(WINDOW_THEME_SOURCE, (event, theme: unknown, canvas: unknown) => {
  const host = senderHost(event);
  if (!host || !isThemeSource(theme)) return;
  host.theme = theme;
  host.canvas = isWindowCanvas(canvas) ? canvas : undefined;
  if (currentHost() === host) applyTheme(theme, host.canvas);
});
ipcMain.on(WINDOW_GLASS_RAIL, event => {
  const host = senderHost(event);
  if (host) stage?.glassRail(host.view);
});
ipcMain.on(CLIENT_SETTINGS.ready, (event, ready: unknown) => {
  const host = senderHost(event);
  if (host) host.settings = ready === true;
});
ipcMain.on(THEME, event => { event.returnValue = nativeTheme.shouldUseDarkColors; });
ipcMain.on(WINDOW_FULL_SCREEN, event => {
  const window = stage?.window;
  event.returnValue = allHosts().some(host => host.contents === event.sender) && alive(window) && window.isFullScreen();
});
ipcMain.handle(CLIENT_APP_UPDATE.state, event => senderHost(event) ? appNews?.version ?? null : null);
ipcMain.handle(CLIENT_APP_UPDATE.check, async event => {
  if (!senderHost(event) || quitting || !appUpdate.available) return;
  await checkApp();
});
const lookAgain = () => { if (appNews) void appUpdate.peek().then(version => appNews?.set(version ?? null)); };
ipcMain.handle(CLIENT_UPDATE_CHANNEL.get, event => ({
  channel: senderHost(event) ? currentChannelName() : devClient ? 'dev' : DEFAULT_UPDATE_CHANNEL,
  choices: channelChoices(devClient),
}));
ipcMain.handle(CLIENT_UPDATE_CHANNEL.set, async (event, value: unknown) => {
  const host = senderHost(event);
  if (!host || quitting) return { ok: false, message: '无法保存更新频道。' };
  if (devClient) return { ok: false, message: '开发版只读开发频道，不能更改。' };
  if (!isUpdateChannel(value)) return { ok: false, message: '更新频道的格式不对。' };
  try { await saveChannelChoice(userData, value); }
  catch { return { ok: false, message: '无法保存更新频道，请检查磁盘空间后重试。' }; }
  updateChannel = value;
  lookAgain();
  return { ok: true };
});
registerLinuxSandbox(ipcMain);
void app.whenReady().then(() => {
  if ((supportsLocal || process.platform === 'win32') && !app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', () => openWindow());
  if (appUpdate.available) {
    appNews = watchAppUpdate(() => appUpdate.peek(), version => {
      for (const host of allHosts()) if (!host.contents.isDestroyed()) host.contents.send(CLIENT_APP_UPDATE.changed, version);
    });
  }
  // Before any window exists, so the first frames have the last theme's background.
  nativeTheme.themeSource = themeCache.initial;
  nativeTheme.on('updated', applyWindowBackground);
  app.on('session-created', profile => {
    profile.on('will-download', (event, item, contents) => {
      const origin = allHosts().find(view => view.contents === contents)?.origin ?? previewOrigins.get(contents);
      if (origin && allowsHostDownload(origin, item.getURLChain(), item.getMimeType())) hostDownloads.save(item);
      else event.preventDefault();
    });
  });
  // macOS requires a numeric CFBundleShortVersionString, so the About panel gets the full release here.
  if (process.platform === 'darwin') app.setAboutPanelOptions({ applicationName: appName, applicationVersion: clientVersion, version: '' });
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenu(process.platform, {
    ...(appUpdate.available && { checkClientUpdate: () => { if (!quitting) void checkApp(); } }),
    openSettings: () => {
      const shown = currentHost();
      if (quitting) return;
      if (shown?.settings && !shown.contents.isDestroyed() && stage?.window.isVisible()) shown.contents.send(CLIENT_SETTINGS.request);
      else showLauncher();
    },
    connectionSettings: () => showLauncher(),
    reloadWorkstation: () => {
      const shown = currentHost();
      if (shown && stage?.window.isVisible()) shown.contents.reloadIgnoringCache();
    },
  }, appName)));
  if (supportsLocal) {
    let tray: Tray | undefined;
    try { tray = new Tray(menuBarImage()); } catch (error) { console.error('Cannot show the menu bar item:', error); }
    darwinLocal = darwinLocalHost({
      paths: darwinPaths,
      appName,
      clientVersion,
      changed: announce,
      tray: { setMenu: items => tray?.setContextMenu(Menu.buildFromTemplate(items)), setToolTip: text => tray?.setToolTip(text) },
      notify: body => new Notification({ title: appName, body }).show(),
      confirm: async (message, confirm) => (await dialog.showMessageBox({ type: 'warning', message, buttons: ['取消', confirm], defaultId: 0, cancelId: 0 })).response === 1,
      async confirmUninstall() {
        const { response, checkboxChecked } = await dialog.showMessageBox({
          type: 'warning', message: '卸载本机主机？', detail: '会停止主机并删除程序；工作空间目录永远保留。', checkboxLabel: '同时删除主机数据（AIHub、设置）',
          buttons: ['取消', '卸载'], defaultId: 0, cancelId: 0,
        });
        return response === 1 ? { deleteData: checkboxChecked } : undefined;
      },
      open: () => {
        if (darwinLocal?.unfinished) showLauncher();
        else if (darwinLocal?.running) void openHost(LOCAL_ID);
        else openWindow();
      },
      quitApp: () => app.quit(),
      cancelAppUpdate: () => appUpdate.cancel(),
      login: app,
      blocker: powerSaveBlocker,
      fetch: webRequest,
      openExternal(url) { void shell.openExternal(url); },
      ipc: ipcMain,
      async channel() {
        const found = await readNativeHostCatalogue((url, init) => net.fetch(url, init), {
          channel: currentChannelName(), platform: 'darwin/arm64', clientVersion,
        });
        return found ? { version: found.selection.version, sha256: found.sha256, platform: 'darwin/arm64', url: found.url } : undefined;
      },
    });
    void darwinLocal.boot().then(announce, error => console.error('Cannot start the local host:', error));
  }
  if (!(supportsLocal && readLoginItem(app)?.wasOpenedAtLogin)) void startUp();
  app.on('activate', () => { if (!stage) void startUp(); });
});
app.on('before-quit', event => appQuit.beforeQuit(event));
app.on('will-quit', () => {
  const failure = replacing ? replaceApp(appBundle) : undefined;
  if (failure) dialog.showMessageBoxSync({ type: 'warning', message: updateFailed(`更新没有完成：${failure}`) });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
