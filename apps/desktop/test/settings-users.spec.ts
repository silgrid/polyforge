// carries: packages/ui/src/hub/SettingsUsers.tsx, packages/ui/src/hub/users-client.ts, apps/desktop/src/renderer/settings/nav.tsx
// 设置 › AIHub › 用户 (owner W:859): listed only while the host's key is an AIHub admin's; the admin lists the AIHub's users,
// adds one and issues a user an AIHub key, shown this once. The fixture answers /api/settings/users as the host does
// (test/fixture.mjs usersRoute) from the same users and Cells as 项目.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { aihubRows, goToSettings, projectEntry, settingsDialog as settings, settingsNav as nav, settingsPage, settingsTab, settingsTabs } from './settings-nav.ts';

// On a desktop (dev.31 SETLAYOUT) 用户 is the third tab of the AIHub page, on an AIHub the host's key administers.
const aihubRow = (page: Page, profile: string) => aihubRows(page).filter({ hasText: new RegExp(`^${profile}`) });
const usersList = (page: Page) => settings(page).getByRole('list', { name: '用户列表', exact: true });
const userRow = (page: Page, name: string) => usersList(page).getByRole('listitem', { name, exact: true });
type Trace = { method: string; pathname: string; action?: string }[];

const admin = { profile: 'team', state: 'serving', server: 'https://hub.example.test', me: 'usr_root', projects: [] };
const writer = { profile: 'default', state: 'serving', server: 'https://other.example.test', me: 'usr_me', projects: [] };

/** The AIHub list's Cells (GET /api/settings) as the host reads the same profiles. */
const settingsCells = (cells: { profile: string; server: string }[]) => ({ cells: cells.map(({ profile, server }) => ({ id: profile,
  name: profile, state: 'serving', server, limit: 0, effectiveLimit: 8, workspaces: [] })) });

async function signIn(page: Page, cells: { profile: string; server: string }[], extra: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { settings: { ...settingsCells(cells), ...extra }, projects: { cells } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function writes(page: Page) {
  const trace: Trace = await (await page.request.get('/__fixture/trace')).json();
  return trace.filter(call => call.pathname === '/api/settings/users' && call.method === 'POST').map(call => call.action);
}

test.use({ viewport: { width: 1280, height: 900 } });

test('主主机 is chosen from the AIHub\'s machines', async ({ page }) => {
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  await settingsTab(page, '高级').click();
  const primary = settingsPage(page).getByRole('combobox', { name: '主主机', exact: true });
  await expect(primary.locator('option')).toHaveText(['station-a（本机 · fixture）', 'station-b（离线）']);
  await expect(primary).toHaveValue('station-a');
  await primary.selectOption('station-b');
  await expect(settingsPage(page).getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(primary).toHaveValue('station-b');
  await settingsTab(page, '连接').click();
  await settingsTab(page, '高级').click();
  await expect(primary).toHaveValue('station-b');
  expect(await writes(page)).toEqual(['primary']);
});

test('a user\'s name opens the user\'s keys: one issued shows there, one revoked after a confirmation is gone', async ({ page }) => {
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '用户');
  const wang = userRow(page, '王五'), name = wang.getByRole('button', { name: /^王五/ });
  await name.click();
  await expect(wang).toContainText('usr_wang');
  await expect(wang).toContainText('还没有密钥');
  await wang.getByRole('button', { name: '发密钥', exact: true }).click();
  await wang.getByRole('button', { name: '我已保存', exact: true }).click();
  await expect(wang).toContainText('key_1全部项目');
  // Another user's name closes it.
  await userRow(page, '赵六').getByRole('button', { name: /^赵六/ }).click();
  await expect(name).toHaveAttribute('aria-expanded', 'false');
  await expect(userRow(page, '赵六')).toContainText('还没有密钥');
  await name.click();
  await wang.getByRole('button', { name: '吊销 key_1', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '吊销 key_1？' });
  await expect(confirm).toContainText('用这个密钥的主机会马上连不上，不能恢复。');
  expect(await writes(page)).toEqual(['key']);
  await confirm.getByRole('button', { name: '吊销', exact: true }).click();
  await expect(wang).toContainText('0 个密钥');
  await expect(wang).toContainText('还没有密钥');
  expect(await writes(page)).toEqual(['key', 'revoke']);
});

test('a host whose key is no AIHub\'s admin shows no 用户 tab (settings-place.spec.ts: an opening at it lands on 项目)', async ({ page }) => {
  await signIn(page, [writer]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  // The read that would show it has answered: who the key is, on each AIHub.
  await expect.poll(async () => ((await (await page.request.get('/__fixture/trace')).json()) as Trace)
    .some(call => call.pathname === '/api/settings/users')).toBe(true);
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '高级']);
  await expect(nav(page).getByRole('button', { name: '用户', exact: true })).toHaveCount(0);
});

test('an admin lists the AIHub\'s users, adds one in place and issues a key shown once', async ({ page }, testInfo) => {
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  // The first AIHub (default) is not the key's to administer; team is.
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '高级']);
  await aihubRow(page, 'team').click();
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  await settingsTab(page, '用户').click();
  await expect(settingsTab(page, '用户')).toHaveAttribute('aria-selected', 'true');
  // The tab is the AIHub's: no choice to make.
  await expect(settings(page).getByRole('group', { name: '选择 AIHub', exact: true })).toHaveCount(0);
  const section = settingsPage(page);
  await expect(userRow(page, '管理员')).toContainText('管理员（我）管理员 · 0 个密钥');
  await expect(userRow(page, 'build-bot')).toContainText('机器 · 可写');
  // Two people of one name: their rows say the ids.
  await expect(userRow(page, '李四')).toContainText(['usr_li · 可写', 'usr_li2 · 可写']);
  await settings(page).screenshot({ path: testInfo.outputPath('users-list.png') });

  // A human needs an e-mail: checked before anything is sent.
  await section.getByRole('button', { name: '添加用户', exact: true }).click();
  const form = section.getByRole('group', { name: '在 AIHub team 添加用户' });
  await form.getByLabel('名字', { exact: true }).fill('钱七');
  await form.getByLabel('名字', { exact: true }).press('Enter');
  await expect(form.getByRole('alert')).toContainText('人类用户须填写邮箱。');
  expect(await writes(page)).toEqual([]);
  await form.getByLabel('邮箱', { exact: true }).fill('qian@example.test');
  await form.getByLabel('邮箱', { exact: true }).press('Enter');
  await expect(form).toHaveCount(0);
  await expect(userRow(page, '钱七')).toContainText('可写 · 0 个密钥');

  // The key: shown once, copied or not; 「我已保存」 drops it from the page for good.
  await userRow(page, '钱七').getByRole('button', { name: '发密钥', exact: true }).click();
  const key = userRow(page, '钱七').getByRole('group', { name: '钱七 的新密钥' });
  await expect(key).toContainText('新密钥，只显示这一次');
  await expect(key.locator('code')).toHaveText('pf_fixture_secret_1');
  await expect(userRow(page, '钱七').getByRole('button', { name: '发密钥', exact: true })).toBeDisabled();
  await expect(userRow(page, '钱七')).toContainText('1 个密钥');
  await settings(page).screenshot({ path: testInfo.outputPath('users-key.png') });
  await key.getByRole('button', { name: '我已保存', exact: true }).click();
  await expect(key).toHaveCount(0);
  await expect(settings(page).getByText('pf_fixture_secret_1')).toHaveCount(0);
  expect(await writes(page)).toEqual(['create', 'key']);
});

test('用户 stays the tab shown from one administered AIHub to another; a refusal stays under its row', async ({ page }) => {
  await signIn(page, [{ ...admin, profile: 'alpha' }, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '用户');
  await expect(aihubRow(page, 'alpha')).toHaveAttribute('aria-current', 'page');
  await expect(usersList(page)).toBeVisible();
  await aihubRow(page, 'team').click();
  await expect(settingsTab(page, '用户')).toHaveAttribute('aria-selected', 'true');
  await expect(settingsPage(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(usersList(page)).toBeVisible();
  expect((await page.request.post('/__fixture/projects', { data: { fail: { status: 403, error: '只有 AIHub 管理员能管理用户。',
    code: 'AUTH-403', detail: 'AUTH-403: admin role required' } } })).ok()).toBe(true);
  await userRow(page, '李四').first().getByRole('button', { name: '发密钥', exact: true }).click();
  await expect(userRow(page, '李四').first().getByRole('alert')).toContainText('只有 AIHub 管理员能管理用户。');
  await expect(userRow(page, '李四').first().getByRole('group', { name: /的新密钥$/ })).toHaveCount(0);
});

test('switching 连接 and 用户 keeps the AIHub picked', async ({ page }) => {
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  // The AIHub is asked for its users only once they show.
  const lists: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/settings/users/list') lists.push(request.url()); });
  await aihubRow(page, 'team').click();
  await expect(settingsTab(page, '连接')).toHaveAttribute('aria-selected', 'true');
  await expect(settingsPage(page).getByRole('textbox', { name: '地址', exact: true })).toBeVisible();
  expect(lists).toEqual([]);
  await settingsTab(page, '用户').click();
  await expect(settingsPage(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(usersList(page)).toBeVisible();
  expect(lists.length).toBeGreaterThan(0);
  await settingsTab(page, '连接').click();
  await expect(settings(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(aihubRow(page, 'team')).toHaveAttribute('aria-current', 'page');
  await settingsTab(page, '用户').click();
  await expect(settingsPage(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(usersList(page)).toBeVisible();
});

test('two administered AIHubs keep the one picked through its 连接 and 用户 tabs', async ({ page }) => {
  await signIn(page, [{ ...admin, profile: 'alpha' }, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  await settingsTab(page, '用户').click();
  await expect(settingsPage(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(usersList(page)).toBeVisible();
  await settingsTab(page, '连接').click();
  await expect(settings(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await settingsTab(page, '用户').click();
  await expect(settingsPage(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(usersList(page)).toBeVisible();
});

test('from a project page, adding an AIHub and cancelling leaves its details and 用户 tab reachable', async ({ page }) => {
  const withProject = { ...admin, projects: [{ name: 'polyforge', members: [['usr_root', 'maintainer']], repos: [] }] };
  await signIn(page, [writer, withProject], { canAddCells: true, canWriteCells: true });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  await (await projectEntry(page, 'polyforge', 'team')).click();
  await expect(settings(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await settings(page).getByRole('button', { name: '添加 AIHub', exact: true }).click();
  const form = settings(page).getByRole('group', { name: '添加 AIHub', exact: true });
  await form.getByRole('textbox', { name: '名称', exact: true }).fill('cancel-me');
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(settings(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  await settingsTab(page, '用户').click();
  await expect(settingsPage(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(usersList(page)).toBeVisible();
});
