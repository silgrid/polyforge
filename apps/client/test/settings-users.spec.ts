// carries: apps/client/src/renderer/settings/SettingsUsers.tsx, apps/client/src/renderer/settings/users-client.ts, apps/client/src/renderer/settings/nav.tsx
// 设置 › AIHub › 用户 (owner W:859): listed only while the host's key is an AIHub admin's; the admin lists the AIHub's users,
// adds one and issues a user an AIHub key, shown this once. The fixture answers /api/settings/users as the host does
// (test/fixture.mjs usersRoute) from the same users and Cells as 项目.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类' });
const usersList = (page: Page) => settings(page).getByRole('list', { name: '用户列表', exact: true });
const userRow = (page: Page, name: string) => usersList(page).getByRole('listitem', { name, exact: true });
type Trace = { method: string; pathname: string; action?: string }[];

const admin = { profile: 'team', state: 'serving', server: 'https://hub.example.test', me: 'usr_root', projects: [] };
const writer = { profile: 'default', state: 'serving', server: 'https://other.example.test', me: 'usr_me', projects: [] };

async function signIn(page: Page, cells: unknown[]) {
  expect((await page.request.post('/__fixture/reset', { data: { projects: { cells } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function writes(page: Page) {
  const trace: Trace = await (await page.request.get('/__fixture/trace')).json();
  return trace.filter(call => call.pathname === '/api/settings/users' && call.method === 'POST').map(call => call.action);
}

test.use({ viewport: { width: 1280, height: 900 } });

test('a host whose key is no AIHub\'s admin lists no 用户 (settings-place.spec.ts: an opening at it lands on 连接)', async ({ page }) => {
  await signIn(page, [writer]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: '连接', exact: true })).toBeVisible();
  // The read that would list it has answered: who the key is, on each AIHub.
  await expect.poll(async () => ((await (await page.request.get('/__fixture/trace')).json()) as Trace)
    .some(call => call.pathname === '/api/settings/users')).toBe(true);
  await expect(nav(page).getByRole('group', { name: 'AIHub', exact: true }).getByRole('button')).toHaveText(['连接', '项目']);
});

test('an admin lists the AIHub\'s users, adds one in place and issues a key shown once', async ({ page }, testInfo) => {
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const users = nav(page).getByRole('button', { name: '用户', exact: true });
  await expect(nav(page).getByRole('group', { name: 'AIHub', exact: true }).getByRole('button')).toHaveText(['连接', '项目', '用户']);
  await users.click();
  await expect(settings(page).getByRole('heading', { name: '用户', exact: true, level: 2 })).toBeVisible();
  // Only the AIHub the key administers: no choice to make with one.
  await expect(settings(page).getByRole('group', { name: '选择 AIHub', exact: true })).toHaveCount(0);
  const section = settings(page).getByRole('region', { name: /^用户（\d+）$/ });
  await expect(section).toContainText('AIHub team · 团队共享');
  await expect(userRow(page, '管理员')).toContainText('管理员（我）');
  await expect(userRow(page, '管理员')).toContainText('usr_root · 人 · 管理员 · 0 个密钥');
  await expect(userRow(page, 'build-bot')).toContainText('usr_bot · 机器 · 可写');
  await settings(page).screenshot({ path: testInfo.outputPath('users-list.png') });

  // A human needs an e-mail: checked before anything is sent.
  await section.getByRole('button', { name: '新增用户', exact: true }).click();
  const form = section.getByRole('group', { name: '在 AIHub team 新增用户' });
  await form.getByLabel('显示名', { exact: true }).fill('钱七');
  await form.getByLabel('显示名', { exact: true }).press('Enter');
  await expect(form.getByRole('alert')).toContainText('人类用户须填写邮箱。');
  expect(await writes(page)).toEqual([]);
  await form.getByLabel('邮箱', { exact: true }).fill('qian@example.test');
  await form.getByLabel('邮箱', { exact: true }).press('Enter');
  await expect(form).toHaveCount(0);
  await expect(section.getByRole('status')).toHaveText('已新增用户 钱七，可在其行内发密钥。');
  await expect(userRow(page, '钱七')).toContainText('人 · 可写 · 0 个密钥 · qian@example.test');

  // The key: shown once, copied or not; 「我已保存」 drops it from the page for good.
  await userRow(page, '钱七').getByRole('button', { name: '发密钥', exact: true }).click();
  const key = userRow(page, '钱七').getByRole('group', { name: '钱七 的新密钥' });
  await expect(key).toContainText('新密钥只显示这一次，关闭后无法再查看');
  await expect(key.locator('code')).toHaveText('pf_fixture_secret_1');
  await expect(userRow(page, '钱七').getByRole('button', { name: '发密钥', exact: true })).toBeDisabled();
  await expect(userRow(page, '钱七')).toContainText('1 个密钥');
  await settings(page).screenshot({ path: testInfo.outputPath('users-key.png') });
  await key.getByRole('button', { name: '我已保存', exact: true }).click();
  await expect(key).toHaveCount(0);
  await expect(settings(page).getByText('pf_fixture_secret_1')).toHaveCount(0);
  expect(await writes(page)).toEqual(['create', 'key']);
});

test('an opening at 用户 with an AIHub picks it among the ones the key administers; a refusal stays under its row', async ({ page }) => {
  await signIn(page, [{ ...admin, profile: 'alpha' }, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await nav(page).getByRole('button', { name: '用户', exact: true }).click();
  const hubs = settings(page).getByRole('group', { name: '选择 AIHub', exact: true });
  await expect(hubs.getByRole('button')).toHaveText(['AIHub alpha', 'AIHub team']);
  await expect(hubs.getByRole('button', { name: 'AIHub alpha' })).toHaveAttribute('aria-pressed', 'true');
  await hubs.getByRole('button', { name: 'AIHub team' }).click();
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team · 团队共享');
  expect((await page.request.post('/__fixture/projects', { data: { fail: { status: 403, error: '只有 AIHub 管理员能管理用户。',
    code: 'AUTH-403', detail: 'AUTH-403: admin role required' } } })).ok()).toBe(true);
  await userRow(page, '李四').first().getByRole('button', { name: '发密钥', exact: true }).click();
  await expect(userRow(page, '李四').first().getByRole('alert')).toContainText('只有 AIHub 管理员能管理用户。');
  await expect(userRow(page, '李四').first().getByRole('group', { name: /的新密钥$/ })).toHaveCount(0);
});
