// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/useHarnessSetup.ts, packages/ui/src/kit/transport.ts, packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/session/HarnessAccount.tsx, packages/contract/src/wire/client/contract.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/session/connection/index.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { goToSettings, pickSettings, settingsPage } from './settings-nav.ts';
import { screens } from './screens.ts';

const harnessChip = (page: Page) => page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择 Harness', exact: true });
const harnessOption = (page: Page, name: 'pi' | 'Claude Code') => page.getByRole('option', { name: new RegExp(`^${name}`) });
const harnessPanel = (page: Page) => page.getByRole('region', { name: 'Harness 设置', exact: true });
const harnessButton = (page: Page, name: string) => page.getByRole('dialog', { name: '设置', exact: true }).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true })
  .getByRole('button', { name, exact: true });
const installation = (page: Page, harness: 'pi' | 'claude') => harnessPanel(page).getByRole('region', { name: 'Harness 详情', exact: true })
  .and(page.locator(`[data-harness="${harness}"]`)).getByRole('region', { name: '安装状态', exact: true });

async function signInAgain(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '此主机');
  await settings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
  await page.getByRole('dialog', { name: '退出此浏览器？' }).getByRole('button', { name: '退出', exact: true }).click();
  await expect(settings).toHaveCount(0);
  expect((await page.context().cookies()).filter(cookie => cookie.name === 'pi_web_session')).toEqual([]);
}

async function trace(page: Page) {
  return await (await page.request.get('/__fixture/trace')).json() as { method: string; pathname: string; harness?: string; action?: string }[];
}

async function harnessCalls(page: Page, method: string) {
  return (await trace(page)).filter(call => call.pathname === '/api/harnesses' && call.method === method);
}

async function openNewSession(page: Page) {
  await page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '新建标签', exact: true }).click();
}

async function openHarnessSettings(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Pi');
}

async function finish(page: Page, harness: 'pi' | 'claude', error?: string, version?: string, detail?: string) {
  // The host finishes only an install its request started, which may come after the button already says 安装中….
  await expect.poll(async () => (await page.request.post('/__fixture/harness-finish', { data: { harness, error, version, detail } })).ok()).toBe(true);
}

async function expectLeftOf(select: Locator, button: Locator) {
  const [left, right] = [(await select.boundingBox())!, (await button.boundingBox())!];
  expect(right.x - (left.x + left.width)).toBeGreaterThanOrEqual(6);
  expect(right.x - (left.x + left.width)).toBeLessThanOrEqual(10);
  expect(Math.abs(left.y + left.height / 2 - (right.y + right.height / 2))).toBeLessThanOrEqual(1);
  expect(Math.abs(left.height - right.height)).toBeLessThanOrEqual(1);
}

/** The failure's copy button; navigator.clipboard.writeText is recorded on the page. */
async function recordCopies(page: Page) {
  await page.evaluate(() => {
    const copies: string[] = [];
    (window as unknown as { copies: string[] }).copies = copies;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copies.push(text); } } });
  });
  return () => page.evaluate(() => (window as unknown as { copies: string[] }).copies);
}

test('discovers both harnesses after login and refreshes new-session availability after explicit independent installs', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { empty: true, claude: false, harnesses: {} } });
  await page.goto('/');
  expect(await harnessCalls(page, 'GET')).toHaveLength(0);
  await signIn(page);
  // Connecting reads them (whether Claude Code can run), and so does the page's install state.
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(2);
  const connected = await trace(page);
  expect(connected.findIndex(call => call.pathname === '/api/harnesses')).toBeGreaterThan(connected.findIndex(call => call.pathname === '/api/sessions'));

  // No Harness can run, so no tab opens.
  await page.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
  const pi = installation(page, 'pi');
  const claude = installation(page, 'claude');
  await expect(harnessButton(page, 'Pi')).toHaveAttribute('aria-current', 'page');
  await expect(pi.getByRole('button', { name: '初始化 Pi' })).toBeVisible();
  await expect(claude).toHaveCount(0);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  // Entering the page, and the window or the dialog getting the focus back, read the installs again (one made in a
  // terminal shows up on return); moving the focus within the dialog reads nothing.
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(3);
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true });
  expect(await settingsDialog.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await harnessButton(page, 'Claude Code').focus();
  await harnessButton(page, 'Pi').focus();
  await page.waitForTimeout(300);
  expect(await harnessCalls(page, 'GET')).toHaveLength(3);
  // The page has the one 「刷新」; the install line has none of its own.
  const checkButton = harnessPanel(page).locator('.pf-settings-page-head').getByRole('button', { name: '刷新', exact: true });
  await expect(pi.getByRole('button', { name: '检查安装状态' })).toHaveCount(0);
  const releaseCheck = Promise.withResolvers<void>();
  await page.route('**/api/harnesses', async route => {
    await releaseCheck.promise;
    await route.fulfill({ status: 503, json: { error: 'Fixture read failed' } });
  }, { times: 1 });
  try {
    await checkButton.click();
  } finally { releaseCheck.resolve(); }
  await expect(pi.getByRole('alert')).toContainText('无法读取 Harness 安装状态。');
  await expect(pi.getByRole('status')).toHaveText('未安装');
  await page.evaluate(() => window.dispatchEvent(new FocusEvent('focus')));
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(4);
  await expect(pi.getByRole('alert')).toHaveCount(0);
  await checkButton.click();
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(5);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  expect((await trace(page)).filter(call => call.pathname === '/api/agent/new')).toHaveLength(0);

  await pi.getByRole('button', { name: '初始化 Pi' }).click();
  await expect(pi.getByRole('status')).toHaveText('安装中…');
  await expect(pi.getByRole('button', { name: '初始化 Pi' })).toHaveCount(0);
  await expect(pi.locator('.pf-settings-elapsed')).toHaveText(/^正在安装… 已用 \d+ 秒$/);
  const shown = Number(/\d+/.exec(await pi.locator('.pf-settings-elapsed').innerText())![0]);
  await expect.poll(async () => Number(/\d+/.exec(await pi.locator('.pf-settings-elapsed').innerText())![0])).toBeGreaterThan(shown);
  await harnessButton(page, 'Claude Code').click();
  await expect(harnessButton(page, 'Claude Code')).toHaveAttribute('aria-current', 'page');
  await expect(pi).toHaveCount(0);
  await expect(claude.getByRole('status')).toHaveText('未安装');
  await expect(claude.getByRole('button', { name: '初始化 Claude Code' })).toBeEnabled();
  await claude.getByRole('button', { name: '初始化 Claude Code' }).click();
  await expect(claude.getByRole('status')).toHaveText('安装中…');
  await expect.poll(async () => (await harnessCalls(page, 'POST')).map(({ harness, action }) => [harness, action])).toEqual([
    ['pi', undefined], ['claude', undefined],
  ]);
  await finish(page, 'claude');
  await expect(claude.getByRole('status')).toHaveText('已安装 · 0.1.0-fixture');
  await harnessButton(page, 'Pi').click();
  await expect(pi.getByRole('status')).toHaveText('安装中…');

  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await openNewSession(page);
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
  await expect(harnessChip(page)).toHaveText('Claude Code');
  await harnessChip(page).click();
  await expect(harnessOption(page, 'pi')).toBeDisabled();
  await expect(harnessOption(page, 'pi')).toContainText('安装中…');
  await page.keyboard.press('Escape');

  const reason = 'npm install 失败（退出码 1）：code ETIMEDOUT。';
  const detail = 'Step: npm install @earendil-works/pi-coding-agent@1.7.0\n--- npm 输出末尾 ---\nnpm error code ETIMEDOUT';
  await finish(page, 'pi', reason, undefined, detail);
  await harnessChip(page).click();
  await expect(harnessOption(page, 'pi')).toContainText('安装失败');
  await page.getByRole('button', { name: '打开 Harness 设置', exact: true }).click();
  await expect(pi.getByRole('status')).toHaveText('安装失败');
  await expect(pi.getByRole('alert').locator('> p')).toHaveText(reason);
  const copies = await recordCopies(page);
  await pi.getByText('详情', { exact: true }).click();
  await pi.getByRole('button', { name: '复制', exact: true }).click();
  await expect(pi.getByText('已复制', { exact: true })).toBeVisible();
  expect(await copies()).toEqual([`${reason}\n${detail}`]);
  const reads = (await harnessCalls(page, 'GET')).length;
  await checkButton.click();
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(reads + 1);
  await expect(pi.getByRole('alert').locator('> p')).toHaveText(reason);
  expect(await harnessCalls(page, 'POST')).toHaveLength(2);
  await pi.getByRole('button', { name: '重试安装 Pi' }).click();
  await expect.poll(async () => (await harnessCalls(page, 'POST')).map(call => call.harness)).toEqual(['pi', 'claude', 'pi']);
  await finish(page, 'pi');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 0.1.0-fixture');
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();

  await page.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-2"]')).toBeVisible();
  await expect(harnessChip(page)).toHaveText('pi');
  expect((await trace(page)).filter(call => call.pathname === '/api/agent/new').map(call => call.harness)).toEqual(['claude', 'pi']);
});

test('updates installed Pi and Claude Code and displays the version read back from the workstation', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
  } } });
  await signIn(page);
  await openHarnessSettings(page);
  const pi = installation(page, 'pi');
  const claude = installation(page, 'claude');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 1.0.0');
  // It downloads, so its icon is not the one a refresh has.
  const update = pi.getByRole('button', { name: '更新到最新版', exact: true });
  await update.click();
  await expect(update).toBeDisabled();
  await expect(pi.getByRole('status')).toHaveText('更新中… · 1.0.0');
  await expect.poll(async () => (await harnessCalls(page, 'POST')).map(({ harness, action }) => ({ harness, action })))
    .toEqual([{ harness: 'pi', action: 'update' }]);
  await finish(page, 'pi', undefined, '1.1.0');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 1.1.0');
  await expect(pi.getByText('更新完成。', { exact: true })).toBeVisible();

  await harnessButton(page, 'Claude Code').click();
  await expect(claude.getByRole('status')).toHaveText('已安装 · 2.0.0');
  await claude.getByRole('button', { name: '更新到最新版', exact: true }).click();
  await expect.poll(async () => (await harnessCalls(page, 'POST')).map(({ harness, action }) => ({ harness, action })))
    .toEqual([{ harness: 'pi', action: 'update' }, { harness: 'claude', action: 'update' }]);
  await finish(page, 'claude', undefined, '2.0.0');
  await expect(claude.getByText('没有可用更新。', { exact: true })).toBeVisible();
  await expect(claude.getByText('更新完成。', { exact: true })).toHaveCount(0);
  await expect(claude.getByRole('status')).toHaveText('已安装 · 2.0.0');
});

// The design's values go through ./screens.ts: a 普通屏 shows them at 13/12.
test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('chooses the host\'s npm registry: npmmirror by default, the official one, or an https address of the owner\'s', async ({ page }) => {
    await page.request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.7.0' } } } });
    await signIn(page);
    await openHarnessSettings(page);
    const pi = installation(page, 'pi');
    const choice = pi.getByRole('combobox', { name: 'npm 源', exact: true });
    const update = pi.getByRole('button', { name: '更新到最新版', exact: true });
    const posts = async () => (await trace(page)).filter(call => call.pathname === '/api/harnesses' && call.method === 'POST').length;
    const inUse = (url: string) => new RegExp(`^当前：${url.replace(/[.?/]/g, '\\$&')}。两个 Harness 共用`);
    await expect(choice).toHaveValue('npmmirror');
    await expect(choice.locator('option:checked')).toHaveText('npmmirror 国内镜像（默认）');
    await expect(choice.locator('option')).toHaveText(['npmmirror 国内镜像（默认）', '官方 registry.npmjs.org', '自定义地址…']);
    // The address in use is the select's tooltip and description, not a line of its own.
    await expect(choice).toHaveAttribute('title', inUse('https://registry.npmmirror.com/'));
    await expect(choice).toHaveAccessibleDescription(inUse('https://registry.npmmirror.com/'));
    await expect(pi.getByText('当前：')).toHaveCount(0);
    // As tall as 「更新」 and about 8 px left of it.
    await expectLeftOf(choice, update);
    // The check shows only once the host has answered.
    const saved = pi.locator('.pf-settings-npm-registry').getByRole('status', { name: '已保存' });
    const answer = Promise.withResolvers<void>();
    await page.route('**/api/harnesses', async route => {
      if (route.request().method() === 'POST') await answer.promise;
      await route.fallback();
    });
    await choice.selectOption('npmjs');
    await expect(pi.locator('.pf-settings-npm-registry').getByRole('status', { name: '正在保存' })).toBeVisible();
    await page.waitForTimeout(300);
    await expect(saved).toHaveCount(0);
    answer.resolve();
    await expect(saved).toBeVisible();
    await page.unroute('**/api/harnesses');
    await expect(choice).toHaveAttribute('title', inUse('https://registry.npmjs.org/'));
    expect(await posts()).toBe(1);
    // The choice is the host's, not one Harness's.
    await harnessButton(page, 'Claude Code').click();
    await expect(installation(page, 'claude').getByRole('combobox', { name: 'npm 源', exact: true })).toHaveValue('npmjs');
    await harnessButton(page, 'Pi').click();

    // Only https, which the page checks before it asks the host; the host's normalized root is shown. Picking 「自定义地址…」
    // saves nothing yet, so no check shows.
    const address = pi.getByLabel('自定义 npm 源地址', { exact: true });
    await expect(saved).toHaveCount(0);
    await expect(address).toHaveCount(0);
    await choice.selectOption({ label: '自定义地址…' });
    await page.waitForTimeout(300);
    await expect(saved).toHaveCount(0);
    await expect(address).toBeFocused();
    await expect(address).toHaveValue('');
    const [line, field] = [(await pi.locator('.pf-settings-harness-line').boundingBox())!, (await address.boundingBox())!];
    expect(field.y).toBeGreaterThanOrEqual(line.y + line.height - 1);
    await address.fill('http://npm.example.test/');
    await address.press('Enter');
    await expect(pi.getByRole('alert')).toHaveText('请填写 https 开头的 npm 源地址（不含用户名和密码）。');
    expect(await posts()).toBe(1);
    // The host refuses credentials in the address.
    await address.fill('https://user:pw@npm.example.test/');
    await address.press('Enter');
    await expect(pi.getByRole('alert')).toHaveText('请填写 https 开头的 npm 源地址（不含用户名和密码）。');
    expect(await posts()).toBe(2);
    await expect(choice).toHaveAttribute('title', inUse('https://registry.npmjs.org/'));
    await address.fill('https://npm.example.test/repository/npm?x=1');
    await address.press('Enter');
    // The select names only the custom host; its whole address is in the tooltip.
    await expect(address).toHaveCount(0);
    await expect(pi.getByRole('alert')).toHaveCount(0);
    await expect(choice).toHaveValue('custom');
    await expect(choice.locator('option:checked')).toHaveText('自定义：npm.example.test');
    await expect(choice).toHaveAttribute('title', inUse('https://npm.example.test/repository/npm/'));
    await page.reload();
    await openHarnessSettings(page);
    await expect(choice).toHaveValue('custom');
    await expect(choice.locator('option:checked')).toHaveText('自定义：npm.example.test');
    await expect(address).toHaveCount(0);
    // Esc closes only the field; the settings stay open.
    await choice.selectOption({ label: '自定义地址…' });
    await expect(address).toHaveValue('https://npm.example.test/repository/npm/');
    await address.press('Escape');
    await expect(address).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible();
    await expect(choice).toBeFocused();
    await expect(choice).toHaveValue('custom');
    await choice.selectOption({ label: '自定义地址…' });
    await pi.getByRole('button', { name: '撤销「自定义 npm 源地址」的修改', exact: true }).click();
    await expect(address).toHaveCount(0);
    await choice.selectOption({ label: '自定义地址…' });
    await expect(address).toBeFocused();
    await update.focus();
    await expect(address).toHaveCount(0);
    await expect(choice).toHaveValue('custom');
    expect(await posts()).toBe(3);
    await choice.selectOption('npmmirror');
    await expect(choice).toHaveAttribute('title', inUse('https://registry.npmmirror.com/'));
    await expect(choice.locator('option')).toHaveText(['npmmirror 国内镜像（默认）', '官方 registry.npmjs.org', '自定义地址…']);

    // A running update holds the registry on both Harness pages.
    await expect(saved).toHaveCount(0);
    await update.click();
    await expect(choice).toBeDisabled();
    await harnessButton(page, 'Claude Code').click();
    await expect(installation(page, 'claude').getByRole('combobox', { name: 'npm 源', exact: true })).toBeDisabled();
    await harnessButton(page, 'Pi').click();
    await finish(page, 'pi', undefined, '1.7.1');
    await expect(pi.getByRole('status')).toHaveText('已安装 · 1.7.1');
    await expect(choice).toBeEnabled();

    // A narrow page wraps the actions under the status.
    await page.setViewportSize({ width: 380, height: 740 });
    await expectLeftOf(choice, update);
    expect(await pi.evaluate(section => section.scrollWidth <= section.clientWidth)).toBe(true);
  });
});

// The design's values go through ./screens.ts: a 普通屏 shows them at 13/12.
test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('shows the npm registry left of 「初始化」 when the harness is not installed, held while it installs', async ({ page }) => {
    await page.request.post('/__fixture/reset', { data: { harnesses: {} } });
    await signIn(page);
    await openHarnessSettings(page);
    const pi = installation(page, 'pi');
    const choice = pi.getByRole('combobox', { name: 'npm 源', exact: true });
    const initialize = pi.getByRole('button', { name: '初始化 Pi', exact: true });
    await expect(pi.getByRole('status')).toHaveText('未安装');
    await expectLeftOf(choice, initialize);
    await expect(choice).toBeEnabled();
    await initialize.click();
    await expect(pi.getByRole('status')).toHaveText('安装中…');
    await expect(choice).toBeDisabled();
    await finish(page, 'pi');
    await expect(pi.getByRole('status')).toHaveText(/^已安装 · /);
    await expect(choice).toBeEnabled();
  });
});

test('keeps session creation available when an update fails and the old version is still usable', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { empty: true, harnesses: {
    pi: { state: 'ready', version: '1.0.0' },
  } } });
  await signIn(page);
  await openHarnessSettings(page);
  const pi = installation(page, 'pi');
  const update = pi.getByRole('button', { name: '更新到最新版', exact: true });
  await update.click();
  await expect.poll(async () => (await harnessCalls(page, 'POST')).length).toBe(1);
  const reason = '装好的 Pi 运行「pi --offline --version」超过 5 秒没有结束。';
  await finish(page, 'pi', reason, undefined, '步骤：版本检查（期望 1.1.0）\n命令：~/.local/bin/pi --offline --version');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 1.0.0');
  await expect(pi.getByRole('alert')).toHaveText('更新失败，当前版本仍可用。');
  await expect(pi.locator('.pf-settings-failure')).toContainText(reason);
  const copies = await recordCopies(page);
  await pi.getByText('详情', { exact: true }).click();
  await pi.getByRole('button', { name: '复制', exact: true }).click();
  expect(await copies()).toEqual([`${reason}\n步骤：版本检查（期望 1.1.0）\n命令：~/.local/bin/pi --offline --version`]);
  await expect(pi.getByRole('button', { name: '重试安装 Pi' })).toHaveCount(0);
  await expect(update).toBeEnabled();
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
});

test('a pending read from the previous connection cannot change the new session entry', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: { pi: 'installing' } } });
  await signIn(page);
  await openNewSession(page);
  await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();

  const staleRead = Promise.withResolvers<void>();
  const releaseStale = Promise.withResolvers<void>();
  await page.route('**/api/harnesses', async route => {
    const response = await route.fetch();
    staleRead.resolve();
    await releaseStale.promise;
    await route.fulfill({ response }).catch(() => {});
  }, { times: 1 });
  try {
    await staleRead.promise;
    await page.request.post('/__fixture/reset', { data: { harnesses: { pi: 'ready' } } });
    await signOut(page);
    const releaseFresh = Promise.withResolvers<void>();
    // Signing in reads the list once itself; the read after it is the new connection's.
    let reads = 0;
    await page.route('**/api/harnesses', async route => {
      if (++reads > 1) await releaseFresh.promise;
      await route.continue();
    });
    await signInAgain(page);
    // No session can be opened until the new connection's read is in.
    await expect(page.locator('.pane-tab-add')).toBeDisabled();
    releaseFresh.resolve();
    // The stale read said Pi is installing, the new connection's says it is ready.
    await openNewSession(page);
    await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
    await harnessChip(page).click();
    await expect(harnessOption(page, 'Claude Code')).toContainText('未安装');
    await expect(harnessOption(page, 'pi')).toBeEnabled();
  } finally {
    releaseStale.resolve();
  }
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
});

for (const event of ['disconnect', 'expired'] as const) {
  test(`stops polling an already running installation on ${event}`, async ({ page }) => {
    await page.request.post('/__fixture/reset', { data: { harnesses: { pi: 'installing' } } });
    await signIn(page);
    await openNewSession(page);
    await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
    await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBeGreaterThan(1);
    if (event === 'expired') {
      await page.context().clearCookies();
      // The browser holds no key, so the page asks for it (LoginRenewal.tsx); put off, the login stays lost.
      await page.getByRole('dialog', { name: '登录已过期，请重新输入主机密钥' }).getByRole('button', { name: '稍后', exact: true }).click();
      await expect(page.getByText('主机认证已过期，请重新连接。')).toBeVisible();
    } else {
      await page.getByRole('button', { name: '关闭设置', exact: true }).click();
      await signOut(page);
    }
    await expect(page.getByRole('heading', { name: '连接主机' })).toBeVisible();
    const reads = (await harnessCalls(page, 'GET')).length;
    // Longer than a poll interval, to catch a timer that outlived the disconnect.
    await page.waitForTimeout(1800);
    expect(await harnessCalls(page, 'GET')).toHaveLength(reads);
    expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  });
}

/**
 * Claude Code's own login on the host (session/account-client.ts), answered in the page; it runs until the code is
 * submitted. Returns every POST the page sent, in order.
 */
async function claudeLoginRoutes(page: Page) {
  const posts: { action: string; id?: string; input?: string }[] = [];
  const running = { id: 'login-1', state: 'running', message: '请打开链接完成授权。',
    link: 'https://claude.ai/oauth/authorize?state=fixture', input: true };
  await page.route('**/api/settings/accounts/claude', route => route.fulfill({ json: { accounts: [{ id: 'default', state: 'signed-out' }] } }));
  await page.route('**/api/settings/accounts/claude/sign-in?*', route => route.fulfill({ json: running }));
  await page.route('**/api/settings/accounts/claude/sign-in', async route => {
    const body = route.request().postDataJSON();
    posts.push(body);
    await route.fulfill({ json: body.action === 'cancel' ? { ...running, state: 'cancelled' } : running });
  });
  return posts;
}

// The host reports an update as `installing` + `updating` (harnesses.ts).
test('an update keeps the installed harness usable: the title says 更新中…, its sections stay and a Claude Code login goes on', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
  } } });
  const posts = await claudeLoginRoutes(page);
  await signIn(page);
  await openHarnessSettings(page);
  const detail = harnessPanel(page).getByRole('region', { name: 'Harness 详情', exact: true });
  const pi = installation(page, 'pi');
  await pi.getByRole('button', { name: '更新到最新版', exact: true }).click();
  await expect(pi.getByRole('status')).toHaveText('更新中… · 1.0.0');
  await expect(settingsPage(page).getByRole('heading', { level: 2 })).toHaveText('Pi更新中…');
  await expect(detail.getByText('安装 Pi 后可配置 API Key')).toHaveCount(0);
  await expect(detail.getByText('安装后可管理模型')).toHaveCount(0);
  await expect(detail.getByText('安装后可设置新会话默认值')).toHaveCount(0);

  await harnessButton(page, 'Claude Code').click();
  const login = detail.getByRole('region', { name: 'Claude Code 登录', exact: true });
  await login.getByRole('button', { name: '开始登录', exact: true }).click();
  await expect(login.getByLabel('一次性授权输入')).toBeVisible();
  const claude = installation(page, 'claude');
  await claude.getByRole('button', { name: '更新到最新版', exact: true }).click();
  await expect(claude.getByRole('status')).toHaveText('更新中… · 2.0.0');
  await expect(settingsPage(page).getByRole('heading', { level: 2 })).toHaveText('Claude Code更新中…');
  await expect(login.getByLabel('一次性授权输入')).toBeVisible();
  expect(posts.map(post => post.action)).toEqual(['start']);
});

test('a Claude Code login in progress survives a look at Pi: back on Claude Code its code is still submitted', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
  } } });
  const posts = await claudeLoginRoutes(page);
  await signIn(page);
  await openHarnessSettings(page);
  await harnessButton(page, 'Claude Code').click();
  const login = harnessPanel(page).getByRole('region', { name: 'Claude Code 登录', exact: true });
  await login.getByRole('button', { name: '开始登录', exact: true }).click();
  const code = login.getByLabel('一次性授权输入');
  await expect(code).toBeVisible();
  await harnessButton(page, 'Pi').click();
  await expect(login).toHaveCount(0);
  await harnessButton(page, 'Claude Code').click();
  await code.fill('fixture-code');
  await login.getByRole('button', { name: '提交', exact: true }).click();
  await expect.poll(() => posts.map(post => post.action)).toEqual(['start', 'input']);
  expect(posts[1]).toEqual({ action: 'input', id: 'login-1', input: 'fixture-code' });
});

test('「已复制」 stays with the failure it copied: the other harness\'s failure shows without it', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: {} } });
  await signIn(page);
  await openHarnessSettings(page);
  const pi = installation(page, 'pi');
  const claude = installation(page, 'claude');
  await pi.getByRole('button', { name: '初始化 Pi', exact: true }).click();
  await expect(pi.getByRole('status')).toHaveText('安装中…');
  await finish(page, 'pi', 'Pi 安装失败。', undefined, 'Pi 的详情');
  await expect(pi.getByRole('alert').locator('> p')).toHaveText('Pi 安装失败。');
  await harnessButton(page, 'Claude Code').click();
  await claude.getByRole('button', { name: '初始化 Claude Code', exact: true }).click();
  await expect(claude.getByRole('status')).toHaveText('安装中…');
  await finish(page, 'claude', 'Claude Code 安装失败。', undefined, 'Claude Code 的详情');
  await expect(claude.getByRole('alert').locator('> p')).toHaveText('Claude Code 安装失败。');
  await harnessButton(page, 'Pi').click();
  const copies = await recordCopies(page);
  await pi.getByText('详情', { exact: true }).click();
  await pi.getByRole('button', { name: '复制', exact: true }).click();
  await expect(pi.getByText('已复制', { exact: true })).toBeVisible();
  expect(await copies()).toEqual(['Pi 安装失败。\nPi 的详情']);
  await harnessButton(page, 'Claude Code').click();
  await expect(claude.getByRole('alert').locator('> p')).toHaveText('Claude Code 安装失败。');
  await expect(claude.getByText('已复制', { exact: true })).toHaveCount(0);
});
