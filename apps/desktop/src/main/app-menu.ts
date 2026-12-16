// The client's application menu. Every label is Chinese and names the app; roles keep their standard accelerators
// (⌘H, ⌥⌘H, ⌘Q and the edit keys).
import type { MenuItemConstructorOptions } from 'electron';

/** The name the channel packages show in the app menu and the About panel. */
export const APP_NAME = 'Polyforge';

/**
 * The app's display name: a package whose Electron name is the package name ("polyforge-client") is Polyforge; a
 * package carrying its own top-level productName (the local dev client, "Polyforge Dev") keeps it.
 */
export function appDisplayName(current: string): string {
  return current === 'polyforge-client' ? APP_NAME : current;
}

type Naming = {
  getName?(): string;
  getPath(name: 'userData'): string;
  setName(name: string): void;
  setPath(name: 'userData', path: string): void;
};

/**
 * Names the app its display name and keeps userData where Electron put it (the directory of package.json's productName,
 * else its name): it holds the theme cache, the remote hosts and their keys. Returns that directory.
 */
export function nameApp(app: Naming): string {
  const userData = app.getPath('userData');
  app.setName(appDisplayName(app.getName?.() ?? 'polyforge-client'));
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
   * 「切换主机」: the launcher's host list, in the same window; the host pages stay. The
   * way to another host now that closing the window quits the app (app-quit.ts).
   */
  connectionSettings(): void;
  reloadWorkstation(): void;
};

export function applicationMenu(platform: string, actions: MenuActions, name: string = APP_NAME): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  // macOS keeps an app's settings in its app menu; elsewhere there is no app menu, so it leads 主机.
  const settings: MenuItemConstructorOptions = { id: 'open-settings', label: '设置…', accelerator: 'CmdOrCtrl+,', click: actions.openSettings };
  return [
    ...(mac ? [{ label: name, submenu: [
      { role: 'about', label: `关于 ${name}` },
      // refreshUpdateMenu in index.ts relabels it while a check runs.
      ...(actions.checkClientUpdate ? [{ id: 'update-mac-client', label: '检查更新…', click: actions.checkClientUpdate }] : []),
      { type: 'separator' },
      settings,
      { type: 'separator' },
      { role: 'hide', label: `隐藏 ${name}` },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' },
      { type: 'separator' },
      { role: 'quit', label: `退出 ${name}` },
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
      { type: 'separator' },
      // ⌘W closes the window as the red button does: the app quits (app-quit.ts).
      { role: 'close', label: '关闭窗口' },
      { role: 'quit', label: `退出 ${name}` },
    ] },
  ];
}
