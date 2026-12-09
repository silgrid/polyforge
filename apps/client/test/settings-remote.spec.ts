// carries: apps/client/src/renderer/settings/SettingsRemote.tsx, apps/client/src/renderer/settings/remote-client.ts, apps/client/src/renderer/settings/QrCode.tsx, apps/client/src/renderer/settings/qr.ts, apps/client/src/renderer/settings/settings-remote.css, apps/client/src/renderer/SettingsView.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';
import { qrPath } from '../src/renderer/settings/qr.ts';

// 设置 › 主机 › 对外访问 (Tailscale private mode) against the fixture's GET/POST /api/host/remote (test/fixture.mjs
// createRemote): every state of the route, the switch and what each state asks for, the QR codes, the version row (D6),
// the access switch (D2), and the confirmation before 关闭 or 「退出 Tailscale」 cuts off a page opened through the tailnet (D7).

const loginUrl = 'https://login.tailscale.com/a/1f2e3d4c5b6a';
const address = 'https://polyforge-gcp.tail1234.ts.net';
const day = 86_400_000;
const connected = {
  state: 'connected', enabled: true, hostname: 'polyforge-gcp', allowTailnet: false, address, login: 'owner@example.com',
  keyExpiry: new Date(Date.now() + 170 * day).toISOString(), installed: '1.104.7', latest: '1.104.7',
};

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const card = (page: Page) => settings(page).getByRole('region', { name: '对外访问', exact: true });
const main = (page: Page) => card(page).getByRole('region', { name: '连接状态', exact: true });
const phones = (page: Page) => card(page).getByRole('region', { name: '手机', exact: true });
const advanced = (page: Page) => card(page).locator('.pf-settings-remote-advanced');
const logoutButton = (page: Page) => advanced(page).getByRole('button', { name: '退出 Tailscale', exact: true });
async function openAdvanced(page: Page) {
  const details = advanced(page);
  if (!await details.evaluate(element => (element as HTMLDetailsElement).open)) await details.locator('summary').click();
}
/** The connection's own row: its switch and its state's badge (the version row has badges of its own). */
const connection = (page: Page) => main(page).getByRole('group', { name: 'Tailscale 连接', exact: true });
/** A row of the Tailscale section by its label. */
const rowOf = (page: Page, label: string) => main(page).locator('.pf-settings-row', { has: page.locator('.pf-settings-row-label', { hasText: new RegExp(`^${label}$`) }) });
const versions = (page: Page) => card(page).getByRole('group', { name: 'Tailscale 版本', exact: true });
const power = (page: Page) => main(page).getByRole('switch', { name: '开启对外访问', exact: true });
type Remote = { view: Record<string, unknown>; posts: Record<string, unknown>[] };

async function open(page: Page, remote?: Record<string, unknown>) {
  // `settings`: the station's settings read answers, so the page shows no read failure above the card.
  const data = { settings: { cells: [], canAddCells: false }, ...(remote ? { remote } : {}) };
  expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
  await page.context().clearCookies();
  // The page's other station reads, answered so no read failure shows above the card in the screenshots.
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults: [
    { harness: 'pi', model: '', modelOptions: [], effort: '', effortOptions: [] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [] },
  ] } }));
  await page.route('**/api/settings/connections', route => route.fulfill({ json: { connections: [] } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '对外访问');
  await expect(card(page)).toBeVisible();
  await expect(card(page).getByText('正在读取', { exact: false })).toHaveCount(0);
}

const fixture = async (page: Page): Promise<Remote> => (await page.request.get('/__fixture/remote')).json();
/** The host's own progress: the next GET answers this. */
async function progress(page: Page, view: Record<string, unknown>) {
  expect((await page.request.post('/__fixture/remote', { data: { view } })).ok()).toBe(true);
}
async function reads(page: Page) {
  const trace: { method: string; pathname: string }[] = await (await page.request.get('/__fixture/trace')).json();
  return trace.filter(call => call.pathname === '/api/host/remote' && call.method === 'GET').length;
}

/** The QR code draws exactly `value`'s modules. */
async function expectQr(qr: Locator, value: string) {
  await expect(qr).toBeVisible();
  await expect(qr.locator('path')).toHaveAttribute('d', qrPath(value).path);
}

/** Nothing on the page sticks out sideways or scrolls sideways at the smallest window the settings spec checks. */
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

/** The settings dialog in the light and the dark theme (the page follows the system's until one is chosen). */
async function shoot(page: Page, testInfo: TestInfo, name: string) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await settings(page).screenshot({ path: testInfo.outputPath(`remote-${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1280, height: 900 } });

test('remote access puts connection, phones and collapsed advanced in order at desktop and 390px', async ({ page }, info) => {
  test.setTimeout(60_000);
  await page.route(url => url.pathname === '/api/devices', route => route.fulfill({ json: { devices: [
    { id: 'phone-1', name: '示例手机', platform: 'android', createdAt: 0, lastSeenAt: 0 },
  ], max: 32, canPair: true } }));
  await open(page, { view: connected });
  await expect(settings(page).getByRole('button', { name: '添加手机', exact: true })).toBeVisible();
  const layout = [];
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const pageContent = settings(page).getByRole('region', { name: '对外访问设置', exact: true });
    await pageContent.screenshot({ path: info.outputPath(`remote-${width}.png`) });
    layout.push(await pageContent.locator('h3, summary').allTextContents());
  }
  for (const headings of layout) {
    expect(headings.filter(text => ['连接状态', '手机', '高级'].includes(text))).toEqual(['连接状态', '手机', '高级']);
  }
  await expect(advanced(page)).toHaveJSProperty('open', false);
  await expect(logoutButton(page)).toBeHidden();
  await openAdvanced(page);
  await expect(logoutButton(page)).toBeVisible();
  await expect(advanced(page).getByText('签名证书 SHA-256', { exact: true })).toBeVisible();
});

test('first use: the hostname, then install, start, the login link and its QR code, then connected; polling stops there @host30', async ({ page, context, baseURL }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  await open(page, { view: { state: 'off', enabled: false, hostname: 'polyforge-gcp', latest: '1.104.7' } });
  await expect(main(page)).toContainText('仅你自己的设备可访问，手机需登录同一 Tailscale 账号。');
  await expect(main(page)).toContainText('Tailscale 免费版仅限非商业用途。');
  // Where it writes is the page's, beside its title (UI-COPY A22): the section does not say it again.
  await expect(main(page).locator('.pf-settings-scope-tag')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '设置', exact: true }).locator('.pf-settings-page:not([hidden]) .pf-settings-page-scope')).toHaveText('此主机');
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();
  await expect(power(page)).not.toBeChecked();
  const hostname = main(page).getByRole('textbox', { name: '主机名', exact: true });
  await expect(hostname).toHaveValue('polyforge-gcp');
  await expect(main(page).getByText(/证书日志/)).toBeVisible();
  await openAdvanced(page);
  await expect(versions(page).getByText('未安装', { exact: true })).toBeVisible();
  await expect(card(page).getByRole('switch', { name: '允许 tailnet 所有成员访问' })).not.toBeChecked();
  await expectFits(page, 'off');
  await shoot(page, testInfo, 'off-first-use');

  // An invalid name is refused in place and never sent.
  await hostname.fill('Poly_forge');
  await power(page).click();
  await expect(main(page).getByRole('alert')).toHaveText('主机名只能用小写字母、数字和 -，1–63 个字符，不能以 - 开头或结尾。');
  await expect(hostname).toHaveAttribute('aria-invalid', 'true');
  await expect(power(page)).not.toBeChecked();
  expect((await fixture(page)).posts).toEqual([]);

  // Enter in the field only keeps the name (C10, X-4); the switch turns it on with the name typed.
  await hostname.fill('polyforge-phone');
  await hostname.press('Enter');
  await expect(power(page)).not.toBeChecked();
  expect((await fixture(page)).posts).toEqual([]);
  await power(page).click();
  const install = main(page).getByRole('group', { name: 'Tailscale 安装进度', exact: true });
  await expect(install.getByText(/正在下载 Tailscale 1\.104\.7：12 MB \/ 39\.5 MB · 已用 2 秒/)).toBeVisible();
  await expect(install.getByRole('progressbar', { name: '下载进度' })).toHaveAttribute('aria-valuenow', '30');
  await expect(connection(page).getByText('正在安装', { exact: true })).toBeVisible();
  await expect(install.getByRole('button', { name: '取消并关闭' })).toBeVisible();
  await expect(power(page)).toBeChecked();
  await expect(power(page)).toBeDisabled();
  await expect(versions(page).getByText('正在安装', { exact: true })).toBeVisible();
  expect((await fixture(page)).posts).toEqual([{ action: 'enable', hostname: 'polyforge-phone' }]);
  await shoot(page, testInfo, 'installing');

  // The page reads again while the host moves on.
  await progress(page, { state: 'installing', job: { kind: 'install', step: 'verify', version: '1.104.7', elapsedMs: 4000 } });
  await expect(install.getByText('正在核对 Tailscale 1.104.7 的签名和校验和… · 已用 4 秒')).toBeVisible();
  await progress(page, { state: 'starting', installed: '1.104.7', job: null });
  await expect(main(page).getByRole('group', { name: 'Tailscale 启动进度' }).getByText('正在启动 Tailscale…')).toBeVisible();
  await expect(main(page).getByRole('button', { name: '取消' })).toHaveCount(0);
  await shoot(page, testInfo, 'starting');

  await progress(page, { state: 'waiting-login', authUrl: loginUrl });
  const login = main(page).getByRole('group', { name: 'Tailscale 登录', exact: true });
  await expect(login.getByText('用你的 Tailscale 账号登录；手机也登录同一账号。')).toBeVisible();
  await expect(login.getByRole('link', { name: '打开登录链接' })).toHaveAttribute('href', loginUrl);
  await expect(login.getByRole('link', { name: '打开登录链接' })).toHaveAttribute('target', '_blank');
  await expect(login.getByText(loginUrl, { exact: true })).toBeVisible();
  await expectQr(login.getByRole('img', { name: 'Tailscale 登录链接的二维码' }), loginUrl);
  // Named for the link it copies (K24).
  await login.getByRole('button', { name: '复制登录链接' }).click();
  await expect(card(page).getByText('已复制登录链接。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(loginUrl);
  await expectFits(page, 'waiting-login');
  await shoot(page, testInfo, 'waiting-login');

  await progress(page, { ...connected, hostname: 'polyforge-phone', address: 'https://polyforge-phone.tail1234.ts.net', authUrl: null });
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
  await expect(rowOf(page, '地址').getByText('https://polyforge-phone.tail1234.ts.net', { exact: true })).toBeVisible();
  await expect(rowOf(page, '账号').locator('.pf-settings-row-control')).toHaveText('owner@example.com');
  await expect(rowOf(page, '主机名').locator('.pf-settings-row-control')).toHaveText('polyforge-phone');
  await expect(rowOf(page, '登录到期').locator('.pf-settings-row-control')).toHaveText(/^\d{4}-\d{2}-\d{2}（还有 16[89] 天）$/);
  await expectQr(phones(page).getByRole('img', { name: '此主机地址的二维码' }), 'https://polyforge-phone.tail1234.ts.net');
  await main(page).getByRole('button', { name: '复制地址' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://polyforge-phone.tail1234.ts.net');
  await expect(power(page)).toBeChecked();
  await expect(power(page)).toBeEnabled();
  await expect(versions(page).getByText('已是最新', { exact: true })).toBeVisible();
  // Settled: no more reads.
  const settled = await reads(page);
  await page.waitForTimeout(3200);
  expect(await reads(page)).toBe(settled);
  await expectFits(page, 'connected');
  await shoot(page, testInfo, 'connected');
});

test('关闭 keeps the login and turns on again without one; 「退出 Tailscale」 asks first and forgets it @host30', async ({ page }, testInfo) => {
  await open(page, { view: connected });
  // Opened on this machine's own address: 关闭 needs no confirmation.
  await power(page).click();
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: /关闭对外访问/ })).toHaveCount(0);
  await expect(main(page).getByText('已关闭，登录保留；再打开时直接连接。')).toBeVisible();
  await expect(rowOf(page, '账号').locator('.pf-settings-row-control')).toHaveText('owner@example.com');
  await expect(rowOf(page, '地址')).toContainText(address);
  await expect(main(page).getByRole('textbox', { name: '主机名' })).toHaveCount(0);
  await shoot(page, testInfo, 'off-kept-login');

  await power(page).click();
  await expect(main(page).getByText('正在启动 Tailscale…')).toBeVisible();
  await progress(page, { state: 'connected' });
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();

  // Named for what it signs out of (K10).
  await openAdvanced(page);
  await expect(advanced(page).getByRole('button', { name: '退出登录' })).toHaveCount(0);
  await logoutButton(page).click();
  const confirm = page.getByRole('dialog', { name: '退出 Tailscale 账号 owner@example.com？' });
  await expect(confirm).toContainText('此主机会离开 tailnet，再开启时需重新登录。');
  await expect(confirm).not.toContainText('确认后会断开');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await logoutButton(page).click();
  await confirm.getByRole('button', { name: '退出 Tailscale' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(main(page).getByRole('textbox', { name: '主机名' })).toHaveValue('polyforge-gcp');
  expect((await fixture(page)).posts).toEqual([
    { action: 'disable' }, { action: 'enable', hostname: 'polyforge-gcp' }, { action: 'logout' },
  ]);
});

test('off with a kept login, 「退出 Tailscale」 is there too; connection help says who may open it as the access switch stands @host30', async ({ page }, testInfo) => {
  await open(page, { view: { ...connected, state: 'off', enabled: false } });
  await expect(main(page).getByText('已关闭，登录保留；再打开时直接连接。')).toBeVisible();
  // The standing hint follows 「允许 tailnet 所有成员访问」: only the owner's own devices, or every member's.
  await main(page).getByText('了解更多', { exact: true }).click();
  await openAdvanced(page);
  const hint = main(page).getByText(/^(仅你自己的设备|同一 tailnet 所有成员的设备)/);
  const access = card(page).getByRole('switch', { name: '允许 tailnet 所有成员访问' });
  await expect(hint).toHaveText('仅你自己的设备可访问，手机需登录同一 Tailscale 账号。');
  await access.click();
  await expect(access).toBeChecked();
  await expect(hint).toHaveText('同一 tailnet 所有成员的设备都可访问，仍需主机密钥。');
  await expectFits(page, 'off-kept-login-all-members');
  await shoot(page, testInfo, 'off-kept-login-all-members');
  await access.click();
  await expect(access).not.toBeChecked();
  await expect(hint).toHaveText('仅你自己的设备可访问，手机需登录同一 Tailscale 账号。');

  // Off, the host starts tailscaled for the logout and stops it again (host-remote.ts); the page asks first, as connected.
  await logoutButton(page).click();
  const confirm = page.getByRole('dialog', { name: '退出 Tailscale 账号 owner@example.com？' });
  await expect(confirm).toContainText('此主机会离开 tailnet，再开启时需重新登录。');
  await expect(confirm).not.toContainText('确认后会断开');
  await confirm.getByRole('button', { name: '退出 Tailscale' }).click();
  await expect(confirm).toHaveCount(0);
  // Logged out: first use again, with nothing left to sign out of.
  await expect(main(page).getByRole('textbox', { name: '主机名' })).toHaveValue('polyforge-gcp');
  await expect(logoutButton(page)).toHaveCount(0);
  expect((await fixture(page)).posts).toEqual([
    { action: 'access', allowTailnet: true }, { action: 'access', allowTailnet: false }, { action: 'logout' },
  ]);
});

test('opened through the tailnet address, 关闭 and 「退出 Tailscale」 first say they cut this page off (D7) @host30', async ({ page, baseURL }, testInfo) => {
  // The fixture's own origin stands in for the ts.net address the page was opened on.
  const origin = new URL(baseURL!).origin;
  await open(page, { view: { ...connected, address: origin } });
  await power(page).click();
  const off = page.getByRole('dialog', { name: '关闭对外访问？' });
  await expect(off).toContainText('此页经 Tailscale 打开，确认后会断开。');
  await expect(off).toContainText('Tailscale 登录保留，再打开时直接连接。');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('remote-confirm-disable-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: testInfo.outputPath('remote-confirm-disable-light.png') });
  await off.getByRole('button', { name: '取消' }).click();
  await expect(off).toHaveCount(0);
  await expect(power(page)).toBeChecked();
  expect((await fixture(page)).posts).toEqual([]);

  await openAdvanced(page);
  await logoutButton(page).click();
  const logout = page.getByRole('dialog', { name: /退出 Tailscale 账号/ });
  await expect(logout).toContainText('此页经 Tailscale 打开，确认后会断开。');
  await logout.getByRole('button', { name: '取消' }).click();

  await power(page).click();
  await off.getByRole('button', { name: '关闭对外访问', exact: true }).click();
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();
  expect((await fixture(page)).posts).toEqual([{ action: 'disable' }]);
});

test('the states the host waits in or stops at: approval, HTTPS, re-login, error, unsupported, an old host @host30', async ({ page, context, baseURL }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  await open(page, { view: { state: 'waiting-approval', enabled: true, hostname: 'polyforge-gcp', installed: '1.104.7', latest: '1.104.7',
    adminUrl: 'https://login.tailscale.com/admin/machines' } });
  const approval = main(page).getByRole('group', { name: '等待管理员批准' });
  await expect(approval).toContainText('此 tailnet 需管理员批准设备');
  await expect(approval.getByRole('link', { name: '打开管理台' })).toHaveAttribute('href', 'https://login.tailscale.com/admin/machines');
  await expect(approval.getByRole('button', { name: '取消并关闭' })).toBeVisible();
  await expect(main(page).getByText('等待批准', { exact: true })).toBeVisible();
  await shoot(page, testInfo, 'waiting-approval');
  // A custom login server has no console to link.
  await progress(page, { adminUrl: null });
  await expect(approval.getByRole('link')).toHaveCount(0);

  const enable = 'https://login.tailscale.com/f/serve?node=n1234';
  await progress(page, { state: 'waiting-https', authUrl: enable });
  const https = main(page).getByRole('group', { name: '开启 HTTPS 证书' });
  await expect(https).toContainText('此 tailnet 还没开启 HTTPS 证书');
  await expect(https.getByRole('link', { name: '开启 HTTPS 证书' })).toHaveAttribute('href', enable);
  await expect(https).toContainText('证书日志');
  await shoot(page, testInfo, 'waiting-https');
  await https.getByRole('button', { name: '取消并关闭' }).click();
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();

  await open(page, { view: { ...connected, state: 'needs-reauth', reason: 'key-expired' } });
  await expect(main(page).getByText('需要重新登录', { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('Tailscale 登录已过期，重新登录后地址不变。');
  await shoot(page, testInfo, 'needs-reauth');
  await main(page).getByRole('button', { name: '重新登录' }).click();
  await expect(main(page).getByRole('link', { name: '打开登录链接' })).toHaveAttribute('href', loginUrl);
  expect((await fixture(page)).posts).toEqual([{ action: 'relogin' }]);

  const detail = 'tailscale: download https://pkgs.tailscale.com/stable/tailscale_1.104.7_amd64.tgz: dial tcp: i/o timeout';
  await open(page, { view: { state: 'error', enabled: false, hostname: 'polyforge-gcp', reason: 'download-failed', detail } });
  await expect(main(page).getByText('出错', { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('无法下载 Tailscale，请检查主机网络后重试。');
  // The host's words under 「详情」, with 「复制」 (C5).
  await main(page).locator('.desktop-error').getByText('详情', { exact: true }).click();
  await main(page).getByRole('button', { name: '复制', exact: true }).click();
  await expect(main(page).getByText('已复制', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`无法下载 Tailscale，请检查主机网络后重试。\n${detail}`);
  await expect(main(page).getByRole('textbox', { name: '主机名' })).toHaveValue('polyforge-gcp');
  await shoot(page, testInfo, 'error');
  await main(page).getByRole('button', { name: '重试' }).click();
  await expect(connection(page).getByText('正在安装', { exact: true })).toBeVisible();
  expect((await fixture(page)).posts).toEqual([{ action: 'enable', hostname: 'polyforge-gcp' }]);

  // A code the page does not know is named.
  await open(page, { view: { state: 'error', enabled: true, hostname: 'polyforge-gcp', login: 'owner@example.com', reason: 'tailnet-on-fire' } });
  await expect(main(page)).toContainText('对外访问操作未完成（tailnet-on-fire）。');
  await expect(main(page).getByText('详情', { exact: true })).toHaveCount(0);

  for (const [reason, sentence, name] of [
    ['launcher-outdated', '主机镜像版本过旧，不支持对外访问。请更新主机镜像后再试。', 'unsupported-launcher'],
    ['not-supervised', '此主机不由 Bundle 引导程序运行，不能在应用内开启对外访问。', 'unsupported-unsupervised'],
  ]) {
    await open(page, { view: { state: 'unsupported', enabled: false, hostname: '', reason } });
    await expect(main(page).getByText('不可用', { exact: true })).toBeVisible();
    await expect(main(page)).toContainText(sentence);
    await expect(power(page)).toBeDisabled();
    await expect(versions(page)).toHaveCount(0);
    await expect(card(page).getByRole('switch', { name: '允许 tailnet 所有成员访问' })).toHaveCount(0);
    await shoot(page, testInfo, name);
  }
});

test('the version row offers 更新 for a newer release and requires it below the minimum (D6) @host30', async ({ page }, testInfo) => {
  await open(page, { view: { ...connected, latest: '1.106.2' } });
  await openAdvanced(page);
  await expect(versions(page).getByText('有新版本', { exact: true })).toBeVisible();
  await expect(versions(page)).toContainText('已装 1.104.7 · 最新 1.106.2');
  const update = versions(page).getByRole('button', { name: '更新到 1.106.2' });
  await expect(update).toHaveAttribute('data-kind', 'secondary');

  await open(page, { view: { ...connected, latest: '1.106.2', minimum: '1.105.0' } });
  await expect(advanced(page)).toHaveJSProperty('open', false);
  await main(page).getByRole('button', { name: '查看版本', exact: true }).click();
  await expect(advanced(page).locator('summary')).toBeFocused();
  await expect(versions(page).getByText('需要更新', { exact: true })).toBeVisible();
  await expect(versions(page)).toContainText('已装 1.104.7 · 最新 1.106.2 · 低于所需的 1.105.0，请更新');
  await expect(update).toHaveAttribute('data-kind', 'primary');
  await shoot(page, testInfo, 'update-required');
  await update.click();
  await expect(connection(page).getByText('正在更新', { exact: true })).toBeVisible();
  await expect(versions(page).getByText('正在更新', { exact: true })).toBeVisible();
  await expect(main(page).getByText(/正在下载 Tailscale 1\.106\.2/)).toBeVisible();
  await expect(main(page).getByText('装好后接着登录 Tailscale。')).toHaveCount(0);
  await expect(main(page).getByRole('button', { name: '取消更新' })).toBeVisible();
  expect((await fixture(page)).posts).toEqual([{ action: 'update' }]);

  // A failed update rolled back: the old version still runs, and the page says so beside the connection.
  await progress(page, { state: 'connected', job: null, reason: 'tailscale-update-failed', detail: 'tailscaled 1.106.2 did not reach Running in 20s' });
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('更新失败：新版本没有及时就绪，已退回之前的版本，仍在运行。');
  await expect(phones(page).getByRole('img', { name: '此主机地址的二维码' })).toBeVisible();
  await expect(main(page).locator('.desktop-error').getByText('详情', { exact: true })).toBeVisible();
  await shoot(page, testInfo, 'update-failed');
});

test('the access switch widens to every tailnet member and back (D2); refusals say why and change nothing @host30', async ({ page }) => {
  await open(page, { view: connected, refuse: { access: { code: 'operation-in-progress' }, enable: { code: 'tailscale-start-failed',
    error: 'launcher: start tailscale', detail: 'tailscaled: listen: address already in use' } } });
  await openAdvanced(page);
  const access = card(page).getByRole('switch', { name: '允许 tailnet 所有成员访问' });
  await expect(card(page)).toContainText('打开后同一 tailnet 的成员也能打开登录页（仍需主机密钥）。');
  await access.click();
  await expect(card(page).getByRole('alert')).toHaveText('主机正在进行另一项操作，请稍后再试。');
  await expect(access).not.toBeChecked();
  await access.click();
  await expect(access).toBeChecked();
  await expect(card(page).getByRole('status', { name: '已保存' })).toBeVisible();
  expect((await fixture(page)).view.allowTailnet).toBe(true);
  await access.click();
  await expect(access).not.toBeChecked();
  expect((await fixture(page)).view.allowTailnet).toBe(false);

  // A refused enable keeps the switch off and shows the sentence, the host's words under 详情.
  await power(page).click();
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();
  await power(page).click();
  const refusal = card(page).locator('.desktop-error');
  await expect(refusal).toContainText('Tailscale 后台进程未能启动，请重试；仍失败请反馈详情。');
  await refusal.getByText('详情', { exact: true }).click();
  await expect(refusal).toContainText('tailscaled: listen: address already in use');
  await expect(power(page)).not.toBeChecked();
  expect((await fixture(page)).posts.map(post => post.action)).toEqual(['access', 'access', 'access', 'disable', 'enable']);
});

test('the host\'s refusals: a name it will not take shows under the field; a refused logout stays in its dialog @host30', async ({ page }) => {
  await open(page, { view: { state: 'off', enabled: false, hostname: 'polyforge-gcp' }, refuse: {
    enable: { code: 'tailscale-hostname-invalid', error: 'invalid hostname' }, logout: { code: 'logout-failed', detail: 'tailscale logout: 502 Bad Gateway' },
  } });
  await power(page).click();
  const hostname = main(page).getByRole('textbox', { name: '主机名', exact: true });
  await expect(hostname).toHaveAttribute('aria-invalid', 'true');
  await expect(main(page).getByRole('alert')).toHaveText(
    '主机名无效：主机名只能用小写字母、数字和 -，1–63 个字符，不能以 - 开头或结尾。');
  await expect(power(page)).not.toBeChecked();

  await progress(page, { ...connected });
  // 「刷新」 at the section's head reads it again (C7).
  await main(page).getByRole('button', { name: '刷新', exact: true }).click();
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
  await openAdvanced(page);
  await logoutButton(page).click();
  const dialog = page.getByRole('dialog', { name: /退出 Tailscale 账号/ });
  await dialog.getByRole('button', { name: '退出 Tailscale' }).click();
  // CU8: the refusal stays in the dialog, which stays open.
  const refusal = dialog.locator('.desktop-error');
  await expect(refusal).toContainText('未能退出 Tailscale 登录，没有做任何更改。请查看详情后重试。');
  await refusal.getByText('详情', { exact: true }).click();
  await expect(refusal).toContainText('tailscale logout: 502 Bad Gateway');
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
});

test('the address QR says in one sentence it opens in the phone\'s browser; its pointer 「去「手机」添加」 leads to 手机 → 添加手机 @host30', async ({ page }, testInfo) => {
  // The owner scanned the address QR with the Android app, which refused it (2026-12-03): the caption now says what it is
  // and the line under it leads to the pairing code, which 「手机」 shows only after 添加手机.
  let devices: 'pairable' | 'old' = 'pairable';
  await page.route(url => url.pathname === '/api/devices', route => devices === 'old'
    ? route.fulfill({ status: 404, json: { error: 'Not found.' } })
    : route.fulfill({ json: { devices: [], max: 32, canPair: true } }));
  await open(page, { view: connected });
  const figure = phones(page).getByRole('figure');
  await expectQr(figure.getByRole('img', { name: '此主机地址的二维码' }), address);
  await expect(figure.locator('figcaption')).toHaveText('手机浏览器扫码打开，再输入主机密钥');
  await expect(card(page).getByText('用手机扫码打开', { exact: true })).toHaveCount(0);
  const pointer = phones(page).getByRole('note', { name: '配对安卓 App' });
  await expect(pointer).toHaveText('安卓 App 或免输密钥登录：去「手机」添加');
  await expectFits(page, 'address-qr-pointer');
  await shoot(page, testInfo, 'address-qr-pointer');

  // A short window: the pointer brings 添加手机 into view with the focus.
  await page.setViewportSize({ width: 1280, height: 560 });
  const phoneSection = phones(page);
  const add = phoneSection.getByRole('button', { name: '添加手机', exact: true });
  // 手机 is a section of this page (owner 12-06, polyforge#314): the pointer scrolls to its 添加手机 with the focus.
  await pointer.getByRole('button', { name: '去「手机」添加', exact: true }).click();
  await expectSettingsPage(page, '对外访问');
  await expect(add).toBeInViewport();
  await expect(add).toBeFocused();
  // Only leads there: no pairing code is asked for until 添加手机 itself is pressed.
  await expect(phoneSection.getByRole('group', { name: '配对二维码' })).toHaveCount(0);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await settings(page).screenshot({ path: testInfo.outputPath(`remote-address-qr-pointed-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // A host too old for phones has no 添加手机: the pointer leads to the block itself, which says why.
  devices = 'old';
  await goToSettings(page, 'Git 与 GitHub');
  await goToSettings(page, '对外访问');
  await pointer.getByRole('button', { name: '去「手机」添加', exact: true }).click();
  await expect(phoneSection.getByText('此主机版本过旧，不支持添加手机。请先更新主机。')).toBeVisible();
  await expect(phoneSection).toBeFocused();
  await expect(phoneSection.getByRole('heading', { name: '手机', exact: true })).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 900 });
});
