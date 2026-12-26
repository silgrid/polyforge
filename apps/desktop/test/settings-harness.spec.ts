// carries: packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/account-client.ts, apps/desktop/src/renderer/settings/nav.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/model-controls.tsx
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createServer as createVite } from 'vite';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';
import { goToSettings, settingsPage, settingsTab } from './settings-nav.ts';

// 设置 › Harness (dev.30 SETPAGE-HARNESS): where an entry opens it (S7), and Claude Code's login with its one primary
// button (K15) and the page's one 「刷新」 (K14) — in the app against the browser fixture, and at a place through
// settings-place-fixture.tsx (openSettings(page, target) as App passes it).

const accounts = (signedIn: boolean) => ({ accounts: [{ id: 'default', state: signedIn ? 'signed-in' : 'signed-out' }] });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const harnessPanel = (page: Page) => settings(page).getByRole('region', { name: 'Harness 设置', exact: true });
const harnessButton = (page: Page, name: string) => settings(page).getByRole('navigation', { name: '设置分类', exact: true })
  .getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name, exact: true });
const detail = settingsPage;
const pageRefresh = (page: Page) => harnessPanel(page).locator('.pf-settings-page-head').getByRole('button', { name: '刷新', exact: true });

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test('「打开 Harness 设置」 under a Harness that cannot run opens Harness on that one, at its install', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.0.0' } } } })).ok()).toBe(true);
  await signIn(page);
  await page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '新建标签', exact: true }).click();
  const chip = page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择 Harness', exact: true });
  await expect(chip).toHaveText('pi');
  await chip.click();
  await expect(page.getByRole('option', { name: /^Claude Code/ })).toBeDisabled();
  await page.getByRole('button', { name: '打开 Harness 设置', exact: true }).click();
  // Not Pi, the page's first: Claude Code, the one that cannot run, its install in view.
  await expect(harnessButton(page, 'Claude Code')).toHaveAttribute('aria-current', 'page');
  const install = detail(page).getByRole('region', { name: '安装状态', exact: true });
  await expect(install.getByRole('button', { name: '初始化 Claude Code', exact: true })).toBeInViewport();
});

test('Claude Code 登录: one primary while signed out, 重新登录 secondary once signed in, 提交 leading a login; 刷新 reads it again', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } } } })).ok()).toBe(true);
  let loggedIn = false;
  let accountReads = 0;
  const running = { id: 'login-1', state: 'running', message: '请打开链接完成授权。', link: 'https://claude.ai/oauth/authorize?state=fixture', input: true };
  await page.route('**/api/settings/accounts/claude', route => {
    accountReads++;
    return route.fulfill({ json: accounts(loggedIn) });
  });
  await page.route('**/api/settings/accounts/claude/sign-in?*', route => route.fulfill({ json: running }));
  await page.route('**/api/settings/accounts/claude/sign-in', route => route.fulfill({ json: running }));
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Claude Code').click();
  const login = detail(page).getByRole('region', { name: 'Claude Code 登录', exact: true });
  const start = login.getByRole('button', { name: '开始登录', exact: true });
  await expect(start).toHaveAttribute('data-kind', 'primary');
  await expect(login.getByRole('status').first()).toHaveText('未登录');
  // The login has no refresh of its own: the page's 「刷新」 reads it again with the rest.
  await expect(login.getByRole('button', { name: /刷新/ })).toHaveCount(0);
  await expect(harnessPanel(page).locator('button[data-kind="primary"]:visible')).toHaveCount(1);
  await expect.poll(() => accountReads).toBe(1);
  loggedIn = true;
  await pageRefresh(page).click();
  await expect.poll(() => accountReads).toBe(2);
  const again = login.getByRole('button', { name: '重新登录', exact: true });
  await expect(again).toHaveAttribute('data-kind', 'secondary');
  await expect(harnessPanel(page).locator('button[data-kind="primary"]:visible')).toHaveCount(0);
  // In a login under way the code's 「提交」 leads; starting again is not offered meanwhile.
  await again.click();
  await expect(login.locator('pre[aria-label="Claude Code 登录步骤"]')).toBeVisible();
  const submit = login.getByRole('button', { name: '提交', exact: true });
  await expect(submit).toHaveAttribute('data-kind', 'primary');
  await expect(again).toBeDisabled();
  await expect(again).toHaveAttribute('data-kind', 'secondary');
  await expect(harnessPanel(page).locator('button[data-kind="primary"]:visible')).toHaveCount(1);
});

test('Claude Code\'s account is read again once its gateway is added or deleted', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.1.355' } } } })).ok()).toBe(true);
  const gateway = { id: 'claude-gateway', name: '网关', protocol: 'anthropic-messages', harness: 'claude', authentication: 'third-party',
    address: 'https://gateway.example.invalid', version: 'v1', hasApiKey: true, status: { label: '密钥已配置', tone: 'green' }, models: [] };
  let connected = false;
  await page.route('**/api/settings/accounts/claude', route => route.fulfill({ json: { accounts: [
    { id: 'default', ...(connected ? { state: 'signed-in', credential: 'api-key', detail: 'oauth_token' } : { state: 'signed-out', detail: 'none' }) }] } }));
  await page.route('**/api/settings/connections', route => {
    if (route.request().method() === 'POST') connected = route.request().postDataJSON().action === 'add';
    return route.fulfill({ json: { connections: connected ? [gateway] : [] } });
  });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Claude Code').click();
  const login = detail(page).getByRole('region', { name: 'Claude Code 登录', exact: true });
  await expect(login.getByRole('status').first()).toHaveText('未登录');
  const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
  await auth.getByRole('button', { name: '添加连接', exact: true }).click();
  const form = auth.getByRole('group', { name: '添加 Claude Code 网关', exact: true });
  await form.getByLabel('显示名称').fill('网关');
  await form.getByLabel('接口地址').fill(gateway.address);
  await form.getByLabel('API Key', { exact: true }).fill('synthetic-key');
  await form.getByLabel('API Key', { exact: true }).press('Enter');
  await expect(login.getByRole('status').first()).toHaveText('使用密钥');
  await auth.getByRole('button', { name: '删除连接 网关', exact: true }).click();
  await page.getByRole('dialog', { name: '删除连接 网关？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(login.getByRole('status').first()).toHaveText('未登录');
});

test('Antigravity 登录: list with its own tabs, one primary login, refresh rereads and the code submits', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
    antigravity: { state: 'ready', version: '1.6.1' } } } })).ok()).toBe(true);
  let loggedIn = false;
  let accountReads = 0;
  const posts: unknown[] = [];
  const running = { id: 'login-1', state: 'running', message: '请打开链接完成授权。', input: true,
    link: 'https://antigravity.google/oauth/authorize?response_type=code&client_id=fixture&state=fixture' };
  await page.route('**/api/settings/accounts/antigravity', route => {
    accountReads++;
    return route.fulfill({ json: accounts(loggedIn) });
  });
  await page.route('**/api/settings/accounts/antigravity/sign-in?*', route => route.fulfill({ json: running }));
  await page.route('**/api/settings/accounts/antigravity/sign-in', route => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: running });
  });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Antigravity').click();
  await expect(detail(page).getByRole('tab')).toHaveText(['安装与登录', '模型', '默认值', '环境变量', 'AGENTS.md']);
  await expect(detail(page).getByRole('combobox')).toHaveCount(0);
  const login = detail(page).getByRole('region', { name: 'Antigravity 登录', exact: true });
  const start = login.getByRole('button', { name: '开始登录', exact: true });
  await expect(start).toHaveAttribute('data-kind', 'primary');
  await expect(login.getByRole('status').first()).toHaveText('未登录');
  await expect.poll(() => accountReads).toBe(1);
  loggedIn = true;
  await pageRefresh(page).click();
  await expect.poll(() => accountReads).toBe(2);
  const again = login.getByRole('button', { name: '重新登录', exact: true });
  await expect(again).toHaveAttribute('data-kind', 'secondary');
  await again.click();
  await expect(login.locator('pre[aria-label="Antigravity 登录步骤"]')).toBeVisible();
  // Switching Harness and back keeps the login under way.
  await harnessButton(page, 'Pi').click();
  await expect(login).toHaveCount(0);
  await harnessButton(page, 'Antigravity').click();
  await expect(login.locator('pre[aria-label="Antigravity 登录步骤"]')).toBeVisible();
  await expect(login.getByLabel('一次性授权输入', { exact: true })).toBeVisible();
  await login.getByLabel('一次性授权输入', { exact: true }).fill('fixture-code');
  await login.getByRole('button', { name: '提交', exact: true }).click();
  await expect.poll(() => posts).toContainEqual({ action: 'input', id: 'login-1', input: 'fixture-code' });
});

test('a sign-in with a device code shows the link and the code', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } } } })).ok()).toBe(true);
  const link = 'https://device.example.test/activate';
  let state = 'running';
  const status = () => state === 'running' ? { id: 'login-1', state, message: '请打开链接，在网页上输入设备码。', link, code: 'WDJB-MJHT' }
    : { id: 'login-1', state, message: '登录完成。' };
  await page.route('**/api/settings/accounts/claude', route => route.fulfill({ json: accounts(state === 'done') }));
  await page.route('**/api/settings/accounts/claude/sign-in?*', route => route.fulfill({ json: status() }));
  await page.route('**/api/settings/accounts/claude/sign-in', route => route.fulfill({ json: status() }));
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Claude Code').click();
  const login = detail(page).getByRole('region', { name: 'Claude Code 登录', exact: true });
  await login.getByRole('button', { name: '开始登录', exact: true }).click();
  await expect(login.getByRole('link', { name: link, exact: true })).toHaveAttribute('href', link);
  await expect(login.getByLabel('设备码', { exact: true })).toHaveText('WDJB-MJHT');
  await expect(login.getByText('等待你完成授权', { exact: true })).toBeVisible();
  await expect(login.getByRole('textbox')).toHaveCount(0);
  await expect(login.locator('input')).toHaveCount(0);
  await expect(login.getByRole('button', { name: '提交', exact: true })).toHaveCount(0);
  await expect(login.getByRole('button', { name: '取消登录', exact: true })).toBeEnabled();
  state = 'done';
  await expect(login.getByRole('status').first()).toHaveText('已登录');
  await expect(login.getByLabel('设备码', { exact: true })).toHaveCount(0);
});

test('Antigravity 退出登录: owner logout refreshes account and catalog with no restart', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
    antigravity: { state: 'ready', version: '1.6.1' } } } })).ok()).toBe(true);
  let loggedIn = true;
  let accountReads = 0;
  let modelReads = 0;
  const posts: unknown[] = [];
  // The page's own read of the host's settings, which carries each harness's models.
  await page.route('**/api/settings', route => {
    if (route.request().method() === 'GET') modelReads++;
    return route.fallback();
  });
  await page.route('**/api/settings/accounts/antigravity', route => {
    accountReads++;
    return route.fulfill({ json: { accounts: [{ ...accounts(loggedIn).accounts[0], name: '默认账号', inUse: true, can: loggedIn ? ['rename', 'sign-out'] : ['rename'] }] } });
  });
  await page.route('**/api/settings/accounts/antigravity/sign-in', route => {
    posts.push(route.request().postDataJSON());
    loggedIn = false;
    return route.fulfill({ json: accounts(false) });
  });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Antigravity').click();
  const login = detail(page).getByRole('region', { name: 'Antigravity 登录', exact: true });
  await expect(login.getByRole('status').first()).toHaveText('已登录');
  await expect(pageRefresh(page)).not.toHaveAttribute('aria-busy', 'true');
  const before = modelReads;
  expect(before).toBeGreaterThan(0);
  await login.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect.poll(() => posts).toEqual([{ action: 'sign-out' }]);
  await expect(login.getByRole('status').first()).toHaveText('未登录');
  await expect.poll(() => accountReads).toBeGreaterThanOrEqual(2);
  await expect.poll(() => modelReads, 'the models are read again').toBeGreaterThan(before);
});

test('closing 设置 cancels the sign-in under way', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } } } })).ok()).toBe(true);
  const running = { id: 'login-1', state: 'running', message: '请打开链接完成授权。', link: 'https://claude.ai/oauth/authorize?state=fixture', input: true };
  const posts: unknown[] = [];
  await page.route('**/api/settings/accounts/claude', route => route.fulfill({ json: accounts(false) }));
  await page.route('**/api/settings/accounts/claude/sign-in?*', route => route.fulfill({ json: running }));
  await page.route('**/api/settings/accounts/claude/sign-in', route => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: running });
  });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Claude Code').click();
  const login = detail(page).getByRole('region', { name: 'Claude Code 登录', exact: true });
  await login.getByRole('button', { name: '开始登录', exact: true }).click();
  await expect(login.getByLabel('一次性授权输入', { exact: true })).toBeVisible();
  expect(posts).toEqual([{ action: 'start' }]);
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect.poll(() => posts).toEqual([{ action: 'start' }, { action: 'cancel', id: 'login-1' }]);
});

test('a failed settings snapshot keeps the connection snapshot\'s Antigravity availability and leaves Pi/Claude usable', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
    antigravity: { state: 'ready', version: '1.6.1' } } } })).ok()).toBe(true);
  const harnesses = [
    { id: 'pi', state: 'ready', version: '1.0.0' }, { id: 'claude', state: 'ready', version: '2.0.0' },
    { id: 'antigravity', state: 'ready', version: '1.6.1' },
  ];
  let reads = 0;
  await page.route('**/api/harnesses', route => {
    reads++;
    return reads === 1 ? route.fulfill({ json: { harnesses } }) : route.fulfill({ status: 503, json: { error: 'Harness snapshot unavailable.' } });
  });
  await signIn(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'fixture-1');
  const chip = page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择 Harness', exact: true });
  await chip.click();
  const menu = page.getByRole('listbox', { name: '选择 Harness', exact: true });
  await expect(menu.getByRole('option')).toHaveCount(3);
  await expect(menu.getByRole('option', { name: 'antigravity', exact: true })).toBeEnabled();
  await expect(menu.getByRole('option', { name: 'Claude Code', exact: true })).toBeEnabled();
  await expect(menu.getByRole('option', { name: 'pi', exact: true })).toBeEnabled();
});

const ready = { harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } } };

test('a default still saving on Pi, then refused, shows nothing on Claude Code', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: ready })).ok()).toBe(true);
  const row = (harness: string) => ({ harness, model: 'm', modelOptions: [{ value: 'm', label: 'M' }], effort: 'low',
    effortOptions: [{ value: 'low', label: '低' }, { value: 'high', label: '高' }] });
  const answer = Promise.withResolvers<void>();
  await page.route('**/api/settings/session-defaults', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { harnessDefaults: [row('pi'), row('claude')] } });
    await answer.promise;
    await route.fulfill({ status: 409, json: { error: 'Pi 不接受这个档位。' } });
  });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await settingsTab(page, '默认值').click();
  const effort = detail(page).getByRole('combobox', { name: '思考', exact: true });
  await effort.selectOption('high');
  await harnessButton(page, 'Claude Code').click();
  await expect(effort).toHaveValue('low');
  const refused = page.waitForResponse(response => response.status() === 409);
  answer.resolve();
  await refused;
  await expect(detail(page).getByRole('alert')).toHaveCount(0);
  await expect(effort).toHaveValue('low');
});

test('a model\'s values changed one right after the other are all saved; one refused says why in full view', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: ready })).ok()).toBe(true);
  const models = Array.from({ length: 12 }, (_, index) => ({ id: `m${index}`, name: `Model ${index}` }));
  const connection = { id: 'polyforge-1', name: 'gateway', harness: 'pi', authentication: 'third-party', version: 'v1', protocol: 'openai-completions',
    address: 'https://gateway.example.test/v1', hasApiKey: true, models };
  const writes: Record<string, unknown>[] = [];
  let refuse = false;
  await page.route('**/api/settings/connections', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { connections: [connection] } });
    const write = route.request().postDataJSON();
    // The host takes a change only on the version it holds now.
    if (refuse || write.version !== connection.version) return route.fulfill({ status: 409, json: { error: '连接已变，请刷新。' } });
    await new Promise(resolve => setTimeout(resolve, 300));
    writes.push(write);
    connection.version = `v${writes.length + 1}`;
    await route.fulfill({ json: { connections: [connection] } });
  });
  await page.setViewportSize({ width: 900, height: 600 });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await settingsTab(page, '模型').click();
  await detail(page).getByRole('switch', { name: '启用 Model 1', exact: true }).click();
  await detail(page).getByRole('button', { name: /^Model 0/ }).click();
  const values = detail(page).getByRole('group', { name: 'Model 0', exact: true });
  for (const [label, value] of [['输入价格', '1'], ['输出价格', '2']]) {
    await values.getByLabel(label, { exact: true }).fill(value);
    await values.getByLabel(label, { exact: true }).press('Enter');
  }
  await values.getByRole('checkbox', { name: '低', exact: true }).check();
  await values.getByRole('checkbox', { name: '高', exact: true }).check();
  await expect.poll(() => writes.map(({ version }) => version)).toEqual(['v1', 'v2', 'v3', 'v4', 'v5']);
  expect(writes.slice(1).map(({ inputPrice, outputPrice, efforts }) => inputPrice ?? outputPrice ?? efforts)).toEqual([1, 2, ['low'], ['low', 'high']]);
  await expect(detail(page).getByRole('alert')).toHaveCount(0);
  refuse = true;
  await values.getByLabel('输出价格', { exact: true }).fill('3');
  await values.getByLabel('输出价格', { exact: true }).press('Enter');
  await expect(values.getByRole('alert')).toHaveText('连接已变，请刷新。');
  await expect(values.getByRole('alert')).toBeInViewport({ ratio: 1 });
});

test('an external Antigravity installation shows its source and offers no managed update', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
    antigravity: { state: 'ready', version: '1.5.40', source: 'external' } } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Antigravity').click();
  const install = detail(page).getByRole('region', { name: '安装状态', exact: true });
  await expect(install).toContainText('1.5.40');
  await expect(install).toContainText('外部安装（不受主机管理）');
  await expect(detail(page).getByRole('button', { name: /更新到最新版|初始化 Antigravity/ })).toHaveCount(0);
});

test('Antigravity catalog rows say the thinking level follows the model variant', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {
    harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
      antigravity: { state: 'ready', version: '1.6.1' } },
    settings: { cells: [], tiers: [{ id: 'default', name: 'default', candidates: [], builtin: true }], canWriteTiers: true,
      harnessCatalogs: { antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' },
        { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' }] } },
  } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Antigravity').click();
  await detail(page).getByRole('tab', { name: '模型', exact: true }).click();
  const models = detail(page).getByRole('region', { name: '模型列表管理', exact: true });
  for (const name of ['Gemini 4 Neon Low', 'Gemini 4 Neon High']) {
    await expect(models.getByRole('group', { name, exact: true }).locator('small')).toHaveText('思考档位随模型变体');
  }
});

test('Antigravity defaults hide the separate Effort row and its models reach the host default chain', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {
    harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
      antigravity: { state: 'ready', version: '1.6.1' } },
    settings: { cells: [], tiers: [{ id: 'default', name: 'default', candidates: [], builtin: true }], canWriteTiers: true,
      harnessCatalogs: { antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' }] } },
  } })).ok()).toBe(true);
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults: [{
    harness: 'antigravity', model: 'gemini-4-neon-low', modelOptions: [{ value: 'gemini-4-neon-low', label: 'Gemini 4 Neon Low' }],
    effort: 'high', effortOptions: [{ value: 'high', label: '高' }] }] } }));
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  await harnessButton(page, 'Antigravity').click();
  await detail(page).getByRole('tab', { name: '默认值', exact: true }).click();
  const defaults = detail(page).getByRole('region', { name: '默认值', exact: true });
  await expect(defaults.getByLabel('模型')).toHaveValue('gemini-4-neon-low');
  await expect(defaults.getByLabel('思考')).toHaveCount(0);
  await goToSettings(page, '此主机');
  await settingsTab(page, '默认模型').click();
  const chain = settings(page).getByRole('region', { name: '主机默认回退链', exact: true });
  await chain.getByRole('button', { name: '添加模型', exact: true }).click();
  const picker = chain.getByRole('group', { name: '添加模型', exact: true }).getByRole('group', { name: '选择模型', exact: true });
  await expect(picker.getByRole('checkbox', { name: /Gemini 4 Neon Low/ })).toBeVisible();
});

test('paired device: Antigravity mounts and switches with zero account/sign-in/install/update requests of it, Pi stays usable', async ({ page, context }) => {
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
    antigravity: { state: 'ready', version: '1.6.1' } } } })).ok()).toBe(true);
  await page.goto('/');
  await context.addCookies([{ name: 'pi_web_session', value: 'fixture.token', url: new URL(page.url()).origin }]);
  let offline = false;
  await page.route('**/api/web-auth', route => route.request().method() === 'GET' && !offline
    ? route.fulfill({ json: { enabled: true, authenticated: true, device: { id: 'device-1', name: 'Phone' } } }) : route.fallback());
  const forbidden: string[] = [];
  await page.route(url => /^\/api\/settings\/accounts\/antigravity(\/|$)/.test(url.pathname), route => {
    forbidden.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
    return route.fulfill({ json: accounts(false) });
  });
  await page.route(url => url.pathname === '/api/harnesses', route => {
    if (route.request().method() === 'POST') forbidden.push(`POST /api/harnesses ${route.request().postData()}`);
    return route.fallback();
  });
  const mount = async () => {
    await page.reload();
    await expect(page.getByRole('heading', { name: '选择会话', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await goToSettings(page, 'Harness');
  };
  await mount();
  await harnessButton(page, 'Antigravity').click();
  await expect(detail(page).getByRole('region', { name: '授权状态（登录）', exact: true }))
    .toContainText('请在主机电脑上操作 Antigravity 登录');
  await expect(detail(page).getByRole('button', { name: /更新到最新版|初始化 Antigravity/ })).toHaveCount(0);
  await harnessButton(page, 'Pi').click();
  await expect(detail(page).getByRole('button', { name: '更新到最新版', exact: true })).toBeEnabled();
  await harnessButton(page, 'Antigravity').click();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await mount();
  await harnessButton(page, 'Antigravity').click();
  await expect(detail(page).getByRole('region', { name: '授权状态（登录）', exact: true }))
    .toContainText('请在主机电脑上操作 Antigravity 登录');
  // A host outage the page actually meets: refresh fails, the connection bar reports the outage, the probe reconnects
  // when the host is back, and a refresh reads again — no reload, no account, sign-in, install or update request of Antigravity's.
  offline = true;
  expect((await page.request.post('/__fixture/outage', { data: { offline: true } })).ok()).toBe(true);
  await pageRefresh(page).click();
  await expect.poll(async () => (await (await page.request.get('/__fixture/outage')).json()).rejected)
    .toContain('GET /api/harnesses');
  await expect(detail(page).getByText('无法读取 Harness 安装状态。')).toBeVisible();
  await expect(page.locator('.connection-bar[data-phase="down"]')).toContainText('网络断开，正在重连…', { timeout: 12_000 });
  offline = false;
  expect((await page.request.post('/__fixture/outage', { data: { offline: false } })).ok()).toBe(true);
  await expect(page.locator('.connection-bar[data-phase="restored"]')).toContainText('已重新连接', { timeout: 10_000 });
  await expect(pageRefresh(page)).toBeEnabled({ timeout: 10_000 });
  await pageRefresh(page).click();
  await expect(detail(page).getByText('无法读取 Harness 安装状态。')).toHaveCount(0);
  await expect(pageRefresh(page)).not.toHaveAttribute('aria-busy', 'true');
  await expect(detail(page).getByRole('region', { name: '授权状态（登录）', exact: true }))
    .toContainText('请在主机电脑上操作 Antigravity 登录');
  expect(forbidden).toEqual([]);
});

test.describe('at a place', () => {
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="root"></div>' +
    '<script type="module" src="/test/settings-place-fixture.tsx"></script></html>';
  let server: Server;
  let origin: string;
  let closeVite: () => Promise<void>;

  test.beforeAll(async ({}, info) => {
    const fixture = createFixture({});
    const handle = fixture.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
    const vite = await createVite({ configFile: false, cacheDir: join(info.project.outputDir, 'settings-harness-vite'),
      optimizeDeps: { entries: ['test/settings-place-fixture.tsx'] }, esbuild: { jsx: 'automatic' },
      server: { middlewareMode: true, ws: false, watch: null }, logLevel: 'warn' });
    closeVite = () => vite.close();
    server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(html);
      } else if (path.startsWith('/api/') || path.startsWith('/__fixture/')) handle(request, response);
      else vite.middlewares(request, response);
    });
    await new Promise<void>(listening => server.listen(0, '127.0.0.1', listening));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  test.afterAll(async () => {
    server?.closeAllConnections();
    await new Promise(closed => server?.close(closed));
    await closeVite?.();
  });

  // A short window: the 默认值 section starts out of view.
  test.use({ viewport: { width: 1280, height: 520 } });

  test('{ page: models, harness: claude, section: defaults } opens Claude Code on its 默认值 tab, the section in view', async ({ page }) => {
    test.setTimeout(90_000);
    expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
    expect((await page.request.post(`${origin}/api/web-auth`, { data: { password: 'fixture-secret' } })).ok()).toBe(true);
    const place = { page: 'models', harness: 'claude', section: 'defaults' };
    await page.goto(`${origin}/?place=${encodeURIComponent(JSON.stringify(place))}`);
    await expect(settings(page)).toBeVisible({ timeout: 30_000 });
    await expect(harnessButton(page, 'Claude Code')).toHaveAttribute('aria-current', 'page');
    // dev.31 SETLAYOUT: the section's tab (默认值) shows, the section at its top in view.
    await expect(detail(page).getByRole('tab', { name: '默认值', exact: true })).toHaveAttribute('aria-selected', 'true');
    const defaults = detail(page).getByRole('region', { name: '默认值', exact: true });
    await expect(defaults).toBeInViewport();
  });
});
