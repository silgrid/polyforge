// carries: v0.3.0/client/src/renderer/App.tsx, v0.3.0/client/src/renderer/useHarnessSetup.ts, v0.3.0/client/src/renderer/transport.ts, v0.3.0/client/src/renderer/settings/SettingsModels.tsx, v0.3.0/client/src/shared/contract.ts, v0.3.0/client/src/shared/pi-web.ts, v0.3.0/client/src/shared/workstation.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const newSession = (page: Page) => page.getByRole('dialog', { name: '新建会话' });
const harnessPanel = (page: Page) => page.getByRole('region', { name: 'Harness 设置', exact: true });
const harnessButton = (page: Page, name: string) => harnessPanel(page).getByRole('navigation', { name: 'Harness 列表', exact: true })
  .getByRole('button', { name, exact: true });
const installation = (page: Page, harness: 'pi' | 'claude') => harnessPanel(page).getByRole('region', { name: 'Harness 详情', exact: true })
  .and(page.locator(`[data-harness="${harness}"]`)).getByRole('region', { name: '安装状态', exact: true });

async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置工作站', exact: true }).click();
  await page.getByLabel('工作站地址').fill(new URL(page.url()).origin);
  await page.getByLabel('Pi Web 密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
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

async function finish(page: Page, harness: 'pi' | 'claude', error?: string, version?: string) {
  expect((await page.request.post('/__fixture/harness-finish', { data: { harness, error, version } })).ok()).toBe(true);
}

test('discovers both harnesses after login and refreshes new-session availability after explicit independent installs', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { empty: true, claude: false, harnesses: {} } });
  await page.goto('/');
  expect(await harnessCalls(page, 'GET')).toHaveLength(0);
  await signIn(page);
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(1);
  const connected = await trace(page);
  expect(connected.findIndex(call => call.pathname === '/api/harnesses')).toBeGreaterThan(connected.findIndex(call => call.pathname === '/api/sessions'));

  await page.getByRole('button', { name: '新建普通对话', exact: true }).click();
  await expect(newSession(page).getByText('Pi：未安装')).toBeVisible();
  await expect(newSession(page).getByText('Claude Code：未安装')).toBeVisible();
  await expect(newSession(page).getByRole('button', { name: '创建', exact: true })).toBeDisabled();
  await newSession(page).getByRole('button', { name: '打开 Harness 设置', exact: true }).click();
  const pi = installation(page, 'pi');
  const claude = installation(page, 'claude');
  await expect(harnessButton(page, 'Pi')).toHaveAttribute('aria-pressed', 'true');
  await expect(pi.getByRole('button', { name: '初始化 Pi' })).toBeVisible();
  await expect(claude).toHaveCount(0);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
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
  await expect(pi.getByRole('alert')).toContainText('无法检查 Harness 安装状态。');
  await expect(pi.getByRole('status')).toHaveText('未安装');
  await checkButton.click();
  await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBe(2);
  await expect(pi.getByRole('alert')).toHaveCount(0);
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  expect((await trace(page)).filter(call => call.pathname === '/api/agent/new')).toHaveLength(0);

  await pi.getByRole('button', { name: '初始化 Pi' }).click();
  await expect(pi.getByRole('status')).toHaveText('安装中…');
  await expect(pi.getByRole('button', { name: '初始化 Pi' })).toHaveCount(0);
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
  await openNewSession(page);
  const harness = newSession(page).getByLabel('Harness');
  await expect(harness).toHaveValue('claude');
  await expect(harness.locator('option[value="pi"]')).toHaveAttribute('disabled', '');
  await newSession(page).getByRole('button', { name: '创建', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();

  await finish(page, 'pi', 'Fixture installer failed');
  await openNewSession(page);
  await expect(newSession(page).getByText('Pi：安装失败')).toBeVisible();
  await newSession(page).getByRole('button', { name: '打开 Harness 设置', exact: true }).click();
  await expect(pi.getByRole('alert')).toHaveText('Fixture installer failed');
  expect(await harnessCalls(page, 'POST')).toHaveLength(2);
  await pi.getByRole('button', { name: '重试安装 Pi' }).click();
  await expect.poll(async () => (await harnessCalls(page, 'POST')).map(call => call.harness)).toEqual(['pi', 'claude', 'pi']);
  await finish(page, 'pi');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 0.1.0-fixture');
  await page.getByRole('button', { name: '完成', exact: true }).click();

  await page.getByRole('button', { name: '新建普通对话', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-2"]')).toBeVisible();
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
  await finish(page, 'pi', 'Fixture update failed');
  await expect(pi.getByRole('status')).toHaveText('已安装 · 1.0.0');
  await expect(pi.getByRole('alert')).toContainText('更新失败，当前版本仍可用。');
  await expect(pi.getByRole('alert')).toContainText('Fixture update failed');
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
  await expect(newSession(page).getByRole('button', { name: '打开 Harness 设置', exact: true })).toHaveCount(0);
  await newSession(page).getByLabel('Harness').selectOption('claude');
  await newSession(page).getByRole('button', { name: '创建', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
});

test('a pending read from the previous connection cannot change the new session entry', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { harnesses: { pi: 'installing' } } });
  await page.goto('/');
  await signIn(page);
  await openNewSession(page);
  await expect(newSession(page).getByText('Pi：安装中…')).toBeVisible();
  await newSession(page).getByRole('button', { name: '关闭', exact: true }).click();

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
    await page.getByRole('button', { name: '工作站设置', exact: true }).click();
    await page.getByLabel('Pi Web 密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await openNewSession(page);
    await expect(newSession(page).getByText('Claude Code：未安装')).toBeVisible();
    await expect(newSession(page).getByRole('button', { name: '创建', exact: true })).toBeEnabled();
  } finally {
    releaseStale.resolve();
  }
  await newSession(page).getByRole('button', { name: '创建', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
  expect(await harnessCalls(page, 'POST')).toHaveLength(0);
});

for (const event of ['disconnect', 'expired'] as const) {
  test(`stops polling an already running installation on ${event}`, async ({ page }) => {
    await page.request.post('/__fixture/reset', { data: { harnesses: { pi: 'installing' } } });
    await page.goto('/');
    await signIn(page);
    await openNewSession(page);
    await expect(newSession(page).getByText('Pi：安装中…')).toBeVisible();
    await expect.poll(async () => (await harnessCalls(page, 'GET')).length).toBeGreaterThan(1);
    if (event === 'expired') {
      await page.context().clearCookies();
      await expect(page.getByText('工作站认证已过期，请重新连接。')).toBeVisible();
    } else {
      await newSession(page).getByRole('button', { name: '关闭', exact: true }).click();
      await page.getByRole('button', { name: '工作站设置', exact: true }).click();
      await page.getByRole('button', { name: '断开连接' }).click();
    }
    await expect(page.getByRole('heading', { name: '连接工作站' })).toBeVisible();
    const reads = (await harnessCalls(page, 'GET')).length;
    // Wait longer than a poll interval to detect a timer that lived past disconnect.
    await page.waitForTimeout(1800);
    expect(await harnessCalls(page, 'GET')).toHaveLength(reads);
    expect(await harnessCalls(page, 'POST')).toHaveLength(0);
  });
}
