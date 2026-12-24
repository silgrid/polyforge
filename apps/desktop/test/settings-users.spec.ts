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

test('the selected hub lists key metadata, revokes by id and changes the primary machine', async ({ page }) => {
  const changes: unknown[] = [];
  await page.route('**/api/settings/users**', async route => {
    const request = route.request();
    const params = new URL(request.url()).searchParams;
    if (request.method() === 'POST') {
      changes.push(request.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    if (params.get('profile') !== 'team') return route.continue();
    if (params.get('view') === 'keys') return route.fulfill({ json: {
      keys: [{ id: 'key-fixture', user_id: 'usr_root', project_id: 'demo', revoked_at: changes.length > 1 ? 'now' : null }],
    } });
    if (params.get('view') === 'machines') return route.fulfill({ json: {
      machines: [{ id: 'station-a', stale: false }, { id: 'station-b', stale: false }],
      primary_machine_id: changes.length ? 'station-b' : 'station-a',
      current: { id: 'station-a', hostname: 'build-box' },
    } });
    return route.continue();
  });
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  await settingsTab(page, '高级').click();
  await settings(page).getByText('主主机', { exact: true }).click();
  const current = settings(page).locator('.pf-set-row').filter({ hasText: '当前主主机' });
  await expect(current).toContainText('station-a（本机 · build-box）');
  await expect(settings(page).locator('.pf-set-row').filter({ hasText: /^station-a（本机 · build-box）$/ })).toBeVisible();
  await expect(settings(page).getByText('station-b', { exact: true })).toBeVisible();
  await settings(page).getByRole('button', { name: '将 station-b 设为主主机' }).click();
  await expect(current).toContainText('station-b');
  await expect(settings(page).getByRole('button', { name: '将 station-b 设为主主机' })).toHaveCount(0);
  await settingsTab(page, '用户').click();
  await settings(page).getByText('API 密钥', { exact: true }).click();
  const revoke = settings(page).getByRole('button', { name: '吊销 key-fixture' });
  await revoke.click();
  expect(changes).toHaveLength(1);
  await settings(page).getByRole('button', { name: '确认吊销' }).click();
  await expect(settings(page)).toContainText('已吊销');
  expect(changes).toEqual([{ profile: 'team', action: 'primary', machine: 'station-b' },
    { profile: 'team', action: 'revoke', id: 'key-fixture' }]);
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

test('用户 stays the tab shown from one administered AIHub to another; a refusal stays under its row', async ({ page }) => {
  await signIn(page, [{ ...admin, profile: 'alpha' }, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '用户');
  await expect(aihubRow(page, 'alpha')).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub alpha · 团队共享');
  await aihubRow(page, 'team').click();
  await expect(settingsTab(page, '用户')).toHaveAttribute('aria-selected', 'true');
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team · 团队共享');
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
  await expect(settingsPage(page).getByRole('region', { name: '连接', exact: true })).toBeVisible();
  expect(lists).toEqual([]);
  await settingsTab(page, '用户').click();
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team');
  expect(lists.length).toBeGreaterThan(0);
  await settingsTab(page, '连接').click();
  await expect(settings(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(aihubRow(page, 'team')).toHaveAttribute('aria-current', 'page');
  await settingsTab(page, '用户').click();
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team');
});

test('two administered AIHubs keep the one picked through its 连接 and 用户 tabs', async ({ page }) => {
  await signIn(page, [{ ...admin, profile: 'alpha' }, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  await settingsTab(page, '用户').click();
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team');
  await settingsTab(page, '连接').click();
  await expect(settings(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await settingsTab(page, '用户').click();
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team');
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
  await form.getByRole('textbox', { name: 'AIHub ID', exact: true }).fill('cancel-me');
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(settings(page).getByRole('heading', { name: /^team/, level: 2 })).toBeVisible();
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  await settingsTab(page, '用户').click();
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team');
});
