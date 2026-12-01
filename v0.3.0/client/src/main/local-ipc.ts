// The owned local workstation page's file actions: show a workspace read-only in Finder (Kiri's ~/Kiri mount) and
// export the data volumes. Same sender rule as UPDATE_LOCAL_WORKSTATION: only the owned window's main frame on the
// local entry URL, while the host runs and the app is not quitting.
import { lstat } from 'node:fs/promises';
import { app, dialog, ipcMain, shell } from 'electron';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  EXPORT_LOCAL_DATA, isLocalWorkstationEntry, LOCAL_EXPORT_PROGRESS, REVEAL_LOCAL_EXPORT, REVEAL_LOCAL_WORKSPACE,
} from '../shared/local-workstation-bridge.ts';
import type { LocalExportResult } from '../shared/local-workstation-bridge.ts';
import { LOCAL_EXPORT_BUSY, workspaceName } from './local-data.ts';
import type { LocalWorkstation } from './local-workstation.ts';

const refused = '此页面无权访问本机。';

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
}
