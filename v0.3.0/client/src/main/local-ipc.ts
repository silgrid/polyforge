// The owned local workstation page's file actions: show a workspace read-only in Finder (Kiri's ~/Kiri mount) and
// export the data volumes; and this Mac's Kiri limits: read, save, restart to apply. Same sender rule as
// UPDATE_LOCAL_WORKSTATION: only the owned window's main frame on the local entry URL, while the host runs and the app
// is not quitting.
import { lstat } from 'node:fs/promises';
import { app, dialog, ipcMain, shell } from 'electron';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  EXPORT_LOCAL_DATA, isLocalWorkstationEntry, LOCAL_EXPORT_PROGRESS, LOCAL_ORIGIN, LOCAL_RESOURCES, RESTART_LOCAL,
  REVEAL_LOCAL_EXPORT, REVEAL_LOCAL_WORKSPACE, SET_LOCAL_RESOURCES,
} from '../shared/local-workstation-bridge.ts';
import type {
  LocalExportResult, LocalResources, LocalResourcesSaveResult, LocalRestartResult,
} from '../shared/local-workstation-bridge.ts';
import { LOCAL_EXPORT_BUSY, workspaceName } from './local-data.ts';
import { retryUntil } from './local-update.ts';
import type { LocalWorkstation } from './local-workstation.ts';

const refused = '此页面无权访问本机。';

/**
 * Signs in to the local host and stores the login in `profile`, the local window's memory-only partition, unless
 * `wanted()` has turned false meanwhile. Resolves whether it stored the login. The one place the local login is
 * written: opening the local window, an update that restarted the service (index.ts) and 「重启本机」 below.
 */
export async function signInLocal(local: LocalWorkstation, profile: Electron.Session, wanted: () => boolean) {
  const value = await local.sessionToken();
  if (!wanted()) return false;
  await profile.cookies.set({ url: LOCAL_ORIGIN, name: 'pi_web_session', value, path: '/', httpOnly: true, sameSite: 'strict' });
  return true;
}

/** `owned` returns the owned local workstation window, or undefined while the app quits. */
export function registerLocalIpc(local: LocalWorkstation, owned: () => BrowserWindow | undefined) {
  // The backups exported since the app started: the only files the page may select in Finder.
  const exported = new Set<string>();
  function ownedSender(event: IpcMainInvokeEvent) {
    const current = owned();
    if (!local.running || !current || current.isDestroyed()) throw new Error(refused);
    const contents = current.webContents;
    const frame = event.senderFrame;
    if (event.sender !== contents || !frame || frame !== contents.mainFrame || !isLocalWorkstationEntry(frame.url)) {
      throw new Error(refused);
    }
    return current;
  }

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
    const picked = await dialog.showOpenDialog(current, {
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

  ipcMain.handle(RESTART_LOCAL, async (event): Promise<LocalRestartResult> => {
    const current = ownedSender(event);
    const result = await local.restart();
    if (!result.ok) return result;
    // As after an update that restarted the service (index.ts): sign in again into the window's partition, then reload
    // the page on the new container.
    const contents = current.webContents;
    const stale = () => owned() !== current || current.isDestroyed() || !local.running;
    try {
      if (!await retryUntil(() => signInLocal(local, contents.session, () => !stale()), stale) || stale()) return result;
    } catch { return { ok: false, message: '本机已重启，但无法登录。请重新打开本机。' }; }
    contents.reloadIgnoringCache();
    return result;
  });
}
