import { app, autoUpdater, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, powerMonitor, session, shell } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CANCEL, CONNECT, LOCAL_AVAILABILITY, LOCAL_LAUNCHER_SEARCH, LOCAL_STARTING, START_LOCAL, STATUS, THEME } from '../launcher/bridge.ts';
import type { ConnectResult, LocalStartStep } from '../launcher/bridge.ts';
import { releasesUrl } from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, LOCAL_ORIGIN, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';
import { APP_NAME, applicationMenu, nameApp } from './app-menu.ts';
import { createClientUpdater } from './client-updater.ts';
import { finishUpdate, LOCAL_UPDATE_PENDING, LOCAL_UPDATE_PHASE, LOCAL_UPDATE_RESULT, retryUntil } from './local-update.ts';
import type { LocalUpdatePhase, LocalUpdateResult } from '../shared/local-workstation-bridge.ts';
import { LocalWorkstation } from './local-workstation.ts';
import { themeSourceCache } from './theme-source-cache.ts';
import {
  isThemeSource, WINDOW_FULL_SCREEN, WINDOW_FULL_SCREEN_CHANGED, WINDOW_THEME_SOURCE, windowBackground, windowChrome, windowOptions,
} from './window-chrome.ts';
import { allowsAppNavigation, workstationOrigin } from './workstation-url.ts';

if (process.platform === 'darwin') {
  // Chromium keeps the key that encrypts its on-disk stores (cookies and the like) in the macOS keychain, as
  // "polyforge-client Safe Storage". An ad-hoc signed build has a new code identity each time, so every new package
  // asked for that keychain item again. Nothing this client keeps needs it: the workstation windows use memory-only
  // partitions, the launcher's default session keeps only the saved address (localStorage, which Chromium does not
  // encrypt), and the local workstation password is a 0600 file in userData (local-auth.ts), the same trust boundary as
  // the profile itself. With the mock keychain Chromium uses a fixed key and never opens the keychain. Set before ready.
  app.commandLine.appendSwitch('use-mock-keychain');
  // macOS names the app after app.name in the app menu and the About panel; package.json's name is "polyforge-client".
  // userData was derived from that name before this script ran, and it holds the local workstation password, the theme
  // cache and the Kiri deployment records: pin it so the new name never moves them.
  nameApp(app);
}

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
const startupLauncherUrl = bundledLocal ? `${launcherUrl}${LOCAL_LAUNCHER_SEARCH}` : launcherUrl;
const local = new LocalWorkstation(process.resourcesPath, app.getPath('userData'), app.getPath('home'), supportsLocal);
// First-paint cache only: the page's client-state holds the theme and re-sends it through setThemeSource on load.
const themeCache = themeSourceCache(app.getPath('userData'));
let launcher: BrowserWindow | undefined;
let launcherPage: { url: string; ready: Promise<void> } | undefined;
let workstation: BrowserWindow | undefined;
let shownOrigin: string | undefined;
let ownedWindow: BrowserWindow | undefined;
// The outcome of the update that reloaded or reopened the owned window; its next page load takes it (LOCAL_UPDATE_PENDING).
let pendingUpdate: { window: BrowserWindow; result: LocalUpdateResult } | undefined;
let quitting = false;

function clientUpdateDialog(options: Electron.MessageBoxOptions) {
  const parent = [workstation, launcher].find(window => window && !window.isDestroyed() && window.isVisible());
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

const clientUpdater = createClientUpdater(autoUpdater, process.resourcesPath, supportsLocal, {
  notice(message) {
    if (!quitting) void clientUpdateDialog({ type: 'info', message }).catch(() => {});
  },
  async confirmInstall(version) {
    if (quitting) return false;
    const result = await clientUpdateDialog({
      type: 'question', message: version ? `客户端 ${version} 已下载` : '客户端更新已下载',
      detail: '重启会关闭客户端并暂时停止由它启动的本地工作站。选「稍后」时，Electron 会在下次启动时应用已下载的更新。',
      buttons: ['稍后', '重启并安装'], defaultId: 1, cancelId: 0,
    });
    return result.response === 1 && !quitting;
  },
  async prepareRestart() {
    if (quitting || local.updating) throw new Error('The workstation is busy.');
    await local.close();
    if (quitting) throw new Error('The client is already closing.');
    quitting = true;
  },
  installFailed() { quitting = false; },
  changed() { refreshUpdateMenu(); },
});

function fromLauncher(event: IpcMainInvokeEvent) {
  const contents = launcher?.webContents;
  const frame = event.senderFrame;
  return !!contents && !contents.isDestroyed() && event.sender === contents && frame === contents.mainFrame && frame.url === launcherPage?.url;
}

ipcMain.handle(CONNECT, (event, address: unknown): ConnectResult => {
  if (quitting || !fromLauncher(event)) return { error: '此页面无权设置工作站。' };
  if (local.busy) return { error: '请先关闭或取消本地工作站。' };
  try {
    const origin = workstationOrigin(address);
    openWorkstation(origin);
    return { origin };
  } catch (error) {
    return { error: error instanceof Error ? error.message : '无法启动连接。' };
  }
});
ipcMain.handle(LOCAL_AVAILABILITY, event => fromLauncher(event) ? local.unavailable() : '此页面无权启动本地工作站。');
function localStep(step: LocalStartStep) {
  const contents = launcher?.webContents;
  if (!quitting && contents && !contents.isDestroyed() && contents.getURL() === launcherPage?.url) {
    contents.send(STATUS, LOCAL_STARTING, true, step);
  }
}
async function startLocal(): Promise<ConnectResult> {
  if (clientUpdater.installing) return { error: '客户端正在重启以安装更新。' };
  try {
    if (!await local.start(localStep)) return { error: '' };
    localStep('interface');
    try {
      openWorkstation(LOCAL_ORIGIN, true);
    } catch {
      showSettings('无法打开本地工作站界面。');
      return { error: '' };
    }
    return { origin: LOCAL_ORIGIN };
  } catch (error) {
    return { error: error instanceof Error ? error.message : '无法启动本地工作站。' };
  }
}
ipcMain.handle(START_LOCAL, event => quitting || !fromLauncher(event)
  ? { error: '此页面无权启动本地工作站。' } : startLocal());
ipcMain.handle(CANCEL, event => { if (fromLauncher(event)) showSettings(); });
function fromWorkstation(event: IpcMainEvent | IpcMainInvokeEvent) {
  const contents = workstation?.webContents;
  const frame = event.senderFrame;
  return !quitting && !!contents && !contents.isDestroyed() && event.sender === contents && !!frame && frame === contents.mainFrame &&
    !!shownOrigin && allowsAppNavigation(shownOrigin, frame.url);
}
ipcMain.on(WINDOW_THEME_SOURCE, (event, theme: unknown) => {
  if (!fromWorkstation(event) || !isThemeSource(theme)) return;
  nativeTheme.themeSource = theme;
  applyWindowBackground();
  try { themeCache.save(theme); }
  catch (error) { console.error('Cannot cache the theme for the next start:', error); }
});
// Read-only and synchronous (the launcher preload reads it once per page); applyWindowBackground sends each change.
ipcMain.on(THEME, event => { event.returnValue = nativeTheme.shouldUseDarkColors; });
// Read-only and synchronous (the Mac preload reads it once per page): each window learns only its own state.
ipcMain.on(WINDOW_FULL_SCREEN, event => {
  event.returnValue = BrowserWindow.fromWebContents(event.sender)?.isFullScreen() === true;
});
ipcMain.handle(UPDATE_LOCAL_WORKSTATION, event => {
  const current = ownedWindow;
  if (quitting || !local.running || !current || current.isDestroyed()) throw new Error('此页面无权更新本地工作站。');
  const contents = current.webContents;
  const frame = event.senderFrame;
  if (event.sender !== contents || !frame || frame !== contents.mainFrame || !isLocalWorkstationEntry(frame.url)) {
    throw new Error('此页面无权更新本地工作站。');
  }
  return updateLocalWorkstation();
});
// Synchronous, from the owned window's preload on each page load: the update outcome waiting for that page, once.
ipcMain.on(LOCAL_UPDATE_PENDING, event => {
  const pending = pendingUpdate;
  const contents = pending && !pending.window.isDestroyed() ? pending.window.webContents : undefined;
  const frame = event.senderFrame;
  const taken = !quitting && !!contents && pending?.window === ownedWindow && event.sender === contents && !!frame &&
    frame === contents.mainFrame && isLocalWorkstationEntry(frame.url);
  if (taken) pendingUpdate = undefined;
  event.returnValue = taken ? pending!.result : null;
});

function applyWindowBackground() {
  const dark = nativeTheme.shouldUseDarkColors;
  for (const window of [launcher, workstation]) if (window && !window.isDestroyed()) window.setBackgroundColor(windowBackground(dark));
  if (launcher && !launcher.webContents.isDestroyed()) launcher.webContents.send(THEME, dark);
}

function refreshUpdateMenu() {
  const menu = Menu.getApplicationMenu();
  const check = menu?.getMenuItemById('update-local-workstation');
  const cancel = menu?.getMenuItemById('cancel-local-update');
  const client = menu?.getMenuItemById('update-mac-client');
  const owned = !!ownedWindow && local.running && !quitting;
  if (check) check.enabled = owned && !local.updating && !clientUpdater.busy;
  if (cancel) cancel.enabled = owned && local.canCancelUpdate;
  if (client) {
    client.enabled = !quitting && !local.updating && !clientUpdater.busy;
    client.label = clientUpdater.ready ? '安装已下载的更新…' : clientUpdater.busy ? '正在检查更新…' : '检查更新…';
  }
}

async function updateLocalWorkstation() {
  const current = ownedWindow;
  if (!current || quitting || !local.running || local.updating || clientUpdater.busy) return;
  const contents = current.webContents;
  const tell = (channel: string, value: LocalUpdatePhase | LocalUpdateResult) => {
    if (!quitting && ownedWindow === current && !contents.isDestroyed()) contents.send(channel, value);
  };
  const result = await local.update(async (version, signal, kind) => {
    const answer = await dialog.showMessageBox(current, {
      type: 'question', message: `更新本地工作站到 ${version}？`,
      detail: kind === 'bundle'
        ? '本地工作站会验证签名并安装更新，期间服务会短暂中断。完成后页面会自动刷新，并在页面上显示结果。'
        : '客户端会下载签名归档、复制当前卷，并在切换时短暂中断本地工作站。切换开始后会等待结果，完成后重新打开工作站窗口。',
      buttons: ['取消', '下载并更新'], defaultId: 0, cancelId: 0, signal,
    });
    return answer.response === 1 && current === ownedWindow && !quitting;
  }, phase => {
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
    let next: BrowserWindow;
    try { next = openWorkstation(LOCAL_ORIGIN, true); }
    catch { showSettings(finish.result.message); return; }
    pendingUpdate = { window: next, result: finish.result };
  } else {
    tell(LOCAL_UPDATE_PHASE, { step: 'reloading', text: '正在刷新工作站界面…' });
    // The page keeps its window, partition and URL. Sign in again first: the restarted service may not keep the old
    // login, and its login answers only once the service is ready.
    const stale = () => quitting || ownedWindow !== current || !local.running;
    try {
      if (!await retryUntil(() => signInLocal(contents.session, () => !stale()), stale) || stale()) return;
    } catch {
      showSettings('本地工作站服务重启后无法登录。请重试。');
      return;
    }
    pendingUpdate = { window: current, result: finish.result };
    contents.reloadIgnoringCache();
  }
}

function closeWorkstation() {
  const current = workstation;
  workstation = ownedWindow = shownOrigin = pendingUpdate = undefined;
  refreshUpdateMenu();
  current?.destroy();
}

function loadLauncherPage(current: BrowserWindow, url: string) {
  if (launcherPage?.url === url) return launcherPage;
  return launcherPage = { url, ready: current.loadURL(url) };
}

function showSettings(message = '', url = launcherPage?.url ?? startupLauncherUrl) {
  if (quitting) return;
  closeWorkstation();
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
    if (cleanup) notify('正在等待本地工作站清理…', true);
    current.show();
    notify(await result);
  }).catch(error => console.error('Cannot load the launcher:', error));
}

function openLauncher(autoStart = true, url = startupLauncherUrl) {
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
    closeWorkstation();
    void local.close()?.catch(error => console.error(error.message));
  });
  const page = loadLauncherPage(current, url);
  const active = () => !quitting && launcher === current && launcherPage === page;
  void page.ready.then(async () => {
    if (!active()) return;
    current.show();
    if (!autoStart || !bundledLocal) return;
    const cleanup = local.close();
    if (cleanup) {
      contents.send(STATUS, '正在等待本地工作站清理…', true);
      try { await cleanup; }
      catch (error) {
        if (active()) contents.send(STATUS, (error as Error).message, false);
        return;
      }
    }
    if (!active()) return;
    contents.send(STATUS, LOCAL_STARTING, true);
    const result = await startLocal();
    if ('error' in result && result.error && active() && !workstation && !local.busy) {
      contents.send(STATUS, result.error, false);
    }
  }).catch(error => console.error('Cannot load the launcher:', error));
  return current;
}

function workstationSession(origin: string, owned: boolean) {
  // Memory-only profiles keep remote login state out of the launcher and isolate workstations by origin, including port.
  const profile = session.fromPartition(owned ? 'workstation-owned' : `workstation-${createHash('sha256').update(origin).digest('hex')}`);
  profile.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  profile.setPermissionCheckHandler(() => false);
  return profile;
}

/**
 * Signs in to the local workstation and stores the login in `profile`, the owned window's memory-only partition, unless
 * `wanted()` has turned false meanwhile. Resolves whether it stored the login.
 */
async function signInLocal(profile: Electron.Session, wanted: () => boolean) {
  const value = await local.sessionToken();
  if (!wanted()) return false;
  await profile.cookies.set({ url: LOCAL_ORIGIN, name: 'pi_web_session', value, path: '/', httpOnly: true, sameSite: 'strict' });
  return true;
}

function openWorkstation(origin: string, owned = false) {
  closeWorkstation();
  const profile = workstationSession(origin, owned);
  const current = new BrowserWindow({
    width: 1280, height: 840, minWidth: 600, minHeight: 460, show: false,
    // macOS: an inset title bar whose traffic lights share the page's toolbar row (the preload's windowChrome).
    ...windowOptions(process.platform, nativeTheme.shouldUseDarkColors),
    // Every workstation page gets the Client App bridge; only the owned local entry gets the local update bridge.
    webPreferences: { ...isolatedPreferences, session: profile, preload: join(__dirname, '../preload/local-workstation.js') },
  });
  workstation = current;
  shownOrigin = origin;
  if (owned) ownedWindow = current;
  refreshUpdateMenu();
  const contents = current.webContents;
  let ready = false;
  const fail = (message: string) => { if (workstation === current) showSettings(message); };

  contents.setWindowOpenHandler(({ url }) => {
    // The version popover links to the public release notes; nothing else leaves the app.
    if (url === releasesUrl) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !allowsAppNavigation(origin, event.url)) event.preventDefault();
  });
  contents.on('will-redirect', event => {
    if (event.isMainFrame && allowsAppNavigation(origin, event.url)) return;
    event.preventDefault();
    if (event.isMainFrame && !ready) fail('工作站将页面重定向到了不允许的地址。');
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('context-menu', (_event, params) => {
    if (params.editFlags.canCopy && params.selectionText) {
      Menu.buildFromTemplate([{ role: 'copy', label: '复制' }]).popup({ window: current });
    }
  });
  contents.on('will-prevent-unload', event => event.preventDefault());
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame && !allowsAppNavigation(origin, url)) fail('工作站导航到了不允许的地址。');
  });
  contents.on('did-navigate', (_event, url, status) => {
    if (!allowsAppNavigation(origin, url)) fail('工作站导航到了不允许的地址。');
    else if (status >= 400) fail(`工作站界面加载失败（HTTP ${status}）。`);
  });
  contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) fail(`工作站界面加载失败（${description}）。`);
  });
  contents.on('render-process-gone', () => fail('工作站页面已退出，请重新连接。'));
  current.on('page-title-updated', event => event.preventDefault());
  if (windowChrome(process.platform)) {
    // The page drops its traffic-light inset while macOS hides the buttons in full screen.
    const notify = (fullScreen: boolean) => { if (!contents.isDestroyed()) contents.send(WINDOW_FULL_SCREEN_CHANGED, fullScreen); };
    current.on('enter-full-screen', () => notify(true));
    current.on('leave-full-screen', () => notify(false));
  }
  current.on('closed', () => {
    if (workstation !== current) return;
    workstation = ownedWindow = shownOrigin = undefined;
    showSettings();
  });
  async function load() {
    if (owned) {
      await profile.setProxy({ mode: 'direct' });
      if (workstation !== current) return;
      if (!await signInLocal(profile, () => workstation === current)) return;
    }
    if (workstation !== current) return;
    await current.loadURL(`${origin}/app/`);
    if (workstation !== current) return;
    ready = true;
    launcher?.hide();
    current.show();
  }
  void load().catch(() => fail(origin === LOCAL_ORIGIN
    ? '无法打开本地工作站界面。'
    : '工作站界面加载失败，请检查地址和 HTTPS 证书。'));
  return current;
}

void app.whenReady().then(() => {
  if (supportsLocal && !app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', () => (workstation?.isVisible() ? workstation : launcher)?.focus());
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
    connectionSettings: () => showSettings('', launcherUrl),
    reloadWorkstation: () => { if (workstation?.isVisible()) workstation.webContents.reloadIgnoringCache(); },
    updateLocalWorkstation: () => { void updateLocalWorkstation().catch(() => {}); },
    cancelLocalUpdate: () => {
      local.cancelUpdate();
      refreshUpdateMenu();
    },
  })));
  openLauncher();
  app.on('activate', () => { if (!launcher && !workstation) openLauncher(); });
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
  closeWorkstation();
  if (launcher && launcher.webContents.getURL() === launcherPage?.url) {
    launcher.webContents.send(STATUS, '正在等待本地工作站清理后退出…', true);
  }
  void cleanup.catch(error => console.error(error.message)).finally(() => app.quit());
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
