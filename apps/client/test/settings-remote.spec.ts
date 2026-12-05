// carries: apps/client/src/renderer/settings/SettingsRemote.tsx, apps/client/src/renderer/settings/remote-client.ts, apps/client/src/renderer/settings/QrCode.tsx, apps/client/src/renderer/settings/qr.ts, apps/client/src/renderer/settings/settings-remote.css, apps/client/src/renderer/SettingsView.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { qrPath } from '../src/renderer/settings/qr.ts';

// 设置 → 主机 → 对外访问 (Tailscale private mode) against the fixture's GET/POST /api/host/remote (test/fixture.mjs
// createRemote): every state of the route, the switch and what each state asks for, the QR codes, the version row (D6),
// the access switch (D2), and the confirmation before 关闭 or 退出登录 cuts off a page opened through the tailnet (D7).

const loginUrl = 'https://login.tailscale.com/a/1f2e3d4c5b6a';
const address = 'https://polyforge-gcp.tail1234.ts.net';
const day = 86_400_000;
const connected = {
  state: 'connected', enabled: true, hostname: 'polyforge-gcp', allowTailnet: false, address, login: 'owner@example.com',
  keyExpiry: new Date(Date.now() + 170 * day).toISOString(), installed: '1.104.7', latest: '1.104.7',
};

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const card = (page: Page) => settings(page).getByRole('region', { name: '对外访问', exact: true });
const main = (page: Page) => card(page).getByRole('group', { name: 'Tailscale 连接', exact: true });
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
    { harness: 'pi', model: '', modelOptions: [], effort: '', effortOptions: [], permission: '', permissionOptions: [] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [], permission: '', permissionOptions: [] },
  ] } }));
  await page.route('**/api/settings/connections', route => route.fulfill({ json: { connections: [] } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '对外访问', exact: true }).click();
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

test('first use: the hostname, then install, start, the login link and its QR code, then connected; polling stops there', async ({ page, context, baseURL }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  await open(page, { view: { state: 'off', enabled: false, hostname: 'polyforge-gcp', latest: '1.104.7' } });
  await expect(card(page).getByRole('note')).toHaveText('仅你自己的设备可访问：手机需安装 Tailscale 并登录同一账号。Tailscale 免费版仅限非商业用途。');
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();
  await expect(power(page)).not.toBeChecked();
  const hostname = main(page).getByRole('textbox', { name: '主机名', exact: true });
  await expect(hostname).toHaveValue('polyforge-gcp');
  await expect(main(page).getByText(/证书透明日志/)).toBeVisible();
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

  // Enter in the field turns it on with the name typed.
  await hostname.fill('polyforge-phone');
  await hostname.press('Enter');
  const install = main(page).getByRole('group', { name: 'Tailscale 安装进度', exact: true });
  await expect(install.getByText(/正在下载 Tailscale 1\.104\.7：12\.0 MB \/ 39\.5 MB · 已用 2 秒/)).toBeVisible();
  await expect(install.getByRole('progressbar', { name: '下载进度' })).toHaveAttribute('aria-valuenow', '30');
  await expect(main(page).getByText('正在安装', { exact: true })).toBeVisible();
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
  await expect(login.getByText('用你自己的 Tailscale 账号登录。手机也要安装 Tailscale 并登录同一账号。')).toBeVisible();
  await expect(login.getByRole('link', { name: '打开登录链接' })).toHaveAttribute('href', loginUrl);
  await expect(login.getByRole('link', { name: '打开登录链接' })).toHaveAttribute('target', '_blank');
  await expect(login.getByText(loginUrl, { exact: true })).toBeVisible();
  await expectQr(login.getByRole('img', { name: 'Tailscale 登录链接的二维码' }), loginUrl);
  await login.getByRole('button', { name: '复制链接' }).click();
  await expect(card(page).getByText('已复制链接。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(loginUrl);
  await expectFits(page, 'waiting-login');
  await shoot(page, testInfo, 'waiting-login');

  await progress(page, { ...connected, hostname: 'polyforge-phone', address: 'https://polyforge-phone.tail1234.ts.net', authUrl: null });
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
  const info = main(page).getByRole('definition');
  await expect(info.nth(0).getByText('https://polyforge-phone.tail1234.ts.net', { exact: true })).toBeVisible();
  await expect(info.nth(1)).toHaveText('owner@example.com');
  await expect(info.nth(2)).toHaveText('polyforge-phone');
  await expect(info.nth(3)).toHaveText(/^\d{4}-\d{2}-\d{2}（还有 16[89] 天）$/);
  await expectQr(main(page).getByRole('img', { name: '此主机地址的二维码' }), 'https://polyforge-phone.tail1234.ts.net');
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

test('关闭 keeps the login and turns on again without one; 退出登录 asks first and forgets it', async ({ page }, testInfo) => {
  await open(page, { view: connected });
  // Opened on this machine's own address: 关闭 needs no confirmation.
  await power(page).click();
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: /关闭对外访问/ })).toHaveCount(0);
  await expect(main(page).getByText('已关闭，登录保留。打开后直接连接，不需要重新登录。')).toBeVisible();
  await expect(main(page).getByRole('definition').nth(0)).toHaveText('owner@example.com');
  await expect(main(page).getByRole('definition').nth(1)).toContainText(address);
  await expect(main(page).getByRole('textbox', { name: '主机名' })).toHaveCount(0);
  await shoot(page, testInfo, 'off-kept-login');

  await power(page).click();
  await expect(main(page).getByText('正在启动 Tailscale…')).toBeVisible();
  await progress(page, { state: 'connected' });
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();

  await main(page).getByRole('button', { name: '退出登录' }).click();
  const confirm = page.getByRole('dialog', { name: '退出 Tailscale 账号 owner@example.com？' });
  await expect(confirm).toContainText('这台主机会离开你的 tailnet，管理台里显示为已过期；再打开对外访问时需要重新登录。');
  await expect(confirm).not.toContainText('将断开当前连接');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await main(page).getByRole('button', { name: '退出登录' }).click();
  await confirm.getByRole('button', { name: '退出登录' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(main(page).getByRole('textbox', { name: '主机名' })).toHaveValue('polyforge-gcp');
  expect((await fixture(page)).posts).toEqual([
    { action: 'disable' }, { action: 'enable', hostname: 'polyforge-gcp' }, { action: 'logout' },
  ]);
});

test('opened through the tailnet address, 关闭 and 退出登录 first say they cut this page off (D7)', async ({ page, baseURL }, testInfo) => {
  // The fixture's own origin stands in for the ts.net address the page was opened on.
  const origin = new URL(baseURL!).origin;
  await open(page, { view: { ...connected, address: origin } });
  await power(page).click();
  const off = page.getByRole('dialog', { name: '关闭对外访问？' });
  await expect(off).toContainText('将断开当前连接');
  await expect(off).toContainText('Tailscale 登录保留，再打开时直接连接。');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('remote-confirm-disable-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: testInfo.outputPath('remote-confirm-disable-light.png') });
  await off.getByRole('button', { name: '取消' }).click();
  await expect(off).toHaveCount(0);
  await expect(power(page)).toBeChecked();
  expect((await fixture(page)).posts).toEqual([]);

  await main(page).getByRole('button', { name: '退出登录' }).click();
  const logout = page.getByRole('dialog', { name: /退出 Tailscale 账号/ });
  await expect(logout).toContainText('将断开当前连接');
  await logout.getByRole('button', { name: '取消' }).click();

  await power(page).click();
  await off.getByRole('button', { name: '关闭对外访问', exact: true }).click();
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();
  expect((await fixture(page)).posts).toEqual([{ action: 'disable' }]);
});

test('the states the host waits in or stops at: approval, HTTPS, re-login, error, unsupported, an old host', async ({ page, context, baseURL }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  await open(page, { view: { state: 'waiting-approval', enabled: true, hostname: 'polyforge-gcp', installed: '1.104.7', latest: '1.104.7',
    adminUrl: 'https://login.tailscale.com/admin/machines' } });
  const approval = main(page).getByRole('group', { name: '等待管理员批准' });
  await expect(approval).toContainText('此 tailnet 开启了设备审批');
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
  await expect(https).toContainText('此 tailnet 还没有开启 HTTPS 证书。');
  await expect(https.getByRole('link', { name: '开启 HTTPS 证书' })).toHaveAttribute('href', enable);
  await expect(https).toContainText('证书透明日志');
  await shoot(page, testInfo, 'waiting-https');
  await https.getByRole('button', { name: '取消并关闭' }).click();
  await expect(main(page).getByText('已关闭', { exact: true })).toBeVisible();

  await open(page, { view: { ...connected, state: 'needs-reauth', reason: 'key-expired' } });
  await expect(main(page).getByText('需要重新登录', { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('这台主机的 Tailscale 登录已过期。重新登录后地址不变；也可以在 Tailscale 管理台关闭这台设备的 key 过期。');
  await shoot(page, testInfo, 'needs-reauth');
  await main(page).getByRole('button', { name: '重新登录' }).click();
  await expect(main(page).getByRole('link', { name: '打开登录链接' })).toHaveAttribute('href', loginUrl);
  expect((await fixture(page)).posts).toEqual([{ action: 'relogin' }]);

  const detail = 'tailscale: download https://pkgs.tailscale.com/stable/tailscale_1.104.7_amd64.tgz: dial tcp: i/o timeout';
  await open(page, { view: { state: 'error', enabled: false, hostname: 'polyforge-gcp', reason: 'download-failed', detail } });
  await expect(main(page).getByText('出错', { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('无法从 pkgs.tailscale.com 下载 Tailscale。请检查主机网络后重试。');
  await main(page).getByRole('button', { name: '复制详情' }).click();
  await expect(main(page).getByText('已复制', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`无法从 pkgs.tailscale.com 下载 Tailscale。请检查主机网络后重试。\n${detail}`);
  await expect(main(page).getByRole('textbox', { name: '主机名' })).toHaveValue('polyforge-gcp');
  await shoot(page, testInfo, 'error');
  await main(page).getByRole('button', { name: '重试' }).click();
  await expect(main(page).getByText('正在安装', { exact: true })).toBeVisible();
  expect((await fixture(page)).posts).toEqual([{ action: 'enable', hostname: 'polyforge-gcp' }]);

  // A code the page does not know is named.
  await open(page, { view: { state: 'error', enabled: true, hostname: 'polyforge-gcp', login: 'owner@example.com', reason: 'tailnet-on-fire' } });
  await expect(main(page)).toContainText('对外访问操作未完成（tailnet-on-fire）。');
  await expect(main(page).getByRole('button', { name: '复制详情' })).toHaveCount(0);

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

test('the version row offers 更新 for a newer release and requires it below the minimum (D6)', async ({ page }, testInfo) => {
  await open(page, { view: { ...connected, latest: '1.106.2' } });
  await expect(versions(page).getByText('有新版本', { exact: true })).toBeVisible();
  await expect(versions(page)).toContainText('已装 1.104.7 · 最新 1.106.2');
  const update = versions(page).getByRole('button', { name: '更新到 1.106.2' });
  await expect(update).toHaveAttribute('data-kind', 'secondary');

  await open(page, { view: { ...connected, latest: '1.106.2', minimum: '1.105.0' } });
  await expect(versions(page).getByText('需要更新', { exact: true })).toBeVisible();
  await expect(versions(page)).toContainText('已装 1.104.7 · 最新 1.106.2 · 低于所需的 1.105.0，请更新');
  await expect(update).toHaveAttribute('data-kind', 'primary');
  await shoot(page, testInfo, 'update-required');
  await update.click();
  await expect(main(page).getByText('正在更新', { exact: true })).toBeVisible();
  await expect(versions(page).getByText('正在更新', { exact: true })).toBeVisible();
  await expect(main(page).getByText(/正在下载 Tailscale 1\.106\.2/)).toBeVisible();
  await expect(main(page).getByText('装好后接着登录 Tailscale。')).toHaveCount(0);
  await expect(main(page).getByRole('button', { name: '取消更新' })).toBeVisible();
  expect((await fixture(page)).posts).toEqual([{ action: 'update' }]);

  // A failed update rolled back: the old version still runs, and the page says so beside the connection.
  await progress(page, { state: 'connected', job: null, reason: 'tailscale-update-failed', detail: 'tailscaled 1.106.2 did not reach Running in 20s' });
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('更新失败：新版本没有及时就绪，已退回之前的版本，仍在运行。');
  await expect(main(page).getByRole('img', { name: '此主机地址的二维码' })).toBeVisible();
  await expect(main(page).getByRole('button', { name: '复制详情' })).toBeVisible();
  await shoot(page, testInfo, 'update-failed');
});

test('the access switch widens to every tailnet member and back (D2); refusals say why and change nothing', async ({ page }) => {
  await open(page, { view: connected, refuse: { access: { code: 'operation-in-progress' }, enable: { code: 'tailscale-start-failed',
    error: 'launcher: start tailscale', detail: 'tailscaled: listen: address already in use' } } });
  const access = card(page).getByRole('switch', { name: '允许 tailnet 所有成员访问' });
  await expect(card(page)).toContainText('默认只有此主机登录的 Tailscale 账号能访问；打开后 tailnet 里的其他成员也能打开登录页（仍需主机密码）。');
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
  await expect(refusal).toContainText('Tailscale 后台进程未能启动。请重试；仍失败时复制详情反馈。');
  await refusal.getByText('详情', { exact: true }).click();
  await expect(refusal).toContainText('tailscaled: listen: address already in use');
  await expect(power(page)).not.toBeChecked();
  expect((await fixture(page)).posts.map(post => post.action)).toEqual(['access', 'access', 'access', 'disable', 'enable']);
});

test('the host\'s refusals: a name it will not take shows under the field; nothing to cancel refreshes', async ({ page }) => {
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
  await settings(page).getByRole('button', { name: '刷新状态' }).click();
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
  await main(page).getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('dialog', { name: /退出 Tailscale 账号/ }).getByRole('button', { name: '退出登录' }).click();
  const refusal = card(page).locator('.desktop-error');
  await expect(refusal).toContainText('未能退出 Tailscale 登录，没有做任何更改。请查看详情后重试。');
  await refusal.getByText('详情', { exact: true }).click();
  await expect(refusal).toContainText('tailscale logout: 502 Bad Gateway');
  await expect(main(page).getByText('已连接', { exact: true })).toBeVisible();
});

test('the address QR says it opens in the phone\'s browser and is no pairing code; its pointer leads to 手机 → 添加手机', async ({ page }, testInfo) => {
  // The owner scanned the address QR with the Android app, which refused it (2026-12-03): the caption now says what it is
  // and the line under it leads to the pairing code, which 「手机」 shows only after 添加手机.
  let devices: 'pairable' | 'old' = 'pairable';
  await page.route(url => url.pathname === '/api/devices', route => devices === 'old'
    ? route.fulfill({ status: 404, json: { error: 'Not found.' } })
    : route.fulfill({ json: { devices: [], max: 32, canPair: true } }));
  await open(page, { view: connected });
  const figure = main(page).getByRole('figure');
  await expectQr(figure.getByRole('img', { name: '此主机地址的二维码' }), address);
  await expect(figure.locator('figcaption')).toHaveText('在手机浏览器中打开（不是配对码）');
  await expect(card(page).getByText('用手机扫码打开', { exact: true })).toHaveCount(0);
  const pointer = main(page).getByRole('note', { name: '配对安卓 App' });
  await expect(pointer).toHaveText('要在 Polyforge 安卓 App 里添加此主机，请用「手机」页的「添加手机」。');
  await expectFits(page, 'address-qr-pointer');
  await shoot(page, testInfo, 'address-qr-pointer');

  // A short window: the pointer brings 添加手机 into view with the focus.
  await page.setViewportSize({ width: 1280, height: 560 });
  const phones = settings(page).getByRole('region', { name: '手机', exact: true });
  const add = phones.getByRole('button', { name: '添加手机', exact: true });
  // 手机 is a page of its own (dev.30): the pointer opens it with the focus on its 添加手机.
  await pointer.getByRole('button', { name: '添加手机', exact: true }).click();
  await expect(settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '手机', exact: true }))
    .toHaveAttribute('aria-current', 'page');
  await expect(add).toBeInViewport();
  await expect(add).toBeFocused();
  // Only leads there: no pairing code is asked for until 添加手机 itself is pressed.
  await expect(phones.getByRole('group', { name: '配对二维码' })).toHaveCount(0);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await settings(page).screenshot({ path: testInfo.outputPath(`remote-address-qr-pointed-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // A host too old for phones has no 添加手机: the pointer leads to the block itself, which says why.
  devices = 'old';
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'GitHub', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '对外访问', exact: true }).click();
  await main(page).getByRole('note', { name: '配对安卓 App' }).getByRole('button', { name: '添加手机', exact: true }).click();
  await expect(phones.getByText('此主机版本过旧，不支持添加手机。请先更新主机。')).toBeVisible();
  await expect(phones).toBeFocused();
  await expect(phones.getByRole('heading', { name: '手机', exact: true })).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 900 });
});
