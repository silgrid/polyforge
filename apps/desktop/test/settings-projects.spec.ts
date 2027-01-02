// carries: packages/ui/src/kit/library/*, packages/ui/src/kit/settings/inline.tsx, packages/ui/src/kit/settings/select-options.tsx, packages/ui/src/hub/SettingsProjects.tsx, packages/ui/src/hub/ProjectLifecycle.tsx, packages/ui/src/hub/ProjectSettings.tsx, packages/ui/src/hub/projects-client.ts, packages/ui/src/hub/settings-projects.css, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/workspace/SettingsWorkspaces.tsx, packages/ui/src/kit/settings/types.ts, packages/ui/src/kit/settings/ui.tsx, packages/ui/src/kit/settings/unsaved.ts, packages/ui/src/execution/ButlerHandbook.tsx, apps/desktop/src/renderer/pages/SettingsPageView.tsx, apps/desktop/src/renderer/settings/nav.tsx, apps/desktop/test/fixture.mjs, packages/ui/src/workflow/**
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { expectFits, signIn } from './page-fixture.ts';
import { aihubRows, goToSettings, openSettingsGroup, pickSettings, projectEntry, settingsNav, settingsPage, settingsTab } from './settings-nav.ts';
import { setScale } from './session-tabs.ts';
import { boundWork, resetProjects, seedProject, settingsPuts, workflowLane, type ProjectsHub } from './project-settings.ts';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const group = settingsPage;
const projectRow = (page: Page, name: string) => settingsNav(page).locator('[data-settings-page="projects"]').filter({ hasText: new RegExp(`^${name}`) });
const detail = settingsPage;
async function showGroup(page: Page, profile: string) {
  await openSettingsGroup(page, 'AIHub');
  await aihubRows(page).filter({ hasText: new RegExp(`^${profile}`) }).click();
}
async function pickProject(page: Page, name: string, profile?: string) {
  await (await projectEntry(page, name, profile)).click();
}
const place = (page: Page, name: string) => detail(page).getByRole('combobox', { name: `${name} 的工作空间`, exact: true });
const memberList = (page: Page) => detail(page).getByRole('list', { name: '成员列表', exact: true });
const member = (page: Page, name: string) => memberList(page).getByRole('listitem', { name, exact: true });
const roleSelect = (page: Page, name: string) => member(page, name).getByRole('combobox', { name: `${name} 的角色`, exact: true });
const reposSection = (page: Page) => detail(page).getByRole('region', { name: '仓库', exact: true });
const repoList = (page: Page) => reposSection(page).getByRole('list', { name: '仓库列表', exact: true });
const repo = (page: Page, name: string) => repoList(page).getByRole('listitem', { name, exact: true });
const openRepo = async (page: Page, name: string) => {
  const row = repo(page, name).getByRole('button', { name: new RegExp(`^${name}`) });
  if (await row.getAttribute('aria-expanded') === 'false') await row.click();
};
const repoUrl = (page: Page, name: string) => repo(page, name).getByRole('textbox', { name: `${name} 的地址`, exact: true });
const repoNote = (page: Page, name: string) => repo(page, name).getByRole('textbox', { name: `${name} 的说明`, exact: true });
const refresh = (page: Page) => settings(page).getByRole('button', { name: '刷新', exact: true }).click();
const savedAt = (field: Locator) => field.locator('xpath=..').getByRole('status', { name: '已保存' });
type Trace = { method: string; pathname: string; action?: string }[];

async function openProjects(page: Page, projects?: { cells?: ProjectsHub[] } & Record<string, unknown>, extra?: Record<string, unknown>) {
  await resetProjects(page, projects, extra);
  await signIn(page);
  const drawer = page.getByRole('button', { name: '会话导航', exact: true });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '项目');
}

async function openProject(page: Page, name = 'polyforge') {
  await openProjects(page);
  await pickProject(page, name);
  await expect(detail(page).getByRole('heading', { name, exact: true })).toBeVisible();
}
const showMembers = (page: Page) => settingsTab(page, '成员').click();

async function writes(page: Page) {
  const trace: Trace = await (await page.request.get('/__fixture/trace')).json();
  return trace.filter(call => call.pathname === '/api/settings/projects' && call.method === 'POST').map(call => call.action);
}

async function expectRole(select: Locator, role: string) {
  await expect(select.locator('option:checked')).toHaveText(role);
}

test.use({ viewport: { width: 1280, height: 900 } });

test('lists each AIHub\'s projects under its AIHub in the menu and shows a project\'s members with their type and role', async ({ page }) => {
  await openProjects(page);
  await expect(place(page, 'polyforge')).toHaveValue('');
  await expect(place(page, 'workbench')).toHaveValue('');
  expect((await detail(page).locator('.pf-projects-head').boundingBox())!.height).toBe(28);
  await expect(projectRow(page, 'polyforge')).toHaveCount(0);
  await settingsNav(page).getByRole('button', { name: '其余 2 个', exact: true }).click();
  await expect(projectRow(page, 'workbench')).toBeVisible();

  await expect(projectRow(page, 'polyforge')).not.toHaveAttribute('aria-current', 'page');
  await pickProject(page, 'polyforge');
  await expect(projectRow(page, 'polyforge')).toHaveAttribute('aria-current', 'page');
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(detail(page).getByText('主仓库')).toBeVisible();
  await showMembers(page);
  await expect(memberList(page).getByRole('listitem')).toHaveCount(3);
  await expect(member(page, '张三')).toContainText('张三（我）');
  await expect(member(page, 'build-bot')).toContainText('机器');
  await expectRole(roleSelect(page, '李四'), '可写');
});

test('a plain member reads the member list only: no role menus, no remove, no add', async ({ page }) => {
  await openProjects(page);
  await pickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await showMembers(page);
  await expect(detail(page).locator('.pf-project-readonly:visible')).toHaveCount(1);
  await expect(member(page, '王五')).toHaveText('王五维护者');
  await expect(member(page, '赵六')).toHaveText('赵六只读');
  await expect(memberList(page).getByRole('combobox')).toHaveCount(0);
  await expect(memberList(page).getByRole('button', { name: /^移除/ })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '添加成员' })).toHaveCount(0);
});

test('creates a project in place: the name is checked, Esc drops it, Enter creates it and I am its maintainer', async ({ page }) => {
  await openProjects(page);
  const add = group(page).getByRole('button', { name: '新建项目', exact: true });
  await add.click();
  const form = group(page).getByRole('group', { name: '在 AIHub default 新建项目' });
  const name = form.getByLabel('项目名', { exact: true });
  await expect(name).toBeFocused();
  await name.fill('Bad Name');
  await name.press('Enter');
  await expect(form.getByRole('alert')).toHaveText('只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。');
  await name.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(add).toBeFocused();
  expect(await writes(page)).toEqual([]);

  await add.click();
  await name.fill('workbench');
  await name.press('Enter');
  await expect(form.getByRole('alert')).toHaveText('项目名已被占用，请换一个名称。');

  await name.fill('demo');
  await form.getByLabel('描述', { exact: true }).fill('试验项目');
  await form.getByLabel('描述', { exact: true }).press('Enter');
  await expect(form).toHaveCount(0);
  await expect(projectRow(page, 'demo')).toHaveAttribute('aria-current', 'page');
  await expect(detail(page).getByRole('heading', { name: 'demo', exact: true })).toBeVisible();
  await expect(detail(page).getByText('试验项目')).toBeVisible();
  await showMembers(page);
  await expectRole(roleSelect(page, '张三'), '维护者');
  expect(await writes(page)).toEqual(['create', 'create']);
});

test('adds a member with the user picker: people only, a shared name shows its id, members are greyed', async ({ page }) => {
  await openProject(page);
  await showMembers(page);
  const add = detail(page).getByRole('button', { name: '添加成员', exact: true });
  await expect(add.locator('svg')).toBeVisible();
  await add.click();
  const form = detail(page).getByRole('group', { name: '添加成员到 polyforge' });
  const search = form.getByLabel('用户', { exact: true });
  await expect(search).toBeFocused();
  await search.press('Enter');
  await expect(form.getByRole('alert')).toHaveText('请先按显示名搜索，并选择一名用户。');

  await search.fill('李');
  const results = form.getByRole('group', { name: '搜索结果' });
  await expect(results.getByRole('radio')).toHaveCount(2);
  await expect(results.locator('label').nth(0)).toContainText('李四 usr_li（已是成员）');
  await expect(results.locator('label').nth(1)).toContainText('李四 usr_li2');
  await expect(results.getByRole('radio').nth(0)).toBeDisabled();
  await search.fill('bot');
  await expect(form.getByText('没有显示名含「bot」的用户。')).toBeVisible();

  await search.fill('王');
  await results.getByRole('radio', { name: '王五' }).check();
  await form.getByLabel('角色', { exact: true }).selectOption({ label: '只读' });
  await form.getByLabel('角色', { exact: true }).press('Enter');
  await expect(form).toHaveCount(0);
  await expect(memberList(page).getByRole('listitem')).toHaveCount(4);
  await expectRole(roleSelect(page, '王五'), '只读');
  expect(await writes(page)).toEqual(['member-add']);
});

test('changes a role at once and removes a member after a confirmation', async ({ page }) => {
  await openProject(page);
  await showMembers(page);
  await roleSelect(page, '李四').selectOption({ label: '维护者' });
  await expect(member(page, '李四').getByRole('status', { name: '已保存' })).toBeVisible();
  await expectRole(roleSelect(page, '李四'), '维护者');

  await setScale(page, 1);
  const removal = member(page, 'build-bot').getByRole('button', { name: '移除 build-bot', exact: true });
  await expect(removal).toHaveCSS('width', '28px');
  await expect(removal).toHaveCSS('height', '28px');
  await removal.click();
  const confirm = page.getByRole('dialog', { name: '从项目移除 build-bot？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['对方将失去此项目的权限。', '对应主机不能再认领此项目的工单。']);
  await expect(confirm.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(member(page, 'build-bot')).toBeVisible();
  expect(await writes(page)).toEqual(['member-role']);

  await member(page, 'build-bot').getByRole('button', { name: '移除 build-bot', exact: true }).click();
  await page.getByRole('dialog', { name: '从项目移除 build-bot？' }).getByRole('button', { name: '移除', exact: true }).click();
  await expect(member(page, 'build-bot')).toHaveCount(0);
  await expect(memberList(page).getByRole('listitem')).toHaveCount(2);
  expect(await writes(page)).toEqual(['member-role', 'member-remove']);
});

test('the last maintainer can be neither removed nor demoted, and AIHub\'s own refusal shows too', async ({ page }) => {
  await openProject(page);
  await showMembers(page);
  const me = member(page, '张三');
  await expect(roleSelect(page, '张三')).toBeDisabled();
  await expect(me.getByRole('button', { name: /^移除/ })).toHaveCount(0);
  await expect(me.getByRole('button', { name: '说明：项目至少要留一名维护者。', exact: true })).toBeVisible();

  await roleSelect(page, '李四').selectOption({ label: '维护者' });
  await expect(roleSelect(page, '张三')).toBeEnabled();
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    members: [['usr_me', 'maintainer'], ['usr_li', 'writer'], ['usr_bot', 'writer']] } });
  await roleSelect(page, '张三').selectOption({ label: '可写' });
  await expect(me.getByRole('alert')).toHaveText('项目至少要保留一名维护者。');
  await expectRole(roleSelect(page, '张三'), '维护者');
});

test('an AIHub that is not serving says it is not running', async ({ page }) => {
  await openProjects(page, { cells: [{ profile: 'stopped', state: 'invalid', me: 'usr_me', projects: [] }] });
  await expect(group(page).getByRole('status')).toContainText('此 AIHub 当前未运行，无法读取项目。');
});

test('lists a project\'s repos; a maintainer adds one in place, re-points it and deletes one after a confirmation', async ({ page }) => {
  await openProject(page);
  await expect(repoList(page).getByRole('listitem')).toHaveCount(1);
  await expect(repo(page, 'polyforge')).toContainText('https://github.com/silgrid/polyforge.git');

  const add = reposSection(page).getByRole('button', { name: '添加仓库', exact: true });
  await add.click();
  const form = reposSection(page).getByRole('group', { name: '添加仓库到 polyforge' });
  const name = form.getByLabel('名称', { exact: true });
  const url = form.getByLabel('地址', { exact: true });
  await expect(name).toBeFocused();
  await name.fill('a/b');
  await url.fill('https://token@git.example.test/team/pi-web.git');
  await url.press('Enter');
  await expect(form.getByRole('alert')).toHaveText([
    '仓库名只能用字母、数字、.、- 和 _，以字母或数字开头，最多 64 个字符，不能含「..」或以 .lock 结尾。',
    '地址里不要写账号、密码或令牌：认领工单的主机用自己的 git 凭据克隆。',
  ]);
  expect(await writes(page)).toEqual([]);
  await name.fill('polyforge');
  await url.fill('https://git.example.test/team/pi-web.git');
  await url.press('Enter');
  await expect(form.getByRole('alert')).toHaveText('此项目已有名为「polyforge」的仓库。');
  await expect(name).toBeFocused();
  await name.fill('pi-web');
  const note = form.getByLabel('说明', { exact: true });
  await expect(note).toHaveAttribute('maxlength', '500');
  await note.fill('前端');
  await name.press('Enter');
  await expect(form).toHaveCount(0);
  await expect(repoList(page).getByRole('listitem')).toHaveCount(2);
  await openRepo(page, 'pi-web');
  await expect(repoUrl(page, 'pi-web')).toHaveValue('https://git.example.test/team/pi-web.git');
  await expect(repoNote(page, 'pi-web')).toHaveValue('前端');

  await repoUrl(page, 'pi-web').fill('git@git.example.test:team/pi-web.git');
  await repoUrl(page, 'pi-web').press('Enter');
  await expect(repo(page, 'pi-web').getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(repoUrl(page, 'pi-web')).toHaveValue('git@git.example.test:team/pi-web.git');

  await repo(page, 'polyforge').getByRole('button', { name: '删除 polyforge', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '从项目删除仓库 polyforge？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['认领工单时不再克隆此仓库。', '登记了它的排队工单将无法认领。', '远端仓库本身不受影响。']);
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(repo(page, 'polyforge')).toBeVisible();
  await repo(page, 'polyforge').getByRole('button', { name: '删除 polyforge', exact: true }).click();
  await page.getByRole('dialog', { name: '从项目删除仓库 polyforge？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(repo(page, 'polyforge')).toHaveCount(0);
  await expect(repoList(page).getByRole('listitem')).toHaveCount(1);
  expect(await writes(page)).toEqual(['repo-add', 'repo-add', 'repo-edit', 'repo-remove']);
});

test('a repo another client re-pointed since the page read it is not overwritten: the page says so and 刷新 shows the new address', async ({ page }, info) => {
  await openProject(page);
  await openRepo(page, 'polyforge');
  await expect(repoUrl(page, 'polyforge')).toHaveValue('https://github.com/silgrid/polyforge.git');
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'polyforge', url: 'git@github.com:silgrid/polyforge.git' }] } });
  await repoUrl(page, 'polyforge').fill('https://git.example.test/mirror/polyforge.git');
  await repoUrl(page, 'polyforge').press('Enter');
  await expect(repo(page, 'polyforge').getByRole('alert')).toHaveText('仓库「polyforge」的地址已被他人修改，请刷新后重试。');
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repo-stale.png') });
  await repo(page, 'polyforge').getByRole('button', { name: '删除 polyforge', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '从项目删除仓库 polyforge？' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('仓库「polyforge」的地址已被他人修改，请刷新后重试。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await refresh(page);
  await expect(repoUrl(page, 'polyforge')).toHaveValue('git@github.com:silgrid/polyforge.git');
  await repoUrl(page, 'polyforge').fill('https://git.example.test/mirror/polyforge.git');
  await repoUrl(page, 'polyforge').press('Enter');
  await expect(repo(page, 'polyforge').getByRole('status', { name: '已保存' })).toBeVisible();
  expect(await writes(page)).toEqual(['repo-edit', 'repo-remove', 'repo-edit']);
});

for (const width of [1280, 390]) {
  test(`at ${width} wide a maintainer edits a repo's description in place; 刷新 reads it back and nothing is read-only`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width > 400 ? 900 : 844 });
    await openProject(page);
    await openRepo(page, 'polyforge');
    await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
      repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git', description: '主干代码' }] } });
    await refresh(page);
    await expect(repoNote(page, 'polyforge')).toHaveValue('主干代码');
    await expect(repoUrl(page, 'polyforge')).toBeEditable();
    await expect(reposSection(page).getByRole('button', { name: '添加仓库', exact: true })).toBeVisible();

    await repoNote(page, 'polyforge').fill('主干代码与发布脚本');
    await repoNote(page, 'polyforge').press('Enter');
    await expect(savedAt(repoNote(page, 'polyforge'))).toBeVisible();
    await refresh(page);
    await expect(repoNote(page, 'polyforge')).toHaveValue('主干代码与发布脚本');
    await expectFits(page, 'repo with a description');
    await reposSection(page).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`repo-description-${width}.png`) });

    await repoUrl(page, 'polyforge').fill('git@github.com:silgrid/polyforge.git');
    await repoUrl(page, 'polyforge').press('Enter');
    await expect(savedAt(repoUrl(page, 'polyforge'))).toBeVisible();
    await repoNote(page, 'polyforge').fill('');
    await repoNote(page, 'polyforge').press('Enter');
    await expect(savedAt(repoNote(page, 'polyforge'))).toBeVisible();
    await refresh(page);
    await expect(repoUrl(page, 'polyforge')).toHaveValue('git@github.com:silgrid/polyforge.git');
    await expect(repoNote(page, 'polyforge')).toHaveValue('');
    await expect(repoNote(page, 'polyforge')).toHaveAttribute('placeholder', '可空');
    expect(await writes(page)).toEqual(['repo-edit', 'repo-edit', 'repo-edit']);
  });
}

test('a description another client changed since the page read it is not overwritten: the page says so', async ({ page }, info) => {
  await openProject(page);
  await openRepo(page, 'polyforge');
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git', description: '主干代码' }] } });
  await refresh(page);
  await expect(repoNote(page, 'polyforge')).toHaveValue('主干代码');
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git', description: '他人写的说明' }] } });
  await repoNote(page, 'polyforge').fill('我的说明');
  await repoNote(page, 'polyforge').press('Enter');
  await expect(repo(page, 'polyforge').getByRole('alert')).toHaveText('仓库「polyforge」的说明已被他人修改，请刷新后重试。');
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repo-description-stale.png') });
  await refresh(page);
  await expect(repoNote(page, 'polyforge')).toHaveValue('他人写的说明');
  expect(await writes(page)).toEqual(['repo-edit']);
});

test('a plain member reads the repos and their descriptions only; a name or address pf would trim leaves the list read-only and says why', async ({ page }, info) => {
  await openProjects(page);
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'workbench',
    repos: [{ name: 'workbench', url: 'git@git.example.test:team/workbench.git', description: '团队工作台' }] } });
  await pickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await expect(detail(page).locator('.pf-project-readonly:visible')).toHaveCount(1);
  await expect(repo(page, 'workbench')).toContainText('git@git.example.test:team/workbench.git');
  await expect(repo(page, 'workbench')).toContainText('团队工作台');
  await expect(repoList(page).getByRole('textbox')).toHaveCount(0);
  await expect(repoList(page).getByRole('button')).toHaveCount(0);
  await expect(reposSection(page).getByRole('button', { name: '添加仓库' })).toHaveCount(0);

  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git ', description: '主干代码' }] } });
  await pickProject(page, 'polyforge');
  await expect(repo(page, 'polyforge')).toContainText('主干代码');
  await expect(reposSection(page).getByText('此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。')).toBeVisible();
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repo-unwritable.png') });
  await expect(repoList(page).getByRole('textbox')).toHaveCount(0);
  await expect(reposSection(page).getByRole('button', { name: '添加仓库' })).toHaveCount(0);
  expect(await writes(page)).toEqual([]);
});

test('fits at 1280x800 with the new-project, add-member and add-repo groups open', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openProjects(page);
  await expectFits(page, 'list and detail');
  await group(page).getByRole('button', { name: '新建项目', exact: true }).click();
  await group(page).getByLabel('项目名', { exact: true }).fill('a-very-long-project-name-of-forty-chars');
  await expectFits(page, 'new project');
  await page.screenshot({ path: info.outputPath('new-project.png') });
  await pickProject(page, 'polyforge');
  await showMembers(page);
  await detail(page).getByRole('button', { name: '添加成员', exact: true }).click();
  await detail(page).getByLabel('用户', { exact: true }).fill('李');
  await expect(detail(page).getByRole('group', { name: '搜索结果' }).getByRole('radio')).toHaveCount(2);
  await expectFits(page, 'add member');
  await page.screenshot({ path: info.outputPath('add-member.png') });
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'a-rather-long-repository-name-for-the-layout', url: `https://git.example.test/${'deeply/nested/'.repeat(8)}repo.git`,
      description: '一段较长的仓库说明，'.repeat(12) }] } });
  await pickProject(page, 'workbench');
  await pickProject(page, 'polyforge');
  await settingsTab(page, '概况').click();
  await expect(repo(page, 'a-rather-long-repository-name-for-the-layout')).toBeVisible();
  await reposSection(page).getByRole('button', { name: '添加仓库', exact: true }).click();
  await reposSection(page).getByLabel('地址', { exact: true }).fill(`https://git.example.test/${'x'.repeat(200)}.git`);
  await reposSection(page).getByLabel('说明', { exact: true }).fill('一段较长的仓库说明，'.repeat(12));
  await expectFits(page, 'repos');
  await page.screenshot({ path: info.outputPath('repos.png') });
});

test('fits at 390 wide with the repos and the add-repo group open', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openProjects(page);
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge', repos: [
    { name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' },
    { name: 'a-rather-long-repository-name-for-the-layout', url: `https://git.example.test/${'deeply/nested/'.repeat(8)}repo.git`,
      description: '一段较长的仓库说明，'.repeat(12) },
  ] } });
  await pickProject(page, 'workbench');
  await expect(detail(page).locator('.pf-project-readonly:visible')).toHaveCount(1);
  await expectFits(page, 'read-only repos');
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repos-390-readonly.png') });
  await pickProject(page, 'polyforge');
  await expect(repo(page, 'a-rather-long-repository-name-for-the-layout')).toBeVisible();
  await reposSection(page).getByRole('button', { name: '添加仓库', exact: true }).click();
  const form = reposSection(page).getByRole('group', { name: '添加仓库到 polyforge' });
  await form.getByLabel('名称', { exact: true }).fill('a/b');
  await form.getByLabel('地址', { exact: true }).fill(`https://git.example.test/${'x'.repeat(200)}.git`);
  await form.getByLabel('说明', { exact: true }).fill('一段较长的仓库说明，'.repeat(12));
  await form.getByLabel('地址', { exact: true }).press('Enter');
  await expect(form.getByRole('alert')).toHaveCount(1);
  await expectFits(page, 'repos and add-repo');
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repos-390-add.png') });
});

test('默认工作流在概况里改: a project keeps no workflow page of its own', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork, lanes: stepLanes });
  await pickProject(page, 'polyforge');
  await expect(projectSettingsTabs(page).getByRole('tab')).toHaveText(['概况', '记忆', '成员', '维护']);
  const puts = settingsPuts(page);
  await scope(page, '仅此主机').getByRole('combobox', { name: '默认工作流', exact: true }).selectOption({ label: 'develop · 内置' });
  await expect.poll(() => puts).toEqual([{ settings: { default_workflow: 'develop' }, expected_rev: '0' }]);
  await expect(detail(page).getByText(/票管家(?!项目手册)|就绪就开跑|定时建票/)).toHaveCount(0);
});

test('a refused key offers 「更换密钥 ›」, which opens that AIHub\'s 详情 with the caret in its key', async ({ page }) => {
  const hub = (id: string) => ({ id, name: id, state: 'serving', server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8,
    workspaces: [] });
  expect((await page.request.post('/__fixture/reset', { data: { settings: { cells: [hub('alpha'), hub('team')], canAddCells: true,
    canWriteCells: true } } })).ok()).toBe(true);
  await page.route('**/api/settings/projects', route => route.request().method() !== 'GET' ? route.fallback() : route.fulfill({ json: { cells: [
    { profile: 'alpha', state: 'serving', canCreate: true, projects: [] },
    { profile: 'team', state: 'serving', canCreate: false, issue: { reason: 'unavailable', error: 'AIHub 不接受此连接的密钥。', code: 'AUTH-401',
      detail: 'AUTH-401: invalid api key' } },
  ] } }));
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '项目');
  await expect(group(page).getByRole('button', { name: '更换密钥 ›' })).toHaveCount(0);
  await showGroup(page, 'team');
  await group(page).getByRole('button', { name: '更换密钥 ›', exact: true }).click();
  await expect(aihubRows(page).filter({ hasText: 'team' })).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeFocused();
});

const stepLanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
const projectSettingsTabs = (page: Page, name = 'polyforge') => detail(page).getByRole('tablist', { name: `${name} 设置`, exact: true });
async function expectDefaultWorkflowControlFits(page: Page) {
  const control = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(control).toBeVisible();
  const [box, bounds] = await Promise.all([
    control.boundingBox(), settings(page).locator('.pf-settings-content').boundingBox(),
  ]);
  expect(box).not.toBeNull();
  expect(bounds).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(bounds!.x - 1);
  expect(box!.x + box!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width + 1);
  expect(box!.width).toBeGreaterThanOrEqual(120);
}

test('overview maximum concurrency saves through the project write route', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const patches: unknown[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/settings/projects') patches.push(request.postDataJSON());
  });
  const concurrency = detail(page).getByRole('textbox', { name: '同时运行的工单', exact: true });
  await expect(concurrency).toHaveValue('4');
  await concurrency.fill('6');
  await concurrency.press('Enter');
  await expect.poll(() => patches).toEqual([{ action: 'max-running', profile: 'default', project: 'polyforge', maxRunning: 6 }]);
  await expect(concurrency).toHaveValue('6');
});

test('项目手册 opens under its row, whole in view and nothing above it moved away', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openProjects(page, undefined, { workspaces: boundWork, butler: true });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const shared = scope(page, '项目共用');
  await shared.getByRole('button', { name: '修改', exact: true }).click();
  const book = shared.getByRole('group', { name: '手册内容', exact: true });
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(book.getByRole('radio')).toHaveCount(0);
  const text = book.getByRole('textbox', { name: '项目手册' });
  await expect(text).toHaveValue(/清理台账前先确认/);
  await expect(book.getByRole('button', { name: '保存', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(shared.getByRole('button', { name: '收起', exact: true })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('settings-handbook.png') });
  await text.fill('# polyforge 票管家项目手册\n清理前先列编号。');
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/butler/handbook*', async route => {
    if (route.request().method() !== 'GET') await held;
    await route.fallback();
  });
  await book.getByRole('button', { name: '保存', exact: true }).click();
  await expect(book.getByRole('status')).toHaveText('正在保存…');
  await expect(text).not.toBeEditable();
  release();
  await expect(book.getByRole('status')).toHaveText('已保存，启动智能体下次启动时生效');
  const saved = await (await page.request.get('/__fixture/butler')).json() as Record<string, unknown>[];
  expect(saved.flatMap(write => write.handbook ? [write.handbook] : [])).toEqual([
    { cell: 'default', project: 'polyforge', part: 'ticketMemory', text: '# polyforge 票管家项目手册\n清理前先列编号。' }]);
  await shared.getByRole('button', { name: '收起', exact: true }).click();
  await expect(book).toHaveCount(0);
});

const spaces = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
  { path: '/fixture/lab', name: 'lab', bindings: [] }, { path: '/fixture/off', name: 'off', bindings: [], disabled: true }],
cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
candidates: { default: [{ name: 'polyforge' }, { name: 'workbench' }] }, known: ['polyforge', 'workbench'] };
const bindings = (page: Page) => {
  const sent: Record<string, unknown>[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/workspaces/binding') sent.push(request.postDataJSON()); });
  return sent;
};

test('an AIHub\'s 项目 puts each project in a workspace: another one, none, two at once; the ones in none fold behind 「其余」', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: spaces });
  const sent = bindings(page);
  await expect(place(page, 'polyforge').locator('option')).toHaveText(['不用', 'work', 'lab']);
  await expect(place(page, 'polyforge')).toHaveValue('/fixture/work');
  await expect(place(page, 'workbench')).toHaveCount(0);
  await group(page).getByRole('button', { name: '其余 1 个', exact: true }).click();
  await place(page, 'workbench').selectOption({ label: 'lab' });
  await place(page, 'polyforge').selectOption({ label: 'lab' });
  await expect.poll(() => sent).toEqual([
    { path: '/fixture/lab', profile: 'default', projects: ['workbench'], expectHash: 'sha-1' },
    { path: '/fixture/lab', profile: 'default', projects: ['workbench', 'polyforge'], expectHash: 'sha-1+', release: ['/fixture/work'] },
  ]);
  await expect(place(page, 'polyforge')).toHaveValue('/fixture/lab');
  await expect(group(page).getByRole('button', { name: /^其余/ })).toHaveCount(0);
  await pickProject(page, 'polyforge');
  await place(page, 'polyforge').selectOption({ label: '不用' });
  await expect.poll(() => sent.at(-1)).toEqual({ path: '/fixture/lab', profile: 'default', projects: ['workbench'], expectHash: 'sha-1++' });
  await expect(place(page, 'polyforge')).toHaveValue('');
});

test('a same-named project cannot be put in: that workspace is greyed and says whose it has', async ({ page }) => {
  const hub = (profile: string) => ({ profile, state: 'serving', server: `https://${profile}.example.test`, me: 'usr_me', projects: [{ name: 'admin', members: [['usr_me', 'maintainer']] }] });
  await openProjects(page, { cells: [hub('team'), hub('lab')] }, { workspaces: {
    list: [{ path: '/fixture/shop', name: '商城', bindings: [{ profile: 'team', projects: ['admin'] }] }, { path: '/fixture/lab', name: '实验', bindings: [] }],
    cells: [{ profile: 'team', state: 'serving', configHash: 'sha-1' }, { profile: 'lab', state: 'serving', configHash: 'sha-2' }],
    candidates: { team: [{ name: 'admin' }], lab: [{ name: 'admin' }] }, known: ['admin'] } });
  await showGroup(page, 'lab');
  const options = place(page, 'admin').locator('option');
  await expect(options).toHaveText(['不用', '商城（已有 AIHub team 的同名项目）', '实验']);
  await expect(options.nth(1)).toBeDisabled();
  await place(page, 'admin').selectOption({ label: '实验' });
  await expect(place(page, 'admin')).toHaveValue('/fixture/lab');
  await showGroup(page, 'team');
  await expect(options).toHaveText(['不用', '商城', '实验（已有 AIHub lab 的同名项目）']);
  await expect(place(page, 'admin')).toHaveValue('/fixture/shop');
});

test('a refused change of workspace says why under the choice, which goes back', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: spaces });
  await page.route('**/api/workspaces/binding', route => route.fulfill({ status: 409,
    json: { error: 'config: the config file changed since it was read (CORE-409)', code: 'CORE-409', source: 'pf' } }), { times: 1 });
  await place(page, 'polyforge').selectOption({ label: 'lab' });
  await expect(group(page).getByRole('alert')).toHaveText('配置已变，请刷新后重试。');
  await expect(place(page, 'polyforge')).toHaveValue('/fixture/work');
  await place(page, 'polyforge').selectOption({ label: 'lab' });
  await expect(place(page, 'polyforge')).toHaveValue('/fixture/lab');
  await expect(group(page).getByRole('alert')).toHaveCount(0);
});

test('an AIHub with many projects in no workspace finds one by name', async ({ page }) => {
  const names = ['aihub', 'aiterm', 'gamma', 'infra', 'silgrid', 'tether', 'zeta'];
  await openProjects(page, { cells: [{ profile: 'default', state: 'serving', server: 'https://hub.example.test', me: 'usr_me',
    projects: ['polyforge', ...names].map(name => ({ name, members: [['usr_me', 'maintainer']] })) }] }, { workspaces: spaces });
  await group(page).getByRole('button', { name: '其余 7 个', exact: true }).click();
  await group(page).getByRole('searchbox', { name: '搜索项目' }).fill('ai');
  await expect(group(page).getByRole('combobox')).toHaveCount(3);
  await expect(place(page, 'aiterm')).toBeVisible();
  await group(page).getByRole('button', { name: '收起', exact: true }).click();
  await expect(group(page).getByRole('combobox')).toHaveCount(1);
});

test('记忆 edits structured settings and keeps the other parts; 409 rereads without merging', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  const workflows = { demo: { step: { work: { params: { mode: 'fast' }, skip: true } }, agent: { note: '先跑测试' } } };
  expect((await seedProject(page, { workflows, memory_policy: { record: ['doc.decision'], skip: ['noise'] } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '记忆', exact: true }).click();
  const memory = detail(page);
  const save = memory.getByRole('button', { name: '保存', exact: true });
  const record = memory.getByRole('textbox', { name: '记下来', exact: true });
  await expect(record).toHaveValue('doc.decision');
  await expect(memory.getByRole('textbox', { name: '不记', exact: true })).toHaveValue('noise');
  await expect(save).toBeDisabled();
  await record.fill('doc.decision\nbug');
  await save.click();
  await expect.poll(() => puts).toEqual([{ settings: { workflows, memory_policy: { record: ['doc.decision', 'bug'], skip: ['noise'] } }, expected_rev: '2' }]);
  await seedProject(page, {}, 5);
  await record.fill('fact');
  await save.click();
  await expect(memory.getByRole('alert')).toContainText('项目设置已被他人修改，已重新读取，请重试。');
  await save.click();
  await expect.poll(() => puts[2]).toEqual({ settings: { memory_policy: { record: ['fact'] } }, expected_rev: '5' });
});

test('概况 says when the workflow list cannot be read', async ({ page }) => {
  await page.route(url => url.pathname === '/api/lanes', route =>
    route.fulfill({ status: 503, json: { error: '主机暂时无法读取工作流。' } }));
  await openProjects(page, undefined, { workspaces: boundWork, lanes: stepLanes });
  await pickProject(page, 'polyforge');
  await expect(detail(page).getByText('主机暂时无法读取工作流。')).toBeVisible();
});

test('a picked project is the only current row; the AIHub row takes over when clicked', async ({ page }, info) => {
  await openProjects(page);
  const current = settingsNav(page).locator('[aria-current="page"]');
  await expect(current).toHaveText(['default']);
  await pickProject(page, 'polyforge');
  await expect(current).toHaveText(['polyforge']);
  await settings(page).screenshot({ path: info.outputPath('project-selected.png') });
  await aihubRows(page).filter({ hasText: /^default/ }).click();
  await expect(current).toHaveText(['default']);
});

test('a plain member changes the default workflow of this host', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork, lanes: stepLanes });
  expect((await seedProject(page, { default_workflow: 'develop' }, 2, 4, 'workbench')).ok()).toBe(true);
  await pickProject(page, 'workbench');
  const puts = settingsPuts(page, 'workbench');
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select).toHaveValue('develop');
  await select.selectOption('');
  await expect.poll(() => puts).toEqual([{ settings: {}, expected_rev: '2' }]);
});

test('the default work order workflow select chooses and clears without touching other settings or workflows', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }]),
    workflowLane('epic', 'factory', [{ id: 'build', run: 'session' }]),
    workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  const seeded = { default_workflow: 'demo',
    workflows: { demo: { step: { build: { skip: true } } }, epic: { step: { build: { models: ['pi:fixture/swift'] } } } } };
  expect((await seedProject(page, seeded, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await expectDefaultWorkflowControlFits(page);
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（develop · 内置）', 'develop · 内置', 'epic · 内置', 'demo']);
  expect(await select.locator('optgroup').evaluateAll(groups => groups.map(group => group.getAttribute('label')))).toEqual(['已安装', '自定义']);
  await expect(select).toHaveValue('demo');
  await select.selectOption('');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]!.expected_rev).toBe('2');
  const cleared = puts[0]!.settings as Record<string, unknown>;
  expect(cleared).toEqual({ workflows: seeded.workflows });
  expect('default_workflow' in cleared).toBe(false);
  await select.selectOption('epic');
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]!.expected_rev).toBe('3');
  expect(puts[1]!.settings).toEqual({ ...seeded, default_workflow: 'epic' });
});

test('a stored default workflow missing on this host shows its name as unavailable and can be cleared', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }]),
    workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { default_workflow: 'ghost',
    workflows: { ghost: { step: { build: { skip: true } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（develop · 内置）', 'develop · 内置', 'demo', 'ghost · 本机不可用']);
  await expect(select).toHaveValue('ghost');
  await select.selectOption('');
  await expect.poll(() => puts.length).toBe(1);
  const cleared = puts[0]!.settings as Record<string, unknown>;
  expect('default_workflow' in cleared).toBe(false);
  expect(cleared.workflows).toEqual({ ghost: { step: { build: { skip: true } } } });
});

test('a stored default workflow whose lane cannot be read shows as unavailable', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }]),
    { name: 'broken', source: 'workspace', version: 0, builtin: false, versionLabel: '1', error: 'LANE.md 格式错误' }];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { default_workflow: 'broken' }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（develop · 内置）', 'develop · 内置', 'broken · 本机不可用']);
  await expect(select).toHaveValue('broken');
});

test('default workflow select groups installed and custom lanes with local tags and never requests AIHub shares', async ({ page }) => {
  const lanes = [
    { ...workflowLane('develop', 'workspace', [{ id: 'build', run: 'session' }]), customized: true, news: true },
    workflowLane('epic', 'factory', [{ id: 'build', run: 'session' }]),
    {
      ...workflowLane('docs-review', 'workspace', [{ id: 'build', run: 'session' }]),
      versionLabel: 'AIHub 20261230.1',
      origin: { hub: 'team', user: 'usr_xiaoman', item: 'docs-review', by: '小满', version: '20261230.1', at: '2026-12-30T10:00:00Z', hash: 'h1' },
    },
    workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }]),
  ];
  const shareRequests: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/api/shares')) shareRequests.push(request.url());
  });
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select.locator('option')).toHaveText([
    '默认（develop · 内置 · 已修改 · 有更新）',
    'develop · 内置 · 已修改 · 有更新',
    'epic · 内置',
    'docs-review · AIHub · 小满',
    'demo',
  ]);
  expect(await select.locator('optgroup').evaluateAll(groups => groups.map(group => group.getAttribute('label')))).toEqual(['已安装', '自定义']);
  expect(shareRequests).toEqual([]);
});

const scope = (page: Page, name: '仅此主机' | '项目共用') => detail(page).getByRole('region', { name, exact: true });

test('each part of a project says whether it is this host\'s or the project\'s', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  await pickProject(page, 'polyforge');
  const [host, shared] = [scope(page, '仅此主机'), scope(page, '项目共用')];
  const tab = (name: string) => settingsTab(page, name).click();
  await expect(host).toContainText('其他主机各设各的');
  await expect(host.getByRole('combobox', { name: 'polyforge 的工作空间', exact: true })).toBeVisible();
  await expect(host.getByRole('combobox', { name: '默认工作流', exact: true })).toBeVisible();
  await expect(host.getByRole('textbox', { name: '同时运行的工单', exact: true })).toHaveCount(0);
  await expect(shared).toContainText('改了对所有成员和主机生效');
  await expect(shared.getByRole('textbox', { name: '同时运行的工单', exact: true })).toBeVisible();
  await expect(shared.getByText('项目手册', { exact: true })).toBeVisible();
  await expect(shared.getByRole('region', { name: '仓库', exact: true })).toBeVisible();
  await tab('记忆');
  await expect(shared).toHaveCount(0);
  await expect(host.getByRole('textbox', { name: '记下来', exact: true })).toBeVisible();
  await tab('成员');
  await expect(host).toHaveCount(0);
  await expect(shared.getByRole('list', { name: '成员列表', exact: true })).toBeVisible();
});

test('a plain member changes this host\'s settings and only reads the shared ones', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork, lanes: [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])],
    tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] });
  await pickProject(page, 'workbench');
  const note = scope(page, '项目共用').locator('.pf-project-readonly');
  await expect(note).toHaveText('只读：需要维护者（maintainer）权限才能修改项目设置。');
  await expect(detail(page).getByRole('textbox', { name: '同时运行的工单', exact: true })).toHaveAttribute('readonly', '');
  await expect(detail(page).getByRole('button', { name: '添加仓库' })).toHaveCount(0);
  await detail(page).getByRole('combobox', { name: '默认工作流', exact: true }).selectOption('develop');
  await settingsTab(page, '记忆').click();
  await detail(page).getByRole('textbox', { name: '记下来', exact: true }).fill('bug');
  await detail(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(detail(page).getByText('已保存', { exact: true })).toBeVisible();
  await settingsTab(page, '成员').click();
  await expect(note).toBeVisible();
  const stored = await page.evaluate(() => fetch('/api/projects/default/workbench/settings').then(answer => answer.json()));
  expect(stored.settings).toEqual({ default_workflow: 'develop', memory_policy: { record: ['bug'] } });
});

const brokenSettings = { memory_policy: { record: ['bug'], extra: ['x'] }, old: 1 };
const problem = (page: Page) => detail(page).getByRole('region', { name: '项目设置有问题', exact: true });
const clearKeys = (page: Page) => problem(page).getByRole('button', { name: '清掉', exact: true });
const unknownKeys = (page: Page) => problem(page).locator('code');
const shotAt = async (page: Page, name: string) => {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: 'disabled' });
};

test('settings with unknown keys open with those keys named; the button removes only them and the page is normal again', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, brokenSettings, 2)).ok()).toBe(true);
  const puts = settingsPuts(page);
  await pickProject(page, 'polyforge');
  await expect(problem(page).getByText('不认识的设置：memory_policy.extra、old。修好之前，这个项目的工单不会启动。')).toBeVisible();
  await expect(problem(page).getByText('文件：/fixture/config/projects/default/polyforge.json', { exact: true })).toBeVisible();
  await projectSettingsTabs(page).getByRole('tab', { name: '记忆', exact: true }).click();
  await expect(detail(page).getByRole('textbox', { name: '记下来', exact: true })).toHaveCount(0);
  await shotAt(page, 'settings-unknown-1280');
  expect(puts).toEqual([]);
  await clearKeys(page).click();
  await expect(problem(page)).toHaveCount(0);
  await expect(detail(page).getByRole('textbox', { name: '记下来', exact: true })).toHaveValue('bug');
  expect(puts).toEqual([{ settings: { memory_policy: { record: ['bug'] } }, expected_rev: '2' }]);
  await shotAt(page, 'settings-cleared-1280');
});

test('unknown keys are not cleared over another writer: the refusal reads the settings again and shows them, once', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, brokenSettings, 2)).ok()).toBe(true);
  const puts = settingsPuts(page);
  await pickProject(page, 'polyforge');
  await expect(clearKeys(page)).toBeVisible();
  const other = { workflows: { develop: { extra: 1 } }, default_workflow: 'epic' };
  expect((await seedProject(page, other, 7)).ok()).toBe(true);
  await clearKeys(page).click();
  await expect(detail(page).getByText('项目设置已被他人修改，已重新读取，请重试。')).toBeVisible();
  await expect(unknownKeys(page)).toHaveText(['workflows.develop.extra']);
  await shotAt(page, 'settings-stale-1280');
  expect(puts.map(put => put.expected_rev)).toEqual(['2']);
  await clearKeys(page).click();
  await expect(problem(page)).toHaveCount(0);
  await expect(detail(page).getByText('项目设置已被他人修改')).toHaveCount(0);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: {} }, default_workflow: 'epic' }, expected_rev: '7' });
});

test('someone else cleared the keys meanwhile: the refused write leaves the normal page and no line that asks to try again', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, brokenSettings, 2)).ok()).toBe(true);
  const puts = settingsPuts(page);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '记忆', exact: true }).click();
  await expect(clearKeys(page)).toBeVisible();
  expect((await seedProject(page, { memory_policy: { record: ['bug'] } }, 3)).ok()).toBe(true);
  await clearKeys(page).click();
  await expect(detail(page).getByRole('textbox', { name: '记下来', exact: true })).toHaveValue('bug');
  await expect(problem(page)).toHaveCount(0);
  await detail(page).getByRole('textbox', { name: '记下来', exact: true }).fill('bug\nfact');
  await detail(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => puts.map(put => put.expected_rev)).toEqual(['2', '3']);
  await expect(detail(page).getByText('项目设置已被他人修改')).toHaveCount(0);
});

test('a known key with an invalid value is named without a button; a plain member clears the unknown keys too', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, { default_workflow: 1, old: 1 }, 2)).ok()).toBe(true);
  expect((await seedProject(page, brokenSettings, 2, 4, 'workbench')).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await expect(problem(page)).toContainText('不认识的设置：old。没有写或值不合法：default_workflow，改好它才能清掉不认识的。');
  await expect(clearKeys(page)).toHaveCount(0);
  await shotAt(page, 'settings-invalid-1280');
  await pickProject(page, 'workbench');
  await expect(unknownKeys(page)).toHaveText(['memory_policy.extra', 'old']);
  await expect(problem(page)).toContainText('文件：/fixture/config/projects/default/workbench.json');
  await clearKeys(page).click();
  await expect(problem(page)).toHaveCount(0);
});

test('a settings file that is no JSON says why and where; it is read again once mended', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  const reason = '项目设置读不出来：Unexpected end of JSON input（/fixture/config/projects/default/polyforge.json）';
  await page.route('**/api/projects/default/polyforge/settings', route => route.fulfill({ status: 414, json: { error: reason, code: 'DAEMON-414' } }), { times: 1 });
  await pickProject(page, 'polyforge');
  await expect(scope(page, '仅此主机')).toContainText(reason);
  await expect(scope(page, '项目共用').getByRole('textbox', { name: '同时运行的工单', exact: true })).toBeVisible();
  await scope(page, '仅此主机').getByRole('button', { name: '重试', exact: true }).click();
  await expect(detail(page).getByRole('combobox', { name: '默认工作流', exact: true })).toBeVisible();
});

test('the unknown keys and their button fit at 390 wide', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, { ...brokenSettings, [`long_${'x'.repeat(60)}`]: 1 }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await expect(clearKeys(page)).toBeVisible();
  expect(await problem(page).evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await shotAt(page, 'settings-unknown-390');
});

test('刷新 reads the workspaces and the project\'s settings again', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: spaces });
  expect(await page.evaluate(() => fetch('/api/workspaces/binding', { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/fixture/work', profile: 'default', projects: [], expectHash: 'sha-1' }) }).then(answer => answer.status))).toBe(200);
  await place(page, 'polyforge').selectOption({ label: 'lab' });
  await expect(group(page).getByRole('alert')).toHaveText('配置已变，请刷新后重试。');
  await refresh(page);
  await expect(place(page, 'polyforge')).toHaveValue('');
  await place(page, 'polyforge').selectOption({ label: 'lab' });
  await expect(place(page, 'polyforge')).toHaveValue('/fixture/lab');
  await expect(group(page).getByRole('alert')).toHaveCount(0);

  expect((await seedProject(page, brokenSettings, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await expect(problem(page)).toBeVisible();
  expect((await seedProject(page, { memory_policy: { record: ['bug'] } }, 3)).ok()).toBe(true);
  await refresh(page);
  await expect(problem(page)).toHaveCount(0);
  await expect(detail(page).getByRole('combobox', { name: '默认工作流', exact: true })).toBeVisible();
});

test('a project made while another page shows is told of, not gone to', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: spaces });
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/settings/projects', async route => {
    if (route.request().method() === 'POST') await held;
    await route.fallback();
  });
  await group(page).getByRole('button', { name: '新建项目', exact: true }).click();
  await group(page).getByLabel('项目名', { exact: true }).fill('fresh');
  await page.keyboard.press('Enter');
  await settingsTab(page, '高级').click();
  answer();
  await expect(page.getByText('已新建项目 fresh。', { exact: true })).toBeVisible();
  await expect(settingsTab(page, '高级')).toHaveAttribute('aria-selected', 'true');
  await expect(await projectEntry(page, 'fresh')).toBeVisible();
});

for (const [away, leave] of [
  ['another tab', (page: Page) => settingsTab(page, '高级').click()],
  ['another page', (page: Page) => pickSettings(page, '界面', '终端')],
] as const) test(`a project that could not be made while ${away} shows is told of with the reason`, async ({ page }) => {
  await openProjects(page, undefined, { workspaces: spaces });
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/settings/projects', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    await held;
    await route.fulfill({ status: 409, json: { error: '这个项目名已被占用。' } });
  });
  await group(page).getByRole('button', { name: '新建项目', exact: true }).click();
  await group(page).getByLabel('项目名', { exact: true }).fill('fresh');
  await page.keyboard.press('Enter');
  await leave(page);
  answer();
  await expect(page.getByRole('alert').filter({ hasText: '新建项目 fresh 出错：这个项目名已被占用。' })).toBeVisible();
});

test('unsaved text of 记忆 and 手册 stays while put away; ×, Esc and another project ask before it is lost', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork, butler: true });
  await pickProject(page, 'polyforge');
  await settingsTab(page, '记忆').click();
  const record = detail(page).getByRole('textbox', { name: '记下来', exact: true });
  const ask = page.getByRole('dialog', { name: '修改还没保存', exact: true });
  await record.fill('x');
  await record.fill('');
  await pickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', level: 2 })).toBeVisible();
  await pickProject(page, 'polyforge');
  await record.fill('experience.a\nfact.b');
  await pickProject(page, 'polyforge');
  await expect(ask).toHaveCount(0);
  await settingsTab(page, '概况').click();
  const butler = scope(page, '项目共用'), book = butler.getByRole('textbox', { name: '项目手册', exact: true });
  await butler.getByRole('button', { name: '修改', exact: true }).click();
  await book.fill('新写的一大段');
  await butler.getByRole('button', { name: '收起', exact: true }).click();
  await expect(book).toBeHidden();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(ask).toContainText('记忆、项目手册里没保存的字会丢。');
  await page.screenshot({ path: test.info().outputPath('settings-unsaved-close.png') });
  await ask.getByRole('button', { name: '回去保存', exact: true }).click();
  await butler.getByRole('button', { name: '修改', exact: true }).click();
  await expect(book).toHaveValue('新写的一大段');
  for (let round = 0; round < 3; round++) {
    await book.press('Escape');
    await expect(ask).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ask).toHaveCount(0);
    await expect(book).toHaveValue('新写的一大段');
  }
  await settingsTab(page, '记忆').click();
  await expect(record).toHaveValue('experience.a\nfact.b');
  await pickProject(page, 'workbench');
  await expect(ask).toContainText('记忆、项目手册里没保存的字会丢。');
  await page.screenshot({ path: test.info().outputPath('settings-unsaved-project.png') });
  await ask.getByRole('button', { name: '回去保存', exact: true }).click();
  await expect(record).toHaveValue('experience.a\nfact.b');
  await detail(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(detail(page).getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  await pickProject(page, 'workbench');
  await expect(ask).toContainText(/(?<!、)项目手册里没保存的字会丢。/);
  await ask.getByRole('button', { name: '离开', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: 'workbench', level: 2 })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);
});

test('the projects in no workspace stay listed once the first is put in one', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: { ...spaces, list: spaces.list.map(space => ({ ...space, bindings: [] })) } });
  await place(page, 'workbench').selectOption({ label: 'work' });
  await expect(group(page).getByRole('button', { name: '收起', exact: true })).toBeVisible();
  await expect(place(page, 'workbench')).toHaveValue('/fixture/work');
  await expect(place(page, 'polyforge')).toBeVisible();
});

test('why a project did not move runs under its select, which keeps its place', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: { ...spaces, bindRefusals: [{ error: '配置已变', code: 'CORE-409' }] } });
  const select = place(page, 'polyforge');
  const before = (await select.boundingBox())!;
  await select.selectOption({ label: 'lab' });
  await expect(group(page).getByRole('alert')).toBeVisible();
  await expect.poll(() => group(page).evaluate((root, beforeX) => {
    const control = root.querySelector('select[aria-label="polyforge 的工作空间"]');
    const alert = root.querySelector('[role="alert"]');
    if (!control || !alert) return null;
    const after = control.getBoundingClientRect();
    const reason = alert.getBoundingClientRect();
    return { sameX: Math.abs(after.x - beforeX) < 1, under: reason.y >= after.bottom };
  }, before.x)).toEqual({ sameX: true, under: true });
});

test('maintainer deactivates a project, workspaces tab keeps binding with 已停用 badge, and restoring clears it', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: spaces });
  await pickProject(page, 'polyforge');
  await settingsTab(page, '维护').click();
  const lifecycle = detail(page).getByRole('region', { name: '项目状态', exact: true });
  await lifecycle.getByRole('button', { name: '停用', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '停用项目 polyforge？', exact: true });
  await expect(confirm).toContainText('工作空间绑定保留');
  await expect(confirm).toContainText('已有工单和记忆保持只读');
  await confirm.getByRole('button', { name: '停用', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: /polyforge.*已停用/ })).toBeVisible();
  await expect(lifecycle.getByRole('button', { name: '恢复', exact: true })).toBeVisible();

  await pickSettings(page, '工作空间', 'work');
  const bound = detail(page).getByRole('list', { name: '项目列表', exact: true }).getByRole('listitem', { name: 'polyforge', exact: true });
  await expect(bound).toBeVisible();
  await expect(bound).toContainText('已停用');

  await pickProject(page, 'polyforge');
  await lifecycle.getByRole('button', { name: '恢复', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(lifecycle.getByRole('button', { name: '停用', exact: true })).toBeVisible();

  await pickSettings(page, '工作空间', 'work');
  await expect(bound).toBeVisible();
  await expect(bound).not.toContainText('已停用');
  expect(await writes(page)).toEqual(['deactivate', 'restore']);
});

test('deactivating a project with open work items shows refusal and work item IDs in the dialog', async ({ page }) => {
  await openProject(page, 'polyforge');
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    openWorkItems: ['polyforge#12', 'polyforge#15'] } });
  await settingsTab(page, '维护').click();
  const lifecycle = detail(page).getByRole('region', { name: '项目状态', exact: true });
  await lifecycle.getByRole('button', { name: '停用', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '停用项目 polyforge？', exact: true });
  await confirm.getByRole('button', { name: '停用', exact: true }).click();
  await expect(confirm.getByRole('alert')).toContainText('还有未结束的工单（polyforge#12、polyforge#15），请先处理完再停用。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
});

test('ordinary member does not see deactivate or restore buttons and lifecycle section fits at 390 and 1440 wide', async ({ page }) => {
  await openProjects(page);
  await pickProject(page, 'workbench');
  await expect(detail(page).getByRole('region', { name: '项目状态', exact: true })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: /^(停用|恢复|删除)$/ })).toHaveCount(0);

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await pickProject(page, 'polyforge');
    await settingsTab(page, '维护').click();
    const lifecycle = detail(page).getByRole('region', { name: '项目状态', exact: true });
    await lifecycle.scrollIntoViewIfNeeded();
    await expect(lifecycle.getByRole('button', { name: '停用', exact: true })).toBeVisible();
    await expect(lifecycle.getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
    await expectFits(page, `project lifecycle at ${width}`);
  }
});

const adminHub = (extraProjects: Record<string, unknown>[] = []) => ({
  cells: [{
    profile: 'default', state: 'serving', server: 'https://hub.example.test', me: 'usr_root',
    projects: [
      { name: 'polyforge', description: '主仓库', members: [['usr_me', 'maintainer'], ['usr_li', 'writer']],
        repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' }] },
      { name: 'workbench', members: [['usr_wang', 'maintainer'], ['usr_me', 'writer']] },
      ...extraProjects,
    ],
  }],
});

test('admin soft-deletes a project after full-name confirmation, unbinds workspace, refuses duplicate create, and restores it from deleted list', async ({ page }) => {
  await openProjects(page, adminHub(), { workspaces: spaces });
  await pickProject(page, 'polyforge');
  await settingsTab(page, '维护').click();
  const lifecycle = detail(page).getByRole('region', { name: '项目状态', exact: true });
  await expect(lifecycle.getByRole('button', { name: '停用', exact: true })).toBeVisible();
  await expect(lifecycle.getByRole('button', { name: '删除', exact: true })).toBeVisible();

  await lifecycle.getByRole('button', { name: '删除', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除项目 polyforge？', exact: true });
  await expect(dialog).toContainText('数据保留，可以恢复');
  await expect(dialog).toContainText('本机工作空间绑定会一起取消，本地文件不动');
  const confirm = dialog.getByRole('button', { name: '删除', exact: true });
  const input = dialog.getByRole('textbox', { name: '确认项目名', exact: true });
  await expect(confirm).toBeDisabled();
  await input.fill('polyforg');
  await expect(confirm).toBeDisabled();
  await input.fill('polyforge');
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toHaveCount(0);

  await expect(place(page, 'polyforge')).toHaveCount(0);
  const deletedSection = group(page).getByRole('region', { name: '已删除的项目', exact: true });
  await expect(deletedSection.getByRole('listitem', { name: 'polyforge', exact: true })).toBeVisible();

  await group(page).getByRole('button', { name: '新建项目', exact: true }).click();
  const form = group(page).getByRole('group', { name: '在 AIHub default 新建项目' });
  await form.getByLabel('项目名', { exact: true }).fill('polyforge');
  await form.getByLabel('项目名', { exact: true }).press('Enter');
  await expect(form.getByRole('alert')).toHaveText('这个名字属于一个已删除的项目，可以恢复它。');
  await form.getByLabel('项目名', { exact: true }).press('Escape');

  await pickSettings(page, '工作空间', 'work');
  await expect(detail(page).getByRole('listitem', { name: 'polyforge', exact: true })).toHaveCount(0);
  const take = detail(page).getByRole('combobox', { name: '放一个项目进来', exact: true });
  await expect(take.locator('option')).toHaveText(['放一个项目进来', 'workbench（default）']);

  await showGroup(page, 'default');
  await deletedSection.getByRole('listitem', { name: 'polyforge', exact: true }).getByRole('button', { name: '恢复', exact: true }).click();
  await expect(deletedSection).toHaveCount(0);
  await expect(place(page, 'polyforge')).toBeVisible();
  expect(await writes(page)).toEqual(['delete', 'create', 'restore']);
});

test('maintainer does not see delete button or deleted projects list, while ordinary member sees neither lifecycle control', async ({ page }) => {
  await openProjects(page, {
    cells: [{
      profile: 'default', state: 'serving', server: 'https://hub.example.test', me: 'usr_me',
      projects: [
        { name: 'polyforge', members: [['usr_me', 'maintainer']] },
        { name: 'workbench', members: [['usr_wang', 'maintainer'], ['usr_me', 'writer']] },
        { name: 'old-app', status: 'deactivated', deletedAt: '2026-12-20T00:00:00Z', members: [['usr_me', 'maintainer']] },
      ],
    }],
  });
  await expect(group(page).getByRole('region', { name: '已删除的项目', exact: true })).toHaveCount(0);
  await pickProject(page, 'polyforge');
  await settingsTab(page, '维护').click();
  const lifecycle = detail(page).getByRole('region', { name: '项目状态', exact: true });
  await expect(lifecycle.getByRole('button', { name: '停用', exact: true })).toBeVisible();
  await expect(lifecycle.getByRole('button', { name: '删除', exact: true })).toHaveCount(0);

  await pickProject(page, 'workbench');
  await expect(projectSettingsTabs(page, 'workbench').getByRole('tab')).toHaveText(['概况', '记忆', '成员']);
  await expect(detail(page).getByRole('region', { name: '项目状态', exact: true })).toHaveCount(0);
});

for (const width of [390, 1440]) {
  test(`admin lifecycle bottom area, deactivate and delete confirmation dialogs with 180 blocked IDs, and deleted projects list fit at ${width} wide`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const manyOpen = Array.from({ length: 180 }, (_, i) => `polyforge#${i + 1}`);
    await openProjects(page, adminHub([
      { name: 'retired-service', status: 'deactivated', deletedAt: '2026-12-20T00:00:00Z', members: [['usr_me', 'maintainer']] },
    ]), { workspaces: spaces });

    const deletedSection = group(page).getByRole('region', { name: '已删除的项目', exact: true });
    await deletedSection.scrollIntoViewIfNeeded();
    await expect(deletedSection.getByRole('listitem', { name: 'retired-service', exact: true })).toBeVisible();
    await expectFits(page, `deleted projects list at ${width}`);
    await page.screenshot({ path: info.outputPath(`deleted-projects-${width}.png`), animations: 'disabled' });

    await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge', openWorkItems: manyOpen } });
    await pickProject(page, 'polyforge');
    await settingsTab(page, '维护').click();
    const lifecycle = detail(page).getByRole('region', { name: '项目状态', exact: true });
    await lifecycle.scrollIntoViewIfNeeded();
    await expect(lifecycle.getByRole('button', { name: '停用', exact: true })).toBeVisible();
    await expect(lifecycle.getByRole('button', { name: '删除', exact: true })).toBeVisible();
    await expectFits(page, `admin lifecycle section at ${width}`);
    await page.screenshot({ path: info.outputPath(`project-lifecycle-${width}.png`), animations: 'disabled' });

    await lifecycle.getByRole('button', { name: '停用', exact: true }).click();
    const deactivateDialog = page.getByRole('dialog', { name: '停用项目 polyforge？', exact: true });
    await deactivateDialog.getByRole('button', { name: '停用', exact: true }).click();
    const deactivateBlockers = deactivateDialog.getByRole('region', { name: '未结束的工单', exact: true });
    await expect(deactivateBlockers).toBeVisible();
    await expect(deactivateBlockers).toContainText('polyforge#1');
    await expect(deactivateBlockers).toContainText('polyforge#180');
    await expect(deactivateDialog).toContainText('polyforge#180');
    await expectFits(page, `deactivate refusal long list at ${width}`);
    await deactivateDialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(deactivateDialog).toHaveCount(0);

    await lifecycle.getByRole('button', { name: '删除', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '删除项目 polyforge？', exact: true });
    await expect(dialog).toBeVisible();
    await expectFits(page, `delete dialog at ${width}`);
    await page.screenshot({ path: info.outputPath(`project-delete-dialog-${width}.png`), animations: 'disabled' });

    await dialog.getByRole('textbox', { name: '确认项目名', exact: true }).fill('polyforge');
    await dialog.getByRole('button', { name: '删除', exact: true }).click();
    const blockers = dialog.getByRole('region', { name: '未结束的工单', exact: true });
    await expect(blockers).toBeVisible();
    await expect(blockers).toContainText('polyforge#1');
    await expect(blockers).toContainText('polyforge#180');
    expect(await blockers.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await expectFits(page, `delete refusal long list at ${width}`);
    await page.screenshot({ path: info.outputPath(`project-refusal-long-ids-${width}.png`), animations: 'disabled' });
  });
}

test('admin sees deleted-list read failure in deleted projects section while active projects remain usable', async ({ page }) => {
  await openProjects(page, {
    cells: [{
      profile: 'default', state: 'serving', server: 'https://hub.example.test', me: 'usr_root',
      deletedIssue: { reason: 'unavailable', error: '无法连接 Polyforge 服务（pf daemon），请稍后重试。', code: 'DAEMON-503', detail: 'DAEMON-503: hub unavailable' },
      projects: [
        { name: 'polyforge', description: '主仓库', members: [['usr_me', 'maintainer']] },
        { name: 'workbench', members: [['usr_wang', 'maintainer']] },
      ],
    }],
  }, { workspaces: spaces });
  await expect(place(page, 'polyforge')).toBeVisible();
  const deletedSection = group(page).getByRole('region', { name: '已删除的项目', exact: true });
  await expect(deletedSection).toBeVisible();
  await expect(deletedSection).toContainText('无法连接 Polyforge 服务（pf daemon），请稍后重试。');
});

test('machine admin can create a project in settings; non-admin machine stays disabled with its notice', async ({ page }) => {
  await openProjects(page, {
    users: [
      { id: 'usr_me', name: '张三', type: 'human', admin: false },
      { id: 'usr_bot', name: 'build-bot', type: 'machine', admin: false },
      { id: 'usr_bot_admin', name: 'admin-bot', type: 'machine', admin: true },
    ],
    cells: [
      {
        profile: 'machine-admin', state: 'serving', server: 'https://machine-admin.example.test', me: 'usr_bot_admin',
        projects: [{ name: 'polyforge', members: [['usr_me', 'maintainer']] }],
      },
      {
        profile: 'machine-member', state: 'serving', server: 'https://machine-member.example.test', me: 'usr_bot',
        projects: [{ name: 'workbench', members: [['usr_bot', 'writer']] }],
      },
    ],
  });

  const adminAdd = group(page).getByRole('button', { name: '新建项目', exact: true });
  await expect(adminAdd).toBeEnabled();
  await expect(group(page).getByText('机器账号不能新建项目。')).toHaveCount(0);
  await adminAdd.click();
  const form = group(page).getByRole('group', { name: '在 AIHub machine-admin 新建项目' });
  await form.getByLabel('项目名', { exact: true }).fill('bot-created');
  await form.getByLabel('项目名', { exact: true }).press('Enter');
  await expect(form).toHaveCount(0);
  await expect(projectRow(page, 'bot-created')).toHaveAttribute('aria-current', 'page');
  await expect(detail(page).getByRole('heading', { name: 'bot-created', exact: true })).toBeVisible();
  expect(await writes(page)).toEqual(['create']);

  await showGroup(page, 'machine-member');
  await settingsTab(page, '项目').click();
  const blockedAdd = group(page).getByRole('button', { name: '新建项目', exact: true });
  await expect(blockedAdd).toBeDisabled();
  await expect(group(page).getByText('机器账号不能新建项目。', { exact: true })).toBeVisible();
});
