# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: apps/desktop/test/native-manage.spec.ts >> the access and AIHub sections save the address with its rotation and run the snapshot actions behind the danger gate
- Location: apps/desktop/test/native-manage.spec.ts:118:1

# Error details

```
TypeError: apiRequestContext.post: Invalid URL
```

# Test source

```ts
  1   | // The manage window of a native remote Linux host (renderer/settings/NativeManageWindow.tsx): the host list's ⋯ and
  2   | // the launcher's 管理（SSH） entries, the five sections' operations over the nativeActions stub, the danger gates and
  3   | // the operation progress's three shapes. The fixture stubs follow native-first-use.spec.ts's shapes.
  4   | import { mkdtemp, rm } from 'node:fs/promises';
  5   | import { tmpdir } from 'node:os';
  6   | import { join } from 'node:path';
  7   | import { expect, test } from '@playwright/test';
  8   | import type { Page } from '@playwright/test';
  9   | import { viteHarness } from './vite-harness.ts';
  10  | 
  11  | /**
  12  |  * The page's polyforgeClient stub: two host rows (the native one with a saved SSH target), the action log on
  13  |  * window.nativeActions, and window.setMode / setAfter driving what poll and the operation starts answer.
  14  |  */
  15  | export function pageStub({ manage }: { manage: Record<string, unknown> }) {
  16  |   const noop = () => {};
  17  |   const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture-host' };
  18  |   const calls: unknown[] = [];
  19  |   const actions: unknown[] = [];
  20  |   let mode = '';
  21  |   let after = 'committed';
  22  |   const busy = { kind: 'upgrade', client: '另一台电脑', startedAt: '12-16 10:00', step: 'start', phase: 'running', id: 'op-1', attempt: 1, pid: 1234, events: [] };
  23  |   const rows = [
  24  |     { id: 'r-native', local: false, name: 'box', origin: 'https://203.0.113.10:8443', current: false, status: 'online' },
  25  |     { id: 'r-docker', local: false, name: 'docker-host', origin: 'https://198.51.100.20', current: false, status: 'online' },
  26  |   ];
  27  |   Object.assign(window, { setupCalls: calls, nativeActions: actions,
  28  |     setMode: (value: string) => { mode = value; }, setAfter: (value: string) => { after = value; }, polyforgeClient: {
  29  |     workstations: {
  30  |       list: async () => rows,
  31  |       refresh: async () => rows, onChange: noop, generateKey: noop, test: noop, add: noop, open: noop, update: noop,
  32  |       remove: noop, signInAgain: noop,
  33  |     },
  34  |     remoteInstall: {
  35  |       identity: async () => ({ publicKey: 'ssh-ed25519 fixture-public-key' }),
  36  |       targets: async () => ({ 'r-native': { host: '203.0.113.10', port: 22022, user: 'root' } }),
  37  |       connect: async (input: unknown) => { calls.push(input); return { ok: true, session: 'host-session', hostKey, keyAdded: false }; },
  38  |       close: async (id: string) => { calls.push(id); },
  39  |     },
  40  |     nativeRemote: {
  41  |       available: async () => true,
  42  |       action: async (_id: string, input: { action: string }) => {
  43  |         actions.push(input);
  44  |         if (input.action === 'poll') return { ok: true, progress: mode === 'busy'
  45  |           ? { status: 'blocked', busy, events: [] }
  46  |           : mode === 'interrupted'
  47  |             ? { status: 'blocked', interrupted: true, busy: { ...busy, kind: 'install', id: 'op-2', release: '0.3.0-rc.5' }, events: [] }
  48  |             : mode === 'running' ? { status: 'running', events: [{ step: 'claim', ev: 'start', t: '2026-12-16T10:00:00Z' }] } : null };
  49  |         if (input.action === 'check') return { ok: true, check: { checks: [], versions: ['0.3.0-rc.6'], installed: '0.3.0-rc.5',
  50  |           previous: { version: '0.3.0-rc.4', current: '0.3.0-rc.5', snapshot: 'snap-previous' } } };
  51  |         if (input.action === 'check-uninstall') return { ok: true, manage };
  52  |         // Every operation's own reply: a committed end, or an ordinary uninstall waiting for its sudo continuation.
  53  |         return { ok: true, progress: after === 'sudo-wait' ? { status: 'waiting', needsSudo: true, events: [] }
  54  |           : { status: 'committed', events: [{ step: 'verify', ev: 'done', t: '2026-12-16T10:00:00Z' }] } };
  55  |       },
  56  |     },
  57  |   } });
  58  | }
  59  | 
  60  | /** The connected manage window of host box: signed in, its row's ⋯ clicked, the SSH half already passed. */
  61  | async function openManagedWindow(page: Page, manage: Record<string, unknown>, user?: string) {
  62  |   await page.addInitScript(pageStub, { manage });
> 63  |   expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
      |                              ^ TypeError: apiRequestContext.post: Invalid URL
  64  |   expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  65  |   await page.goto('/');
  66  |   await page.locator('.shell-station-menu > summary').click();
  67  |   await page.getByRole('button', { name: '管理 box…' }).click();
  68  |   const dialog = page.getByRole('dialog', { name: '管理 box' });
  69  |   await expect(dialog).toBeVisible();
  70  |   await expect(dialog.getByLabel('SSH 地址')).toHaveValue('203.0.113.10');
  71  |   if (user) await dialog.getByLabel('SSH 账户').fill(user);
  72  |   await dialog.getByRole('button', { name: '通过 SSH 连接' }).click();
  73  |   await expect(dialog.getByRole('region', { name: '概览' })).toBeVisible();
  74  |   return dialog;
  75  | }
  76  | 
  77  | const installedManage = { version: '0.3.0-rc.5', hostname: 'box', snapshots: ['20261211T093210Z-a'], origin: 'https://203.0.113.7:8443' };
  78  | 
  79  | test('the host list\'s 管理 opens the manage window for a saved SSH target and 设置 for a row without one', async ({ page }) => {
  80  |   const dialog = await openManagedWindow(page, installedManage);
  81  |   // 概览：the row the window opened from was online; the SSH line names the saved target.
  82  |   const overview = dialog.getByRole('region', { name: '概览' });
  83  |   await expect(overview).toContainText('运行中');
  84  |   await expect(overview).toContainText('0.3.0-rc.5');
  85  |   await expect(overview).toContainText('root@203.0.113.10:22022');
  86  |   // 版本：the candidate above the installed release, and the recorded previous one.
  87  |   await dialog.getByRole('button', { name: '版本', exact: true }).click();
  88  |   const version = dialog.getByRole('region', { name: '版本' });
  89  |   await expect(version).toContainText('有新版本 0.3.0-rc.6');
  90  |   await version.getByRole('button', { name: '升级' }).click();
  91  |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  92  |     { action: 'start', start: { kind: 'upgrade', version: '0.3.0-rc.6' } });
  93  |   await version.getByRole('button', { name: '回到上一版 0.3.0-rc.4' }).click();
  94  |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  95  |     { action: 'start', start: { kind: 'rollback', previous: { version: '0.3.0-rc.4', current: '0.3.0-rc.5', snapshot: 'snap-previous' } } });
  96  |   // 卸载：保留数据 needs no retyped host name, 删除数据 does.
  97  |   await dialog.getByRole('button', { name: '卸载', exact: true }).click();
  98  |   const uninstall = dialog.getByRole('region', { name: '卸载' });
  99  |   await uninstall.getByRole('button', { name: '卸载，保留数据' }).click();
  100 |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  101 |     { action: 'uninstall', version: '0.3.0-rc.5' });
  102 |   const remove = uninstall.getByRole('button', { name: '卸载并删除数据…' });
  103 |   await expect(remove).toBeDisabled();
  104 |   await uninstall.getByLabel('输入主机名 box 以启用删除操作').fill('bo');
  105 |   await expect(remove).toBeDisabled();
  106 |   await uninstall.getByLabel('输入主机名 box 以启用删除操作').fill('box');
  107 |   await remove.click();
  108 |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  109 |     { action: 'uninstall', version: '0.3.0-rc.5', deleteData: true });
  110 |   // A row without a saved SSH target keeps going to that host's page in 设置.
  111 |   await dialog.getByRole('button', { name: '关闭' }).click();
  112 |   await page.locator('.shell-station-menu > summary').click();
  113 |   await page.getByRole('button', { name: '管理 docker-host…' }).click();
  114 |   await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible();
  115 |   await expect(page.getByRole('dialog', { name: '管理 docker-host' })).toHaveCount(0);
  116 | });
  117 | 
  118 | test('the access and AIHub sections save the address with its rotation and run the snapshot actions behind the danger gate', async ({ page }) => {
  119 |   const dialog = await openManagedWindow(page, installedManage);
  120 |   // 对外访问：prefilled with the recorded origin's host:port; a change without a rotation warns about the iPhone.
  121 |   await dialog.getByRole('button', { name: '对外访问' }).click();
  122 |   const access = dialog.getByRole('region', { name: '对外访问' });
  123 |   await expect(access.getByLabel('对外地址（可含端口）')).toHaveValue('203.0.113.7:8443');
  124 |   await access.getByLabel('对外地址（可含端口）').fill('box.example.invalid');
  125 |   const iphoneHint = access.getByText('不轮换证书时证书仍只含旧地址：iPhone 需要勾选轮换并重新安装证书。');
  126 |   await expect(iphoneHint).toBeVisible();
  127 |   await access.getByRole('checkbox', { name: '同时更换证书（桌面和安卓会自动重新钉住，iPhone 需要重新安装证书）' }).check();
  128 |   await expect(iphoneHint).toHaveCount(0);
  129 |   await access.getByRole('button', { name: '保存地址' }).click();
  130 |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  131 |     { action: 'readdress', address: 'box.example.invalid', rotateCert: true });
  132 |   // AIHub 数据：恢复 reads the picked snapshot; 删除 and 清空 stay gated behind the retyped host name.
  133 |   await dialog.getByRole('button', { name: 'AIHub 数据' }).click();
  134 |   const aihub = dialog.getByRole('region', { name: 'AIHub 数据' });
  135 |   await expect(aihub.getByLabel('AIHub 快照')).toHaveValue('20261211T093210Z-a');
  136 |   await aihub.getByRole('button', { name: '从快照恢复' }).click();
  137 |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  138 |     { action: 'aihub', kind: 'aihub-restore', snapshot: '20261211T093210Z-a' });
  139 |   const remove = aihub.getByRole('button', { name: '删除 AIHub 数据' });
  140 |   const clear = aihub.getByRole('button', { name: '清空隔离区' });
  141 |   await expect(remove).toBeDisabled();
  142 |   await expect(clear).toBeDisabled();
  143 |   await aihub.getByLabel('输入主机名 box 以启用删除操作').fill('box');
  144 |   await remove.click();
  145 |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  146 |     { action: 'aihub', kind: 'aihub-delete' });
  147 |   await clear.click();
  148 |   await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
  149 |     { action: 'aihub', kind: 'aihub-clear' });
  150 | });
  151 | 
  152 | test('the progress strip follows a running operation and shows the busy and interruption cards', async ({ page }) => {
  153 |   const dialog = await openManagedWindow(page, { ...installedManage, snapshots: [] });
  154 |   await page.evaluate(() => (window as unknown as { setMode(value: string): void }).setMode('running'));
  155 |   await dialog.getByRole('button', { name: '版本', exact: true }).click();
  156 |   await dialog.getByRole('region', { name: '版本' }).getByRole('button', { name: '升级' }).click();
  157 |   // The operation's own poll keeps following it: the step list with its running step.
  158 |   await expect(dialog.getByText('主机操作进行中')).toBeVisible();
  159 |   await expect(dialog.getByText('领取操作')).toBeVisible();
  160 |   // The next poll finds another client's live operation: the busy card and its 结束这个操作 request.
  161 |   await page.evaluate(() => (window as unknown as { setMode(value: string): void }).setMode('busy'));
  162 |   await expect(dialog.getByText('另一项操作正在进行：')).toBeVisible();
  163 |   await dialog.getByRole('button', { name: '结束这个操作' }).click();
```