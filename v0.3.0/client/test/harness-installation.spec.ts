// carries: v0.3.0/client/src/renderer/App.tsx, v0.3.0/client/src/renderer/useHarnessSetup.ts, v0.3.0/client/src/renderer/transport.ts, v0.3.0/client/src/renderer/settings/SettingsModels.tsx, v0.3.0/client/src/shared/contract.ts, v0.3.0/client/src/shared/pi-web.ts, v0.3.0/client/src/shared/workstation.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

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

/** Settings → 主机's 「退出登录」 ends the browser login on the host; Settings closes with the connection. */
async function signOut(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('navigation', { name: '常规分类' }).getByRole('button', { name: '主机', exact: true }).click();
  await settings.getByRole('button', { name: '退出登录', exact: true }).click();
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

/** What 「复制详情」 copies: navigator.clipboard.writeText is recorded on the page. */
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
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(1);
  const connected = await trace(page);
  expect(connected.findIndex(call => call.pathname === '/api/harnesses')).toBeGreaterThan(connected.findIndex(call => call.pathname === '/api/sessions'));

  // With no Harness that can run, 「+」 opens no tab: it says why and opens the Harness settings.
  await page.getByRole('button', { name: '新建普通对话', exact: true }).click();
  await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
  const pi = installation(page, 'pi');
  const claude = installation(page, 'claude');
  await expect(harnessButton(page, 'Pi')).toHaveAttribute('aria-pressed', 'true');
  await expect(pi.getByRole('button', { name: '初始化 Pi' })).toBeVisible();
  await expect(claude).toHaveCount(0);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  // Entering the Harness page read the installs again, and so does the window or the settings dialog getting the focus
  // back (an install made in a terminal shows up on return); moving the focus within the dialog reads nothing.
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(2);
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true });
  expect(await settingsDialog.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  await harnessButton(page, 'Claude Code').focus();
  await harnessButton(page, 'Pi').focus();
  await page.waitForTimeout(300);
  expect(await harnessCalls(page, 'GET')).toHaveLength(2);
  // Pi is not installed: 「检查安装状态」 is offered, and it reads again.
  const checkButton = pi.getByRole('button', { name: '检查安装状态', exact: true });
  const releaseCheck = Promise.withResolvers<void>();
  await page.route('**/api/harnesses', async route => {
    await releaseCheck.promise;
    await route.fulfill({ status: 503, json: { error: 'Fixture read failed' } });
  }, { times: 1 });
  try {
    await checkButton.click();
    await expect(pi.getByRole('button', { name: '正在检查…', exact: true })).toBeDisabled();
  } finally { releaseCheck.resolve(); }
  await expect(pi.getByRole('alert')).toContainText('无法检查 Harness 安装状态，请重试。');
  await expect(pi.getByRole('status')).toHaveText('未安装');
  await page.evaluate(() => window.dispatchEvent(new FocusEvent('focus')));
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(3);
  await expect(pi.getByRole('alert')).toHaveCount(0);
  await settingsDialog.evaluate(dialog => {
    (document.activeElement as HTMLElement | null)?.blur();
    dialog.querySelector<HTMLElement>('nav[aria-label="Harness 列表"] button')?.focus();
  });
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(4);
  await checkButton.click();
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(5);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  expect((await trace(page)).filter(call => call.pathname === '/api/agent/new')).toHaveLength(0);

  await pi.getByRole('button', { name: '初始化 Pi' }).click();
  await expect(pi.getByRole('status')).toHaveText('安装中…');
  await expect(pi.getByRole('button', { name: '初始化 Pi' })).toHaveCount(0);
  // An install in progress polls by itself: no 「检查安装状态」; it says how long it has taken, by the host's start time.
  await expect(checkButton).toHaveCount(0);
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

  await page.getByRole('button', { name: '完成', exact: true }).click();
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
  await expect(pi.getByRole('alert')).toHaveText(reason);
  const copies = await recordCopies(page);
  await pi.getByRole('button', { name: '复制详情', exact: true }).click();
  await expect(pi.getByText('已复制', { exact: true })).toBeVisible();
  expect(await copies()).toEqual([`${reason}\n${detail}`]);
  // A failed install offers 「检查安装状态」 again, which reads the installs.
  const reads = (await harnessCalls(page, 'GET')).length;
  await checkButton.click();
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(reads + 1);
  await expect(pi.getByRole('alert')).toHaveText(reason);
  expect(await harnessCalls(page, 'POST')).toHaveLength(2);
  await pi.getByRole('button', { name: '重试安装 Pi' }).click();
  await expect.poll(async () => (await harnessCalls(page, 'POST')).map(call => call.harness)).toEqual(['pi', 'claude', 'pi']);
  await finish(page, 'pi');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 0.1.0-fixture');
  await page.getByRole('button', { name: '完成', exact: true }).click();

  await page.getByRole('button', { name: '新建普通对话', exact: true }).click();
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
  await expect(pi.getByRole('button', { name: '检查安装状态', exact: true })).toHaveCount(0);
  const update = pi.getByRole('button', { name: '更新', exact: true });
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
  await claude.getByRole('button', { name: '更新', exact: true }).click();
  await expect.poll(async () => (await harnessCalls(page, 'POST')).map(({ harness, action }) => ({ harness, action })))
    .toEqual([{ harness: 'pi', action: 'update' }, { harness: 'claude', action: 'update' }]);
  await finish(page, 'claude', undefined, '2.0.0');
  await expect(claude.getByText('没有可用更新。', { exact: true })).toBeVisible();
  await expect(claude.getByText('更新完成。', { exact: true })).toHaveCount(0);
  await expect(claude.getByRole('status')).toHaveText('已安装 · 2.0.0');
});

test('chooses the host\'s npm registry: npmmirror by default, the official one, or an https address of the owner\'s', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.7.0' } } } });
  await page.goto('/');
  await signIn(page);
  await openHarnessSettings(page);
  const pi = installation(page, 'pi');
  const choice = pi.getByRole('combobox', { name: 'npm 源', exact: true });
  const current = pi.locator('.pf-settings-npm-registry > p.pf-settings-muted');
  const posts = async () => (await trace(page)).filter(call => call.pathname === '/api/harnesses' && call.method === 'POST').length;
  await expect(choice).toHaveValue('npmmirror');
  await expect(choice.locator('option:checked')).toHaveText('npmmirror 国内镜像（默认）');
  await expect(current).toContainText('当前：https://registry.npmmirror.com/');
  await choice.selectOption('npmjs');
  await expect(current).toContainText('当前：https://registry.npmjs.org/');
  expect(await posts()).toBe(1);
  // One choice for the host: Claude Code shows the same.
  await harnessButton(page, 'Claude Code').click();
  await expect(installation(page, 'claude').getByRole('combobox', { name: 'npm 源', exact: true })).toHaveValue('npmjs');
  await harnessButton(page, 'Pi').click();

  // A custom address must be https; the page says so before asking the host, and the host's normalized root is shown.
  // It is edited in place: Enter saves it, a refusal stays under it in red. Picking it saves nothing yet, so no check shows.
  const saved = pi.locator('.pf-settings-npm-registry').getByRole('status', { name: '已保存' });
  await expect(saved).toHaveCount(0);
  await choice.selectOption('custom');
  await page.waitForTimeout(300);
  await expect(saved).toHaveCount(0);
  const address = pi.getByLabel('自定义 npm 源地址', { exact: true });
  await address.fill('http://npm.example.test/');
  await address.press('Enter');
  await expect(pi.getByRole('alert')).toHaveText('请填写 https 开头的 npm 源地址（不含用户名和密码）。');
  expect(await posts()).toBe(1);
  // The host refuses credentials in it, with its reason.
  await address.fill('https://user:pw@npm.example.test/');
  await address.press('Enter');
  await expect(pi.getByRole('alert')).toHaveText('请填写 https 开头的 npm 源地址（不含用户名和密码）。');
  expect(await posts()).toBe(2);
  await expect(current).toContainText('当前：https://registry.npmjs.org/');
  await address.fill('https://npm.example.test/repository/npm?x=1');
  await address.press('Enter');
  await expect(current).toContainText('当前：https://npm.example.test/repository/npm/');
  await expect(pi.getByRole('alert')).toHaveCount(0);
  await expect(choice).toHaveValue('custom');
  await expect(address).toHaveValue('https://npm.example.test/repository/npm/');
  // The choice is the host's: a new page reads it back.
  await page.reload();
  await openHarnessSettings(page);
  await expect(choice).toHaveValue('custom');
  await expect(address).toHaveValue('https://npm.example.test/repository/npm/');
  await choice.selectOption('npmmirror');
  await expect(current).toContainText('当前：https://registry.npmmirror.com/');
  await expect(address).toHaveCount(0);
});

test('keeps session creation available when an update fails and the old version is still usable', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { empty: true, harnesses: {
    pi: { state: 'ready', version: '1.0.0' },
  } } });
  await page.goto('/');
  await signIn(page);
  await openHarnessSettings(page);
  const pi = installation(page, 'pi');
  const update = pi.getByRole('button', { name: '更新', exact: true });
  await update.click();
  await expect.poll(async () => (await harnessCalls(page, 'POST')).length).toBe(1);
  const reason = '装好的 Pi 运行「pi --offline --version」超过 5 秒没有结束。';
  await finish(page, 'pi', reason, undefined, '步骤：版本检查（期望 1.1.0）\n命令：~/.local/bin/pi --offline --version');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 1.0.0');
  await expect(pi.getByRole('alert')).toHaveText('更新失败，当前版本仍可用。');
  await expect(pi.locator('.pf-settings-failure')).toContainText(reason);
  const copies = await recordCopies(page);
  await pi.getByRole('button', { name: '复制详情', exact: true }).click();
  expect(await copies()).toEqual([`${reason}\n步骤：版本检查（期望 1.1.0）\n命令：~/.local/bin/pi --offline --version`]);
  await expect(pi.getByRole('button', { name: '重试安装 Pi' })).toHaveCount(0);
  await expect(update).toBeEnabled();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.getByRole('button', { name: '新建普通对话', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
});

test('an older workstation without the harnesses endpoint retains legacy session creation', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { empty: true, claude: true } });
  await page.goto('/');
  await signIn(page);
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(1);
  await openHarnessSettings(page);
  await expect(installation(page, 'pi').getByRole('status')).toHaveText('暂无安装状态');
  await harnessButton(page, 'Claude Code').click();
  await expect(installation(page, 'claude').getByRole('status')).toHaveText('暂无安装状态');
  await expect(installation(page, 'claude').getByRole('button')).toHaveCount(0);
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await openNewSession(page);
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
  await harnessChip(page).click();
  await expect(page.getByRole('button', { name: '打开 Harness 设置', exact: true })).toHaveCount(0);
  await harnessOption(page, 'Claude Code').click();
  await expect(page.locator('.conversation-pane[data-session="fixture-2"]')).toBeVisible();
  await expect(harnessChip(page)).toHaveText('Claude Code');
  expect((await trace(page)).filter(call => call.pathname === '/api/agent/new').map(call => call.harness)).toEqual(['pi', 'claude']);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
});

test('a pending read from the previous connection cannot change the new session entry', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: { pi: 'installing' } } });
  await page.goto('/');
  await signIn(page);
  await openNewSession(page);
  await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '完成', exact: true }).click();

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
      await expect(page.getByText('主机认证已过期，请重新连接。')).toBeVisible();
    } else {
      await page.getByRole('button', { name: '完成', exact: true }).click();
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
