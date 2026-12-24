// carries: packages/ui/src/hub/SettingsUsers.tsx, packages/ui/src/hub/users-client.ts, packages/ui/src/kit/settings/unsaved.ts, apps/desktop/src/renderer/settings/nav.tsx
// 设置 › AIHub › 用户 (owner W:859): listed only while the host's key is an AIHub admin's; the admin lists the AIHub's users,
// adds one and issues a user an AIHub key, shown this once. The fixture answers /api/settings/users as the host does
// (test/fixture.mjs usersRoute) from the same users and Cells as 项目.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { aihubRows, goToSettings, pickSettings, projectEntry, settingsDialog as settings, settingsNav as nav, settingsPage, settingsTab, settingsTabs } from './settings-nav.ts';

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

async function signIn(page: Page, cells: { profile: string; server: string; projects?: unknown[] }[], extra: Record<string, unknown> = {}) {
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

test('a built-in AIHub whose key is its admin shows no 用户 tab', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {
    settings: { cells: [{ id: 'default', name: 'default', state: 'serving', identity: 'builtin', server: 'http://localhost:8420/',
      limit: 0, effectiveLimit: 8, workspaces: [] }], canAddCells: true, canWriteCells: true },
    aihub: { view: { state: 'running' } },
    projects: { cells: [{ profile: 'default', state: 'serving', server: 'http://localhost:8420', me: 'usr_root', builtin: true, projects: [] }] },
    workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1', builtin: 'running' }] },
  } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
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

test('who the host\'s key is is read once, and again on 刷新 and once the key changed', async ({ page }) => {
  await signIn(page, [writer, admin], { canWriteCells: true });
  let reads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/settings/users') reads++; });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  // Nothing shows a read that repeats: a second of quiet does.
  await page.waitForTimeout(1000);
  expect(reads).toBe(1);
  await settingsPage(page).getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(() => reads).toBe(2);
  await page.route('**/api/settings/config', route => route.fulfill({ json: { status: 'applied' } }), { times: 1 });
  await settingsPage(page).getByRole('button', { name: '更换', exact: true }).click();
  await settingsPage(page).getByLabel('新密钥', { exact: true }).fill('new-key');
  await page.keyboard.press('Enter');
  await expect(settingsPage(page).getByText('新密钥已生效。')).toBeVisible();
  await expect.poll(() => reads).toBe(3);
});

test('a new key stays on its user\'s row until 「我已保存」, one that came while another page showed too; 设置 asks before it closes over one', async ({ page }) => {
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '用户');
  const newKey = (name: string) => userRow(page, name).getByRole('group', { name: `${name} 的新密钥`, exact: true });
  await userRow(page, '王五').getByRole('button', { name: '发密钥', exact: true }).click();
  await expect(newKey('王五')).toContainText('pf_fixture_secret_1');
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/settings/users', async route => {
    if (route.request().method() === 'POST') await held;
    await route.fallback();
  });
  await userRow(page, '赵六').getByRole('button', { name: '发密钥', exact: true }).click();
  await pickSettings(page, '界面', '终端');
  answer();
  await expect.poll(() => writes(page)).toEqual(['key', 'key']);
  await goToSettings(page, '用户');
  await expect(newKey('王五')).toContainText('pf_fixture_secret_1');
  await expect(newKey('赵六')).toContainText('pf_fixture_secret_2');
  await expect(userRow(page, '赵六').getByRole('button', { name: '发密钥', exact: true })).toBeDisabled();

  await newKey('王五').getByRole('button', { name: '我已保存', exact: true }).click();
  const ask = page.getByRole('dialog', { name: '新密钥还没保存', exact: true });
  // Esc again and again: a browser closes a dialog at last without asking the page.
  for (let round = 0; round < 3; round++) {
    await page.keyboard.press('Escape');
    await expect(ask).toContainText('赵六（AIHub team）的新密钥关掉就看不到了。');
    await page.keyboard.press('Escape');
    await expect(ask).toHaveCount(0);
    await expect(newKey('赵六')).toBeVisible();
  }
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await ask.getByRole('button', { name: '回去保存', exact: true }).click();
  await newKey('赵六').getByRole('button', { name: '我已保存', exact: true }).click();
  await expect(newKey('赵六')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);
});

test('a changed key reads the AIHub\'s projects again, and the form put away gives the focus back to its button', async ({ page }) => {
  await signIn(page, [writer, { ...admin, projects: [{ name: 'polyforge', members: [['usr_root', 'maintainer']], repos: [] }] }], { canWriteCells: true });
  let refused = true;
  await page.route('**/api/settings/projects', async route => {
    if (!refused || route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ json: { cells: [{ profile: 'team', state: 'serving', canCreate: false,
      issue: { reason: 'unavailable', error: 'AIHub 不接受此连接的密钥。', code: 'AUTH-401' } }] } });
  });
  await page.route('**/api/settings/config', route => { refused = false; return route.fulfill({ json: { status: 'applied' } }); });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  const change = settingsPage(page).getByRole('button', { name: '更换', exact: true });
  await change.click();
  await page.keyboard.press('Escape');
  await expect(change).toBeFocused();
  await change.click();
  await settingsPage(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(change).toBeFocused();
  await settingsTab(page, '项目').click();
  await expect(settingsPage(page).getByText('AIHub 不接受此连接的密钥。')).toBeVisible();
  await settingsTab(page, '连接').click();
  await change.click();
  await settingsPage(page).getByLabel('新密钥', { exact: true }).fill('new-key');
  await page.keyboard.press('Enter');
  await expect(settingsPage(page).getByText('新密钥已生效。')).toBeVisible();
  await settingsTab(page, '项目').click();
  await expect(settingsPage(page)).toContainText('polyforge');
  await expect(settingsPage(page).getByText('AIHub 不接受此连接的密钥。')).toHaveCount(0);
});

test('a key that could not be issued while another page shows is told of with the reason', async ({ page }) => {
  await signIn(page, [writer, admin]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '用户');
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/settings/users', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    await held;
    await route.fulfill({ status: 403, json: { error: '只有管理员能发密钥。' } });
  });
  await userRow(page, '赵六').getByRole('button', { name: '发密钥', exact: true }).click();
  await pickSettings(page, '界面', '终端');
  answer();
  await expect(page.getByRole('alert').filter({ hasText: '给赵六（AIHub team）发密钥出错：只有管理员能发密钥。' })).toBeVisible();
  // Nothing is left to save: 设置 closes unasked.
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);
});

test('closing over a new key and unsaved text asks about both; another page asks about the text alone, and keeps the key', async ({ page }) => {
  await signIn(page, [writer, { ...admin, projects: [{ name: 'polyforge', members: [['usr_root', 'maintainer']], repos: [] }] }]);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '用户');
  await userRow(page, '赵六').getByRole('button', { name: '发密钥', exact: true }).click();
  await expect(userRow(page, '赵六').getByRole('button', { name: '我已保存', exact: true })).toBeVisible();
  await (await projectEntry(page, 'polyforge', 'team')).click();
  await settingsTab(page, '记忆').click();
  await settingsPage(page).getByRole('textbox', { name: '记下来', exact: true }).fill('bug');
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  const both = page.getByRole('dialog', { name: '新密钥和修改还没保存', exact: true });
  await expect(both).toContainText('赵六（AIHub team）的新密钥关掉就看不到了。');
  await expect(both).toContainText('记忆里没保存的字会丢。');
  await both.getByRole('button', { name: '回去保存', exact: true }).click();
  await aihubRow(page, 'team').click();
  const text = page.getByRole('dialog', { name: '修改还没保存', exact: true });
  await expect(text).not.toContainText('新密钥');
  await text.getByRole('button', { name: '离开', exact: true }).click();
  await settingsTab(page, '用户').click();
  await expect(userRow(page, '赵六').getByRole('group', { name: '赵六 的新密钥', exact: true })).toBeVisible();
});

test('a changed address reads the AIHub\'s projects again', async ({ page }) => {
  await signIn(page, [writer, { ...admin, projects: [{ name: 'polyforge', members: [['usr_root', 'maintainer']], repos: [] }] }], { canWriteCells: true });
  let unreachable = true;
  await page.route('**/api/settings/projects', async route => {
    if (!unreachable || route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ json: { cells: [{ profile: 'team', state: 'serving', canCreate: false,
      issue: { reason: 'unavailable', error: '连不上这个 AIHub。' } }] } });
  });
  await page.route('**/api/settings/config', route => { unreachable = false; return route.fulfill({ json: { kind: 'cell-server', id: 'team', status: 'switched' } }); });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  await aihubRow(page, 'team').click();
  await settingsTab(page, '项目').click();
  await expect(settingsPage(page).getByText('连不上这个 AIHub。')).toBeVisible();
  await settingsTab(page, '连接').click();
  const address = settingsPage(page).getByRole('textbox', { name: '地址', exact: true });
  await address.fill('https://moved.example.test');
  await address.press('Enter');
  await expect(settingsPage(page).getByText('已切换到新地址。')).toBeVisible();
  await settingsTab(page, '项目').click();
  await expect(settingsPage(page)).toContainText('polyforge');
  await expect(settingsPage(page).getByText('连不上这个 AIHub。')).toHaveCount(0);
});
