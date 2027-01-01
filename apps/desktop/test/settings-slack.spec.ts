// carries: packages/ui/src/hub/SettingsSlack.tsx, packages/ui/src/hub/users-client.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { goToSettings, settingsDialog as settings, settingsPage } from './settings-nav.ts';

const online = { connected: true, workspace: 'GMI', online: true, bound: false };

async function open(page: Page, me: 'usr_me' | 'usr_root', slack?: Record<string, unknown>, theme = 'light') {
  const cell = { profile: 'team', state: 'serving', server: 'https://hub.example.test', me, projects: [], ...(slack && { slack }) };
  expect((await page.request.post('/__fixture/reset', { data: { clientState: { theme }, projects: { cells: [cell] },
    settings: { cells: [{ id: 'team', name: 'team', state: 'serving', server: cell.server, limit: 0, effectiveLimit: 8, workspaces: [] }] } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await expect(settingsPage(page).getByText('同时运行的工单', { exact: true })).toBeVisible();
}

const section = (page: Page) => settingsPage(page).getByRole('region', { name: 'Slack', exact: true });
const change = async (page: Page, slack: Record<string, unknown>) =>
  expect((await page.request.post('/__fixture/projects', { data: { profile: 'team', slack } })).ok()).toBe(true);

test.use({ viewport: { width: 1440, height: 900 } });

test('a member sees no word of Slack until the AIHub has it', async ({ page }) => {
  const read = page.waitForResponse(response => response.url().includes('view=slack'));
  await open(page, 'usr_me');
  await (await read).finished();
  await expect(settings(page)).not.toContainText('Slack');
});

test('an admin connects Slack with two tokens, replaces them and disconnects', async ({ page }, testInfo) => {
  await open(page, 'usr_root');
  const slack = section(page);
  await slack.getByRole('button', { name: '连接', exact: true }).click();
  await expect(slack.getByRole('alert')).toHaveText(['请填写。', '请填写。']);
  await slack.getByLabel('Bot Token', { exact: true }).fill('xoxb-1');
  await slack.getByLabel('App Token', { exact: true }).fill('xapp-1');
  await settings(page).screenshot({ path: testInfo.outputPath('admin-tokens.png') });
  expect((await page.request.post('/__fixture/projects', { data: { fail: { status: 400, error: 'Bot Token 不对（invalid_auth）', code: 'CORE-400' } } })).ok()).toBe(true);
  await slack.getByRole('button', { name: '连接', exact: true }).click();
  await expect(slack.getByRole('alert')).toHaveText('Bot Token 不对（invalid_auth）');
  await expect(slack.getByLabel('Bot Token', { exact: true })).toHaveValue('xoxb-1');
  await slack.getByRole('button', { name: '连接', exact: true }).click();
  await expect(slack).toContainText('GMI');
  await expect(slack).toContainText('已连接');
  await expect(slack.getByRole('button', { name: '绑定我的 Slack', exact: true })).toBeVisible();
  await settings(page).screenshot({ path: testInfo.outputPath('admin-connected.png') });

  await slack.getByRole('button', { name: '更换 Token', exact: true }).click();
  await expect(slack.getByLabel('Bot Token', { exact: true })).toHaveValue('');
  await slack.getByLabel('Bot Token', { exact: true }).fill('xoxb-2');
  await slack.getByLabel('App Token', { exact: true }).fill('xapp-2');
  await slack.getByRole('button', { name: '更换', exact: true }).click();
  await expect(slack.getByLabel('Bot Token', { exact: true })).toHaveCount(0);

  await slack.getByRole('button', { name: '断开', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '断开 Slack？' });
  await expect(confirm).toContainText('所有人的绑定都会清掉。');
  await confirm.getByRole('button', { name: '断开', exact: true }).click();
  await expect(slack.getByRole('button', { name: '连接', exact: true })).toBeVisible();
});

test('a member binds with the line to send in Slack and unbinds', async ({ page }, testInfo) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, 'usr_me', online);
  const slack = section(page);
  await expect(slack.getByRole('button', { name: /Token|断开/ })).toHaveCount(0);
  await settings(page).screenshot({ path: testInfo.outputPath('member-unbound.png') });
  await slack.getByRole('button', { name: '绑定我的 Slack', exact: true }).click();
  await expect(slack.locator('code')).toHaveText('/polyforge 482913');
  await settings(page).screenshot({ path: testInfo.outputPath('member-command.png') });
  await slack.getByRole('button', { name: '复制', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('/polyforge 482913');
  await change(page, { ...online, bound: true });
  await expect(slack).toContainText('已绑定');
  await expect(slack.locator('code')).toHaveCount(0);
  await settings(page).screenshot({ path: testInfo.outputPath('member-bound.png') });
  await slack.getByRole('button', { name: '解绑', exact: true }).click();
  await expect(slack.getByRole('button', { name: '绑定我的 Slack', exact: true })).toBeVisible();
});

test('while Slack is out of reach an admin reads why and a member whom to ask', async ({ page }, testInfo) => {
  const down = { ...online, online: false, reason: 'App Token 不对（invalid_auth）' };
  await open(page, 'usr_root', down);
  await expect(section(page).getByRole('alert')).toHaveText('App Token 不对（invalid_auth）');
  await expect(section(page)).toContainText('无法连接');
  await settings(page).screenshot({ path: testInfo.outputPath('admin-down.png') });
  await change(page, online);
  await expect(section(page)).toContainText('已连接');
  await expect(section(page).getByRole('alert')).toHaveCount(0);

  await open(page, 'usr_me', down);
  await expect(section(page)).toContainText('Slack 暂时无法连接，请联系管理员。');
  await expect(section(page)).not.toContainText('App Token');
  await expect(section(page).getByRole('button', { name: /绑定/ })).toHaveCount(0);
});
