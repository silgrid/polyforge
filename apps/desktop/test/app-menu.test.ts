import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { MenuItemConstructorOptions } from 'electron';
import { APP_NAME, appDisplayName, applicationMenu, nameApp } from '../src/main/app-menu.ts';
import type { MenuActions } from '../src/main/app-menu.ts';

function actions() {
  const calls: string[] = [];
  const record = (name: keyof MenuActions) => () => { calls.push(name); };
  const all: MenuActions = {
    checkClientUpdate: record('checkClientUpdate'), openSettings: record('openSettings'), connectionSettings: record('connectionSettings'),
    reloadWorkstation: record('reloadWorkstation'),
  };
  return { all, calls };
}
const items = (menu: MenuItemConstructorOptions) => (menu.submenu as MenuItemConstructorOptions[])
  .map(item => item.type === 'separator' ? '—' : `${item.role ?? item.id}:${item.label}`);

test('the macOS app menu names Polyforge in Chinese, with 「检查更新…」 right after 「关于」 and 「设置…」 (⌘,) after them', () => {
  const { all, calls } = actions();
  const menu = applicationMenu('darwin', all);
  assert.equal(APP_NAME, 'Polyforge');
  assert.deepEqual(menu.map(item => item.label), ['Polyforge', '编辑', '主机']);
  assert.deepEqual(items(menu[0]), [
    'about:关于 Polyforge', 'update-mac-client:检查更新…', '—', 'open-settings:设置…', '—', 'hide:隐藏 Polyforge', 'hideOthers:隐藏其他',
    'unhide:全部显示', '—', 'quit:退出 Polyforge',
  ]);
  const entries = menu[0].submenu as MenuItemConstructorOptions[];
  // Roles keep their standard accelerators: no role item overrides them. ⌘, opens 设置 (S5), as macOS apps do.
  assert.ok(entries.filter(item => item.role).every(item => item.accelerator === undefined));
  assert.equal(entries.find(item => item.id === 'open-settings')?.accelerator, 'CmdOrCtrl+,');
  (entries.find(item => item.id === 'update-mac-client')?.click as () => void)();
  (entries.find(item => item.id === 'open-settings')?.click as () => void)();
  assert.deepEqual(calls, ['checkClientUpdate', 'openSettings']);
  // ⌘, is 设置's alone: the host list does not take it.
  const host = menu[2].submenu as MenuItemConstructorOptions[];
  assert.deepEqual(host.filter(item => item.accelerator === 'CmdOrCtrl+,').map(item => item.id), []);
});

test('a package without a release (no bundled base.json) has no 「检查更新…」', () => {
  const { checkClientUpdate: _check, ...rest } = actions().all;
  assert.deepEqual(items(applicationMenu('darwin', rest)[0]), [
    'about:关于 Polyforge', '—', 'open-settings:设置…', '—', 'hide:隐藏 Polyforge', 'hideOthers:隐藏其他', 'unhide:全部显示', '—',
    'quit:退出 Polyforge',
  ]);
});

test('the edit and workstation menus keep their items; other platforms have no app menu, so 「设置…」 (Ctrl+,) leads the 主机 menu', () => {
  const { all, calls } = actions();
  for (const platform of ['linux', 'win32']) {
    assert.deepEqual(applicationMenu(platform, all).map(item => item.label), ['编辑', '主机']);
  }
  const [edit, workstation] = applicationMenu('linux', all);
  assert.deepEqual(items(edit), ['undo:撤销', 'redo:重做', '—', 'cut:剪切', 'copy:复制', 'paste:粘贴', 'selectAll:全选']);
  assert.deepEqual(items(workstation), [
    'open-settings:设置…', 'connection-settings:切换主机', 'reload-workstation:刷新主机界面',
    '—', 'close:关闭窗口', 'quit:退出 Polyforge',
  ]);
  for (const item of workstation.submenu as MenuItemConstructorOptions[]) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(calls, ['openSettings', 'connectionSettings', 'reloadWorkstation']);
  const entries = workstation.submenu as MenuItemConstructorOptions[];
  assert.equal(entries.find(item => item.id === 'open-settings')?.accelerator, 'CmdOrCtrl+,');
  assert.equal(entries.find(item => item.id === 'connection-settings')?.accelerator, undefined);
  // On macOS the 主机 menu has the host list and no 「设置…」 of its own (the app menu has it).
  assert.deepEqual(items(applicationMenu('darwin', all)[2]).slice(0, 2), ['connection-settings:切换主机', 'reload-workstation:刷新主机界面']);
});

test('the macOS About panel is configured with the full release version rather than only the numeric bundle version', () => {
  const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  assert.match(source, /app\.setAboutPanelOptions\(\{ applicationName: appName, applicationVersion: clientVersion, version: '' \}\)/);
});

test('the app is named Polyforge while userData stays in the polyforge-client directory', () => {
  // Like Electron: userData follows the app name until a path is set for it.
  const appData = '/Users/owner/Library/Application Support';
  let name = 'polyforge-client';
  let pinned: string | undefined;
  const calls: string[] = [];
  const app = {
    getName() { calls.push('getName'); return name; },
    getPath(key: 'userData') { calls.push(`getPath:${key}`); return pinned ?? `${appData}/${name}`; },
    setName(value: string) { calls.push(`setName:${value}`); name = value; },
    setPath(key: 'userData', path: string) { calls.push(`setPath:${key}`); pinned = path; },
  };
  assert.equal(nameApp(app), `${appData}/polyforge-client`);
  assert.deepEqual(calls, ['getPath:userData', 'getName', 'setName:Polyforge', 'setPath:userData']);
  assert.equal(name, APP_NAME);
  assert.equal(app.getPath('userData'), `${appData}/polyforge-client`);
});

test('the dev client keeps its own display name and userData directory, and its menus name it', () => {
  // The packaged dev app carries top-level productName Polyforge Dev, so Electron's app name and userData use it.
  const appData = '/Users/owner/Library/Application Support';
  let name = 'Polyforge Dev';
  let pinned: string | undefined;
  const app = {
    getName() { return name; },
    getPath() { return pinned ?? `${appData}/${name}`; },
    setName(value: string) { name = value; },
    setPath(_key: 'userData', path: string) { pinned = path; },
  };
  assert.equal(appDisplayName('polyforge-client'), 'Polyforge');
  assert.equal(appDisplayName('Polyforge Dev'), 'Polyforge Dev');
  assert.equal(nameApp(app), `${appData}/Polyforge Dev`);
  assert.equal(name, 'Polyforge Dev');
  const menu = applicationMenu('darwin', actions().all, 'Polyforge Dev');
  assert.equal(menu[0].label, 'Polyforge Dev');
  assert.deepEqual(items(menu[0]).slice(0, 1), ['about:关于 Polyforge Dev']);
  assert.ok(items(menu[0]).includes('quit:退出 Polyforge Dev'));
});

test('package.json: the bundle and Dock name is Polyforge, the runtime name that derives userData stays polyforge-client', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  // electron-builder uses build.productName for Polyforge.app and its Dock name.
  assert.equal(pkg.build.appId, 'dev.polyforge.client');
  assert.equal(pkg.build.productName, APP_NAME);
  // Electron derives app.name, and with it userData, from a top-level productName before name: there must be none.
  assert.equal(pkg.name, 'polyforge-client');
  assert.equal('productName' in pkg, false);
});
