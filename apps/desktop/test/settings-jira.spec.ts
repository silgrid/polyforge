// carries: packages/ui/src/hub/SettingsJira.tsx, packages/ui/src/hub/ProjectJira.tsx, packages/ui/src/hub/users-client.ts, packages/ui/src/hub/projects-client.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { goToSettings, projectEntry, settingsDialog as settings, settingsPage } from './settings-nav.ts';

const app = { connected: true, url: 'https://hub.example.test', client_id: 'app-1' };
const mine = { ...app, name: '张三' };
const plat = { cloud_id: 'cloud-1', site_url: 'https://example.atlassian.net', jira_id: '10000', jira_key: 'PLAT', jira_name: '平台组',
  type_id: '1', type_name: 'Task', done_id: '', done_name: '' };

async function open(page: Page, me: 'usr_me' | 'usr_root', jira?: Record<string, unknown>, project: Record<string, unknown> = {}, cell: Record<string, unknown> = {}) {
  const team = { profile: 'team', state: 'serving', server: 'https://hub.example.test', me, ...(jira && { jira }), ...cell,
    projects: [{ name: 'polyforge', members: [['usr_me', 'maintainer']], ...project }] };
  expect((await page.request.post('/__fixture/reset', { data: { clientState: { theme: 'light' }, projects: { cells: [team] },
    settings: { cells: [{ id: team.profile, name: 'team', state: 'serving', server: team.server, limit: 0, effectiveLimit: 8, workspaces: [],
      ...cell.builtin === true && { identity: 'builtin' } }] } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
}
async function connection(page: Page) {
  await goToSettings(page, '连接');
  await expect(settingsPage(page).getByText('同时运行的工单', { exact: true })).toBeVisible();
}
async function overview(page: Page) {
  await (await projectEntry(page, 'polyforge')).click();
  await expect(settingsPage(page).getByText('仓库', { exact: true })).toBeVisible();
}

const section = (page: Page) => settingsPage(page).getByRole('region', { name: 'Jira', exact: true });
const change = async (page: Page, jira: Record<string, unknown>) =>
  expect((await page.request.post('/__fixture/projects', { data: { profile: 'team', jira } })).ok()).toBe(true);

test.use({ viewport: { width: 1440, height: 900 } });

test('a member sees no word of Jira until the AIHub has it; the host\'s own AIHub never offers it', async ({ page }) => {
  const read = page.waitForResponse(response => response.url().includes('view=jira'));
  await open(page, 'usr_me');
  await connection(page);
  await (await read).finished();
  await expect(settings(page)).not.toContainText('Jira');
  await open(page, 'usr_root', undefined, {}, { profile: 'default', builtin: true });
  await connection(page);
  await expect(settingsPage(page).getByRole('region', { name: 'Slack', exact: true })).toBeVisible();
  await expect(settings(page)).not.toContainText('Jira');
});

test('an admin connects Jira with the app\'s id and secret, replaces it and disconnects', async ({ page }, testInfo) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, 'usr_root');
  await connection(page);
  const jira = section(page);
  await settings(page).screenshot({ path: testInfo.outputPath('admin-none.png') });
  await jira.getByRole('button', { name: '接上 Jira', exact: true }).click();
  await expect(jira.getByLabel('AIHub 的地址', { exact: true })).toHaveValue('https://hub.example.test');
  await jira.getByLabel('AIHub 的地址', { exact: true }).fill('https://aihub.example.com/');
  await expect(jira.locator('code')).toHaveText('https://aihub.example.com/api/v1/jira/callback');
  await jira.getByRole('button', { name: '复制', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('https://aihub.example.com/api/v1/jira/callback');
  await expect(jira.getByRole('link', { name: '安装说明' })).toHaveAttribute('href', /install\.md#connect-a-teams-jira$/);
  await settings(page).screenshot({ path: testInfo.outputPath('admin-connect.png') });
  await jira.getByRole('button', { name: '连接', exact: true }).click();
  await expect(jira.getByRole('alert')).toHaveText(['请填写。', '请填写。']);
  await jira.getByLabel('Client ID', { exact: true }).fill('app-1');
  await jira.getByLabel('Client Secret', { exact: true }).fill('s-1');
  const sent = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/settings/users'));
  await jira.getByRole('button', { name: '连接', exact: true }).click();
  expect((await sent).postDataJSON()).toEqual({ profile: 'team', action: 'jira-connect', url: 'https://aihub.example.com', clientId: 'app-1', clientSecret: 's-1' });
  await expect(jira).toContainText('已接上');
  await expect(jira.getByRole('button', { name: '连接我的 Jira', exact: true })).toBeVisible();
  await settings(page).screenshot({ path: testInfo.outputPath('admin-connected.png') });

  await jira.getByRole('button', { name: '更换', exact: true }).click();
  await expect(jira.getByLabel('Client ID', { exact: true })).toHaveValue('app-1');
  await expect(jira.getByLabel('Client Secret', { exact: true })).toHaveValue('');
  await jira.getByLabel('Client Secret', { exact: true }).fill('s-2');
  await settings(page).screenshot({ path: testInfo.outputPath('admin-replace.png') });
  await jira.getByRole('group', { name: '更换应用' }).getByRole('button', { name: '更换', exact: true }).click();
  await expect(jira.getByLabel('Client Secret', { exact: true })).toHaveCount(0);

  await jira.getByRole('button', { name: '断开', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '断开 Jira？' });
  await expect(confirm).toContainText('所有人的连接都会清掉');
  await confirm.getByRole('button', { name: '断开', exact: true }).click();
  await expect(jira.getByRole('button', { name: '接上 Jira', exact: true })).toBeVisible();
  await expect(jira).not.toContainText('我的 Jira');
});

test('a member goes to Jira to connect, reads their name back, disconnects, and connects again once the login expired', async ({ page }, testInfo) => {
  await open(page, 'usr_me', app);
  await connection(page);
  const jira = section(page);
  await expect(jira.getByRole('button', { name: /更换|断开/ })).toHaveCount(0);
  await settings(page).screenshot({ path: testInfo.outputPath('member-unlinked.png') });
  await jira.getByRole('button', { name: '连接我的 Jira', exact: true }).click();
  const go = jira.getByRole('link', { name: '去 Jira 授权 ↗' });
  await expect(go).toHaveAttribute('href', 'https://auth.atlassian.com/authorize?state=1');
  await expect(go).toHaveAttribute('target', '_blank');
  await expect(jira).toContainText('授权完回到这里就好，10 分钟内有效。');
  await settings(page).screenshot({ path: testInfo.outputPath('member-link.png') });
  await jira.getByRole('button', { name: '重新获取', exact: true }).click();
  await expect(go).toHaveAttribute('href', 'https://auth.atlassian.com/authorize?state=2');
  await change(page, mine);
  await expect(jira).toContainText('张三');
  await expect(go).toHaveCount(0);
  await settings(page).screenshot({ path: testInfo.outputPath('member-linked.png') });
  await jira.getByRole('button', { name: '断开', exact: true }).click();
  await expect(jira.getByRole('button', { name: '连接我的 Jira', exact: true })).toBeVisible();

  await open(page, 'usr_me', { ...mine, broken: true });
  await connection(page);
  await expect(jira).toContainText('登录失效了，重新连接后会补上。');
  await settings(page).screenshot({ path: testInfo.outputPath('member-broken.png') });
  await jira.getByRole('button', { name: '重新连接', exact: true }).click();
  await expect(go).toBeVisible();
  await change(page, mine);
  await expect(jira).toContainText('张三');
});

test('a maintainer picks the Jira project, the type and the status for done, and stops syncing', async ({ page }, testInfo) => {
  await open(page, 'usr_me', mine);
  await overview(page);
  const jira = section(page);
  const project = jira.getByRole('combobox', { name: 'Jira 项目', exact: true });
  const type = jira.getByRole('combobox', { name: '任务类型', exact: true });
  const done = jira.getByRole('combobox', { name: '做完时用哪个状态', exact: true });
  const stop = jira.getByRole('button', { name: '不同步', exact: true });
  await expect(project.locator('option')).toHaveText(['不同步', 'example.atlassian.net › 平台组 (PLAT)', 'example.atlassian.net › 运维 (OPS)']);
  await expect(stop).toHaveCount(0);
  await expect(type).toHaveCount(0);
  await project.selectOption({ label: 'example.atlassian.net › 平台组 (PLAT)' });
  await expect(jira).toContainText('选好任务类型才会保存。');
  await expect(done).toHaveCount(0);
  await jira.scrollIntoViewIfNeeded();
  await settings(page).screenshot({ path: testInfo.outputPath('project-picking.png') });
  const saved = () => page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/settings/projects'));
  let sent = saved();
  await type.selectOption({ label: 'Task' });
  expect((await sent).postDataJSON()).toEqual({ action: 'jira-set', profile: 'team', project: 'polyforge', jira: plat });
  await expect(done).toHaveValue('');
  sent = saved();
  await done.selectOption({ label: '已关闭' });
  expect((await sent).postDataJSON().jira).toEqual({ ...plat, done_id: '42', done_name: '已关闭' });
  await jira.scrollIntoViewIfNeeded();
  await settings(page).screenshot({ path: testInfo.outputPath('project-set.png') });

  await project.selectOption({ label: 'example.atlassian.net › 运维 (OPS)' });
  await expect(done).toHaveCount(0);
  await project.selectOption({ label: 'example.atlassian.net › 平台组 (PLAT)' });
  await expect(type).toHaveValue('1');
  await expect(done).toHaveValue('42');
  await project.selectOption({ label: 'example.atlassian.net › 运维 (OPS)' });
  sent = saved();
  await type.selectOption({ label: 'Task' });
  expect((await sent).postDataJSON().jira).toEqual({ ...plat, jira_id: '10001', jira_key: 'OPS', jira_name: '运维' });
  await expect(done).toHaveValue('');
  sent = saved();
  await stop.click();
  expect((await sent).postDataJSON()).toEqual({ action: 'jira-unset', profile: 'team', project: 'polyforge' });
  await expect(type).toHaveCount(0);
  await expect(project).toHaveValue('');
});

test('a project\'s Jira is read only without one\'s own Jira or the maintainer role, and keeps its choice when Jira cannot be asked', async ({ page }, testInfo) => {
  await open(page, 'usr_me', app, { jira: plat });
  await overview(page);
  const jira = section(page);
  await expect(jira).toContainText('example.atlassian.net › 平台组 (PLAT)');
  await expect(jira.getByRole('combobox')).toHaveCount(0);
  await jira.scrollIntoViewIfNeeded();
  await settings(page).screenshot({ path: testInfo.outputPath('project-not-linked.png') });
  await jira.getByRole('button', { name: '去连接 ›' }).click();
  await expect(jira.getByRole('button', { name: '连接我的 Jira', exact: true })).toBeVisible();

  await open(page, 'usr_me', mine, { members: [['usr_me', 'writer'], ['usr_root', 'maintainer']] });
  await overview(page);
  await expect(jira).toContainText('Jira 项目不同步');
  await expect(jira.getByRole('combobox')).toHaveCount(0);
  await expect(jira.getByRole('button', { name: '去连接 ›' })).toHaveCount(0);

  await open(page, 'usr_me', { ...mine, down: '连不上 Jira' }, { jira: plat });
  await overview(page);
  await expect(jira.getByRole('alert')).toHaveText(['连不上 Jira', '连不上 Jira']);
  await expect(jira.getByRole('combobox', { name: 'Jira 项目', exact: true })).toHaveValue('cloud-1/10000');
  await expect(jira.getByRole('combobox', { name: '任务类型', exact: true })).toHaveValue('1');
});
