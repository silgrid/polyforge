// The client's application menu. Every label is Chinese and names the app Polyforge; roles keep their standard
// accelerators (⌘H, ⌥⌘H, ⌘Q and the edit keys).
import type { MenuItemConstructorOptions } from 'electron';

/** The name macOS shows in the app menu and the About panel. userData keeps the directory of package.json's name. */
export const APP_NAME = 'Polyforge';

type Naming = { getPath(name: 'userData'): string; setName(name: string): void; setPath(name: 'userData', path: string): void };

/**
 * Names the app APP_NAME and keeps userData where Electron put it from package.json's name ("polyforge-client"): it
 * holds the local workstation password, the theme cache and the installed Kiri runtime with its limits. Returns that
 * directory.
 */
export function nameApp(app: Naming): string {
  const userData = app.getPath('userData');
  app.setName(APP_NAME);
  app.setPath('userData', userData);
  return userData;
}

export type MenuActions = {
  /**
   * 「检查更新…」: the new-version check against the channel's signed mac manifest (app-update.ts). Absent in a package
   * without a release (no bundled host image, so no base.json version): the menu has no such item then.
   */
  checkClientUpdate?(): void;
  /**
   * 「设置…」 (⌘,, S5): the shown host page opens its 设置 (polyforgeClient.onSettingsRequest); without one that can (the
   * launcher on screen, an older host page) the launcher's host list.
   */
  openSettings(): void;
  /**
   * 「切换主机」: the launcher's host list, in the same window; the host pages stay and the local host keeps running. The
   * way to another host now that closing the window quits the app (app-quit.ts).
   */
  connectionSettings(): void;
  reloadWorkstation(): void;
  /**
   * 「检查主机更新…」, for the host shown: the local host's update (the app runs it), or a remote host's page's own
   * (its version popover). Enabled by index.ts refreshUpdateMenu: the local host's page shown, or a remote host's page
   * that said it can (onHostUpdateRequest).
   */
  updateWorkstation(): void;
  cancelLocalUpdate(): void;
};

export function applicationMenu(platform: string, actions: MenuActions): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  // macOS keeps an app's settings in its app menu; elsewhere there is no app menu, so it leads 主机.
  const settings: MenuItemConstructorOptions = { id: 'open-settings', label: '设置…', accelerator: 'CmdOrCtrl+,', click: actions.openSettings };
  return [
    ...(mac ? [{ label: APP_NAME, submenu: [
      { role: 'about', label: `关于 ${APP_NAME}` },
      // refreshUpdateMenu in index.ts relabels it while a check runs.
      ...(actions.checkClientUpdate ? [{ id: 'update-mac-client', label: '检查更新…', click: actions.checkClientUpdate }] : []),
      { type: 'separator' },
      settings,
      { type: 'separator' },
      { role: 'hide', label: `隐藏 ${APP_NAME}` },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' },
      { type: 'separator' },
      { role: 'quit', label: `退出 ${APP_NAME}` },
    ] } satisfies MenuItemConstructorOptions] : []),
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' },
    ] },
    { label: '主机', submenu: [
      ...(mac ? [] : [settings]),
      { id: 'connection-settings', label: '切换主机', click: actions.connectionSettings },
      { id: 'reload-workstation', label: '刷新主机界面', accelerator: 'CmdOrCtrl+R', click: actions.reloadWorkstation },
      { id: 'update-workstation', label: '检查主机更新…', enabled: false, accelerator: 'CommandOrControl+Shift+U',
        click: actions.updateWorkstation },
      { id: 'cancel-local-update', label: '取消本机更新', enabled: false, click: actions.cancelLocalUpdate },
      { type: 'separator' },
      // ⌘W closes the window as the red button does: the app quits (app-quit.ts).
      { role: 'close', label: '关闭窗口' },
      { role: 'quit', label: `退出 ${APP_NAME}` },
    ] },
  ];
}
