// carries: apps/desktop/src/launcher/{index.ts,index.html,manual-host.ts}, apps/desktop/src/renderer/settings/{AddHostDialog,WorkstationDialog}.tsx
// 启动页「添加远程主机」的「连接已有主机」：自签证书先失败带证书，核对指纹后勾选并带 cert 重试并钉住；http 撞 TLS 端口显示 https-required。
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { parseHostCert } from '@polyforge/host';
import { viteHarness } from './vite-harness.ts';

const dir = mkdtempSync(join(tmpdir(), 'pf-manual-cert-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
  '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.crt'), '-subj', '/CN=self-signed.example']);
const certPem = readFileSync(join(dir, 'server.crt'), 'utf8');
rmSync(dir, { recursive: true, force: true });
const pin = parseHostCert(certPem)!.pin;
const x509 = new X509Certificate(certPem);
const notAfter = new Date(x509.validTo);
const fingerprint = x509.fingerprint256;
const validTo = `${notAfter.getFullYear()}-${String(notAfter.getMonth() + 1).padStart(2, '0')}`;
const selfOrigin = 'https://self-signed.example:8443';
const hostLabel = 'self-signed.example:8443';

// The dev server inlines the styles, which the page's own policy refuses; the layout below needs them.
test.use({ bypassCSP: true });

async function fakeLauncher(page: Page) {
  await page.addInitScript(({ certPem, pin, fingerprint, validTo, selfOrigin, hostLabel }) => {
    const calls: unknown[] = [];
    const saved: Array<Record<string, unknown>> = [];
    const noop = () => {};
    const tlsFailure = () => ({ ok: false, code: 'tls', message: `无法验证 ${hostLabel} 的 HTTPS 证书。`,
      certificate: { pem: certPem, fingerprint256: fingerprint, validTo } });
    const pinOf = async (text: string) => {
      const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
      if (!blocks || blocks.length !== 1) return undefined;
      const body = blocks[0]!.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
      const der = Uint8Array.from(atob(body), ch => ch.charCodeAt(0));
      const digest = await crypto.subtle.digest('SHA-256', der);
      return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
    const invalid = (input: Record<string, unknown>, withName: boolean) => {
      if (typeof input.origin !== 'string' || !/^https?:\/\/[^/?#@\s]+\/?$/.test(input.origin)) {
        return { ok: false, code: 'invalid', field: 'origin', message: '请输入完整的 HTTP 或 HTTPS 地址。' };
      }
      if (input.origin === 'http://tls.example.invalid:8443') {
        return { ok: false, code: 'https-required', message: '这个地址是 HTTPS，请改用 https://', field: 'origin' };
      }
      if (withName) {
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        if (!name) return { ok: false, code: 'invalid', field: 'name', message: '请输入一个远程主机名称（不超过 60 字，不含控制字符）。' };
        if (saved.some(row => row.name === name)) return { ok: false, code: 'duplicate', field: 'name', message: '这个主机名称已存在。' };
        if (saved.some(row => row.origin === input.origin)) return { ok: false, code: 'duplicate', field: 'origin', message: '已添加这个连接地址。' };
      }
      if (typeof input.key !== 'string' || !/\S/.test(input.key)) {
        return { ok: false, code: 'invalid', field: 'key', message: '请输入主机密钥。' };
      }
      if (/[\u0000-\u001f\u007f]/.test(input.key)) {
        return { ok: false, code: 'invalid', field: 'key', message: '主机密钥不能含控制字符，且不超过 4096 字节。' };
      }
      return undefined;
    };
    const check = async (input: Record<string, unknown>, withName: boolean) => {
      await held();
      const bad = invalid(input, withName);
      if (bad) return bad;
      if (input.origin !== selfOrigin) return { ok: false, code: 'unreachable', message: '连不上主机。' };
      const got = typeof input.cert === 'string' ? await pinOf(input.cert) : undefined;
      return got === pin ? { ok: true } : tlsFailure();
    };
    // A test sets __hold to keep the next login or check waiting.
    const held = () => (window as unknown as { __hold?: Promise<void> }).__hold;
    const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
    Object.assign(window, { __manualCalls: calls, polyforgeLauncher: {
      dark: false, onTheme: noop, onWorkstations: noop, onStatus: noop, onLocalOp: noop, onQuit: noop,
      workstations: async () => saved, localAction: async () => ({ ok: true }),
      openWorkstation: async () => ({ ok: true }), removeWorkstation: async () => ({ ok: true }),
      manageWorkstation: async () => null, forceQuit: async () => {},
      addWorkstation: async (input: Record<string, unknown>) => {
        calls.push(['add', input]);
        const result = await check(input, true);
        if (!result.ok) return result;
        const id = 'r-0123456789abcdef';
        saved.push({ id, local: false, name: String(input.name).trim(), origin: input.origin, status: 'online' });
        return { ok: true, id };
      },
      testWorkstation: async (input: Record<string, unknown>) => { calls.push(['test', input]); return check(input, false); },
      abortWorkstation: async (attempt: string) => { calls.push(['abort', attempt]); },
      nativeSetup: {
        identity: async () => ({ publicKey: 'ssh-ed25519 fixture', fingerprint: 'SHA256:x', appendCommand: 'echo fixture' }),
        connect: async (input: { trust?: string }) => {
          await held();
          return input.trust === hostKey.fingerprint ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
            : { ok: false, code: 'host-unknown', hostKey, message: '首次连接这台服务器，请先核对指纹。' };
        },
        close: async (id: string) => { calls.push(['close', id]); },
        action: async (id: string, input: { action: string }) => {
          calls.push(['native-action', id, input]);
          switch (input.action) {
            case 'poll': return { ok: true, progress: null };
            case 'check': return { ok: true, check: { checks: [], versions: [], port: 8443 } };
            case 'start': return { ok: false, code: 'remote-failed', message: '主机预检未通过，请重新检查。' };
            case 'open': return { ok: false, code: 'invalid', message: '请输入一个远程主机名称（不超过 60 字，不含控制字符）。' };
            default: return { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' };
          }
        },
      },
    } });
  }, { certPem, pin, fingerprint, validTo, selfOrigin, hostLabel });
}

test('a running host is added in its tab: it shows the certificate, ticks it and retries with the cert to save; http on a TLS port says https only', async ({ page }) => {
  const cache = await mkdtemp(join(tmpdir(), 'workstation-manual-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  try {
    await fakeLauncher(page);
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机' }).click();
    const dialog = page.getByRole('dialog', { name: '添加远程主机' });
    await dialog.getByRole('tab', { name: '连接已有主机' }).click();
    const address = dialog.getByLabel('主机地址');
    await expect(address).toHaveAttribute('placeholder', 'host.example.com');
    await expect(dialog.locator('[placeholder*=":8443"]')).toHaveCount(0);

    await dialog.getByLabel('主机名称').fill('办公室自签');
    await dialog.getByRole('combobox', { name: '连接协议' }).selectOption('http');
    await expect(dialog.getByText('HTTP 会明文传输主机密钥，只适合内网或 VPN。')).toBeVisible();
    await address.fill('tls.example.invalid:8443');
    await dialog.getByLabel('主机密钥').fill('secret-key');
    await dialog.getByLabel('主机密钥').press('Enter');
    await expect(dialog.getByText('这个地址是 HTTPS，请改用 https://')).toBeVisible();

    await dialog.getByRole('combobox', { name: '连接协议' }).selectOption('https');
    await address.fill(hostLabel);
    const add = dialog.getByRole('button', { name: '添加并打开' });
    await add.click();
    await expect(dialog.getByRole('heading', { name: `无法验证 ${hostLabel} 的 HTTPS 证书` })).toBeVisible();
    await expect(dialog.getByText(fingerprint)).toBeVisible();
    await expect(dialog.locator('pre code')).toHaveText([
      'openssl x509 -in /var/lib/polyforge/station/host/tls/server.crt -noout -fingerprint -sha256',
      'openssl x509 -in ~/.local/state/polyforge/station/host/tls/server.crt -noout -fingerprint -sha256',
    ]);
    await expect(dialog.getByRole('checkbox', { name: '我已核对，指纹一致' })).not.toBeChecked();
    await expect(add).toBeDisabled();
    await expect(dialog.getByText('请先勾选已核对指纹一致。')).toBeVisible();

    // Changing the key drops the captured certificate; asking again fetches it anew.
    await dialog.getByLabel('主机密钥').fill('secret-key-2');
    await expect(dialog.getByRole('heading', { name: `无法验证 ${hostLabel} 的 HTTPS 证书` })).toHaveCount(0);
    await add.click();
    await expect(dialog.getByRole('heading', { name: `无法验证 ${hostLabel} 的 HTTPS 证书` })).toBeVisible();
    await dialog.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
    const retry = dialog.getByRole('button', { name: '信任证书并连接' });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('#hosts')).toContainText('办公室自签');
    const calls = await page.evaluate(() => (window as unknown as { __manualCalls: Array<[string, Record<string, unknown>]> }).__manualCalls);
    const adds = calls.filter(call => call[0] === 'add').map(call => call[1]!);
    expect(adds[0]!.cert).toBeUndefined();
    expect(adds.at(-1)).toMatchObject({ name: '办公室自签', origin: selfOrigin, key: 'secret-key-2', cert: certPem });
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});

test('the two ways are tabs of one dialog: typed text stays, a running login or check locks them, a login hides them', async ({ page }, info) => {
  const cache = await mkdtemp(join(tmpdir(), 'workstation-manual-'));
  const launcher = await viteHarness('src/launcher/index.html', cache);
  const hold = () => page.evaluate(() => {
    const win = window as unknown as { __hold?: Promise<void>; __release?: () => void };
    win.__hold = new Promise(resolve => { win.__release = () => { win.__hold = undefined; resolve(); }; });
  });
  const release = () => page.evaluate(() => (window as unknown as { __release: () => void }).__release());
  try {
    await page.setViewportSize({ width: 1280, height: 840 });
    await fakeLauncher(page);
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    const entry = page.getByRole('button', { name: '添加远程主机' });
    await expect(page.locator('#connection > button')).toHaveText(['添加远程主机']);
    await expect(page.getByText(/手动添加|（SSH）/)).toHaveCount(0);
    await entry.click();
    const dialog = page.getByRole('dialog', { name: '添加远程主机' });
    const ssh = dialog.getByRole('tab', { name: '通过 SSH' }), existing = dialog.getByRole('tab', { name: '连接已有主机' });
    await expect(ssh).toHaveAttribute('aria-selected', 'true');
    const server = dialog.getByLabel('服务器地址'), name = dialog.getByLabel('主机名称');
    await expect(server).toBeFocused();
    await expect(name).toBeHidden();
    await server.fill('fixture.example.invalid');
    // Enter here submits nothing of the hidden form; the tab bar is one stop, and the arrows keep the focus on it.
    await server.press('Enter');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await page.keyboard.press('Shift+Tab');
    await expect(ssh).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(existing).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(name).toBeFocused();
    await name.fill('办公室');
    await dialog.getByLabel('主机地址').fill(hostLabel);
    await dialog.getByLabel('主机密钥').fill('secret-key');
    // Both tabs fit the window, down to the app's smallest.
    for (const [width, height] of [[600, 460], [1280, 840]] as const) {
      await page.setViewportSize({ width, height });
      for (const [tab, shot] of [[ssh, 'ssh'], [existing, 'existing']] as const) {
        await tab.click();
        expect(await dialog.locator('.desktop-dialog-body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
        expect((await ssh.boundingBox())!.y).toBe((await existing.boundingBox())!.y);
        await page.screenshot({ path: info.outputPath(`add-host-launcher-${shot}-${width}.png`) });
      }
    }
    await hold();
    await dialog.getByRole('button', { name: '测试', exact: true }).click();
    await expect(ssh).toBeDisabled();
    await release();
    await expect(ssh).toBeEnabled();
    await ssh.click();
    await expect(server).toHaveValue('fixture.example.invalid');
    await dialog.getByRole('button', { name: '登录服务器' }).click();
    await dialog.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
    await hold();
    await dialog.getByRole('button', { name: '信任并连接' }).click();
    await expect(existing).toBeDisabled();
    await release();
    await expect(dialog.getByRole('button', { name: '重新检查' })).toBeEnabled();
    await expect(dialog.getByRole('tablist')).toHaveCount(0);
    await dialog.getByRole('button', { name: '返回' }).click();
    await expect(server).toHaveValue('fixture.example.invalid');
    await existing.click();
    await expect(name).toHaveValue('办公室');
    await expect(dialog.getByLabel('主机密钥')).toHaveValue('secret-key');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(entry).toBeFocused();
  } finally {
    await launcher.close();
    await rm(cache, { recursive: true, force: true });
  }
});
