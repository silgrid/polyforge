import { app, autoUpdater, BrowserWindow, dialog, ipcMain, Menu, powerMonitor, session, shell } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CANCEL, CONNECT, LOCAL_AVAILABILITY, LOCAL_LAUNCHER_SEARCH, LOCAL_STARTING, START_LOCAL, STATUS } from '../launcher/bridge.ts';
import type { ConnectResult } from '../launcher/bridge.ts';
import { CLIENT_APP_CHANGED, CLIENT_APP_CHECK, CLIENT_APP_INSTALL, CLIENT_APP_STATE, releasesUrl } from '../shared/client-app-bridge.ts';
import type { ClientAppState } from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, LOCAL_ORIGIN, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';
import { createClientUpdater } from './client-updater.ts';
import { LocalWorkstation } from './local-workstation.ts';
import { allowsAppNavigation, workstationOrigin } from './workstation-url.ts';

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
let launcher: BrowserWindow | undefined;
let launcherPage: { url: string; ready: Promise<void> } | undefined;
let workstation: BrowserWindow | undefined;
let shownOrigin: string | undefined;
let ownedWindow: BrowserWindow | undefined;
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
  changed() {
    refreshUpdateMenu();
    const contents = workstation?.webContents;
    if (contents && !contents.isDestroyed()) contents.send(CLIENT_APP_CHANGED, clientAppState());
  },
});

function clientAppState(): ClientAppState {
  return { version: app.getVersion(), ...clientUpdater.snapshot };
}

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
async function startLocal(): Promise<ConnectResult> {
  if (clientUpdater.installing) return { error: '客户端正在重启以安装更新。' };
  try {
    if (!await local.start()) return { error: '' };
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
function fromWorkstation(event: IpcMainInvokeEvent) {
  const contents = workstation?.webContents;
  const frame = event.senderFrame;
  return !quitting && !!contents && !contents.isDestroyed() && event.sender === contents && !!frame && frame === contents.mainFrame &&
    !!shownOrigin && allowsAppNavigation(shownOrigin, frame.url);
}
function clientAppRequest(event: IpcMainInvokeEvent, run?: () => void): ClientAppState {
  if (!fromWorkstation(event)) throw new Error('此页面无权读取 Client App 版本。');
  if (run && !local.updating) run();
  return clientAppState();
}
ipcMain.handle(CLIENT_APP_STATE, event => clientAppRequest(event));
ipcMain.handle(CLIENT_APP_CHECK, event => clientAppRequest(event, () => clientUpdater.check({ quiet: true })));
ipcMain.handle(CLIENT_APP_INSTALL, event => clientAppRequest(event, () => clientUpdater.install()));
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
    client.label = clientUpdater.ready ? '安装已下载的客户端更新…' : clientUpdater.busy ? '正在检查客户端更新…' : '检查客户端更新…';
  }
}

async function updateLocalWorkstation() {
  const current = ownedWindow;
  if (!current || quitting || !local.running || local.updating || clientUpdater.busy) return;
  const result = await local.update(async (version, signal, kind) => {
    const answer = await dialog.showMessageBox(current, {
      type: 'question', message: `更新本地工作站到 ${version}？`,
      detail: kind === 'bundle'
        ? '本地工作站会验证并安装签名 Bundle，期间服务可能短暂中断。开始更新后，客户端会等待更新或回滚结果。'
        : '客户端会下载签名归档、复制当前卷，并在切换时短暂中断本地工作站。切换开始后会等待结果。',
      buttons: ['取消', '下载并更新'], defaultId: 0, cancelId: 0, signal,
    });
    return answer.response === 1 && current === ownedWindow && !quitting;
  }, text => {
    if (current === ownedWindow) current.setTitle(`Polyforge Client — ${text}`);
    refreshUpdateMenu();
  });
  refreshUpdateMenu();
  if (quitting || current !== ownedWindow) return;
  if (result.status === 'recovery-required') {
    showSettings(result.message);
    return;
  }
  let parent = current;
  if (result.status === 'switched' || result.status === 'rolled-back') {
    try { parent = openWorkstation(LOCAL_ORIGIN, true); }
    catch { showSettings(result.message); return; }
    // Wait for the recreated window before attaching the native result dialog.
    if (!parent.isVisible()) {
      const updated = parent;
      updated.once('show', () => {
        if (!quitting && ownedWindow === updated) {
          void dialog.showMessageBox(updated, { message: result.message }).catch(() => {});
        }
      });
      return;
    }
  } else {
    current.setTitle(`Polyforge Client — ${LOCAL_ORIGIN}`);
  }
  if (result.message) await dialog.showMessageBox(parent, { message: result.message });
}

function closeWorkstation() {
  const current = workstation;
  workstation = ownedWindow = shownOrigin = undefined;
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
    title: 'Polyforge Client',
    webPreferences: { ...isolatedPreferences, preload: join(__dirname, '../preload/index.js') },
  });
  launcher = current;
  const contents = current.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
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

function openWorkstation(origin: string, owned = false) {
  closeWorkstation();
  const profile = workstationSession(origin, owned);
  const current = new BrowserWindow({
    width: 1280, height: 840, minWidth: 600, minHeight: 460, show: false,
    title: `Polyforge Client — ${origin}`,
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
  current.on('closed', () => {
    if (workstation !== current) return;
    workstation = ownedWindow = shownOrigin = undefined;
    showSettings();
  });
  async function load() {
    if (owned) {
      await profile.setProxy({ mode: 'direct' });
      if (workstation !== current) return;
      const value = await local.sessionToken();
      if (workstation !== current) return;
      await profile.cookies.set({ url: LOCAL_ORIGIN, name: 'pi_web_session', value, path: '/', httpOnly: true, sameSite: 'strict' });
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
  app.on('session-created', profile => {
    profile.on('will-download', event => event.preventDefault());
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: app.name, submenu: [
      { role: 'about' as const },
      ...(clientUpdater.available ? [{ id: 'update-mac-client', label: '检查客户端更新…', click: () => {
        if (!quitting && !local.updating) clientUpdater.check();
      } }] : []),
      { type: 'separator' as const },
      { role: 'hide' as const },
      { role: 'hideOthers' as const },
      { role: 'unhide' as const },
      { type: 'separator' as const },
      { role: 'quit' as const },
    ] }] : []),
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' },
    ] },
    { label: '工作站', submenu: [
      { id: 'connection-settings', label: '连接设置', accelerator: 'CmdOrCtrl+,', click: () => showSettings('', launcherUrl) },
      { id: 'reload-workstation', label: '刷新工作站界面', accelerator: 'CmdOrCtrl+R', click: () => {
        if (workstation?.isVisible()) workstation.webContents.reloadIgnoringCache();
      } },
      { id: 'update-local-workstation', label: '检查本地工作站更新…', enabled: false, accelerator: 'CommandOrControl+Shift+U', click: () => {
        void updateLocalWorkstation().catch(() => {});
      } },
      { id: 'cancel-local-update', label: '取消本地工作站更新', enabled: false, click: () => {
        local.cancelUpdate();
        refreshUpdateMenu();
      } },
      { type: 'separator' },
      { role: 'close', label: '关闭窗口' },
      { role: 'quit', label: '退出 Polyforge Client' },
    ] },
  ]));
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
