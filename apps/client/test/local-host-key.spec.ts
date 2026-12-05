// carries: apps/client/src/renderer/settings/SettingsWorkstations.tsx (LocalHostKey), apps/client/src/shared/workstation-copy.ts (hostKey), apps/client/src/renderer/workstations.css
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { goToSettings, showHostTab } from './settings-nav.ts';

// 本机's host key in Settings → 主机, through the Mac app's local-only bridge (window.polyforgeLocalWorkstation), faked
// in the page. The app copies and clears the clipboard itself (main/local-host-key.ts, unit tested); the fake records
// what it would have put there in window.__clipboard.
type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string };
const hostKey = 'Rk9yLXRoZS1zcGVjLW9ubHktMDEyMzQ1Njc4OWFiY2Rl';
const localRow = (current = true): Row => ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current, status: 'online' });
const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** 此主机's 版本 section: there on every host page. */
const card = (page: Page) => settings(page).getByRole('region', { name: '版本', exact: true });
const keyGroup = (page: Page) => settings(page).getByRole('region', { name: '主机密钥', exact: true });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __keyCalls: string[] }).__keyCalls);

/** `rows` for the host bridge; `local` adds the local page's bridge (only 本机's own page has it). */
async function fakeApp(page: Page, { rows, local }: { rows?: Row[]; local: boolean }) {
  await page.addInitScript(({ rows, local, key }) => {
    const win = window as unknown as Record<string, unknown>;
    const keyCalls: string[] = [];
    win.__keyCalls = keyCalls;
    win.__clipboard = '';
    if (rows) win.polyforgeClient = { setThemeSource() {}, workstations: {
      list: async () => rows, refresh: async () => rows, onChange: () => () => {},
      generateKey: async () => '', test: async () => ({ ok: true }), add: async () => ({ ok: true }), open: async () => ({ ok: true }),
      update: async () => ({ ok: true }), remove: async () => ({ ok: true }), signInAgain: async () => ({ ok: true }),
      installerSource: async () => null,
    } };
    if (!local) return;
    win.polyforgeLocalWorkstation = {
      update: async () => {},
      hostKey: async () => { keyCalls.push('hostKey'); return key; },
      copyHostKey: async () => { keyCalls.push('copyHostKey'); win.__clipboard = key; return { clearAfterSeconds: 60 }; },
    };
  }, { rows: rows ?? null, local, key: hostKey });
}

async function open(page: Page, fake: { rows?: Row[]; local: boolean }) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await fakeApp(page, fake);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  // This Mac's own key is under 数据 (the Mac app's tabs of 此主机).
  await showHostTab(page, '数据');
}

/** Light and dark screenshots, each after the theme's colour transitions settled. */
async function shots(page: Page, info: TestInfo, name: string) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await page.waitForTimeout(300);
    await page.screenshot({ path: info.outputPath(`${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1280, height: 860 } });

test('本机: 「显示主机密钥」 asks first, shows the key masked with show/hide and 「复制」, hides it after 60 s @host30', async ({ page }, info) => {
  // The page loads on a running clock, which then stops: from here on only fastForward moves the page's time, so the
  // screenshots and clicks between showing the key and the 59 s check (real seconds on a loaded host) count for
  // nothing. The test times out long before 60 s, so the pause is still ahead of the clock.
  const installed = Date.now();
  await page.clock.install({ time: installed });
  await open(page, { rows: [localRow(), office], local: true });
  await page.clock.pauseAt(installed + 60_000);
  const group = keyGroup(page);
  await expect(group.getByText('在浏览器或安卓 App 里登录本机时使用。')).toBeVisible();
  await shots(page, info, 'settings-host-key');

  // Cancelling the confirmation reads nothing.
  await group.getByRole('button', { name: '显示主机密钥' }).click();
  const ask = page.getByRole('dialog', { name: '显示本机的主机密钥？' });
  // At most three short points (T-H4).
  await expect(ask).toContainText('拿到它的人能登录这台 Mac 的主机。');
  await expect(ask).toContainText('60 秒后或离开此页时自动隐藏。');
  await shots(page, info, 'settings-host-key-confirm');
  await ask.getByRole('button', { name: '取消' }).click();
  await expect(ask).toHaveCount(0);
  expect(await calls(page)).toEqual([]);
  await expect(group.getByLabel('主机密钥', { exact: true })).toHaveCount(0);

  await group.getByRole('button', { name: '显示主机密钥' }).click();
  await ask.getByRole('button', { name: '显示', exact: true }).click();
  const field = group.getByLabel('主机密钥', { exact: true });
  await expect(field).toHaveValue(hostKey);
  await expect(field).toHaveAttribute('type', 'password');
  await expect(field).toHaveAttribute('readonly', '');
  await expect(group.getByText('60 秒后自动隐藏。')).toBeVisible();
  await group.getByRole('button', { name: '显示', exact: true }).click();
  await expect(field).toHaveAttribute('type', 'text');
  await expect(group.getByRole('button', { name: '隐藏', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await shots(page, info, 'settings-host-key-shown');
  await group.getByRole('button', { name: '隐藏', exact: true }).click();
  await expect(field).toHaveAttribute('type', 'password');

  // 「复制」 beside the shown key: no second question, the app copies.
  await group.getByRole('button', { name: '复制', exact: true }).click();
  await expect(group.getByRole('status')).toHaveText('已复制，60 秒后清除剪贴板');
  expect(await page.evaluate(() => (window as unknown as { __clipboard: string }).__clipboard)).toBe(hostKey);
  expect(await calls(page)).toEqual(['hostKey', 'copyHostKey']);

  await page.clock.fastForward(59_000);
  await expect(field).toHaveValue(hostKey);
  await page.clock.fastForward(1_000);
  await expect(group.getByLabel('主机密钥', { exact: true })).toHaveCount(0);
  await expect(group.getByRole('status')).toHaveCount(0);
  await expect(group.getByRole('button', { name: '显示主机密钥' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(hostKey);
  // The key is in no attribute either.
  expect(await page.content()).not.toContain(hostKey);

  // 「收起」 hides it at once.
  await group.getByRole('button', { name: '显示主机密钥' }).click();
  await page.getByRole('dialog', { name: '显示本机的主机密钥？' }).getByRole('button', { name: '显示', exact: true }).click();
  await expect(field).toHaveValue(hostKey);
  await group.getByRole('button', { name: '收起' }).click();
  await expect(field).toHaveCount(0);
});

test('本机: 「复制主机密钥」 asks first, then says the clipboard clears in 60 s; leaving the page hides a shown key @host30', async ({ page }, info) => {
  await open(page, { rows: [localRow(), office], local: true });
  const group = keyGroup(page);
  await group.getByRole('button', { name: '复制主机密钥' }).click();
  const ask = page.getByRole('dialog', { name: '复制本机的主机密钥？' });
  await expect(ask).toContainText('60 秒后自动清除剪贴板。');
  await ask.getByRole('button', { name: '复制', exact: true }).click();
  await expect(group.getByRole('status')).toHaveText('已复制，60 秒后清除剪贴板');
  // Copying alone never puts the key in the page.
  await expect(group.getByLabel('主机密钥', { exact: true })).toHaveCount(0);
  expect(await calls(page)).toEqual(['copyHostKey']);
  await shots(page, info, 'settings-host-key-copied');

  // Another settings page and back: a shown key is gone.
  await group.getByRole('button', { name: '显示主机密钥' }).click();
  await page.getByRole('dialog', { name: '显示本机的主机密钥？' }).getByRole('button', { name: '显示', exact: true }).click();
  await expect(group.getByLabel('主机密钥', { exact: true })).toHaveValue(hostKey);
  await goToSettings(page, '外观');
  await goToSettings(page, '此主机');
  await showHostTab(page, '数据');
  await expect(keyGroup(page).getByRole('button', { name: '显示主机密钥' })).toBeVisible();
  await expect(keyGroup(page).getByLabel('主机密钥', { exact: true })).toHaveCount(0);

  // The page hidden (another host shown, the window hidden): gone too.
  await keyGroup(page).getByRole('button', { name: '显示主机密钥' }).click();
  await page.getByRole('dialog', { name: '显示本机的主机密钥？' }).getByRole('button', { name: '显示', exact: true }).click();
  await expect(keyGroup(page).getByLabel('主机密钥', { exact: true })).toHaveValue(hostKey);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(keyGroup(page).getByLabel('主机密钥', { exact: true })).toHaveCount(0);
});

test('a refusal from the app shows its reason and no key', async ({ page }) => {
  await open(page, { rows: [localRow(), office], local: true });
  await page.evaluate(() => {
    const bridge = (window as unknown as { polyforgeLocalWorkstation: Record<string, unknown> }).polyforgeLocalWorkstation;
    bridge.hostKey = async () => { throw new Error("Error invoking remote method 'local-workstation:host-key': Error: 此页面无权查看本机的主机密钥。"); };
  });
  const group = keyGroup(page);
  await group.getByRole('button', { name: '显示主机密钥' }).click();
  await page.getByRole('dialog', { name: '显示本机的主机密钥？' }).getByRole('button', { name: '显示', exact: true }).click();
  await expect(group.getByRole('alert')).toHaveText('此页面无权查看本机的主机密钥。');
  await expect(group.getByLabel('主机密钥', { exact: true })).toHaveCount(0);
});

test('no host key on a remote host\'s page, in a plain browser, or in a Mac app whose local bridge lacks it', async ({ page, context }) => {
  // A remote host shown in the Mac app: its page has the host bridge, never the local one.
  await open(page, { rows: [localRow(false), { ...office, current: true }], local: false });
  await expect(settings(page).getByRole('region', { name: '连接', exact: true }).getByLabel('主机名称', { exact: true })).toHaveValue('办公室 Linux');
  await expect(page.getByRole('button', { name: '显示主机密钥' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '复制主机密钥' })).toHaveCount(0);

  // A browser on this Mac's host (e.g. over Tailscale): no bridge at all.
  const browser = await context.newPage();
  await open(browser, { local: false });
  await expect(browser.getByRole('button', { name: '显示主机密钥' })).toHaveCount(0);
  await expect(browser.getByText('这里不能更换主机密钥', { exact: false })).toHaveCount(0);

  // An older Mac app (dev.25): its local bridge has no hostKey.
  const older = await context.newPage();
  await older.addInitScript(() => {
    (window as unknown as Record<string, unknown>).polyforgeLocalWorkstation = { update: async () => {} };
  });
  await open(older, { rows: [localRow(), office], local: false });
  // Its 此主机 shows (on 数据, where the key would be).
  await expect(settings(older).getByRole('tablist', { name: '主机页签', exact: true }).getByRole('tab', { name: '数据' }))
    .toHaveAttribute('aria-selected', 'true');
  await expect(older.getByRole('button', { name: '显示主机密钥' })).toHaveCount(0);
});
