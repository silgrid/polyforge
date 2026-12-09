// carries: apps/client/src/renderer/settings/SettingsDevices.tsx, apps/client/src/renderer/settings/devices-client.ts, apps/client/src/renderer/settings/android-app.ts, apps/client/src/renderer/settings/settings-devices.css, apps/client/src/renderer/PairLanding.tsx, apps/client/src/renderer/pair-landing.css, apps/client/src/renderer/main.tsx, apps/client/src/renderer/SettingsView.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page, Route, TestInfo } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';
import { qrPath } from '../src/renderer/settings/qr.ts';

// 设置 › 主机 › 对外访问 › 手机 (plan-android §3, S2; a section of 对外访问 since polyforge#314) against a stand-in for the station's device routes (workstation/service/
// devices.ts, whose own tests cover the rules): the pairing QR code drawn with uqr, its countdown and expiry, 重新生成
// and 取消, the cleartext and loopback warnings, the list with the phone that just scanned, removal with confirmation, a
// device's own page (no pairing, A4), an older host; and /app/pair, where a camera app lands without the Polyforge app.

type Row = { id: string; name: string; platform: string; createdAt: number; lastSeenAt: number; origin: string; current: boolean };
type Devices = {
  devices: Row[]; canPair: boolean; origin: string; cleartext: boolean; expiresIn: number;
  /** Requests in order: `POST pairing`, `DELETE pairing`, `DELETE <id>`. */
  calls: string[]; urls: string[]; missing?: boolean;
  /** A host signing its HTTPS itself (dev.31): the CA's pin in the code and its fingerprint, or `caMissing`. */
  pin?: string; caFingerprint?: string; caMissing?: boolean;
};

const lan = 'http://192.168.1.20:30080';
const tailnet = 'https://polyforge-gcp.tail1234.ts.net';
const minute = 60_000;
const at = Date.parse('2026-12-02T09:30:00');
const row = (id: string, name: string, extra: Partial<Row> = {}): Row =>
  ({ id, name, platform: 'android', createdAt: at, lastSeenAt: at + 90 * minute, origin: tailnet, current: false, ...extra });

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const block = (page: Page) => settings(page).getByRole('region', { name: '手机', exact: true });
const panel = (page: Page) => block(page).getByRole('group', { name: '配对二维码', exact: true });
const list = (page: Page) => block(page).getByRole('list', { name: '已添加的手机', exact: true });

/** The station's device routes, answered from `state`; a phone's claim is `state.devices.push(…)`. */
async function serveDevices(page: Page, state: Devices) {
  let count = 0;
  await page.route(url => url.pathname === '/api/devices' || url.pathname.startsWith('/api/devices/'), async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (state.missing) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
    if (path === '/api/devices' && method === 'GET') return route.fulfill({ json: { devices: state.devices, max: 32, canPair: state.canPair } });
    if (path === '/api/devices/pairing' && method === 'POST') {
      state.calls.push('POST pairing');
      const ticket = `${String(++count).padStart(2, '0')}${'Ab3_-'.repeat(9).slice(0, 41)}`;
      const url = `${state.origin}/app/pair#v1.${ticket}${state.pin ? `.${state.pin}` : ''}`;
      state.urls.push(url);
      return route.fulfill({ json: { url, origin: state.origin, expiresAt: Date.now() + state.expiresIn * 1000, expiresIn: state.expiresIn, cleartext: state.cleartext,
        ...(state.caFingerprint && { caFingerprint: state.caFingerprint }), ...(state.caMissing && { caMissing: true }) } });
    }
    if (path === '/api/devices/pairing' && method === 'DELETE') {
      state.calls.push('DELETE pairing');
      return route.fulfill({ json: { ok: true } });
    }
    const id = path.slice('/api/devices/'.length);
    if (method === 'DELETE') {
      state.calls.push(`DELETE ${id}`);
      state.devices = state.devices.filter(device => device.id !== id);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ status: 405, json: { error: 'Method not allowed.' } });
  });
}

async function open(page: Page, state: Partial<Devices> = {}): Promise<Devices> {
  const devices: Devices = { devices: [], canPair: true, origin: lan, cleartext: true, expiresIn: 300, calls: [], urls: [], ...state };
  const data = { settings: { cells: [], canAddCells: false }, remote: { view: { state: 'off', enabled: false, hostname: 'polyforge-gcp', latest: '1.104.7' } } };
  expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
  await page.context().clearCookies();
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults: [
    { harness: 'pi', model: '', modelOptions: [], effort: '', effortOptions: [] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [] },
  ] } }));
  await page.route('**/api/settings/connections', route => route.fulfill({ json: { connections: [] } }));
  await serveDevices(page, devices);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '对外访问');
  await expect(block(page)).toBeVisible();
  await expect(block(page).getByText('正在读取手机列表…')).toHaveCount(0);
  return devices;
}

async function expectQr(qr: Locator, value: string) {
  await expect(qr).toBeVisible();
  await expect(qr.locator('path')).toHaveAttribute('d', qrPath(value).path);
}

/** Nothing in the settings content sticks out sideways, at the smallest window the settings spec checks. */
async function expectFits(page: Page, name: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    return {
      content: content.scrollWidth - content.clientWidth,
      sticking: [...content.querySelectorAll('*')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(element => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`),
    };
  });
  expect(fit, name).toEqual({ content: 0, sticking: [] });
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function shoot(page: Page, testInfo: TestInfo, name: string) {
  await block(page).scrollIntoViewIfNeeded();
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await block(page).screenshot({ path: testInfo.outputPath(`devices-${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1280, height: 900 } });

test('添加手机 shows the one-time QR code with its countdown and the cleartext warning; 重新生成 replaces it; the phone that scans it shows up @host30', async ({ page }, testInfo) => {
  const devices = await open(page);
  await expect(settings(page).getByRole('region', { name: '对外访问设置', exact: true }).getByRole('heading', { level: 3 }))
    .toHaveText(['连接状态', '手机']);
  await expect(block(page).getByRole('link', { name: '下载安卓 App' })).toHaveAttribute('href', 'https://polyforge.silgrid.ai/#android');
  const advanced = settings(page).locator('.pf-settings-remote-advanced');
  await expect(advanced).toHaveJSProperty('open', false);
  await advanced.locator('summary').click();
  await expect(advanced.getByRole('group', { name: '安卓 App' })).toContainText('签名证书 SHA-256尚未发布（首个签名版发布后在此显示，安装前请核对）');
  await advanced.locator('summary').click();
  await expect(block(page).getByText('还没有添加手机', { exact: true })).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await shoot(page, testInfo, 'empty');

  await block(page).getByRole('button', { name: '添加手机', exact: true }).click();
  await expectQr(panel(page).getByRole('img', { name: '手机配对二维码' }), devices.urls[0]);
  expect(devices.urls[0]).toMatch(/^http:\/\/192\.168\.1\.20:30080\/app\/pair#v1\.[A-Za-z0-9_-]{43}$/);
  await expect(panel(page).getByRole('timer', { name: '剩余有效时间' })).toHaveText(/^(5:00|4:5\d) 后失效$/);
  await expect(panel(page).getByText(lan, { exact: true })).toBeVisible();
  await expect(panel(page).getByText('明文', { exact: true })).toBeVisible();
  // One sentence (T-P1); what can be seen on the network under 「了解更多」.
  await expect(panel(page).getByRole('note')).toHaveText(/^明文连接只在可信网络用；手机浏览器要先开启对外访问。了解更多二维码里的一次性票据、手机的设备凭据和登录 Cookie 在网络上可被看到/);
  await expect(block(page).getByRole('button', { name: '添加手机' })).toHaveCount(0);
  // The countdown moves.
  const first = await panel(page).getByRole('timer').textContent();
  await expect(panel(page).getByRole('timer')).not.toHaveText(first!, { timeout: 3000 });
  await expectFits(page, 'pairing');
  await shoot(page, testInfo, 'pairing-cleartext');

  await panel(page).getByRole('button', { name: '重新生成' }).click();
  await expect.poll(() => devices.urls.length).toBe(2);
  await expectQr(panel(page).getByRole('img', { name: '手机配对二维码' }), devices.urls[1]);
  expect(devices.urls[1]).not.toBe(devices.urls[0]);

  // The phone claims the ticket: the page reads the list again, closes the code and names the new phone.
  devices.devices.push(row('a1b2c3d4e5f60718', 'Pixel 7', { origin: lan, createdAt: Date.now(), lastSeenAt: Date.now() }));
  await expect(panel(page)).toHaveCount(0, { timeout: 5000 });
  await expect(block(page).getByRole('status').filter({ hasText: '已添加「Pixel 7」。' })).toBeVisible();
  const added = list(page).getByRole('listitem', { name: 'Pixel 7' });
  await expect(added).toContainText('明文');
  await expect(added).toContainText(/Android · 添加于 (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2} · 最近登录/);
  await expect(block(page).getByText('1 / 32 台')).toBeVisible();
  expect(devices.calls).toEqual(['POST pairing', 'POST pairing']);
  await shoot(page, testInfo, 'added');
});

test('a code expires in place and 重新生成 brings a fresh one; over ts.net there is no warning; 取消 drops the ticket', async ({ page }, testInfo) => {
  const devices = await open(page, { origin: tailnet, cleartext: false, expiresIn: 2, devices: [row('0011223344556677', 'Galaxy S24')] });
  await block(page).getByRole('button', { name: '添加手机' }).click();
  await expectQr(panel(page).getByRole('img', { name: '手机配对二维码' }), devices.urls[0]);
  await expect(panel(page).getByText(tailnet, { exact: true })).toBeVisible();
  await expect(panel(page).getByRole('note')).toHaveCount(0);
  await expect(panel(page).getByText('明文', { exact: true })).toHaveCount(0);
  await expect(panel(page).getByText('二维码已过期，请重新生成。')).toBeVisible({ timeout: 5000 });
  await expect(panel(page).getByText('已过期', { exact: true })).toBeVisible();
  await expect(panel(page).getByRole('timer')).toHaveCount(0);
  await shoot(page, testInfo, 'expired');

  devices.expiresIn = 300;
  await panel(page).getByRole('button', { name: '重新生成' }).click();
  await expect(panel(page).getByRole('timer')).toHaveText(/^(5:00|4:5\d) 后失效$/);
  await expectQr(panel(page).getByRole('img', { name: '手机配对二维码' }), devices.urls[1]);
  await panel(page).getByRole('button', { name: '取消' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => devices.calls).toEqual(['POST pairing', 'POST pairing', 'DELETE pairing']);
  // The ts.net phone in the list has no 明文 mark.
  await expect(list(page).getByRole('listitem', { name: 'Galaxy S24' })).not.toContainText('明文');
});

test('a page opened on this computer\'s own address says a phone cannot open it @host30', async ({ page }) => {
  const devices = await open(page, { origin: 'http://127.0.0.1:30143' });
  await block(page).getByRole('button', { name: '添加手机' }).click();
  await expectQr(panel(page).getByRole('img', { name: '手机配对二维码' }), devices.urls[0]);
  await expect(panel(page).getByRole('note').filter({ hasText: '此地址手机打不开：请从局域网地址打开此页，或开启对外访问。' })).toBeVisible();
});

test('移除 asks first, then removes the phone; cancelling keeps it @host30', async ({ page }, testInfo) => {
  const devices = await open(page, { devices: [row('0011223344556677', 'Galaxy S24'), row('8899aabbccddeeff', 'Pixel 7', { origin: lan })] });
  await expect(list(page).getByRole('listitem')).toHaveCount(2);
  await expect(block(page).getByText('2 / 32 台')).toBeVisible();
  await expectFits(page, 'list');
  await shoot(page, testInfo, 'list');
  await list(page).getByRole('listitem', { name: 'Pixel 7' }).getByRole('button', { name: '移除' }).click();
  const confirm = page.getByRole('dialog', { name: '移除「Pixel 7」？' });
  await expect(confirm).toContainText('该设备立即退出登录，再连需重新扫码。');
  await expect(confirm).not.toContainText('这是此设备');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  expect(devices.calls).toEqual([]);
  await list(page).getByRole('listitem', { name: 'Pixel 7' }).getByRole('button', { name: '移除' }).click();
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(list(page).getByRole('listitem')).toHaveCount(1);
  await expect(list(page).getByRole('listitem', { name: 'Galaxy S24' })).toBeVisible();
  expect(devices.calls).toEqual(['DELETE 8899aabbccddeeff']);
});

test('an iPhone (platform ios) is listed as iPhone next to the Android phones, and removed the same way', async ({ page }, testInfo) => {
  const devices = await open(page, { devices: [row('0011223344556677', 'iPhone 16', { platform: 'ios' }), row('8899aabbccddeeff', 'Pixel 7')] });
  const iphone = list(page).getByRole('listitem', { name: 'iPhone 16' });
  await expect(iphone).toContainText(/^iPhone 16iPhone · 添加于 (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2} · 最近登录/);
  await expect(iphone.locator('.pf-settings-devices-icon')).toHaveAttribute('data-platform', 'ios');
  await expect(list(page).getByRole('listitem', { name: 'Pixel 7' })).toContainText(/Android · 添加于/);
  await expectFits(page, 'list-ios');
  await shoot(page, testInfo, 'list-ios');
  await iphone.getByRole('button', { name: '移除' }).click();
  await page.getByRole('dialog', { name: '移除「iPhone 16」？' }).getByRole('button', { name: '移除' }).click();
  await expect(list(page).getByRole('listitem')).toHaveCount(1);
  expect(devices.calls).toEqual(['DELETE 0011223344556677']);
});

test('two ways in (the Android app; any phone browser with the Tailscale app, for iPhones): the copy, 复制配对链接, a browser device listed as 浏览器 @host30', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const devices = await open(page, { origin: tailnet, cleartext: false,
    devices: [row('0011223344556677', 'iPhone · 主屏幕', { platform: 'web' }), row('8899aabbccddeeff', 'Pixel 7')] });
  const ways = block(page).getByRole('list', { name: '两种添加方式' });
  await expect(ways).toBeHidden();
  await block(page).getByText('了解更多', { exact: true }).click();
  await expect(ways.getByRole('listitem')).toHaveText([
    'Polyforge 安卓 App：在 App 里点「扫码添加主机」，扫「添加手机」的码。',
    'iPhone 与其他手机：用浏览器 + Tailscale App。先开启对外访问，手机登录同一 Tailscale 后用相机扫码。',
  ]);
  // QRLABEL's distinction: the address code of 对外访问 only opens the page; this page's code signs in.
  await expect(block(page)).toContainText('「添加手机」的码免输密钥，5 分钟内有效、只能用一次。');
  await expect(block(page)).toContainText('网址码只打开页面，要输入主机密钥。');
  await expect(block(page)).toContainText('iPhone 主屏幕上的 Polyforge 与 Safari 不共用登录');
  // The host key cannot be changed anywhere: no sentence says what changing it does (S16).
  await expect(block(page)).not.toContainText('更换主机密钥');
  const browser = list(page).getByRole('listitem', { name: 'iPhone · 主屏幕' });
  await expect(browser).toContainText(/^iPhone · 主屏幕浏览器 · 添加于 (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2} · 最近登录/);
  await expect(browser.locator('.pf-settings-devices-icon')).toHaveAttribute('data-platform', 'web');

  await block(page).getByRole('button', { name: '添加手机' }).click();
  await expect(panel(page)).toContainText('安卓 App：点「扫码添加主机」扫左侧二维码。');
  await expect(panel(page)).toContainText('其他手机：连上 Tailscale 后用相机扫码登录。');
  await expect(panel(page).getByRole('note')).toHaveCount(0);
  // Named for the link it copies (K24): 对外访问's link is another one.
  await panel(page).getByRole('button', { name: '复制配对链接' }).click();
  await expect(panel(page).getByRole('status')).toHaveText('已复制配对链接：5 分钟内在手机主屏幕 App 里粘贴。');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(devices.urls[0]);
  await expectFits(page, 'two-ways');
  // The block from its top, in the settings dialog as the owner sees it.
  await block(page).evaluate(element => element.scrollIntoView({ block: 'start' }));
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await settings(page).screenshot({ path: testInfo.outputPath(`devices-two-ways-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // A browser device is removed like a phone.
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await browser.getByRole('button', { name: '移除' }).click();
  await page.getByRole('dialog', { name: '移除「iPhone · 主屏幕」？' }).getByRole('button', { name: '移除' }).click();
  await expect(list(page).getByRole('listitem')).toHaveCount(1);
  expect(devices.calls).toEqual(['POST pairing', 'DELETE pairing', 'DELETE 0011223344556677']);
});

test('over cleartext HTTP the code says a phone browser cannot use it (only the Android app), and how to get one that can @host30', async ({ page }) => {
  await open(page);
  await block(page).getByRole('button', { name: '添加手机' }).click();
  await expect(panel(page).getByRole('note')).toContainText('手机浏览器要先开启对外访问。');
  await expect(panel(page).getByRole('note')).toContainText('手机浏览器不能用此码登录（只有安卓 App 可以）：要用 iPhone 或手机浏览器，请先开启「对外访问」，再重新生成。');
});

test('a phone\'s own page cannot add another phone (A4) and marks itself; an older host says it cannot pair @host30', async ({ page }, testInfo) => {
  await open(page, { canPair: false, devices: [row('0011223344556677', 'Galaxy S24', { current: true })] });
  await expect(block(page).getByRole('button', { name: '添加手机' })).toHaveCount(0);
  await expect(block(page).getByRole('note')).toHaveText('只有用主机密钥登录的页面能添加手机；手机上的页面不能再添加别的设备。');
  const self = list(page).getByRole('listitem', { name: 'Galaxy S24' });
  await expect(self.getByText('此设备', { exact: true })).toBeVisible();
  await shoot(page, testInfo, 'device-page');
  await self.getByRole('button', { name: '移除' }).click();
  await expect(page.getByRole('dialog', { name: '移除「Galaxy S24」？' })).toContainText('这是此设备：移除后此页也会退出。');
  await page.getByRole('dialog', { name: '移除「Galaxy S24」？' }).getByRole('button', { name: '取消' }).click();

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, { missing: true });
  await expect(block(page).getByText('此主机版本过旧，不支持添加手机。请先更新主机。')).toBeVisible();
  await expect(block(page).getByRole('link', { name: '下载安卓 App' })).toBeVisible();
});

test('a host signing its HTTPS itself: the code carries its CA\'s SHA-256 and the page shows the fingerprint; without one it says how to get it', async ({ page }, testInfo) => {
  const direct = 'https://203.0.113.10:8443';
  const pin = 'Zq9_-'.repeat(9).slice(0, 43);
  const fingerprint = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
  const devices = await open(page, { origin: direct, cleartext: false, pin, caFingerprint: fingerprint });
  await block(page).getByRole('button', { name: '添加手机', exact: true }).click();
  expect(devices.urls[0]).toMatch(new RegExp(`^https://203\\.0\\.113\\.10:8443/app/pair#v1\\.[A-Za-z0-9_-]{43}\\.${pin}$`));
  await expectQr(panel(page).getByRole('img', { name: '手机配对二维码' }), devices.urls[0]);
  const ca = panel(page).getByRole('group', { name: '主机证书' });
  await expect(ca).toContainText('主机自己签发的 HTTPS 证书');
  await expect(ca.getByText(fingerprint, { exact: true })).toBeVisible();
  await expect(panel(page).getByText('明文', { exact: true })).toHaveCount(0);
  await expectFits(page, 'pairing-pinned');
  await shoot(page, testInfo, 'pairing-pinned');

  devices.pin = undefined; devices.caFingerprint = undefined; devices.caMissing = true;
  await panel(page).getByRole('button', { name: '重新生成' }).click();
  await expect.poll(() => devices.urls.length).toBe(2);
  expect(devices.urls[1]).toMatch(/#v1\.[A-Za-z0-9_-]{43}$/);
  await expect(panel(page).getByRole('group', { name: '主机证书' })).toHaveCount(0);
  await expect(panel(page).getByRole('note').filter({ hasText: '没有给出它自己的 HTTPS 证书指纹' })).toContainText('--upgrade');
  await shoot(page, testInfo, 'pairing-ca-missing');
});

/** The station answers /app/pair with the page itself (static.ts); the fixture serves it at /pair. */
async function landing(page: Page, hash: string) {
  const html = await (await page.request.get('/')).text();
  const requests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url()); });
  await page.route(url => url.pathname === '/pair', route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(`/pair${hash}`);
  await expect(page.getByRole('heading', { name: '登录 Polyforge' })).toBeVisible();
  return requests;
}

test('/app/pair in a browser drops the ticket from the address and sends nothing until 登录此浏览器; the app\'s way is named', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await landing(page, `#v1.${'Ab3_-'.repeat(9).slice(0, 43)}`);
  const host = new URL(page.url()).host;
  await expect(page.getByRole('main')).toContainText(`这是主机 ${host} 的手机配对码。`);
  await expect(page.getByRole('button', { name: '登录此浏览器' })).toBeEnabled();
  await expect(page.getByRole('main')).toContainText('用 Polyforge 安卓 App？不要在这里登录：在 App 里点「扫码添加主机」');
  expect(await page.evaluate(() => location.hash)).toBe('');
  expect(page.url()).not.toContain('#');
  await expect(page.getByRole('note').filter({ hasText: '只扫你自己主机设置页里的码' })).toBeVisible();
  // The fixture is plain HTTP on 127.0.0.1: the cleartext warning shows.
  await expect(page.getByRole('note').filter({ hasText: '明文连接：此地址是 http' })).toBeVisible();
  await expect(page.getByRole('link', { name: '下载安卓 App' })).toHaveAttribute('href', 'https://polyforge.silgrid.ai/#android');
  await expect(page.getByRole('button', { name: '设置主机' })).toHaveCount(0);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: testInfo.outputPath(`pair-landing-${scheme}.png`), fullPage: true });
  }
  expect(requests).toEqual([]);
});

test('/app/pair with a CA pin after the ticket (a host signing its HTTPS itself) is a valid link; the pin goes with the fragment', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await landing(page, `#v1.${'Ab3_-'.repeat(9).slice(0, 43)}.${'Zq9_-'.repeat(9).slice(0, 43)}`);
  await expect(page.getByRole('button', { name: '登录此浏览器' })).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => location.hash)).toBe('');
  expect(requests).toEqual([]);
});

test('/app/pair with a broken link says so', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await landing(page, '#v1.short');
  await expect(page.getByRole('alert')).toHaveText(/^此配对链接不完整或已损坏。/);
  await expect(page.getByRole('link', { name: '打开此主机的网页版' })).toHaveAttribute('href', './');
  await expect(page.getByRole('button', { name: '登录此浏览器' })).toHaveCount(0);
  expect(await page.evaluate(() => location.hash)).toBe('');
  expect(requests).toEqual([]);
});
