// The stubs answer in the shapes of native-first-use.spec.ts's.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { settingsPage } from './settings-nav.ts';
import { launcherHarness } from './vite-harness.ts';

const launcher = launcherHarness();

/**
 * Two host rows (the native one with a saved SSH target), the action log on window.nativeActions, and window.setMode /
 * setAfter / setManage, which drive what poll, the operation starts and the manage reads answer.
 */
export function pageStub({ manage, checkNotFound = false }: { manage: Record<string, unknown>; checkNotFound?: boolean }) {
  const noop = () => {};
  const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture-host' };
  const calls: unknown[] = [];
  const actions: unknown[] = [];
  let mode = '';
  let manageData = manage;
  let connectMode = 'ok';
  const busy = { kind: 'upgrade', client: '另一台电脑', startedAt: '12-16 10:00', step: 'start', phase: 'running', id: 'op-1', attempt: 1, pid: 1234, events: [] };
  const rows = [
    { id: 'r-native', local: false, name: 'box', origin: 'https://203.0.113.10:8443', current: false, status: 'online' },
    { id: 'r-docker', local: false, name: 'docker-host', origin: 'https://198.51.100.20', current: false, status: 'online',
      certificate: { fingerprint256: 'AA:BB:CC', validTo: '2028-02' } },
  ];
  const hostStatus = {
    v: 1, account: 'root', installed: true, current: '0.3.0-rc.5', hold: false, hostOp: null,
    supervisor: { running: true, pid: 100, startedAt: '2026-12-16T10:00:00.000Z', version: '0.3.0-rc.5' },
    services: { aihub: { running: true, pid: 102, startedAt: '2026-12-16T10:00:02.000Z' },
      station: { running: true, pid: 101, startedAt: '2026-12-16T10:00:01.000Z' } },
    ports: { page: { port: 8443, listening: true }, preview: { port: 8444, listening: true }, aihub: { port: 8420, listening: true } },
    logs: { supervisor: 'supervisor tail line', station: 'station tail line', aihub: 'aihub tail line' },
    stationIssue: 'pf daemon: engine down',
  };
  let liveStatus: Record<string, unknown> = hostStatus;
  Object.assign(window, { setupCalls: calls, nativeActions: actions,
    setMode: (value: string) => { mode = value; },
    setBoxStatus: (value: string) => { rows[0].status = value; },
    setHostStatus: (value: Record<string, unknown>) => { liveStatus = { ...liveStatus, ...value }; },
    setManage: (value: Record<string, unknown>) => { manageData = value; },
    setConnectMode: (value: string) => { connectMode = value; }, polyforgeClient: {
    workstations: {
      list: async () => rows,
      refresh: async () => rows, onChange: noop, generateKey: noop, test: noop, add: noop, open: noop, update: noop,
      remove: noop, signInAgain: noop,
    },
    remoteInstall: {
      identity: async () => ({ publicKey: 'ssh-ed25519 fixture-public-key' }),
      targets: async () => ({ 'r-native': { host: '203.0.113.10', port: 22022, user: 'root' } }),
      connect: async (input: { trust?: string }) => {
        calls.push(input);
        if (connectMode === 'refused') return { ok: false, code: 'auth-failed', message: '服务器没有接受这把公钥。' };
        if (connectMode === 'unknown' && input.trust === undefined) {
          return { ok: false, code: 'host-unknown', hostKey, message: '首次连接这台服务器，请先核对指纹。' };
        }
        return { ok: true, session: 'host-session', hostKey, keyAdded: false };
      },
      close: async (id: string) => { calls.push(id); },
      onCheckProgress: () => noop,
    },
    nativeRemote: {
      available: async () => true, onCheckProgress: () => noop,
      check: async (_hostId: string, input: { action: string }) => {
        actions.push(input);
        if (input.action === 'status') return checkNotFound ? { ok: false, code: 'not-found', message: '找不到。' } : { ok: true, status: liveStatus };
        return { ok: true, start: { started: true } };
      },
      action: async (_id: string, input: { action: string }) => {
        actions.push(input);
        if (input.action === 'status') return { ok: true, status: liveStatus };
        if (input.action === 'poll') return { ok: true, progress: mode === 'busy'
          ? { status: 'blocked', busy, events: [] }
          : mode === 'interrupted'
            ? { status: 'blocked', interrupted: true, busy: { ...busy, kind: 'install', id: 'op-2', release: '0.3.0-rc.5' }, events: [] }
            : mode === 'running' ? { status: 'running', events: [{ step: 'claim', ev: 'start', t: '2026-12-16T10:00:00Z' }] }
            : mode === 'expired' ? { status: 'expired', events: [] }
            : mode === 'committed' ? { status: 'committed', events: [{ step: 'commit', ev: 'committed', t: '2026-12-16T10:00:00Z' }] }
            : null };
        if (input.action === 'check') return { ok: true, check: { checks: [], versions: [{ version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' } }], installed: '0.3.0-rc.5',
          previous: { version: '0.3.0-rc.4', current: '0.3.0-rc.5', snapshot: 'snap-previous' } } };
        if (input.action === 'check-uninstall') return { ok: true, manage: manageData };
        return { ok: true, progress: { status: 'committed', events: [{ step: 'verify', ev: 'done', t: '2026-12-16T10:00:00Z' }] } };
      },
    },
  } });
}

/** The row's 「管理」 logs in to the saved target by itself. */
async function openManagedWindow(page: Page, manage: Record<string, unknown>) {
  await page.addInitScript(pageStub, { manage });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.locator('.shell-station-menu > summary').click();
  await page.getByRole('button', { name: '管理 box…' }).click();
  const dialog = page.getByRole('dialog', { name: '管理 box' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('region', { name: '概览' })).toBeVisible();
  return dialog;
}

const installedManage = { version: '0.3.0-rc.5', hostname: 'box', snapshots: ['20261211T093210Z-a'], origin: 'https://203.0.113.7:8443' };

test('the host list\'s 管理 opens the manage window for a saved SSH target and 设置 for a row without one', async ({ page }) => {
  const dialog = await openManagedWindow(page, installedManage);
  const overview = dialog.getByRole('region', { name: '概览' });
  await expect(overview).toContainText('运行中');
  await expect(overview).toContainText('0.3.0-rc.5');
  await expect(overview).toContainText('root@203.0.113.10:22022');
  await dialog.getByRole('button', { name: '版本', exact: true }).click();
  const version = dialog.getByRole('region', { name: '版本' });
  await expect(version).toContainText('有新版本 0.3.0-rc.6');
  await version.getByRole('button', { name: '升级' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'start', start: { kind: 'upgrade', version: '0.3.0-rc.6' } });
  await version.getByRole('button', { name: '回到上一版 0.3.0-rc.4' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'start', start: { kind: 'rollback', previous: { version: '0.3.0-rc.4', current: '0.3.0-rc.5', snapshot: 'snap-previous' } } });
  // 保留数据 needs no retyped host name, 删除数据 does.
  await dialog.getByRole('button', { name: '卸载', exact: true }).click();
  const uninstall = dialog.getByRole('region', { name: '卸载' });
  await uninstall.getByRole('button', { name: '卸载，保留数据' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'uninstall', version: '0.3.0-rc.5' });
  const remove = uninstall.getByRole('button', { name: '卸载并删除数据…' });
  await expect(remove).toBeDisabled();
  await uninstall.getByLabel('输入主机名 box 以启用删除操作').fill('bo');
  await expect(remove).toBeDisabled();
  await uninstall.getByLabel('输入主机名 box 以启用删除操作').fill('box');
  await remove.click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'uninstall', version: '0.3.0-rc.5', deleteData: true });
  // A row without a saved SSH target goes to that host's page in 设置 instead.
  await dialog.getByRole('button', { name: '关闭' }).click();
  await page.locator('.shell-station-menu > summary').click();
  await page.getByRole('button', { name: '管理 docker-host…' }).click();
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '管理 docker-host' })).toHaveCount(0);
  const detail = settingsPage(page);
  await expect(detail.getByText('证书指纹')).toBeVisible();
  await expect(detail.getByText('AA:BB:CC')).toBeVisible();
  await expect(detail.getByText('2028-02 到期')).toBeVisible();
  await detail.getByRole('button', { name: '通过 SSH 重新钉证书' }).click();
  await expect(detail.getByRole('button', { name: '通过 SSH 连接并更新' })).toBeVisible();
  await detail.getByRole('button', { name: '取消' }).click();
  await expect(detail.getByRole('button', { name: '通过 SSH 重新钉证书' })).toBeVisible();
});

test('the host menu\'s one 添加远程主机 opens both ways as tabs; Esc closes it and returns to the menu', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.addInitScript(pageStub, { manage: installedManage });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.locator('.shell-station-menu > summary').click();
  await expect(page.locator('.shell-station-footer').getByRole('button')).toHaveText(['添加远程主机']);
  await page.locator('.shell-station-footer').getByRole('button').click();
  const dialog = page.getByRole('dialog', { name: '添加远程主机' });
  await expect(dialog.getByRole('tab')).toHaveText(['通过 SSH', '连接已有主机']);
  await expect(dialog.getByLabel('服务器地址')).toBeFocused();
  const fits = () => dialog.locator('.desktop-dialog-body').evaluate(body => body.scrollWidth <= body.clientWidth);
  expect(await fits()).toBe(true);
  await page.screenshot({ path: info.outputPath('add-host-app-ssh.png') });
  await dialog.getByRole('tab', { name: '连接已有主机' }).click();
  await expect(dialog.getByLabel('主机地址')).toBeVisible();
  expect(await fits()).toBe(true);
  await page.screenshot({ path: info.outputPath('add-host-app-existing.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.shell-station-menu > summary')).toBeFocused();
});

test('a saved host whose app key is refused shows the login with the reason: password auth, host-key verification and immediate busy', async ({ page }) => {
  await page.addInitScript(pageStub, { manage: installedManage });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { setConnectMode(value: string): void }).setConnectMode('refused'));
  await page.locator('.shell-station-menu > summary').click();
  await page.getByRole('button', { name: '管理 box…' }).click();
  const dialog = page.getByRole('dialog', { name: '管理 box' });
  await expect(dialog.getByText('服务器没有接受这把公钥。')).toBeVisible();
  await expect(dialog.getByLabel('SSH 地址')).toHaveValue('203.0.113.10');
  await page.evaluate(() => (window as unknown as { setConnectMode(value: string): void }).setConnectMode('unknown'));
  await dialog.getByRole('radio', { name: '密码' }).click();
  await dialog.getByLabel(/密码/).fill('fixture-ssh-secret');
  // The app's key has its one place, the fold above; the login button ends the form.
  await expect(dialog.getByRole('button', { name: /公钥/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: '通过 SSH 连接' }).click();
  await expect(dialog.getByText('首次连接 203.0.113.10:22')).toBeVisible();
  const trust = dialog.getByRole('button', { name: '信任指纹并连接' });
  await expect(trust).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '我已在服务器上核对指纹' }).check();
  await trust.click();
  await expect(dialog.getByRole('region', { name: '概览' })).toBeVisible();
  const connects = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as { attempt?: string; trust?: string; auth?: { method: string; password?: string } }[])
    .filter(input => typeof input.attempt === 'string'));
  expect(connects.map(input => [input.trust, input.auth?.method, input.auth?.password])).toEqual([
    [undefined, 'key', undefined],
    [undefined, 'password', 'fixture-ssh-secret'],
    ['SHA256:fixture-host', 'password', 'fixture-ssh-secret'],
  ]);
});

test('the access and AIHub sections save the address with its rotation and run the snapshot actions behind the danger gate', async ({ page }) => {
  const dialog = await openManagedWindow(page, installedManage);
  await dialog.getByRole('button', { name: '对外访问' }).click();
  const access = dialog.getByRole('region', { name: '对外访问' });
  await expect(access.getByLabel('对外地址（可含端口）')).toHaveValue('203.0.113.7:8443');
  await access.getByLabel('对外地址（可含端口）').fill('box.example.invalid');
  const iphoneHint = access.getByText('不轮换证书时证书仍只含旧地址：iPhone 需要勾选轮换并重新安装证书。');
  await expect(iphoneHint).toBeVisible();
  await access.getByRole('checkbox', { name: '同时更换证书（桌面和安卓会自动重新钉住，iPhone 需要重新安装证书）' }).check();
  await expect(iphoneHint).toHaveCount(0);
  await access.getByRole('button', { name: '保存地址' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'readdress', address: 'box.example.invalid', rotateCert: true });
  await dialog.getByRole('button', { name: 'AIHub 数据' }).click();
  const aihub = dialog.getByRole('region', { name: 'AIHub 数据' });
  await expect(aihub.getByLabel('AIHub 快照')).toHaveValue('20261211T093210Z-a');
  await aihub.getByRole('button', { name: '从快照恢复' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'aihub', kind: 'aihub-restore', snapshot: '20261211T093210Z-a' });
  const remove = aihub.getByRole('button', { name: '删除 AIHub 数据' });
  const clear = aihub.getByRole('button', { name: '清空隔离区' });
  await expect(remove).toBeDisabled();
  await expect(clear).toBeDisabled();
  await aihub.getByLabel('输入主机名 box 以启用删除操作').fill('box');
  await remove.click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'aihub', kind: 'aihub-delete' });
  // The delete's committed end read the manage data again, which re-arms the danger gate.
  await aihub.getByLabel('输入主机名 box 以启用删除操作').fill('box');
  await clear.click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'aihub', kind: 'aihub-clear' });
});

test('the progress strip follows a running operation and shows the busy and interruption cards', async ({ page }) => {
  const dialog = await openManagedWindow(page, { ...installedManage, snapshots: [] });
  await page.evaluate(() => (window as unknown as { setMode(value: string): void }).setMode('running'));
  await dialog.getByRole('button', { name: '版本', exact: true }).click();
  await dialog.getByRole('region', { name: '版本' }).getByRole('button', { name: '升级' }).click();
  // The operation's own poll keeps following it.
  await expect(dialog.getByText('主机操作进行中')).toBeVisible();
  await expect(dialog.getByText('领取操作')).toBeVisible();
  // The next poll finds another client's live operation.
  await page.evaluate(() => (window as unknown as { setMode(value: string): void }).setMode('busy'));
  await expect(dialog.getByText('主机上有一项操作正在进行')).toBeVisible();
  await dialog.getByRole('button', { name: '结束这个操作' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'request', request: 'cancel', target: { id: 'op-1', attempt: 1 }, other: { kind: 'upgrade', client: '另一台电脑' } });
  // The operation's owner died; this session knows the release it was for, so it can go on.
  await page.evaluate(() => (window as unknown as { setMode(value: string): void }).setMode('interrupted'));
  await expect(dialog.getByText(/中断，没有完成/)).toBeVisible();
  await dialog.getByRole('button', { name: '续跑' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'resume-interrupted' });
});

test('an expired operation record is cleared with a note, and nothing asks about it again', async ({ page }) => {
  const dialog = await openManagedWindow(page, installedManage);
  const setMode = (value: string) => page.evaluate(next => (window as unknown as { setMode(value: string): void }).setMode(next), value);
  const polls = () => page.evaluate(() => (Reflect.get(window, 'nativeActions') as { action: string }[]).filter(input => input.action === 'poll').length);
  await setMode('running');
  await dialog.getByRole('button', { name: '版本', exact: true }).click();
  const upgrade = dialog.getByRole('region', { name: '版本' }).getByRole('button', { name: '升级' });
  await upgrade.click();
  await expect(dialog.getByText('主机操作进行中')).toBeVisible();
  await expect(upgrade).toBeDisabled();
  await setMode('expired');
  await expect(dialog.getByText('上次操作记录已失效，已清除。')).toBeVisible();
  await expect(dialog.getByText('主机操作进行中')).toHaveCount(0);
  await expect(upgrade).toBeEnabled();
  const asked = await polls();
  await page.waitForTimeout(3000);
  expect(await polls()).toBe(asked);
});

test('the host menu\'s 检查 opens the check window with status, logs, the firewall hint and the manage entry', async ({ page }) => {
  await page.addInitScript(pageStub, { manage: installedManage });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { setBoxStatus(value: string): void }).setBoxStatus('offline'));
  await page.locator('.shell-station-menu > summary').click();
  await page.locator('.shell-station-row').filter({ hasText: 'box' }).getByRole('button', { name: '检查', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '检查 box' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('看管进程');
  await expect(dialog).toContainText('运行中');
  await expect(dialog).toContainText('页面 8443');
  await expect(dialog).toContainText('主机正常，但从这里连不上');
  await expect(dialog).toContainText('请检查网络，并在服务器的防火墙放行 8443 和 8444 端口。');
  await expect(dialog.getByRole('tab')).toHaveCount(0);
  await dialog.getByText('最近日志').click();
  await expect(dialog.getByRole('tabpanel')).toHaveText('supervisor tail line');
  await dialog.getByRole('tab', { name: '主机服务' }).click();
  await expect(dialog.getByRole('tabpanel')).toHaveText('station tail line');
  await expect(dialog.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual({ action: 'status' });
  // A paused host whose operation lost its owner offers 管理主机, never 启动.
  await dialog.getByLabel('关闭').click();
  await page.evaluate(() => (window as unknown as { setHostStatus(value: Record<string, unknown>): void }).setHostStatus({
    hold: true, hostOp: { id: 'op-1', kind: 'upgrade', phase: 'running', step: 'start', attempt: 1, client: 'box', ownerAlive: false },
  }));
  await page.locator('.shell-station-menu > summary').click();
  await page.locator('.shell-station-row').filter({ hasText: 'box' }).getByRole('button', { name: '检查', exact: true }).click();
  const paused = page.getByRole('dialog', { name: '检查 box' });
  await expect(paused).toContainText('上次升级没有完成');
  await expect(paused.getByRole('button', { name: '启动', exact: true })).toHaveCount(0);
  await expect(paused.getByRole('button', { name: '管理主机', exact: true })).toBeVisible();
  await paused.getByLabel('关闭').click();
  await page.evaluate(() => (window as unknown as { setHostStatus(value: Record<string, unknown>): void }).setHostStatus({
    hold: false, hostOp: null, ports: { page: { port: 8443, listening: false }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } },
    stationIssue: `pf daemon: ${'x'.repeat(200)}`, logs: { supervisor: '', station: 'y'.repeat(200), aihub: '' } }));
  await page.locator('.shell-station-menu > summary').click();
  await page.locator('.shell-station-row').filter({ hasText: 'box' }).getByRole('button', { name: '检查', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 760 });
  await expect(paused).toContainText('主机服务起不来');
  await expect(paused.getByRole('tabpanel')).toBeVisible();
  expect(await paused.evaluate(dialog => [dialog, ...dialog.querySelectorAll('.desktop-dialog-body, .host-check-verdict, .host-check-rows > li, pre')]
    .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
});

test('a host without a current native install says so and keeps every operation disabled', async ({ page }) => {
  const dialog = await openManagedWindow(page, { version: null, hostname: 'box', snapshots: [] });
  await expect(dialog.getByRole('region', { name: '概览' })).toContainText('未发现当前原生安装。');
  await dialog.getByRole('button', { name: '版本', exact: true }).click();
  await expect(dialog.getByRole('region', { name: '版本' }).getByRole('button', { name: '升级' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '对外访问' }).click();
  await expect(dialog.getByRole('region', { name: '对外访问' }).getByRole('button', { name: '保存地址' })).toBeDisabled();
  await dialog.getByRole('button', { name: '卸载', exact: true }).click();
  await expect(dialog.getByRole('region', { name: '卸载' }).getByRole('button', { name: '卸载，保留数据' })).toBeDisabled();
  // The page has no install wizard of its own, so it offers no entry to one.
  await expect(dialog.getByRole('button', { name: '打开安装向导' })).toHaveCount(0);
});

test('the overview reads the running state from the session status and 刷新 updates it', async ({ page }) => {
  await page.addInitScript(pageStub, { manage: installedManage });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { setHostStatus(value: Record<string, unknown>): void })
    .setHostStatus({ supervisor: { running: false } }));
  await page.locator('.shell-station-menu > summary').click();
  await page.getByRole('button', { name: '管理 box…' }).click();
  const dialog = page.getByRole('dialog', { name: '管理 box' });
  const overview = dialog.getByRole('region', { name: '概览' });
  await expect(overview).toContainText('离线');
  await expect(overview).not.toContainText('运行中');
  await page.evaluate(() => (window as unknown as { setHostStatus(value: Record<string, unknown>): void })
    .setHostStatus({ supervisor: { running: true } }));
  await dialog.getByRole('button', { name: '刷新' }).click();
  await expect(overview).toContainText('运行中');
});

test('the host check window prefills the saved SSH target when no saved check session exists', async ({ page }) => {
  await page.addInitScript(pageStub, { manage: installedManage, checkNotFound: true });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.locator('.shell-station-menu > summary').click();
  await page.locator('.shell-station-row').filter({ hasText: 'box' }).getByRole('button', { name: '检查', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '检查 box' });
  await expect(dialog.getByLabel('服务器地址')).toHaveValue('203.0.113.10');
  await expect(dialog.getByLabel('SSH 端口')).toHaveValue('22022');
  await expect(dialog.getByLabel('登录账户')).toHaveValue('root');
  await dialog.getByRole('button', { name: '登录并检查' }).click();
  await expect.poll(() => page.evaluate(() => (Reflect.get(window, 'setupCalls') as { attempt?: string; host?: string }[])
    .find(input => typeof input?.attempt === 'string'))).toMatchObject({ host: '203.0.113.10', port: 22022 });
  const connect = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as { attempt?: string }[])
    .find(input => typeof input?.attempt === 'string'));
  expect(connect).not.toHaveProperty('savedHostId');
});

test('the launcher\'s 管理（SSH） opens the manage window prefilled and hands a bare host to the install wizard', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
    const calls: unknown[] = [];
    Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
      dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
      workstations: async () => [
        { id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.10:8443', current: false,
          status: 'offline', offlineReason: 'auth-expired' },
      ],
      localAvailability: async () => null,
      manageWorkstation: async () => ({ host: '203.0.113.10', port: 22, user: 'root' }),
      nativeSetup: {
        identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
        connect: async (input: unknown) => { calls.push(input); return { ok: true, session: 'fixture-session', hostKey, keyAdded: false }; },
        close: async (id: string) => { calls.push(id); },
        onCheckProgress: () => noop,
        action: async (_id: string, input: { action: string }) => {
          // Must match the main process's launcher whitelist (remote-install.ts): anything outside it answers
          // not-found.
          const allowed = ['check', 'start', 'poll', 'open', 'check-uninstall', 'uninstall', 'aihub', 'request',
            'status', 'start-host', 'readdress', 'station-log', 'resume-interrupted'];
          if (!allowed.includes(input.action)) return { ok: false, code: 'not-found' };
          calls.push(input);
          if (input.action === 'check') return { ok: true, check: { checks: [], versions: [] } };
          if (input.action === 'check-uninstall') return { ok: true, manage: { version: null, hostname: 'box', snapshots: [] } };
          return { ok: true, progress: null };
        },
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.getByRole('button', { name: '管理（SSH）' }).click();
  const dialog = page.getByRole('dialog', { name: '管理 box' });
  await expect(dialog).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
    { action: 'status' });
  const connects = await page.evaluate(() => (Reflect.get(window, 'setupCalls') as { attempt?: string }[])
    .filter(input => typeof input?.attempt === 'string'));
  expect(connects.length).toBeGreaterThan(0);
  expect(connects.every(input => !('savedHostId' in input))).toBe(true);
  // Without a native install the window's main action hands over to the install wizard.
  await expect(dialog.getByRole('region', { name: '概览' })).toContainText('未发现当前原生安装。');
  await dialog.getByRole('button', { name: '打开安装向导' }).click();
  await expect(page.locator('#native-setup-dialog .desktop-dialog')).toBeVisible();
  await expect(page.locator('#native-setup-dialog').getByLabel('服务器地址')).toHaveValue('203.0.113.10');
  await expect(page.locator('#native-setup-dialog').getByLabel('SSH 端口')).toHaveValue('22');
  await expect(page.locator('#native-setup-dialog').getByRole('tablist')).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
});

test('an operation\'s end re-reads the section data, and 刷新 re-reads it on demand', async ({ page }) => {
  const dialog = await openManagedWindow(page, installedManage);
  // The next manage read answers a newer version; only reading again can show it.
  await page.evaluate(() => (window as unknown as { setManage(value: Record<string, unknown>): void }).setManage(
    { version: '0.3.0-rc.6', hostname: 'box', snapshots: ['20261211T093210Z-a'], origin: 'https://203.0.113.7:8443' }));
  await page.evaluate(() => (window as unknown as { setMode(value: string): void }).setMode('committed'));
  await dialog.getByRole('button', { name: '版本', exact: true }).click();
  await dialog.getByRole('region', { name: '版本' }).getByRole('button', { name: '升级' }).click();
  await expect(dialog.getByText('操作已完成')).toBeVisible();
  // The committed end read the manage data again, without a reconnect.
  await dialog.getByRole('button', { name: '概览' }).click();
  await expect(dialog.getByRole('region', { name: '概览' })).toContainText('0.3.0-rc.6');
  const reads = () => page.evaluate(() => {
    const actions = Reflect.get(window, 'nativeActions') as { action: string }[];
    const count = (name: string) => actions.filter(action => action.action === name).length;
    return { poll: count('poll'), check: count('check'), uninstall: count('check-uninstall') };
  });
  await expect.poll(async () => (await reads()).check).toBeGreaterThanOrEqual(2);
  await expect.poll(async () => (await reads()).uninstall).toBeGreaterThanOrEqual(2);
  const before = await reads();
  await dialog.getByRole('button', { name: '刷新' }).click();
  await expect.poll(async () => (await reads()).poll).toBeGreaterThan(before.poll);
  await expect.poll(async () => (await reads()).check).toBeGreaterThan(before.check);
  await expect.poll(async () => (await reads()).uninstall).toBeGreaterThan(before.uninstall);
});

test('the access section shows the certificate\'s expiry, amber within the health check\'s sixty days', async ({ page }) => {
  const dialog = await openManagedWindow(page, { ...installedManage, cert: { validTo: '2028-02' } });
  await dialog.getByRole('button', { name: '对外访问' }).click();
  const access = dialog.getByRole('region', { name: '对外访问' });
  const far = access.getByText('证书 2028-02 到期');
  await expect(far).toBeVisible();
  await expect(far).not.toHaveAttribute('data-warn');
  await dialog.getByRole('button', { name: '关闭' }).click();
  // Under sixty days the expiry line is coloured like the health check's warning.
  const expiring = await openManagedWindow(page, { ...installedManage, cert: { validTo: '2027-01' } });
  await expiring.getByRole('button', { name: '对外访问' }).click();
  const warn = expiring.getByRole('region', { name: '对外访问' }).getByText('证书 2027-01 到期');
  await expect(warn).toBeVisible();
  await expect(warn).toHaveAttribute('data-warn', 'true');
});

test('the manage window the launcher opens can upgrade and uninstall through the launcher\'s whitelist', async ({ page }) => {
  await page.addInitScript(() => {
    const noop = () => {};
    const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
    const calls: unknown[] = [];
    // Must match the main process's launcher whitelist (remote-install.ts): anything outside it answers not-found.
    const allowed = ['check', 'start', 'poll', 'open', 'check-uninstall', 'uninstall', 'aihub', 'request',
      'status', 'start-host', 'readdress', 'station-log', 'resume-interrupted'];
    let started = false;
    Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
      dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
      workstations: async () => [
        { id: 'r-box', local: false, name: 'box', origin: 'https://203.0.113.10:8443', current: false,
          status: 'offline', offlineReason: 'auth-expired' },
      ],
      localAvailability: async () => null,
      manageWorkstation: async () => ({ host: '203.0.113.10', port: 22, user: 'root' }),
      nativeSetup: {
        identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
        connect: async (input: unknown) => { calls.push(input); return { ok: true, session: 'fixture-session', hostKey, keyAdded: false }; },
        close: async (id: string) => { calls.push(id); },
        action: async (_id: string, input: { action: string }) => {
          if (!allowed.includes(input.action)) return { ok: false, code: 'not-found' };
          calls.push(input);
          if (input.action === 'check') return { ok: true, check: { checks: [],
            versions: [{ version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' } }], installed: '0.3.0-rc.5' } };
          if (input.action === 'check-uninstall') return { ok: true, manage: { version: '0.3.0-rc.5', hostname: 'box', snapshots: [] } };
          if (input.action === 'poll') return started
            ? { ok: true, progress: { status: 'committed', events: [{ step: 'commit', ev: 'committed', t: '2026-12-16T10:00:00Z' }] } }
            : { ok: true, progress: null };
          if (input.action === 'start' || input.action === 'uninstall') { started = true; return { ok: true }; }
          return { ok: true };
        },
      },
    } });
  });
  await page.goto(`${launcher.origin}/src/launcher/index.html`);
  await page.getByRole('button', { name: '管理（SSH）' }).click();
  const dialog = page.getByRole('dialog', { name: '管理 box' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('region', { name: '概览' })).toBeVisible();
  await dialog.getByRole('button', { name: '版本', exact: true }).click();
  await dialog.getByRole('region', { name: '版本' }).getByRole('button', { name: '升级' }).click();
  await expect(dialog.getByText('操作已完成')).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
    { action: 'start', start: { kind: 'upgrade', version: '0.3.0-rc.6' } });
  await dialog.getByRole('button', { name: '卸载', exact: true }).click();
  await dialog.getByRole('region', { name: '卸载' }).getByRole('button', { name: '卸载，保留数据' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual(
    { action: 'uninstall', version: '0.3.0-rc.5' });
});

async function openRepin(page: Page) {
  await page.addInitScript(pageStub, { manage: installedManage });
  await page.addInitScript(() => {
    const client = Reflect.get(window, 'polyforgeClient');
    const { connect } = client.remoteInstall;
    const login = Promise.withResolvers<void>(), save = Promise.withResolvers<void>();
    Object.assign(window, { finishLogin: login.resolve, finishSave: save.resolve });
    client.remoteInstall.connect = async (input: unknown) => {
      const result = await connect(input);
      await login.promise;
      return result;
    };
    client.nativeRemote.action = async (_id: string, input: unknown) => {
      Reflect.get(window, 'nativeActions').push(input);
      await save.promise;
      return { ok: true };
    };
  });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.locator('.shell-station-menu > summary').click();
  await page.getByRole('button', { name: '管理 docker-host…' }).click();
  const detail = settingsPage(page);
  await detail.getByRole('button', { name: '通过 SSH 重新钉证书' }).click();
  await detail.getByRole('textbox', { name: 'SSH 地址' }).fill('198.51.100.20');
  await detail.getByRole('button', { name: '通过 SSH 连接并更新' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toHaveLength(1);
  return detail;
}

test('重新钉证书: 取消 works during the login and is off while the certificate is being saved', async ({ page }) => {
  const detail = await openRepin(page);
  const cancel = detail.getByRole('button', { name: '取消' });
  await expect(cancel).toBeEnabled();
  await page.evaluate(() => Reflect.get(window, 'finishLogin')());
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'open', name: 'docker-host', savedId: 'r-docker' });
  await expect(cancel).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'finishSave')());
  await expect(detail.getByText('已重新钉证书。')).toBeVisible();
});

test('重新钉证书: the login goes on when the page renders again', async ({ page }) => {
  const detail = await openRepin(page);
  await page.setViewportSize({ width: 1111, height: 801 });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.evaluate(() => {
    Reflect.get(window, 'finishLogin')();
    Reflect.get(window, 'finishSave')();
  });
  await expect(detail.getByText('已重新钉证书。')).toBeVisible();
});
