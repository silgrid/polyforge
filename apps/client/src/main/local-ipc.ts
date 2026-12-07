// The owned local workstation page's requests: its update; its file actions (show a workspace read-only in Finder,
// Kiri's ~/Kiri mount, and export the data volumes); this Mac's Kiri limits (read, save, restart to apply); and how its
// host runs (the run mode and the login item: read, save, restart the container to apply). Step agents never reach
// these: they are the Mac app's IPC, not a station or AIHub route. One
// sender rule for all: only the owned page's main frame on the local entry URL, while it is shown, the host runs and
// the app is not quitting.
import { lstat } from 'node:fs/promises';
import { app, clipboard, dialog, ipcMain, shell } from 'electron';
import type { BaseWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import {
  CHECK_APP_UPDATE, COPY_LOCAL_HOST_KEY, EXPORT_LOCAL_DATA, LOCAL_EXPORT_PROGRESS, LOCAL_HOST_KEY, LOCAL_HOST_MODE, LOCAL_ORIGIN, LOCAL_RESOURCES,
  RESTART_LOCAL, REVEAL_LOCAL_EXPORT, REVEAL_LOCAL_WORKSPACE, SET_LOCAL_HOST_MODE, SET_LOCAL_RESOURCES, UPDATE_LOCAL_WORKSTATION,
  UPGRADE_LOCAL_IMAGE,
} from '../shared/local-workstation-bridge.ts';
import type {
  AppUpdateCheck, LocalExportResult, LocalHostModeChange, LocalHostModeSaveResult, LocalHostModeState, LocalResources,
  LocalResourcesSaveResult, LocalRestartResult,
} from '../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { describeHostMode, hostModeIssue, readHostMode, readLoginItem, saveHostMode, writeLoginItem } from './host-mode.ts';
import { LOCAL_EXPORT_BUSY, workspaceName } from './local-data.ts';
import { localHostKey, ownedLocalSender, storedHostKey } from './local-host-key.ts';
import { retryUntil } from './local-update.ts';
import type { LocalWorkstation } from './local-workstation.ts';

const refused = '此页面无权访问本机。';

/**
 * Signs in to the local host and stores the login in `profile`, the local page's memory-only partition, unless
 * `wanted()` has turned false meanwhile. Resolves whether it stored the login. The one place the local login is
 * written: opening the local page, an update that restarted the service (index.ts) and 「重启本机」 below.
 */
export async function signInLocal(local: LocalWorkstation, profile: Electron.Session, wanted: () => boolean) {
  const value = await local.sessionToken();
  if (!wanted()) return false;
  await profile.cookies.set({ url: LOCAL_ORIGIN, name: 'pi_web_session', value, path: '/', httpOnly: true, sameSite: 'strict' });
  return true;
}

/**
 * After the local service restarted (an update, 「重启本机」): signs the page's partition in again, retrying until the
 * service answers, then runs `beforeReload` and reloads the page on the new service. Does nothing more once `stale()`
 * holds; rejects when it cannot sign in.
 */
export async function reloadSignedIn(local: LocalWorkstation, contents: WebContents, stale: () => boolean,
  beforeReload?: () => void): Promise<void> {
  if (!await retryUntil(() => signInLocal(local, contents.session, () => !stale()), stale) || stale()) return;
  beforeReload?.();
  contents.reloadIgnoringCache();
}

/** The owned local workstation page and the window it shows in (its dialogs' parent). */
type OwnedPage = { contents: WebContents; window: BaseWindow };

/**
 * `owned` returns the owned local workstation page while it is the one shown, else undefined; `update` runs the local
 * host's update for that page (index.ts); `checkApp` the menu's 「检查更新…」 (app-update.ts); `upgradeImage` Settings →
 * 主机 →「升级镜像」 on this Mac (index.ts: the channel's arm64 base, MACSPLIT); `restarted` hears that a restart ended
 * (index.ts: the menu bar follows the mode the host runs with now).
 */
export function registerLocalIpc(local: LocalWorkstation, owned: () => OwnedPage | undefined, update: () => Promise<void>,
  checkApp: () => Promise<AppUpdateCheck> = async () => ({ status: 'unavailable' }), upgradeImage: () => Promise<void> = async () => {},
  restarted: () => void = () => {}): { clearHostKey(): Promise<void> } {
  // The backups exported since the app started: the only files the page may select in Finder.
  const exported = new Set<string>();
  function ownedSender(event: IpcMainInvokeEvent, refusal = refused) {
    return ownedLocalSender(event, owned(), local.running, refusal);
  }

  // 本机's host key (Settings → 主机): the password this host runs with, read only (storedHostKey); only for this page.
  const hostKey = localHostKey<IpcMainInvokeEvent>({
    allowed: event => { ownedSender(event, '此页面无权查看本机的主机密钥。'); },
    secret: () => storedHostKey(app.getPath('userData')),
    clipboard,
  });
  ipcMain.handle(LOCAL_HOST_KEY, event => hostKey.reveal(event));
  ipcMain.handle(COPY_LOCAL_HOST_KEY, event => hostKey.copy(event));
  app.on('will-quit', () => { void hostKey.clearClipboard(); });

  ipcMain.handle(UPDATE_LOCAL_WORKSTATION, event => {
    ownedSender(event, '此页面无权更新本机。');
    return update();
  });

  ipcMain.handle(CHECK_APP_UPDATE, (event): Promise<AppUpdateCheck> => {
    ownedSender(event, '此页面无权检查应用更新。');
    return checkApp();
  });

  ipcMain.handle(UPGRADE_LOCAL_IMAGE, event => {
    ownedSender(event, '此页面无权升级本机镜像。');
    return upgradeImage();
  });

  ipcMain.handle(REVEAL_LOCAL_WORKSPACE, async (event, name: unknown): Promise<boolean> => {
    ownedSender(event);
    if (!workspaceName(name)) return false;
    // Read at call time: Kiri mounts ~/Kiri in the user's home.
    const folder = await local.workspaceFolder(app.getPath('home'), name);
    return !!folder && await shell.openPath(folder) === '';
  });

  ipcMain.handle(EXPORT_LOCAL_DATA, async (event): Promise<LocalExportResult> => {
    const current = ownedSender(event);
    if (!local.canExport) return { ok: false, message: LOCAL_EXPORT_BUSY };
    const picked = await dialog.showOpenDialog(current.window, {
      title: '导出数据', message: '选择保存备份的文件夹。备份包含登录凭据和密钥，请妥善保管。', buttonLabel: '导出到这里',
      defaultPath: app.getPath('documents'), properties: ['openDirectory', 'createDirectory'],
    });
    const folder = picked.filePaths[0];
    if (picked.canceled || !folder) return { ok: false, canceled: true };
    ownedSender(event);
    const contents = event.sender;
    const result = await local.exportData(app.getPath('home'), folder, phase => {
      if (!contents.isDestroyed()) contents.send(LOCAL_EXPORT_PROGRESS, phase);
    });
    if (result.ok) exported.add(result.file);
    return result;
  });

  ipcMain.handle(REVEAL_LOCAL_EXPORT, async (event, file: unknown): Promise<boolean> => {
    ownedSender(event);
    if (typeof file !== 'string' || !exported.has(file) || !(await lstat(file).catch(() => undefined))?.isFile()) return false;
    shell.showItemInFolder(file);
    return true;
  });

  ipcMain.handle(LOCAL_RESOURCES, (event): Promise<LocalResources> => {
    ownedSender(event);
    return local.resources();
  });

  ipcMain.handle(SET_LOCAL_RESOURCES, (event, limits: unknown): Promise<LocalResourcesSaveResult> => {
    ownedSender(event);
    return local.saveResources(limits);
  });

  ipcMain.handle(LOCAL_HOST_MODE, async (event): Promise<LocalHostModeState> => {
    ownedSender(event);
    return describeHostMode(await readHostMode(app.getPath('userData')), local.mode, readLoginItem(app));
  });

  ipcMain.handle(SET_LOCAL_HOST_MODE, async (event, change: unknown): Promise<LocalHostModeSaveResult> => {
    ownedSender(event);
    const issue = hostModeIssue(change);
    if (issue) return { ok: false, message: issue };
    const { mode, openAtLogin } = change as LocalHostModeChange;
    try {
      await saveHostMode(app.getPath('userData'), mode);
      writeLoginItem(app, openAtLogin);
    } catch { return { ok: false, message: WORKSTATION_COPY.hostMode.saveFailed }; }
    return { ok: true };
  });

  // 「重启本机」 for new limits restarts the bundled engine too; 'mode' (restartForMode) only the container.
  ipcMain.handle(RESTART_LOCAL, async (event, what: unknown): Promise<LocalRestartResult> => {
    const current = ownedSender(event);
    const result = await local.restart({ engine: what !== 'mode' });
    restarted();
    if (!result.ok) return result;
    const { contents } = current;
    try { await reloadSignedIn(local, contents, () => owned()?.contents !== contents || contents.isDestroyed() || !local.running); }
    catch { return { ok: false, message: '本机已重启，但无法登录。请重新打开本机。' }; }
    return result;
  });
  // The quit's 「强制退出」 (app-quit.ts) exits without will-quit: it clears the copied key through this first.
  return { clearHostKey: () => hostKey.clearClipboard() };
}
