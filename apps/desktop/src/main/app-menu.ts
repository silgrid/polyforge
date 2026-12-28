import type { MenuItemConstructorOptions } from 'electron';

export const APP_NAME = 'Polyforge';

/** A package with its own top-level productName ("Polyforge Dev") keeps it. */
export function appDisplayName(current: string): string {
  return current === 'polyforge-client' ? APP_NAME : current;
}

type Naming = {
  getName?(): string;
  getPath(name: 'userData'): string;
  setName(name: string): void;
  setPath(name: 'userData', path: string): void;
};

/** Renames the app but pins userData where Electron put it: it holds the theme cache, the remote hosts and their keys. */
export function nameApp(app: Naming): string {
  const userData = app.getPath('userData');
  app.setName(appDisplayName(app.getName?.() ?? 'polyforge-client'));
  app.setPath('userData', userData);
  return userData;
}

export type MenuActions = {
    /** Absent in a package without a release: the menu has no such item then. */
  checkClientUpdate?(): void;
    /** The shown page's 设置; without a page that can open it, the launcher's host list. */
  openSettings(): void;
    /** 「切换主机」: the launcher's host list; the host pages stay. */
  connectionSettings(): void;
  reloadWorkstation(): void;
};

export function applicationMenu(platform: string, actions: MenuActions, name: string = APP_NAME): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
    // Only macOS has an app menu; elsewhere the item leads 主机.
  const settings: MenuItemConstructorOptions = { id: 'open-settings', label: '设置…', accelerator: 'CmdOrCtrl+,', click: actions.openSettings };
  return [
    ...(mac ? [{ label: name, submenu: [
      { role: 'about', label: `关于 ${name}` },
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
            // Closing the window quits the app or, in the background mode, keeps it in the menu bar (app-quit.ts).
      { role: 'close', label: '关闭窗口' },
      { role: 'quit', label: `退出 ${name}` },
    ] },
  ];
}
