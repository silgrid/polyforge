// carries: apps/client/src/renderer/App.tsx, apps/client/src/renderer/useHarnessSetup.ts, apps/client/src/renderer/transport.ts, apps/client/src/renderer/settings/SettingsModels.tsx, apps/client/src/renderer/settings/ClaudeLogin.tsx, apps/client/src/shared/contract.ts, apps/client/src/shared/pi-web.ts, apps/client/src/shared/workstation.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';
import { screens } from './screens.ts';

const harnessChip = (page: Page) => page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择 Harness', exact: true });
const harnessOption = (page: Page, name: 'pi' | 'Claude Code') => page.getByRole('option', { name: new RegExp(`^${name}`) });
const harnessPanel = (page: Page) => page.getByRole('region', { name: 'Harness 设置', exact: true });
const harnessButton = (page: Page, name: string) => harnessPanel(page).getByRole('navigation', { name: 'Harness 列表', exact: true })
  .getByRole('button', { name, exact: true });
const installation = (page: Page, harness: 'pi' | 'claude') => harnessPanel(page).getByRole('region', { name: 'Harness 详情', exact: true })
  .and(page.locator(`[data-harness="${harness}"]`)).getByRole('region', { name: '安装状态', exact: true });

/** The browser login, as on a host's page: only the host password. */
async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** 设置 › 主机 › 此主机's 「退出此浏览器」 (asked first) ends the browser login on the host; Settings closes with the connection. */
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
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Harness', exact: true }).click();
}

async function finish(page: Page, harness: 'pi' | 'claude', error?: string, version?: string, detail?: string) {
  expect((await page.request.post('/__fixture/harness-finish', { data: { harness, error, version, detail } })).ok()).toBe(true);
}

/** The npm registry select sits on the install line left of its button: about 8px apart, centred on one line. */
async function expectLeftOf(select: Locator, button: Locator) {
  const [left, right] = [(await select.boundingBox())!, (await button.boundingBox())!];
  expect(right.x - (left.x + left.width)).toBeGreaterThanOrEqual(6);
  expect(right.x - (left.x + left.width)).toBeLessThanOrEqual(10);
  expect(Math.abs(left.y + left.height / 2 - (right.y + right.height / 2))).toBeLessThanOrEqual(1);
  expect(Math.abs(left.height - right.height)).toBeLessThanOrEqual(1);
}

/** What a failure's 「详情 → 复制」 copies: navigator.clipboard.writeText is recorded on the page. */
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

  // With no Harness that can run, 「+」 opens no tab: it says why and opens the Harness settings.
  await page.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
  const pi = installation(page, 'pi');
  const claude = installation(page, 'claude');
  await expect(harnessButton(page, 'Pi')).toHaveAttribute('aria-pressed', 'true');
  await expect(pi.getByRole('button', { name: '初始化 Pi' })).toBeVisible();
  await expect(claude).toHaveCount(0);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  // Entering the Harness page read the installs again, and so does the window or the settings dialog getting the focus
  // back (an install made in a terminal shows up on return); moving the focus within the dialog reads nothing.
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(3);
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true });
  expect(await settingsDialog.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await harnessButton(page, 'Claude Code').focus();
  await harnessButton(page, 'Pi').focus();
  await page.waitForTimeout(300);
  expect(await harnessCalls(page, 'GET')).toHaveLength(3);
  // The page's one 「刷新」 (at its head) reads the installs again; the install line has no refresh of its own.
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
  // An install in progress polls by itself; it says how long it has taken, by the host's start time.
  await expect(pi.locator('.pf-settings-elapsed')).toHaveText(/^正在安装… 已用 \d+ 秒$/);
  const shown = Number(/\d+/.exec(await pi.locator('.pf-settings-elapsed').innerText())![0]);
  await expect.poll(async () => Number(/\d+/.exec(await pi.locator('.pf-settings-elapsed').innerText())![0])).toBeGreaterThan(shown);
  await harnessButton(page, 'Claude Code').click();
  await expect(harnessButton(page, 'Claude Code')).toHaveAttribute('aria-pressed', 'true');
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
  // Only Claude Code can run: the new tab starts with it, and the composer's Harness menu says why Pi cannot.
  await openNewSession(page);
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
  await expect(harnessChip(page)).toHaveText('Claude Code');
  await harnessChip(page).click();
  await expect(harnessOption(page, 'pi')).toBeDisabled();
  await expect(harnessOption(page, 'pi')).toContainText('安装中…');
  await page.keyboard.press('Escape');

  // The host says which step failed and why, with the rest (redacted npm output) to copy.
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
  // After a failed install the page's 「刷新」 reads the installs again.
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
  await page.goto('/');
  await signIn(page);
  await openHarnessSettings(page);
  const pi = installation(page, 'pi');
  const claude = installation(page, 'claude');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 1.0.0');
  // 「更新到最新版」 downloads: its own icon, not the one a refresh has (B7).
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

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('chooses the host\'s npm registry: npmmirror by default, the official one, or an https address of the owner\'s', async ({ page }) => {
    await page.request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.7.0' } } } });
    await page.goto('/');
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
    // It sits in the install line, left of 「更新」, about 8px apart and as tall as the button.
    await expectLeftOf(choice, update);
    // A choice saves at once: a spinner while the host has not answered, the check only once it has.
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
    // One choice for the host: Claude Code shows the same.
    await harnessButton(page, 'Claude Code').click();
    await expect(installation(page, 'claude').getByRole('combobox', { name: 'npm 源', exact: true })).toHaveValue('npmjs');
    await harnessButton(page, 'Pi').click();

    // A custom address must be https; the page says so before asking the host, and the host's normalized root is shown.
    // 「自定义地址…」 opens its field under the install line: Enter saves it, a refusal stays under it in red. Picking it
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
    // The host refuses credentials in it, with its reason.
    await address.fill('https://user:pw@npm.example.test/');
    await address.press('Enter');
    await expect(pi.getByRole('alert')).toHaveText('请填写 https 开头的 npm 源地址（不含用户名和密码）。');
    expect(await posts()).toBe(2);
    await expect(choice).toHaveAttribute('title', inUse('https://registry.npmjs.org/'));
    await address.fill('https://npm.example.test/repository/npm?x=1');
    await address.press('Enter');
    // Saved: the field closes and the select names the custom host, its whole address in the tooltip.
    await expect(address).toHaveCount(0);
    await expect(pi.getByRole('alert')).toHaveCount(0);
    await expect(choice).toHaveValue('custom');
    await expect(choice.locator('option:checked')).toHaveText('自定义：npm.example.test');
    await expect(choice).toHaveAttribute('title', inUse('https://npm.example.test/repository/npm/'));
    // The choice is the host's: a new page reads it back.
    await page.reload();
    await openHarnessSettings(page);
    await expect(choice).toHaveValue('custom');
    await expect(choice.locator('option:checked')).toHaveText('自定义：npm.example.test');
    await expect(address).toHaveCount(0);
    // 「自定义地址…」 again opens the saved address; Esc closes it (the settings stay open) with the saved choice back.
    await choice.selectOption({ label: '自定义地址…' });
    await expect(address).toHaveValue('https://npm.example.test/repository/npm/');
    await address.press('Escape');
    await expect(address).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible();
    await expect(choice).toBeFocused();
    await expect(choice).toHaveValue('custom');
    // × closes it too, and so does the focus leaving it; nothing was sent.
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

    // An update running holds the registry, on both harness pages; it is chosen again once it ends.
    await expect(saved).toHaveCount(0);
    await update.click();
    await expect(choice).toBeDisabled();
    await harnessButton(page, 'Claude Code').click();
    await expect(installation(page, 'claude').getByRole('combobox', { name: 'npm 源', exact: true })).toBeDisabled();
    await harnessButton(page, 'Pi').click();
    await finish(page, 'pi', undefined, '1.7.1');
    await expect(pi.getByRole('status')).toHaveText('已安装 · 1.7.1');
    await expect(choice).toBeEnabled();

    // A narrow page wraps the actions under the status, the select still left of the button and nothing overflowing.
    await page.setViewportSize({ width: 380, height: 740 });
    await expectLeftOf(choice, update);
    expect(await pi.evaluate(section => section.scrollWidth <= section.clientWidth)).toBe(true);
  });
});

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('shows the npm registry left of 「初始化」 when the harness is not installed, held while it installs', async ({ page }) => {
    await page.request.post('/__fixture/reset', { data: { harnesses: {} } });
    await page.goto('/');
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
  await page.goto('/');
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
  await page.goto('/');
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
    await signIn(page);
    // The stale read said Pi is installing; the new connection's read says it is ready, so the tab opens with Pi.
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
    await page.goto('/');
    await signIn(page);
    await openNewSession(page);
    await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
    await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBeGreaterThan(1);
    if (event === 'expired') {
      await page.context().clearCookies();
      // The browser holds no key: the page asks for it once (LoginRenewal.tsx); put off, the login stays lost.
      await page.getByRole('dialog', { name: '登录已过期，请重新输入主机密钥' }).getByRole('button', { name: '稍后', exact: true }).click();
      await expect(page.getByText('主机认证已过期，请重新连接。')).toBeVisible();
    } else {
      await page.getByRole('button', { name: '关闭设置', exact: true }).click();
      await signOut(page);
    }
    await expect(page.getByRole('heading', { name: '连接主机' })).toBeVisible();
    const reads = (await harnessCalls(page, 'GET')).length;
    // Wait longer than a poll interval to detect a timer that lived past disconnect.
    await page.waitForTimeout(1800);
    expect(await harnessCalls(page, 'GET')).toHaveLength(reads);
    expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  });
}

/**
 * Claude Code's own login on the host (claude-account-client.ts), answered in the page: a login that runs until the code
 * is submitted. Returns every POST the page sent, in order.
 */
async function claudeLoginRoutes(page: Page) {
  const posts: { action: string; id?: string; input?: string }[] = [];
  const running = { id: 'login-1', state: 'running', output: '请打开 https://claude.ai/oauth/authorize?state=fixture 完成授权。' };
  await page.route('**/api/settings/claude-account', route => route.fulfill({ json: { available: true, loggedIn: false } }));
  await page.route('**/api/settings/claude-login?*', route => route.fulfill({ json: running }));
  await page.route('**/api/settings/claude-login', async route => {
    const body = route.request().postDataJSON();
    posts.push(body);
    await route.fulfill({ json: body.action === 'cancel' ? { ...running, state: 'cancelled' } : running });
  });
  return posts;
}

// The host reports an update in progress as `installing` + `updating` (harnesses.ts): the installed version stays usable.
test('an update keeps the installed harness usable: the list says 更新中…, its sections stay and a Claude Code login goes on', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
  } } });
  const posts = await claudeLoginRoutes(page);
  await page.goto('/');
  await signIn(page);
  await openHarnessSettings(page);
  const detail = harnessPanel(page).getByRole('region', { name: 'Harness 详情', exact: true });
  const pi = installation(page, 'pi');
  await pi.getByRole('button', { name: '更新到最新版', exact: true }).click();
  await expect(pi.getByRole('status')).toHaveText('更新中… · 1.0.0');
  await expect(harnessButton(page, 'Pi')).toContainText('更新中…');
  await expect(harnessButton(page, 'Pi')).not.toContainText('安装中…');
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
  await expect(harnessButton(page, 'Claude Code')).toContainText('更新中…');
  await expect(login.getByLabel('一次性授权输入')).toBeVisible();
  expect(posts.map(post => post.action)).toEqual(['start']);
});

test('a Claude Code login in progress survives a look at Pi: back on Claude Code its code is still submitted', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
  } } });
  const posts = await claudeLoginRoutes(page);
  await page.goto('/');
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
  await page.goto('/');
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

test('a Pi install refused for the harnesses\' Node offers 「安装 Node.js」, which shows its progress and its result', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: {} } });
  const refused = { id: 'pi', state: 'failed', offerNode: true,
    error: 'PATH 上的 Node.js 是 18.19.1（/usr/bin/node），Pi 要 Node.js >=22.19.0。可以点「安装 Node.js」装新的 LTS，或自己换一个版本。' };
  const rows = [refused, { id: 'claude', state: 'missing' }];
  const registry = { choice: 'npmmirror', url: 'https://registry.npmmirror.com/' };
  let node: Record<string, unknown> = { node: '/usr/bin/node', version: '18.19.1', npm: '/usr/bin/npm' };
  const posts: unknown[] = [];
  await page.route('**/api/harnesses', async route => {
    if (route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON());
      node = { ...node, install: { state: 'running' } };
    } else if ((node.install as { state?: string } | undefined)?.state === 'running') {
      node = { node: '/h/.local/bin/node', version: '24.12.0', npm: '/h/.local/bin/npm', install: { state: 'done', version: 'v24.12.0' } };
    }
    await route.fulfill({ json: { harnesses: rows, registry, node } });
  });
  await page.goto('/');
  await signIn(page);
  await openHarnessSettings(page);
  const pi = installation(page, 'pi');
  await expect(pi.getByRole('alert').locator('> p')).toHaveText(refused.error);
  const group = pi.getByRole('group', { name: 'Harness 用的 Node.js', exact: true });
  await expect(group).toContainText('PATH 上的 Node.js：18.19.1（/usr/bin/node）。');
  await expect(group).toContainText('作为默认版本；要换版本请自己用 nvm 等');
  await group.getByRole('button', { name: '安装 Node.js', exact: true }).click();
  expect(posts).toEqual([{ node: 'install' }]);
  await expect(group.getByRole('status')).toHaveText('已安装 Node.js v24.12.0，可以重试安装。');
  await expect(pi.getByRole('button', { name: '重试安装 Pi', exact: true })).toBeVisible();
});
