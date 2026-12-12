// carries: apps/client/src/launcher/**, apps/client/src/renderer/{App.tsx,settings/NativeRemoteDialog.tsx}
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
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop,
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
    await dialog.getByRole('button', { name: '显示客户端公钥' }).click();
    await expect(dialog.getByText('ssh-ed25519 synthetic-public-key')).toBeVisible();
    await dialog.getByLabel('SSH 地址').fill('fixture.example.invalid');
    await dialog.getByRole('button', { name: '通过 SSH 连接' }).click();
    await expect(dialog.getByText(/SHA256:synthetic-fingerprint/)).toBeVisible();
    const trust = dialog.getByRole('button', { name: '信任指纹并连接' });
    await expect(trust).toBeDisabled();
    await dialog.getByRole('checkbox', { name: '我已在服务器上核对指纹' }).check();
    await trust.click();
    await dialog.getByRole('button', { name: '预检并列出开发版' }).click();
    await expect(dialog.getByLabel('开发版')).toHaveValue('0.3.0-rc.5-local.20261211T1200');
    await expect(dialog.getByRole('button', { name: '升级', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /卸载/ })).toHaveCount(0);
    await dialog.getByRole('button', { name: '安装或修复' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200' } },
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

test('the signed-in host menu still opens the native management dialog on its own bridge', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.addInitScript(() => {
    const calls: unknown[] = [];
    const noop = () => {};
    const nullResult = async () => null;
    const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture-host' };
    Object.assign(window, { setupCalls: calls, polyforgeClient: {
      workstations: {
        list: async () => [], refresh: async () => [], onChange: noop, generateKey: noop, test: noop,
        add: noop, open: noop, update: noop, remove: noop, signInAgain: noop, installerSource: nullResult,
      },
      remoteInstall: {
        identity: noop, targets: noop, precheck: noop, hosts: noop, installDocker: noop, connectExisting: noop,
        startExisting: noop, install: noop, cancel: noop, updateResources: noop, onEvent: noop,
        connect: async (input: unknown) => { calls.push(input); return { ok: true, session: 'host-session', hostKey, keyAdded: false }; },
        close: async (id: string) => { calls.push(id); },
      },
      nativeRemote: {
        available: async () => true,
        action: async () => ({ ok: true, progress: null }),
      },
    } });
  });
  await page.goto('/');
  await page.locator('.shell-station-menu > summary').click();
  await page.getByRole('button', { name: '远程 Linux 原生主机…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '远程 Linux 原生主机' });
  await dialog.getByLabel('SSH 地址').fill('fixture.example.invalid');
  await dialog.getByRole('button', { name: '通过 SSH 连接' }).click();
  await expect(dialog.getByRole('button', { name: '检查是否可卸载' })).toBeEnabled();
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
        dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop,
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
    await dialog.getByRole('button', { name: '预检并列出开发版' }).click();
    const password = dialog.getByLabel(/sudo 密码/);
    await password.fill('fixture-sudo-secret');
    await dialog.getByRole('button', { name: '安装或修复' }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'setupCalls'))).toContainEqual([
      'fixture-session', { action: 'start', start: { kind: 'install', version: '0.3.0-rc.5-local.20261211T1200' }, password: 'fixture-sudo-secret' },
    ]);
    await expect(password).toHaveValue('');
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});
