import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { MenuItemConstructorOptions } from 'electron';
import { APP_NAME, applicationMenu, nameApp } from '../src/main/app-menu.ts';
import type { MenuActions } from '../src/main/app-menu.ts';

function actions() {
  const calls: string[] = [];
  const record = (name: keyof MenuActions) => () => { calls.push(name); };
  const all: MenuActions = {
    checkClientUpdate: record('checkClientUpdate'), connectionSettings: record('connectionSettings'),
    reloadWorkstation: record('reloadWorkstation'), updateWorkstation: record('updateWorkstation'),
    cancelLocalUpdate: record('cancelLocalUpdate'),
  };
  return { all, calls };
}
const items = (menu: MenuItemConstructorOptions) => (menu.submenu as MenuItemConstructorOptions[])
  .map(item => item.type === 'separator' ? '—' : `${item.role ?? item.id}:${item.label}`);

test('the macOS app menu names Polyforge in Chinese, with 「检查更新…」 right after 「关于」', () => {
  const { all, calls } = actions();
  const menu = applicationMenu('darwin', all);
  assert.equal(APP_NAME, 'Polyforge');
  assert.deepEqual(menu.map(item => item.label), ['Polyforge', '编辑', '主机']);
  assert.deepEqual(items(menu[0]), [
    'about:关于 Polyforge', 'update-mac-client:检查更新…', '—', 'hide:隐藏 Polyforge', 'hideOthers:隐藏其他', 'unhide:全部显示',
    '—', 'quit:退出 Polyforge',
  ]);
  // Roles keep their standard accelerators: no item overrides them.
  assert.ok((menu[0].submenu as MenuItemConstructorOptions[]).every(item => item.accelerator === undefined));
  const check = (menu[0].submenu as MenuItemConstructorOptions[]).find(item => item.id === 'update-mac-client');
  (check?.click as () => void)();
  assert.deepEqual(calls, ['checkClientUpdate']);
});

test('a package without a release (no bundled base.json) has no 「检查更新…」', () => {
  const { checkClientUpdate: _check, ...rest } = actions().all;
  assert.deepEqual(items(applicationMenu('darwin', rest)[0]), [
    'about:关于 Polyforge', '—', 'hide:隐藏 Polyforge', 'hideOthers:隐藏其他', 'unhide:全部显示', '—', 'quit:退出 Polyforge',
  ]);
});

test('the edit and workstation menus keep their items; other platforms have no app menu', () => {
  const { all, calls } = actions();
  for (const platform of ['linux', 'win32']) {
    assert.deepEqual(applicationMenu(platform, all).map(item => item.label), ['编辑', '主机']);
  }
  const [edit, workstation] = applicationMenu('linux', all);
  assert.deepEqual(items(edit), ['undo:撤销', 'redo:重做', '—', 'cut:剪切', 'copy:复制', 'paste:粘贴', 'selectAll:全选']);
  assert.deepEqual(items(workstation), [
    'connection-settings:连接设置', 'reload-workstation:刷新主机界面', 'update-workstation:检查主机更新…',
    'cancel-local-update:取消本机更新', '—', 'close:关闭窗口', 'quit:退出 Polyforge',
  ]);
  for (const item of workstation.submenu as MenuItemConstructorOptions[]) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(calls, ['connectionSettings', 'reloadWorkstation', 'updateWorkstation', 'cancelLocalUpdate']);
});

test('the app is named Polyforge while userData stays in the polyforge-client directory', () => {
  // Like Electron: userData follows the app name until a path is set for it.
  const appData = '/Users/owner/Library/Application Support';
  let name = 'polyforge-client';
  let pinned: string | undefined;
  const calls: string[] = [];
  const app = {
    getPath(key: 'userData') { calls.push(`getPath:${key}`); return pinned ?? `${appData}/${name}`; },
    setName(value: string) { calls.push(`setName:${value}`); name = value; },
    setPath(key: 'userData', path: string) { calls.push(`setPath:${key}`); pinned = path; },
  };
  assert.equal(nameApp(app), `${appData}/polyforge-client`);
  assert.deepEqual(calls, ['getPath:userData', 'setName:Polyforge', 'setPath:userData']);
  assert.equal(name, APP_NAME);
  assert.equal(app.getPath('userData'), `${appData}/polyforge-client`);
});

test('package.json: the bundle and Dock name is Polyforge, the runtime name that derives userData stays polyforge-client', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  // electron-builder names Polyforge.app (CFBundleName, the Dock) and the deb's /opt/Polyforge after build.productName.
  assert.equal(pkg.build.productName, APP_NAME);
  // Electron derives app.name, and with it userData, from a top-level productName before name: there must be none.
  assert.equal(pkg.name, 'polyforge-client');
  assert.equal('productName' in pkg, false);
});
