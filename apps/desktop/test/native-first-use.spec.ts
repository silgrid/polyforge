// carries: apps/desktop/src/launcher/**, apps/desktop/src/renderer/{App.tsx,settings/NativeRemoteDialog.tsx}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { viteHarness } from './vite-harness.ts';

test('empty launcher opens native setup, confirms the SSH fingerprint and offers installation', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const noop = () => {};
      const fingerprint = 'SHA256:synthetic-fingerprint';
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint };
      const calls: unknown[] = [];
      const version = '0.3.0-rc.5-local.20261211T1200';
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: { trust?: string }) => {
            calls.push(input);
            return input.trust === fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
              : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' };
          },
          close: async (id: string) => { calls.push(id); },
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'check') return { ok: true, check: { checks: [], versions: [version] } };
            if (input.action === 'poll') return { ok: true, progress: null };
            if (input.action === 'open') return { ok: true, opened: { origin: 'https://fixture.example.invalid', version } };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await expect(page.getByText('还没有保存的远程主机。')).toBeVisible();
    await expect(page.getByLabel('主机地址', { exact: true })).toBeVisible();
    const entry = page.getByRole('button', { name: '安装远程 Linux 原生主机' });
    await entry.click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '远程 Linux 原生主机' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '显示应用公钥' }).click();
    await expect(dialog.getByText('ssh-ed25519 synthetic-public-key')).toBeVisible();
    await dialog.getByLabel('SSH 地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '通过 SSH 连接' }).click();
    await expect(dialog.getByText(/SHA256:synthetic-fingerprint/)).toBeVisible();
    const trust = dialog.getByRole('button', { name: '信任指纹并连接' });
    await expect(trust).toBeDisabled();
    await dialog.getByRole('checkbox', { name: '我已在服务器上核对指纹' }).check();
    await trust.click();
    await dialog.getByRole('button', { name: '预检并列出版本' }).click();
    await expect(dialog.getByLabel('版本')).toHaveValue('0.3.0-rc.5-local.20261211T1200');
    await expect(dialog.getByRole('button', { name: '升级', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /卸载/ })).toHaveCount(0);
    await dialog.getByRole('button', { name: '安装或修复' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200', address: 'fixture.example.invalid' } },
    ]);
    await dialog.getByLabel('保存为主机名称').fill('Fixture Linux');
    await dialog.getByRole('button', { name: '通过 HTTPS 保存并打开' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'open', name: 'Fixture Linux' },
    ]);
    await expect(dialog).toHaveCount(0);
    await expect(entry).toBeFocused();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContain('fixture-session');
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('the signed-in host menu opens the native management dialog; deleting data needs the retyped host name', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.addInitScript(() => {
    const calls: unknown[] = [];
    const actions: unknown[] = [];
    const noop = () => {};
    const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture-host' };
    Object.assign(window, { setupCalls: calls, nativeActions: actions, polyforgeClient: {
      workstations: {
        list: async () => [], refresh: async () => [], onChange: noop, generateKey: noop, test: noop,
        add: noop, open: noop, update: noop, remove: noop, signInAgain: noop,
      },
      remoteInstall: {
        identity: noop, targets: noop,
        connect: async (input: unknown) => { calls.push(input); return { ok: true, session: 'host-session', hostKey, keyAdded: false }; },
        close: async (id: string) => { calls.push(id); },
      },
      nativeRemote: {
        available: async () => true,
        action: async (_id: string, input: { action: string }) => {
          actions.push(input);
          return input.action === 'check-uninstall' ? { ok: true, manage: { version: '0.3.0-rc.5', hostname: 'box', snapshots: ['20261211T093210Z-a'], origin: 'https://203.0.113.7:8443' } }
            : { ok: true, progress: null };
        },
      },
    } });
  });
  await page.goto('/');
  await page.locator('.shell-station-menu > summary').click();
  await page.getByRole('button', { name: '远程 Linux 原生主机…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '远程 Linux 原生主机' });
  await dialog.getByLabel('SSH 地址').fill('fixture.example.invalid');
  await dialog.getByRole('button', { name: '通过 SSH 连接' }).click();
  await dialog.getByRole('button', { name: '检查卸载与 AIHub 数据' }).click();
  const remove = dialog.getByRole('button', { name: '删除 AIHub 数据' });
  const clear = dialog.getByRole('button', { name: '清空隔离区' });
  await expect(remove).toBeDisabled();
  await expect(clear).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '卸载并保留数据（0.3.0-rc.5）' })).toBeEnabled();
  await dialog.getByLabel('同时删除数据（主机状态与 AIHub；工作空间保留）').check();
  const uninstall = dialog.getByRole('button', { name: '卸载并删除数据（0.3.0-rc.5）' });
  await expect(uninstall).toBeDisabled();
  await dialog.getByLabel('输入主机名 box 以启用删除操作').fill('bo');
  await expect(uninstall).toBeDisabled();
  await dialog.getByLabel('输入主机名 box 以启用删除操作').fill('box');
  await expect(remove).toBeEnabled();
  await expect(clear).toBeEnabled();
  await dialog.getByRole('button', { name: '从快照恢复' }).click();
  await dialog.getByRole('button', { name: '检查卸载与 AIHub 数据' }).click();
  await dialog.getByLabel('同时删除数据（主机状态与 AIHub；工作空间保留）').check();
  await dialog.getByLabel('输入主机名 box 以启用删除操作').fill('box');
  await uninstall.click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toEqual(expect.arrayContaining([
    { action: 'aihub', kind: 'aihub-restore', snapshot: '20261211T093210Z-a' },
    { action: 'uninstall', version: '0.3.0-rc.5', deleteData: true },
  ]));
  // The readdress area prefills the host's current origin (host:port), and a change without a rotation warns about
  // the iPhone, whose Safari checks the certificate's address.
  await dialog.getByRole('button', { name: '检查卸载与 AIHub 数据' }).click();
  const readdressField = dialog.getByLabel('对外地址（可含端口）');
  await expect(readdressField).toHaveValue('203.0.113.7:8443');
  await readdressField.fill('box.example.invalid');
  const iphoneHint = dialog.getByText('不轮换证书时证书仍只含旧地址：iPhone 需要勾选轮换并重新安装证书。');
  await expect(iphoneHint).toBeVisible();
  await dialog.getByRole('checkbox', { name: '同时轮换证书（旧证书作废，保存的记录会更新）' }).check();
  await expect(iphoneHint).toHaveCount(0);
  await dialog.getByRole('button', { name: '修改对外地址 / 轮换证书' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'nativeActions'))).toContainEqual(
    { action: 'readdress', address: 'box.example.invalid', rotateCert: true });
  const calls = await page.evaluate(() => Reflect.get(window, 'setupCalls'));
  expect(calls).toEqual([expect.objectContaining({ host: 'fixture.example.invalid', port: 22, user: 'root', auth: { method: 'key' } })]);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContain('host-session');
});

test('an ordinary account sends its sudo password once with the install and the dialog forgets it', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'native-first-use-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const noop = () => {};
      const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
      const calls: unknown[] = [];
      const version = '0.3.0-rc.5-local.20261211T1200';
      Object.assign(window, { setupCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop,
        workstations: async () => [], localAvailability: async () => null,
        nativeSetup: {
          identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
          connect: async (input: unknown) => { calls.push(input); return { ok: true, session: 'fixture-session', hostKey, keyAdded: false }; },
          close: async () => {},
          action: async (id: string, input: { action: string }) => {
            calls.push([id, input]);
            if (input.action === 'check') return { ok: true, check: { checks: [], versions: [version] } };
            if (input.action === 'poll') return { ok: true, progress: null };
            return { ok: true };
          },
        },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '安装远程 Linux 原生主机' }).click({ timeout: 3000 });
    const dialog = page.getByRole('dialog', { name: '远程 Linux 原生主机' });
    await dialog.getByLabel('SSH 账户').fill('installer');
    await dialog.getByLabel('SSH 地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '通过 SSH 连接' }).click();
    await dialog.getByRole('button', { name: '预检并列出版本' }).click();
    const password = dialog.getByLabel(/sudo 密码/);
    await password.fill('fixture-sudo-secret');
    await dialog.getByRole('button', { name: '安装或修复' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200', address: 'fixture.example.invalid' }, password: 'fixture-sudo-secret' },
    ]);
    await expect(password).toHaveValue('');
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('the launcher\'s local row offers 安装, 启动 and 打开 by its phase', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'launcher-local-row-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      Object.assign(window, { launcherCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop, onQuit: noop, onLocalOp: noop, forceQuit: async () => ({ ok: true }),
        onWorkstations: (listener: (rows: object[]) => void) => { Object.assign(window, { pushRows: listener }); },
        workstations: async () => Reflect.get(window, 'rows') ?? [],
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        addWorkstation: async () => ({ ok: true }),
        localAction: async (action: string) => { calls.push(['local', action]); return { ok: true }; },
        removeWorkstation: async (id: string) => { calls.push(['remove', id]); return { ok: true }; },
        nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: true }), action: async () => ({ ok: true }), close: async () => {} },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    const push = (row: object) =>
      page.evaluate(r => { (Reflect.get(window, 'pushRows') as (rows: object[]) => void)([r]); }, row);
    const localRow = (phase: string) =>
      ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'offline', localPhase: phase });
    const calls = () => page.evaluate(() => Reflect.get(window, 'launcherCalls'));
    // Not installed: the row offers the menu bar item's own install.
    await push(localRow('absent'));
    const install = page.getByRole('button', { name: '安装', exact: true });
    await expect(install).toBeVisible();
    await install.click();
    await expect.poll(calls).toContainEqual(['local', 'install']);
    // Installed but stopped: the row offers the supervisor's start.
    await push(localRow('stopped'));
    const start = page.getByRole('button', { name: '启动', exact: true });
    await expect(start).toBeVisible();
    await start.click();
    await expect.poll(calls).toContainEqual(['local', 'start']);
    // Running: the row opens the host like any other.
    await push(localRow('running'));
    const open = page.getByRole('button', { name: '打开', exact: true });
    await expect(open).toBeVisible();
    await open.click();
    await expect.poll(calls).toContainEqual(['open', 'local']);
    expect(await calls()).toEqual([['local', 'install'], ['local', 'start'], ['open', 'local']]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('the local row shows the download and the install progress, offers 重试 after a failure, and never opens the host by itself', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'launcher-local-op-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      Object.assign(window, { launcherCalls: calls, polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop, onQuit: noop, forceQuit: async () => ({ ok: true }),
        onWorkstations: (listener: (rows: object[]) => void) => { Object.assign(window, { pushRows: listener }); },
        onLocalOp: (listener: (view: object | null) => void) => { Object.assign(window, { pushOp: listener }); },
        workstations: async () => Reflect.get(window, 'rows') ?? [],
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        addWorkstation: async () => ({ ok: true }),
        localAction: async (action: string) => { calls.push(['local', action]); return { ok: true }; },
        removeWorkstation: async (id: string) => { calls.push(['remove', id]); return { ok: true }; },
        nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: true }), action: async () => ({ ok: true }), close: async () => {} },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    const push = (row: object) =>
      page.evaluate(r => { (Reflect.get(window, 'pushRows') as (rows: object[]) => void)([r]); }, row);
    const pushOp = (view: object | null) =>
      page.evaluate(v => { (Reflect.get(window, 'pushOp') as ((v: object | null) => void))(v); }, view);
    const localRow = (phase: string) =>
      ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'offline', localPhase: phase });
    const calls = () => page.evaluate(() => Reflect.get(window, 'launcherCalls'));
    const progress = page.locator('#local-op-line');
    // The package download, before the operation's own steps: the bytes so far out of the total, and 安装 cannot re-click.
    await push(localRow('absent'));
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), download: { received: 2_097_152, total: 10_485_760 } });
    await expect(page.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
    await expect(progress).toHaveText('正在下载主机包（2.0 MB / 10.0 MB）');
    // Without a total the line names the bytes arrived so far.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), download: { received: 512 } });
    await expect(progress).toHaveText('正在下载主机包（512 B）');
    // An install under way: the line under the row names the step in Chinese with the time, and 安装 cannot re-click.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'host-files' });
    await expect(page.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
    await expect(progress).toHaveText(/传输主机文件，已用 \d+ ?[分秒]/);
    // Committed: the row says so, but opening the host is the main process's own step — the page never opens it.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'commit', done: 'committed' });
    await expect(progress).toHaveText('已完成。');
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'commit', done: 'committed' });
    await expect(progress).toHaveText('已完成。');
    // A failure names the reason and offers 重试, which runs the same install again.
    await pushOp({ kind: 'install', startedAt: new Date().toISOString(), step: 'verify', done: 'failed', code: 'hostop-readiness-timeout' });
    await expect(progress).toHaveText('没有完成：主机启动后迟迟没有就绪');
    await page.getByRole('button', { name: '重试' }).click();
    await expect.poll(calls).toContainEqual(['local', 'install']);
    expect(await calls()).toEqual([['local', 'install']]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('a saved tailnet row says it needs migrating and offers only its removal', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'launcher-legacy-row-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      const noop = () => {};
      const local = { id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'online', localPhase: 'running' };
      const legacy = { id: 'r-0123456789abcdef', local: false, name: '旧容器主机', origin: 'https://box.tail1234.ts.net', status: 'unchecked', legacy: true };
      Object.assign(window, { launcherCalls: calls, rows: [local, legacy], polyforgeLauncher: {
        dark: false, onTheme: noop, onStatus: noop, onQuit: noop, onLocalOp: noop, forceQuit: async () => ({ ok: true }),
        onWorkstations: (listener: (rows: object[]) => void) => { Object.assign(window, { pushRows: listener }); },
        workstations: async () => Reflect.get(window, 'rows'),
        openWorkstation: async (id: string) => { calls.push(['open', id]); return { ok: true }; },
        addWorkstation: async () => ({ ok: true }),
        localAction: async (action: string) => { calls.push(['local', action]); return { ok: true }; },
        removeWorkstation: async (id: string) => {
          calls.push(['remove', id]);
          Object.assign(window, { rows: [local] });
          (Reflect.get(window, 'pushRows') as ((rows: object[]) => void) | undefined)?.([local]);
          return { ok: true };
        },
        nativeSetup: { identity: async () => ({}), connect: async () => ({ ok: true }), action: async () => ({ ok: true }), close: async () => {} },
      } });
    });
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await expect(page.getByText('旧版主机，需要迁移')).toBeVisible();
    // The name cannot open the host; only the entry itself can be removed.
    await expect(page.getByRole('button', { name: '旧容器主机', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '删除此条目' }).click();
    await expect(page.getByText('旧版主机，需要迁移')).toHaveCount(0);
    const recorded = await page.evaluate(() => Reflect.get(window, 'launcherCalls'));
    expect(recorded).toEqual([['remove', 'r-0123456789abcdef']]);
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});
