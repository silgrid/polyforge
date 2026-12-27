// carries: packages/ui/src/hub/SettingsProjects.tsx, packages/ui/src/hub/ProjectSettings.tsx, packages/ui/src/hub/projects-client.ts, packages/ui/src/hub/settings-projects.css, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/kit/settings/types.ts, packages/ui/src/kit/settings/ui.tsx, packages/ui/src/kit/settings/unsaved.ts, packages/ui/src/execution/ButlerHandbook.tsx, apps/desktop/src/renderer/pages/SettingsPageView.tsx, apps/desktop/test/fixture.mjs, apps/desktop/src/renderer/workflow-install.tsx, packages/ui/src/workflow/**
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { aihubRows, goToSettings, openSettingsGroup, pickSettings, projectEntry, settingsNav, settingsPage, settingsTab } from './settings-nav.ts';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** An AIHub's 项目 tab: its projects, its state, 「＋ 新建项目」. */
const group = settingsPage;
/** The project's row in the menu. */
const projectRow = (page: Page, name: string) => settingsNav(page).locator('[data-settings-page="projects"]').filter({ hasText: new RegExp(`^${name}`) });
const detail = settingsPage;
async function showGroup(page: Page, profile: string) {
  await openSettingsGroup(page, 'AIHub');
  await aihubRows(page).filter({ hasText: new RegExp(`^${profile}`) }).click();
}
async function pickProject(page: Page, name: string, profile?: string) {
  await (await projectEntry(page, name, profile)).click();
}
/** The workspace a project is in, on an AIHub's 项目 tab or the project's 概况. */
const place = (page: Page, name: string) => detail(page).getByRole('combobox', { name: `${name} 的工作空间`, exact: true });
const memberList = (page: Page) => detail(page).getByRole('list', { name: '成员列表', exact: true });
const member = (page: Page, name: string) => memberList(page).getByRole('listitem', { name, exact: true });
const roleSelect = (page: Page, name: string) => member(page, name).getByRole('combobox', { name: `${name} 的角色`, exact: true });
const reposSection = (page: Page) => detail(page).getByRole('region', { name: '仓库', exact: true });
const repoList = (page: Page) => reposSection(page).getByRole('list', { name: '仓库列表', exact: true });
const repo = (page: Page, name: string) => repoList(page).getByRole('listitem', { name, exact: true });
/** Opens a repo's address and description under its row. */
const openRepo = async (page: Page, name: string) => {
  const row = repo(page, name).getByRole('button', { name: new RegExp(`^${name}`) });
  if (await row.getAttribute('aria-expanded') === 'false') await row.click();
};
const repoUrl = (page: Page, name: string) => repo(page, name).getByRole('textbox', { name: `${name} 的地址`, exact: true });
const repoNote = (page: Page, name: string) => repo(page, name).getByRole('textbox', { name: `${name} 的说明`, exact: true });
const refresh = (page: Page) => settings(page).getByRole('button', { name: '刷新', exact: true }).click();
/** The check one in-place field shows once its value is saved (another field's may still be fading beside it). */
const savedAt = (field: Locator) => field.locator('xpath=..').getByRole('status', { name: '已保存' });
type Trace = { method: string; pathname: string; action?: string }[];

/** The host's AIHub list (GET /api/settings) as the same profiles the projects read names: the fixture's own by default. */
const settingsCells = (cells: { profile: string; server?: string }[] = [{ profile: 'default', server: 'https://hub.example.test' }],
  harnessCatalogs?: Record<string, unknown>) => ({
  cells: cells.map(({ profile, server }) => ({ id: profile, name: profile, state: 'serving', server: server ?? `https://${profile}.example.test/`,
    limit: 0, effectiveLimit: 8, workspaces: [] })), canAddCells: true, canWriteCells: true,
  harnessCatalogs: harnessCatalogs ?? {
    pi: [{ id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture' },
      { id: 'swift', name: 'Gateway Model', provider: 'gateway-fixture', providerName: 'gateway-fixture' }],
    antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', provider: 'antigravity', providerName: 'Antigravity' }],
  } });

type ProjectsHub = { profile: string; server?: string } & Record<string, unknown>;

async function reset(page: Page, projects?: { cells?: ProjectsHub[] } & Record<string, unknown>, extra?: Record<string, unknown>) {
  const { harnessCatalogs, tiers, ...rest } = extra ?? {};
  const settings = { ...settingsCells(projects?.cells, harnessCatalogs as Record<string, unknown> | undefined),
    ...(tiers ? { tiers } : {}) };
  expect((await page.request.post('/__fixture/reset', { data: { ...rest,
    ...(projects ? { projects } : {}), settings } })).ok()).toBe(true);
}

async function openProjects(page: Page, projects?: { cells?: ProjectsHub[] } & Record<string, unknown>, extra?: Record<string, unknown>) {
  await reset(page, projects, extra);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // A narrow page keeps 设置 in the session drawer.
  const drawer = page.getByRole('button', { name: '会话导航', exact: true });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '项目');
}

/** 设置 at AIHub › 项目 with a project picked (polyforge by default), its members and repos shown. */
async function openProject(page: Page, name = 'polyforge') {
  await openProjects(page);
  await pickProject(page, name);
  await expect(detail(page).getByRole('heading', { name, exact: true })).toBeVisible();
}
/** The project's 成员 tab. */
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
  // The AIHub's 项目 tab lists them, each with its workspace; no workspace uses them, so the menu folds them.
  await expect(place(page, 'polyforge')).toHaveValue('');
  await expect(place(page, 'workbench')).toHaveValue('');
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

  // A name AIHub already has: the host's refusal shows in the group, which stays open.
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
  await detail(page).getByRole('button', { name: '添加成员', exact: true }).click();
  const form = detail(page).getByRole('group', { name: '添加成员到 polyforge' });
  const search = form.getByLabel('用户', { exact: true });
  await expect(search).toBeFocused();
  // Enter before a pick is refused in place.
  await search.press('Enter');
  await expect(form.getByRole('alert')).toHaveText('请先按显示名搜索，并选择一名用户。');

  await search.fill('李');
  const results = form.getByRole('group', { name: '搜索结果' });
  await expect(results.getByRole('radio')).toHaveCount(2);
  // Two people share 李四: each shows its id. The first is a member already.
  await expect(results.locator('label').nth(0)).toContainText('李四 usr_li（已是成员）');
  await expect(results.locator('label').nth(1)).toContainText('李四 usr_li2');
  await expect(results.getByRole('radio').nth(0)).toBeDisabled();
  // The machine user is never offered.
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

  await member(page, 'build-bot').getByRole('button', { name: '移除 build-bot', exact: true }).click();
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

  // With a second maintainer both may change; AIHub meanwhile demotes the other behind the page's back.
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
  // The page checks a name and an address as the host does, before anything is sent.
  await name.fill('a/b');
  await url.fill('https://token@git.example.test/team/pi-web.git');
  await url.press('Enter');
  await expect(form.getByRole('alert')).toHaveText([
    '仓库名只能用字母、数字、.、- 和 _，以字母或数字开头，最多 64 个字符，不能含「..」或以 .lock 结尾。',
    '地址里不要写账号、密码或令牌：认领工单的主机用自己的 git 凭据克隆。',
  ]);
  expect(await writes(page)).toEqual([]);
  // A name the project has: the host's refusal shows under the name, and the group stays open.
  await name.fill('polyforge');
  await url.fill('https://git.example.test/team/pi-web.git');
  await url.press('Enter');
  await expect(form.getByRole('alert')).toHaveText('此项目已有名为「polyforge」的仓库。');
  await expect(name).toBeFocused();
  await name.fill('pi-web');
  // A description is entered with the repo: one line of at most 500 characters, as the host takes it.
  const note = form.getByLabel('说明', { exact: true });
  await expect(note).toHaveAttribute('maxlength', '500');
  await note.fill('前端');
  await name.press('Enter');
  await expect(form).toHaveCount(0);
  await expect(repoList(page).getByRole('listitem')).toHaveCount(2);
  await openRepo(page, 'pi-web');
  await expect(repoUrl(page, 'pi-web')).toHaveValue('https://git.example.test/team/pi-web.git');
  await expect(repoNote(page, 'pi-web')).toHaveValue('前端');

  // The address is changed under its row: Enter saves it.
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
  // The removal names the address the page showed as well; its refusal stays in the confirm dialog (CU8).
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
    // A description written elsewhere: once the reason the list was read-only, now one more value to edit.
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

    // A new address keeps the description; an emptied description is cleared.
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

  // The maintainer's project gets an address with a blank at its end behind the page's back.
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

/** Nothing on the open settings page sticks out sideways or scrolls sideways. */
async function expectFits(page: Page, name: string) {
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    const label = (element: Element) => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`;
    return {
      content: content.scrollWidth - content.clientWidth,
      sticking: [...content.querySelectorAll('*')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(label),
    };
  });
  expect(fit, name).toEqual({ content: 0, sticking: [] });
}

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

// Lanes are the host's, on the 工作流 page: a project's 工作流 tab only holds per-step overrides.
test('a project has a 工作流 tab for overrides only: lanes are kept on the 工作流 page', async ({ page }) => {
  await openProject(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByRole('combobox', { name: '看哪个工作流的步骤', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: /安装|删除工作流|新建工作流/ })).toHaveCount(0);
  const trace: Trace = await (await page.request.get('/__fixture/trace')).json();
  expect(trace.filter(call => call.pathname.startsWith('/api/workflow'))).toEqual([]);
});

// S13: an AIHub that refused the host's key offers 「更换密钥 ›」, straight to that AIHub's key field on 连接.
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
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '项目');
  await expect(group(page).getByRole('button', { name: '更换密钥 ›' })).toHaveCount(0);
  await showGroup(page, 'team');
  await group(page).getByRole('button', { name: '更换密钥 ›', exact: true }).click();
  await expect(aihubRows(page).filter({ hasText: 'team' })).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeFocused();
});

const boundWork = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
  cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
  candidates: { default: [{ name: 'polyforge' }, { name: 'sandbox' }] } };
const projectSettingsTabs = (page: Page, name = 'polyforge') => detail(page).getByRole('tablist', { name: `${name} 设置`, exact: true });
const section = (page: Page, name: string) => detail(page).getByRole('region', { name: new RegExp(`^${name}(?:$|\\s)`) });
const settingsPuts = (page: Page, project = 'polyforge') => {
  const puts: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === `/api/projects/default/${project}/settings`) puts.push(request.postDataJSON());
  });
  return puts;
};
const seedProject = (page: Page, settings: Record<string, unknown>, settingsRev = 2, maxRunning = 4, project = 'polyforge') =>
  page.request.post('/__fixture/projects', { data: { profile: 'default', project, settings, settings_rev: settingsRev, max_running: maxRunning } });
/** The default workflow select stays inside the settings content and keeps a usable width at this viewport. */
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
  // 概况: max_running is a PATCH through the project write route.
  const patches: unknown[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/settings/projects') patches.push(request.postDataJSON());
  });
  const concurrency = detail(page).getByRole('textbox', { name: '同时跑的工单', exact: true });
  await expect(concurrency).toHaveValue('4');
  await concurrency.fill('6');
  await concurrency.press('Enter');
  await expect.poll(() => patches).toEqual([{ action: 'max-running', profile: 'default', project: 'polyforge', maxRunning: 6 }]);
  await expect(concurrency).toHaveValue('6');
});

test('the ticket butler chain saves under its own key and follows the host default chain when unset', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork,
    tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] });
  expect((await seedProject(page, { butler: { auto_run: true } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '概况', exact: true }).click();
  const ticket = section(page, '票管家');
  // The page holds one model chain, the ticket butler's.
  await expect(detail(page).getByRole('button', { name: '单独设置', exact: true })).toHaveCount(1);
  await expect(ticket.locator('[data-follow]')).toHaveText('跟随主机 · Gateway Model · gateway-fixture');
  // 单独设置 writes a copy of the layer above; removing the last model goes back to following and deletes the key.
  await ticket.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { butler: { auto_run: true,
    ticket: { models: ['pi:gateway-fixture/swift'] } } }, expected_rev: '2' });
  await expect(ticket.locator('.pf-settings-candidates').getByRole('listitem')).toHaveText([/^PiGateway Modelgateway-fixture首选删除$/]);
  await expect(ticket.getByRole('button', { name: '改回跟随主机', exact: true })).toBeVisible();
  await ticket.getByRole('button', { name: /^删除 / }).click();
  const confirm = page.getByRole('dialog', { name: '从票管家模型链删除模型？' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { butler: { auto_run: true } }, expected_rev: '3' });
  await expect(ticket.locator('[data-follow]')).toHaveText('跟随主机 · Gateway Model · gateway-fixture');
});

test('手册 opens under its row, whole in view and nothing above it moved away; each copy goes back to the shipped one', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openProjects(page, undefined, { workspaces: boundWork, butler: true });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '概况', exact: true }).click();
  const butler = section(page, '票管家');
  await butler.getByRole('button', { name: '修改', exact: true }).click();
  const book = butler.getByRole('group', { name: '手册内容', exact: true });
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(book.getByRole('radio')).toHaveCount(3);
  const projectText = book.getByRole('textbox', { name: '项目手册' });
  await expect(projectText).toHaveValue(/清理台账前先确认/);
  await expect(book.getByRole('button', { name: '保存', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(butler.getByRole('button', { name: '收起', exact: true })).toBeInViewport();
  if (process.env.RUN_PANE_SHOTS) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/settings-handbook.png` });
  await projectText.fill('# polyforge 票管家项目手册\n清理前先列编号。');
  await book.getByRole('button', { name: '保存', exact: true }).click();
  await expect(book.getByRole('status')).toHaveText('已保存，票管家下次启动时生效');
  for (const [label, factoryText] of [
    ['通用手册', '# 通用手册\n需要人裁决的事一律问人。'],
    ['票管家手册', '# 票管家手册\n按本票车道推进。'],
  ] as const) {
    await book.getByRole('radio', { name: label }).check();
    await expect(book.getByRole('button', { name: '恢复出厂' })).toHaveCount(0);
    await book.getByRole('textbox', { name: label }).fill(`# ${label}\n改过的副本。`);
    await book.getByRole('button', { name: '保存', exact: true }).click();
    await book.getByRole('button', { name: '恢复出厂' }).click();
    await expect(book.getByRole('textbox', { name: label })).toHaveValue(factoryText);
  }
  const saved = await (await page.request.get('/__fixture/butler')).json() as Record<string, unknown>[];
  expect(saved.flatMap(write => write.handbook ? [write.handbook] : [])).toEqual([
    { cell: 'default', project: 'polyforge', part: 'ticketMemory', text: '# polyforge 票管家项目手册\n清理前先列编号。' },
    { cell: 'default', project: 'polyforge', part: 'common', text: '# 通用手册\n改过的副本。' },
    { cell: 'default', project: 'polyforge', part: 'ticket', text: '# 票管家手册\n改过的副本。' },
  ]);
  await butler.getByRole('button', { name: '收起', exact: true }).click();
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
  // The second change waits for the first: neither drops the other's.
  await place(page, 'workbench').selectOption({ label: 'lab' });
  await place(page, 'polyforge').selectOption({ label: 'lab' });
  await expect.poll(() => sent).toEqual([
    { path: '/fixture/lab', profile: 'default', projects: ['workbench'], expectHash: 'sha-1' },
    { path: '/fixture/lab', profile: 'default', projects: ['workbench', 'polyforge'], expectHash: 'sha-1+', release: ['/fixture/work'] },
  ]);
  await expect(place(page, 'polyforge')).toHaveValue('/fixture/lab');
  await expect(group(page).getByRole('button', { name: /^其余/ })).toHaveCount(0);
  // The project's own page changes the same.
  await pickProject(page, 'polyforge');
  await place(page, 'polyforge').selectOption({ label: '不用' });
  await expect.poll(() => sent.at(-1)).toEqual({ path: '/fixture/lab', profile: 'default', projects: ['workbench'], expectHash: 'sha-1++' });
  await expect(place(page, 'polyforge')).toHaveValue('');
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

test('定时建票: a rule is added in place, opened by its name to change, and removed after a confirmation', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, { butler: { auto_run: true } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  const files = () => puts.map(put => (put.settings as { butler?: unknown }).butler);
  await settingsTab(page, '工作流').click();
  const rules = section(page, '定时建票');
  await rules.getByRole('button', { name: '添加规则', exact: true }).click();
  const form = rules.getByRole('group', { name: '添加规则', exact: true });
  await expect(form.getByLabel('建什么票', { exact: true })).toBeFocused();
  await form.getByLabel('建什么票', { exact: true }).fill('集成本周的票');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText(['请填写工作流名称。', '请至少填写一个类型。']);
  expect(puts).toEqual([]);
  await form.getByLabel('工作流', { exact: true }).fill('integrate');
  await form.getByLabel('几分钟查一次', { exact: true }).fill('30');
  await form.getByLabel('数哪些类型的票', { exact: true }).fill('bug、review');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(rules).toContainText('integrate · 每 30 分钟 · 满 1 张 bug、review');
  const rule = { lane: 'integrate', goal: '集成本周的票', count: ['bug', 'review'], min: 1, every_minutes: 30 };
  expect(files()).toEqual([{ auto_run: true, file: [rule] }]);
  await rules.getByRole('button', { name: /^集成本周的票/ }).click();
  const edit = rules.getByRole('group', { name: '规则 1', exact: true });
  await edit.getByLabel('满几张才建', { exact: true }).fill('3');
  await edit.getByRole('button', { name: '保存', exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(rules).toContainText('满 3 张');
  await rules.getByRole('button', { name: '删除规则 1', exact: true }).click();
  await page.getByRole('dialog', { name: '删除规则 1？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(rules).not.toContainText('集成本周的票');
  expect(files().slice(1)).toEqual([{ auto_run: true, file: [{ ...rule, min: 3 }] }, { auto_run: true }]);
});

test('project workflows, butler rules and memory edit structured settings; 409 rereads without merging', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, { workflows: { demo: { step: {
    work: { models: ['pi:fixture/swift'], params: { mode: 'fast' }, skip: true } } } },
    butler: { auto_run: true, file: [{ lane: 'develop', goal: '修 bug', count: ['bug'], min: 1, every_minutes: 60 }] },
    memory_policy: { record: ['doc.decision'], skip: ['noise'] } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const build = detail(page).getByRole('region', { name: '步骤 work', exact: true });
  await expect(detail(page).getByRole('combobox', { name: '看哪个工作流的步骤', exact: true })).toHaveValue('demo');
  await expect(detail(page).getByRole('group', { name: '步骤', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: /^步骤 / })).toHaveCount(1);
  await expect(build.getByRole('switch', { name: '跳过', exact: true })).toBeChecked();
  await expect(build.getByRole('switch', { name: '人工合并', exact: true })).toHaveCount(0);
  await expect(build.getByLabel('mode', { exact: true })).toHaveValue('fast');
  // 管家: a structured rule form (no raw JSON field) writes the settings with expected_rev.
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByRole('switch', { name: /就绪就开跑/ })).toBeChecked();
  await section(page, '定时建票').getByRole('button', { name: /^修 bug/ }).click();
  const rule = section(page, '定时建票').getByRole('group', { name: '规则 1', exact: true });
  await expect(rule.getByLabel('工作流', { exact: true })).toHaveValue('develop');
  await expect(rule.getByLabel('建什么票', { exact: true })).toHaveValue('修 bug');
  await expect(rule.getByRole('textbox', { name: /JSON/ })).toHaveCount(0);
  await rule.getByLabel('建什么票', { exact: true }).fill('修发布问题');
  await rule.getByLabel('建什么票', { exact: true }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect((puts[0]!.settings as Record<string, any>).butler).toEqual({ auto_run: true,
    file: [{ lane: 'develop', goal: '修发布问题', count: ['bug'], min: 1, every_minutes: 60 }] });
  expect(puts[0]!.expected_rev).toBe('2');
  // 记忆: record and skip lists stay structured, and save together.
  await projectSettingsTabs(page).getByRole('tab', { name: '记忆', exact: true }).click();
  const memory = detail(page);
  const save = memory.getByRole('button', { name: '保存', exact: true });
  await expect(memory.getByRole('textbox', { name: '记下来', exact: true })).toHaveValue('doc.decision');
  await expect(memory.getByRole('textbox', { name: '不记', exact: true })).toHaveValue('noise');
  await expect(save).toBeDisabled();
  await memory.getByRole('textbox', { name: '记下来', exact: true }).fill('doc.decision\nbug');
  await save.click();
  await expect.poll(() => puts.length).toBe(2);
  expect((puts[1]!.settings as Record<string, any>).memory_policy).toEqual({ record: ['doc.decision', 'bug'], skip: ['noise'] });
  expect(puts[1]!.expected_rev).toBe('3');
  // Another writer moved the revision: the next save is refused with 409, rereads and raises the conflict prompt.
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge', settings: {}, settings_rev: 5 } });
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const step = detail(page).getByRole('region', { name: '步骤 work', exact: true });
  await step.getByRole('button', { name: '添加模型', exact: true }).click();
  const addStep = step.getByRole('group', { name: '添加模型', exact: true });
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).check();
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(3);
  expect(puts[2]!.expected_rev).toBe('4');
  await expect(detail(page).getByRole('alert').filter({ hasText: '项目设置已被他人修改，已重新读取，请重试。' })).toBeVisible();
  // The reread shows the server's settings: nothing of the refused write was merged.
  const reread = detail(page).getByRole('region', { name: '步骤 work', exact: true });
  await expect(reread.locator('.pf-settings-candidates').getByRole('listitem')).toHaveCount(0);
  await expect(reread.locator('[data-follow]')).toHaveText('跟随主机');
  // The conflict left editing enabled: another add succeeds against the reread revision.
  await reread.getByRole('button', { name: '单独设置', exact: true }).click();
  await reread.getByRole('button', { name: '添加模型', exact: true }).click();
  const afterConflict = reread.getByRole('group', { name: '添加模型', exact: true });
  await afterConflict.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await afterConflict.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(4);
  expect(puts[3]!.expected_rev).toBe('5');
  expect(puts[3]!.settings).toEqual({ workflows: { demo: { step: { work: { models: ['pi:fixture/swift'] } } } } });
});

const workflowLane = (name: string, source: 'factory' | 'workspace', steps: { id: string; run: string; brief?: string }[],
  params?: Record<string, string>) => ({
  name, source, version: source === 'factory' ? 1 : 0, builtin: source === 'factory', readonly: source === 'factory',
  versionLabel: '1', hash: `sha256:${'a'.repeat(64)}`,
  header: { format: 1, lane: name, summary: `${name} 流程`, steps, ...(params ? { params } : {}) },
});

const effortCatalogs = {
  pi: [
    { id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] },
    { id: 'swift', name: 'Gateway Model', provider: 'gateway-fixture', providerName: 'gateway-fixture', efforts: ['off', 'low', 'high'] },
    { id: 'plain', name: 'Plain Model', provider: 'fixture', providerName: 'fixture', efforts: ['off'] },
    { id: 'unreported', name: 'Unreported Model', provider: 'fixture', providerName: 'fixture' },
  ],
  antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', provider: 'antigravity', providerName: 'Antigravity' }],
};

async function openWorkflowStep(page: Page, catalogs: Record<string, unknown>, models: string[]) {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes, harnessCatalogs: catalogs });
  expect((await seedProject(page, { workflows: { develop: { step: { build: { models } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  return detail(page).getByRole('region', { name: '步骤 build', exact: true });
}

async function openButlerModels(page: Page, catalogs?: Record<string, unknown>, models?: string[]) {
  await openProjects(page, undefined, catalogs ? { harnessCatalogs: catalogs } : undefined);
  if (models) expect((await seedProject(page, { butler: { ticket: { models } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '概况', exact: true }).click();
  return section(page, '票管家');
}

test('step effort is saved, shown again and cleared', async ({ page }, info) => {
  const puts = settingsPuts(page);
  const build = await openWorkflowStep(page, effortCatalogs, ['pi:fixture/swift']);
  const row = build.locator('.pf-settings-candidates > li').first();
  const effort = row.getByRole('button', { name: '选择 Effort', exact: true });
  await expect(effort).toBeVisible();
  await expect(effort).toHaveText('Effort 默认');
  await effort.click();
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText([/^默认/, '关闭', '低', '高']);
  await page.screenshot({ path: info.outputPath('K2-step-effort-menu.png') });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(settings(page)).toBeVisible();
  await effort.click();
  await page.getByRole('option', { name: '高', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift:high'] } } } } }, expected_rev: '2' });
  await expect(effort).toHaveText('Effort 高');
  await projectSettingsTabs(page).getByRole('tab', { name: '概况', exact: true }).click();
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const reopened = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  const reopenedEffort = reopened.locator('.pf-settings-candidates > li').first().getByRole('button', { name: '选择 Effort', exact: true });
  await expect(reopenedEffort).toHaveText('Effort 高');
  await reopened.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = reopened.getByRole('group', { name: '添加模型', exact: true });
  await expect(add.getByRole('checkbox', { name: /^Fast Model/ })).toHaveCount(0);
  await add.getByRole('button', { name: '撤销修改' }).click();
  await reopenedEffort.click();
  await page.getByRole('option', { name: '默认', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift'] } } } } }, expected_rev: '3' });
  await expect(reopenedEffort).toHaveText('Effort 默认');
});

test('effort select follows the catalog and keeps an unread level', async ({ page }) => {
  const puts = settingsPuts(page);
  const chain = ['pi:fixture/swift', 'pi:fixture/plain', 'antigravity:gemini-4-neon-low', 'pi:fixture/unreported:high', 'claude:opus:max'];
  const build = await openWorkflowStep(page, effortCatalogs, chain);
  const rows = build.locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(5);
  const rowOf = (text: RegExp) => rows.filter({ hasText: text });
  const swift = rowOf(/Fast Model/);
  const plain = rowOf(/Plain Model/);
  const antigravity = rowOf(/Gemini 4 Neon Low/);
  const unreported = rowOf(/Unreported Model/);
  const claude = rowOf(/opus/);
  await expect(swift.getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 默认');
  await expect(unreported.getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 高');
  await expect(plain.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(antigravity.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(claude.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(rows.locator('[data-picker="effort"]')).toHaveCount(2);
  await expect(claude).toContainText('未在已配置的模型中');
  await expect(claude).toContainText('思考 最高');
  await unreported.getByRole('button', { name: '选择 Effort', exact: true }).click();
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText([/^默认/, /^高/]);
  await page.keyboard.press('Escape');
  await build.getByRole('button', { name: '调整候选顺序：Fast Model · fixture' }).press('End');
  await expect.poll(() => puts.length).toBe(1);
  const saved = (puts[0]!.settings as { workflows: { develop: { step: { build: { models: string[] } } } } }).workflows.develop.step.build.models;
  expect(saved).toEqual(['pi:fixture/plain', 'antigravity:gemini-4-neon-low', 'pi:fixture/unreported:high', 'claude:opus:max', 'pi:fixture/swift']);
  expect(puts[0]!.expected_rev).toBe('2');
});

test('a plain member changes the effort of this host\'s ticket butler', async ({ page }) => {
  await openProjects(page, undefined, { harnessCatalogs: effortCatalogs });
  expect((await seedProject(page, { butler: { ticket: { models: ['pi:fixture/swift:high'] } } }, 2, 4, 'workbench')).ok()).toBe(true);
  const puts = settingsPuts(page, 'workbench');
  await pickProject(page, 'workbench');
  const row = section(page, '票管家').locator('.pf-settings-candidates > li').first();
  await row.getByRole('button', { name: '选择 Effort', exact: true }).click();
  await page.getByRole('option', { name: '低', exact: true }).click();
  await expect.poll(() => puts).toEqual([{ settings: { butler: { ticket: { models: ['pi:fixture/swift:low'] } } }, expected_rev: '2' }]);
});

test('effort by keyboard', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openWorkflowStep(page, effortCatalogs, ['pi:fixture/swift']);
  const effort = build.locator('.pf-settings-candidates > li').first().getByRole('button', { name: '选择 Effort', exact: true });
  await effort.focus();
  await effort.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  for (let press = 0; press < 4; press++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift:high'] } } } } }, expected_rev: '2' });
  await expect(effort).toBeFocused();
  await expect(effort).toHaveText('Effort 高');
  await effort.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift'] } } } } }, expected_rev: '3' });
  await expect(effort).toBeFocused();
  await expect(effort).toHaveText('Effort 默认');
});

test('effort fits in a 390 project workflow step with a long model name', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const longId = 'very-long-model-name-for-narrow-settings-rows';
  const catalogs = { pi: [{ id: longId, name: 'Very Long Model Name For Narrow Settings Rows', provider: 'fixture', providerName: 'fixture',
    efforts: ['off', 'low', 'high', 'max'] }], antigravity: [] };
  const build = await openWorkflowStep(page, catalogs, [`pi:fixture/${longId}:high`]);
  const rows = build.locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().getByRole('button', { name: '选择 Effort', exact: true })).toBeVisible();
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    return { page: dialog.scrollWidth - dialog.clientWidth, content: content.scrollWidth - content.clientWidth,
      rows: [...content.querySelectorAll('.pf-settings-candidates > li')].map(row => row.scrollWidth - row.clientWidth) };
  });
  expect(fit).toEqual({ page: 0, content: 0, rows: [0] });
});

test('a chain row switches harness without saving half a candidate and restores the saved row', async ({ page }) => {
  const switchCatalogs = { pi: [{ id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] }],
    claude: [{ id: 'opus', name: 'Opus', efforts: ['low', 'medium'] }], antigravity: [] };
  const puts = settingsPuts(page);
  const models = await openButlerModels(page, switchCatalogs, ['pi:fixture/swift:high']);
  const row = models.locator('.pf-settings-candidates > li').first();
  await row.getByRole('button', { name: '选择 Effort', exact: true }).click();
  await page.getByRole('option', { name: /^高/ }).click();
  await page.waitForTimeout(100);
  expect(puts).toEqual([]);
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const harnessOptions = page.getByRole('listbox').getByRole('option');
  await expect(harnessOptions).toHaveText([/^Pi/, /^Claude Code/, /^Antigravity/]);
  const antigravity = harnessOptions.filter({ hasText: 'Antigravity' });
  await expect(antigravity).toBeDisabled();
  await expect(antigravity).toContainText('没有可选模型');
  await page.keyboard.press('Escape');
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: /^Claude Code/ }).click();
  await expect(row.getByRole('button', { name: '选择模型', exact: true })).toHaveText('模型 —');
  await expect(row).toContainText('选好模型后保存');
  await expect(row.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  expect(puts).toEqual([]);
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(row.getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 高');
  expect(puts).toEqual([]);
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: /^Claude Code/ }).click();
  await row.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.getByRole('option', { name: /^Opus/ }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { butler: { ticket: { models: ['claude:opus'] } } }, expected_rev: '2' });
  const changed = models.locator('.pf-settings-candidates > li').first();
  await expect(changed.getByRole('button', { name: '选择模型', exact: true })).toHaveText('Opus');
  const changedEffort = changed.getByRole('button', { name: '选择 Effort', exact: true });
  await expect(changedEffort).toHaveText('Effort 默认');
  await changedEffort.click();
  await page.getByRole('option', { name: /^默认/ }).click();
  await page.route('**/api/projects/default/polyforge/settings', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 403, json: { error: '只有项目维护者或管理员能修改项目设置。' } }) : route.continue(), { times: 1 });
  await changedEffort.click();
  await page.getByRole('option', { name: /^低/ }).click();
  await expect(changed.getByRole('alert')).toHaveText('只有项目维护者或管理员能修改项目设置。');
  await expect(changedEffort).toHaveText('Effort 默认');
  await expect(changedEffort).toBeFocused();
  expect(puts.length).toBe(2);
});
test('a saved harness stays selectable when its catalog is unread and returns to its saved row', async ({ page }) => {
  const catalogs = { pi: [{ id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] }], claude: [] };
  const puts = settingsPuts(page);
  const models = await openButlerModels(page, catalogs, ['claude:opus:max']);
  const row = models.locator('.pf-settings-candidates > li').first();
  await expect(row).toContainText('思考 最高');
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const harnessOptions = page.getByRole('listbox').getByRole('option');
  await expect(harnessOptions.filter({ hasText: 'Claude Code' })).toBeEnabled();
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(row.getByRole('button', { name: '选择模型', exact: true })).toHaveText('模型 —');
  await expect(row).toContainText('选好模型后保存');
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const claudeOption = page.getByRole('listbox').getByRole('option').filter({ hasText: 'Claude Code' });
  await expect(claudeOption).toBeEnabled();
  await claudeOption.click();
  await expect(row.getByRole('button', { name: '选择 Harness', exact: true })).toHaveText('Claude Code');
  await expect(row).toContainText('思考 最高');
  expect(puts).toEqual([]);
});
test('clearing an effort falls back to the model picker and keeps later reorder focus', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openWorkflowStep(page, effortCatalogs, ['pi:fixture/unreported:high', 'pi:fixture/swift']);
  const rows = build.locator('.pf-settings-candidates > li');
  const unreported = rows.filter({ hasText: 'Unreported Model' });
  await unreported.getByRole('button', { name: '选择 Effort', exact: true }).click();
  await page.getByRole('listbox').getByRole('option', { name: /^默认/ }).click();
  await expect.poll(() => puts.length).toBe(1);
  await expect(unreported.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(unreported.getByRole('button', { name: '选择模型', exact: true })).toBeFocused();
  const handle = build.getByRole('button', { name: '调整候选顺序：Fast Model · fixture' });
  await handle.focus();
  await handle.press('Home');
  await expect.poll(() => puts.length).toBe(2);
  await expect(handle).toBeFocused();
});
test('old rows with the same model and different efforts stay separate until removed', async ({ page }) => {
  const puts = settingsPuts(page);
  const models = await openButlerModels(page, effortCatalogs, ['pi:fixture/swift:high', 'pi:fixture/swift:low']);
  const rows = models.locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 高');
  await expect(rows.nth(1).getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 低');
  await rows.nth(1).getByRole('button', { name: '调整候选顺序：Fast Model · fixture · 思考 低' }).press('Home');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { butler: { ticket: { models: ['pi:fixture/swift:low', 'pi:fixture/swift:high'] } } }, expected_rev: '2' });
  await rows.nth(1).getByRole('button', { name: '删除 Fast Model · fixture · 思考 高' }).click();
  await page.getByRole('dialog', { name: '从票管家模型链删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { butler: { ticket: { models: ['pi:fixture/swift:low'] } } }, expected_rev: '3' });
});
test('an unreadable catalog keeps a stored effort as text without a dropdown', async ({ page }) => {
  await page.route('**/api/settings', async route => {
    const response = await route.fetch();
    const { harnessCatalogs: _unread, ...rest } = await response.json();
    await route.fulfill({ response, json: rest });
  });
  const row = (await openButlerModels(page, undefined, ['pi:fixture/swift:high'])).locator('.pf-settings-candidates > li').first();
  await expect(row).toContainText('思考 高');
  await expect(row).toContainText('未在已配置的模型中');
  await expect(row.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
});

test('workflow tab orders the default workflow select above a step card and saves step models in place', async ({ page }, info) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  const tabs = projectSettingsTabs(page);
  await expect(tabs.getByRole('tab')).toHaveText(['概况', '工作流', '记忆', '成员']);
  await tabs.getByRole('tab', { name: '工作流', exact: true }).click();
  const defaultSelect = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(build).toBeVisible();
  const boxes = await Promise.all([defaultSelect, build].map(locator =>
    locator.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    })));
  expect(boxes[1]!.top).toBeGreaterThan(boxes[0]!.bottom);
  await settings(page).screenshot({ path: info.outputPath('workflow-tab-order.png') });

  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await build.getByRole('button', { name: '添加模型', exact: true }).click();
  const addStep = build.getByRole('group', { name: '添加模型', exact: true });
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).check();
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: {
    build: { models: ['pi:gateway-fixture/swift'] } } } } }, expected_rev: '2' });
});

test('the workflow tab lists the host\'s workflows for a project no workspace binds, without naming one in the request', async ({ page }) => {
  const reads: string[] = [];
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname === '/api/lanes') reads.push(url.search); });
  await openProjects(page, undefined, { workspaces: { list: [], cells: [], candidates: {} }, lanes: stepLanes });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
  await expect(detail(page).getByText('项目还没有绑定这台主机的工作空间。')).toHaveCount(0);
  expect(new Set(reads)).toEqual(new Set(['']));
});

test('workflow tab says when the workflow list cannot be read', async ({ page }) => {
  await page.route(url => url.pathname === '/api/lanes', route =>
    route.fulfill({ status: 503, json: { error: '主机暂时无法读取工作流。' } }));
  await openProjects(page, undefined, { workspaces: boundWork, lanes: [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])] });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByText('主机暂时无法读取工作流。')).toBeVisible();
});

const stepLanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
async function openEmptyStep(page: Page, extra: Record<string, unknown>, settings: Record<string, unknown>) {
  await openProjects(page, undefined, { workspaces: boundWork, lanes: stepLanes, harnessCatalogs: effortCatalogs, ...extra });
  expect((await seedProject(page, settings, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  return detail(page).getByRole('region', { name: '步骤 build', exact: true });
}

test('a step without models follows the host default chain', async ({ page }) => {
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] }, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Gateway Model · gateway-fixture');
});

test('a step without models says only where it comes from when the host default chain is unread', async ({ page }) => {
  const unread = await openEmptyStep(page, {}, {});
  await expect(unread.locator('[data-follow]')).toHaveText('跟随主机');
});

test('a step without models falls back to the Pi default model when the host default chain is empty', async ({ page }) => {
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: [] }] }, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Pi 默认模型');
});

test('a step chain follows the host default, copies it on 单独设置, and deletes the key on 改回跟随主机', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] }, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Gateway Model · gateway-fixture');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:gateway-fixture/swift'] } } } } }, expected_rev: '2' });
  await expect(build.locator('.pf-settings-candidates > li').first()).toContainText('Gateway Model');
  await build.getByRole('button', { name: '改回跟随主机', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Gateway Model · gateway-fixture');
});

test('a stored empty chain says what no model means instead of looking like follow', async ({ page }) => {
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] },
    { workflows: { develop: { step: { build: { models: [] } } } } });
  await expect(build.getByText('没有模型：直接用 Pi 默认模型，不跟随主机。')).toBeVisible();
  await expect(build.locator('[data-follow]')).toHaveCount(0);
  await expect(build.getByRole('button', { name: '改回跟随主机', exact: true })).toBeVisible();
});

test('expanding an empty host default chain on a step adds a model and removing the last one returns to follow with the key deleted', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: [] }] }, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Pi 默认模型');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect(build.getByText('还没选模型，现在仍跟随主机。')).toBeVisible();
  await expect(build.getByText(/^没有模型/)).toHaveCount(0);
  await build.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = build.getByRole('group', { name: '添加模型', exact: true });
  await add.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await add.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:fixture/swift'] } } } } }, expected_rev: '2' });
  await build.getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('dialog', { name: '从步骤 build 删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Pi 默认模型');
});

test('expanding an unread host default chain on a step adds a model and removing the last one returns to follow with the key deleted', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, {}, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect(build.getByText('还没选模型，现在仍跟随主机。')).toBeVisible();
  await expect(build.getByText(/^没有模型/)).toHaveCount(0);
  await build.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = build.getByRole('group', { name: '添加模型', exact: true });
  await add.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await add.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:fixture/swift'] } } } } }, expected_rev: '2' });
  await build.getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('dialog', { name: '从步骤 build 删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机');
});

test('an undeclared stored empty-string param shows 空值 and is deleted in one click', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, {}, { workflows: { develop: { step: { build: { params: { legacy: '' } } } } } });
  const legacy = build.getByLabel('legacy', { exact: true });
  await expect(legacy).toHaveValue('');
  await expect(legacy).toHaveAttribute('placeholder', '空值');
  await build.locator('.pf-set-row').filter({ hasText: 'legacy' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: {}, expected_rev: '2' });
});

test('人工合并 shows only on a merge step or when stored, and turning it off removes the key', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [
    { id: 'build', run: 'session' }, { id: 'merge', run: 'tool:merge' }, { id: 'review', run: 'session' },
  ])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: { develop: { step: { review: { by: 'human' } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const step = (id: string) => detail(page).getByRole('region', { name: `步骤 ${id}`, exact: true });
  await expect(step('build').getByRole('switch', { name: '人工合并', exact: true })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '步骤 merge', exact: true }).click();
  await expect(step('merge').getByRole('switch', { name: '人工合并', exact: true })).toBeVisible();
  await detail(page).getByRole('button', { name: '步骤 review', exact: true }).click();
  const reviewMerge = step('review').getByRole('switch', { name: '人工合并', exact: true });
  await expect(reviewMerge).toBeChecked();
  await reviewMerge.click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]!.settings).toEqual({});
  await expect(step('review').getByRole('switch', { name: '人工合并', exact: true })).toHaveCount(0);
});

test('on a merge step 跳过 and 人工合并 clear each other when turned on', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'merge', run: 'tool:merge' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: { develop: { step: { merge: { by: 'human' } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const merge = detail(page).getByRole('region', { name: '步骤 merge', exact: true });
  await merge.getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { merge: { skip: true } } } } }, expected_rev: '2' });
  await expect(merge.getByRole('switch', { name: '人工合并', exact: true })).not.toBeChecked();
  await merge.getByRole('switch', { name: '人工合并', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { merge: { by: 'human' } } } } }, expected_rev: '3' });
  await expect(merge.getByRole('switch', { name: '跳过', exact: true })).not.toBeChecked();
});

test('the model row shows only for session steps or steps with stored models, while params show for every step', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [
    { id: 'build', run: 'session' }, { id: 'publish', run: 'tool:publish' },
    { id: 'sync', run: 'tool:sync' }, { id: 'synced', run: 'tool:sync', brief: 'BRIEF.md' },
  ], { audit: 'on' })];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: { develop: { step: { publish: { models: ['pi:fixture/swift'] } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const step = (id: string) => detail(page).getByRole('region', { name: `步骤 ${id}`, exact: true });
  await expect(step('build').locator('[data-follow]')).toHaveText('跟随主机');
  await expect(step('build').getByLabel('audit', { exact: true })).toHaveAttribute('placeholder', 'on');
  await expect(step('build').locator('.pf-set-row').filter({ hasText: 'audit' }).locator('.pf-set-row-label')).toHaveText('audit');
  await detail(page).getByRole('button', { name: '步骤 publish', exact: true }).click();
  await expect(step('publish').getByRole('button', { name: '改回跟随主机', exact: true })).toBeVisible();
  await expect(step('publish').getByLabel('audit', { exact: true })).toHaveCount(1);
  await detail(page).getByRole('button', { name: '步骤 sync', exact: true }).click();
  await expect(step('sync').locator('[data-follow]')).toHaveCount(0);
  await expect(step('sync').getByRole('button', { name: '单独设置', exact: true })).toHaveCount(0);
  await expect(step('sync').getByLabel('audit', { exact: true })).toHaveCount(1);
  await detail(page).getByRole('button', { name: '步骤 synced', exact: true }).click();
  await expect(step('synced').locator('[data-follow]')).toHaveText('跟随主机');
});

test('step params follow lane declarations: stored undeclared values stay, clearing deletes the key, stored empty strings stay', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on', mode: 'fast' })];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: { develop: { step: { build: { params: { audit: '', legacy: 'x' } } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  const audit = build.getByLabel('audit', { exact: true });
  const mode = build.getByLabel('mode', { exact: true });
  const legacy = build.getByLabel('legacy', { exact: true });
  await expect(audit).toHaveValue('');
  await expect(audit).toHaveAttribute('placeholder', '空值');
  await expect(mode).toHaveValue('');
  await expect(mode).toHaveAttribute('placeholder', 'fast');
  await expect(legacy).toHaveValue('x');
  await mode.fill('slow');
  await mode.press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: '', legacy: 'x', mode: 'slow' } } } } } }, expected_rev: '2' });
  await legacy.fill('');
  await legacy.press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: '', mode: 'slow' } } } } } }, expected_rev: '3' });
  await audit.fill('off');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(3);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[2]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: 'off', mode: 'slow' } } } } } }, expected_rev: '4' });
  await audit.fill('');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(4);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[3]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { mode: 'slow' } } } } } }, expected_rev: '5' });
});

test('the auto-run switch saves from its label', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork,
    tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await detail(page).getByText('就绪就开跑', { exact: true }).click();
  await expect(detail(page).getByRole('switch', { name: '就绪就开跑', exact: true })).toBeChecked();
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

test('two workflows keep same-named steps apart, the graph switches one card, and saving keeps other engines and keys', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }]),
    workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }]),
    { name: 'broken', source: 'workspace', version: 0, builtin: false, readonly: false, versionLabel: '1', error: 'LANE.md 格式错误' }];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: {
    develop: { step: { build: { models: ['pi:gateway-fixture/swift'], skip: true }, review: { by: 'human' } } },
    demo: { step: { build: { params: { mode: 'local' } } } },
  } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const defaultSelect = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(defaultSelect.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 内置', 'demo · 本地']);
  const select = detail(page).getByRole('combobox', { name: '看哪个工作流的步骤', exact: true });
  await expect(select.locator('option')).toHaveText(['develop · 内置', 'demo · 本地', 'broken · 本地']);
  await expect(select).toHaveValue('develop');
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: '步骤 review', exact: true })).toHaveCount(0);
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(build.getByRole('switch', { name: '跳过', exact: true })).toBeChecked();
  await expect(build.getByLabel('mode', { exact: true })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '步骤 review', exact: true }).click();
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toHaveCount(0);
  const review = detail(page).getByRole('region', { name: '步骤 review', exact: true });
  await expect(review.getByRole('switch', { name: '人工合并', exact: true })).toBeChecked();
  await select.selectOption('demo');
  const demoBuild = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(demoBuild.getByRole('switch', { name: '跳过', exact: true })).not.toBeChecked();
  await expect(demoBuild.getByLabel('mode', { exact: true })).toHaveValue('local');
  await demoBuild.getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: {
    develop: { step: { build: { models: ['pi:gateway-fixture/swift'], skip: true }, review: { by: 'human' } } },
    demo: { step: { build: { params: { mode: 'local' }, skip: true } } },
  } }, expected_rev: '2' });
  await select.selectOption('broken');
  await expect(detail(page).getByText('LANE.md 格式错误')).toBeVisible();
  await expect(detail(page).getByRole('group', { name: '步骤', exact: true })).toHaveCount(0);
  await expect(detail(page).getByRole('region', { name: /^步骤 / })).toHaveCount(0);
});

test('the default workflow is the first option with installed workflows before local ones', async ({ page }) => {
  const lanes = [workflowLane('audit', 'workspace', [{ id: 'check', run: 'session' }]),
    workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const select = detail(page).getByRole('combobox', { name: '看哪个工作流的步骤', exact: true });
  await expect(select.locator('option')).toHaveText(['develop · 内置', 'audit · 本地']);
  await expect(select).toHaveValue('develop');
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
});

test('the workflow tab still lists the workflows when the workspace list could not be read', async ({ page }) => {
  await page.route(url => url.pathname === '/api/workspaces', route =>
    route.fulfill({ status: 503, json: { error: '主机暂时无法读取工作空间。' } }));
  await openProjects(page, undefined, { workspaces: boundWork, lanes: stepLanes });
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
});

test('unavailable workflow overrides are listed across workflows, deleted with confirmation, and empty entries are omitted', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }]),
    workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: {
    develop: { step: { build: { skip: true }, ghost: { skip: true } } },
    gone: { step: { build: { skip: true } } },
  } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const unavailable = detail(page).getByRole('list', { name: '本机不可用的设置', exact: true });
  await expect(unavailable.getByRole('listitem')).toHaveCount(2);
  await expect(unavailable.getByRole('listitem', { name: '本机不可用：develop/ghost', exact: true })).toHaveCount(1);
  await expect(unavailable.getByRole('listitem', { name: '本机不可用：gone/build', exact: true })).toHaveCount(1);
  const remove = async (name: string) => {
    const row = unavailable.getByRole('listitem', { name: `本机不可用：${name}`, exact: true });
    await row.getByRole('button', { name: '删除', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `删除 ${name} 的项目覆盖？`, exact: true });
    await dialog.getByRole('button', { name: '删除', exact: true }).click();
  };
  await remove('gone/build');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]!.settings).toEqual({ workflows: {
    develop: { step: { build: { skip: true }, ghost: { skip: true } } },
  } });
  await remove('develop/ghost');
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]!.settings).toEqual({ workflows: {
    develop: { step: { build: { skip: true } } },
  } });
  await detail(page).getByRole('region', { name: '步骤 build', exact: true }).getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts.length).toBe(3);
  expect(puts[2]!.settings).toEqual({});
  await expect(unavailable).toHaveCount(0);
});

test('a plain member changes the default workflow and the workflow overrides of this host', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
  const boundBench = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['workbench'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }], candidates: { default: [{ name: 'workbench' }] } };
  await openProjects(page, undefined, { workspaces: boundBench, lanes });
  expect((await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'workbench',
    settings: { default_workflow: 'develop', workflows: { develop: { step: { build: { skip: true }, ghost: { skip: true } } } } },
    settings_rev: 2, max_running: 4 } })).ok()).toBe(true);
  await pickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await projectSettingsTabs(page, 'workbench').getByRole('tab', { name: '工作流', exact: true }).click();
  const defaultSelect = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(defaultSelect.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 内置']);
  await expect(defaultSelect).toHaveValue('develop');
  const puts = settingsPuts(page, 'workbench');
  await defaultSelect.selectOption('');
  await expect.poll(() => puts.length).toBe(1);
  await detail(page).getByRole('region', { name: '步骤 build', exact: true }).getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  const unavailable = detail(page).getByRole('list', { name: '本机不可用的设置', exact: true });
  await expect(unavailable.getByRole('listitem')).toHaveCount(1);
  await expect(unavailable.getByRole('listitem', { name: '本机不可用：develop/ghost', exact: true })).toContainText('本机不可用：develop/ghost');
  await unavailable.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '删除 develop/ghost 的项目覆盖？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(unavailable).toHaveCount(0);
  expect(puts.map(put => put.settings)).toEqual([
    { workflows: { develop: { step: { build: { skip: true }, ghost: { skip: true } } } } },
    { workflows: { develop: { step: { ghost: { skip: true } } } } }, {}]);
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
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expectDefaultWorkflowControlFits(page);
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 内置', 'epic · 内置', 'demo · 本地']);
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
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 内置', 'demo · 本地', 'ghost · 本机不可用']);
  await expect(select).toHaveValue('ghost');
  await select.selectOption('');
  await expect.poll(() => puts.length).toBe(1);
  const cleared = puts[0]!.settings as Record<string, unknown>;
  expect('default_workflow' in cleared).toBe(false);
  expect(cleared.workflows).toEqual({ ghost: { step: { build: { skip: true } } } });
});

test('a stored default workflow whose lane cannot be read shows as unavailable', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }]),
    { name: 'broken', source: 'workspace', version: 0, builtin: false, readonly: false, versionLabel: '1', error: 'LANE.md 格式错误' }];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { default_workflow: 'broken' }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const select = detail(page).getByRole('combobox', { name: '默认工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 内置', 'broken · 本机不可用']);
  await expect(select).toHaveValue('broken');
});

test('the workflow tab stays usable at 390 wide: the steps wrap and nothing sticks out', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' },
    { id: 'merge', run: 'tool:merge' }, { id: 'publish', run: 'tool:publish' }]),
    workflowLane('demo', 'workspace', [{ id: 'work', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expectDefaultWorkflowControlFits(page);
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
  await expectFits(page, 'the steps');
  await settings(page).screenshot({ path: info.outputPath('workflow-tab-390.png') });
});

test('a plain member goes back to the host\'s models and changes a step\'s params', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on' })];
  const boundBench = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['workbench'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }], candidates: { default: [{ name: 'workbench' }] } };
  await openProjects(page, undefined, { workspaces: boundBench, lanes });
  expect((await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'workbench',
    settings: { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } },
      butler: { ticket: { models: ['pi:fixture/swift'] } } }, settings_rev: 2, max_running: 4 } })).ok()).toBe(true);
  await pickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  const puts = settingsPuts(page, 'workbench');
  const project = section(page, '票管家');
  await expect(project.locator('.pf-settings-candidates').getByRole('listitem')).toHaveCount(1);
  await expect(project.getByRole('button', { name: /^删除 / })).toBeVisible();
  await project.getByRole('button', { name: '改回跟随主机', exact: true }).click();
  await expect(project.locator('[data-follow]')).toBeVisible();
  await projectSettingsTabs(page, 'workbench').getByRole('tab', { name: '工作流', exact: true }).click();
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(build.getByLabel('audit', { exact: true })).toHaveValue('off');
  await build.getByLabel('audit', { exact: true }).fill('some');
  await build.getByLabel('audit', { exact: true }).press('Enter');
  await expect(build.getByRole('button', { name: '单独设置', exact: true })).toBeVisible();
  await expect.poll(() => puts.map(put => put.settings)).toEqual([
    { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } } },
    { workflows: { develop: { step: { build: { params: { audit: 'some' } } } } } }]);
});

test('deleting a declared param after saving a value clears the field to the lane default', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on' })];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  const audit = build.getByLabel('audit', { exact: true });
  await expect(audit).toHaveValue('');
  await expect(audit).toHaveAttribute('placeholder', 'on');
  await audit.fill('off');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } } }, expected_rev: '2' });
  await build.locator('.pf-set-row').filter({ hasText: 'audit' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(audit).toHaveValue('');
  await expect(audit).toHaveAttribute('placeholder', 'on');
});

test('a failed param delete shows the error on that row', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on' })];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  const row = build.locator('.pf-set-row').filter({ hasText: 'audit' });
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge', settings: {}, settings_rev: 5 } });
  await row.getByRole('button', { name: '删除', exact: true }).click();
  await expect(row.getByRole('alert')).toHaveText('项目设置已被他人修改，已重新读取，请重试。');
});

const scope = (page: Page, name: '仅此主机' | '项目共用') => detail(page).getByRole('region', { name, exact: true });

test('each part of a project says whether it is this host\'s or the project\'s', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  await pickProject(page, 'polyforge');
  const [host, shared] = [scope(page, '仅此主机'), scope(page, '项目共用')];
  const tab = (name: string) => settingsTab(page, name).click();
  await expect(host).toContainText('别的主机各设各的');
  await expect(host.getByRole('combobox', { name: 'polyforge 的工作空间', exact: true })).toBeVisible();
  await expect(host.getByRole('region', { name: '票管家', exact: true })).toContainText('项目手册是项目共用的');
  await expect(host.getByRole('textbox', { name: '同时跑的工单', exact: true })).toHaveCount(0);
  await expect(shared).toContainText('改了对所有成员和主机生效');
  await expect(shared.getByRole('textbox', { name: '同时跑的工单', exact: true })).toBeVisible();
  await expect(shared.getByRole('region', { name: '仓库', exact: true })).toBeVisible();
  await tab('工作流');
  await expect(shared).toHaveCount(0);
  await expect(host.getByRole('combobox', { name: '默认工作流', exact: true })).toBeVisible();
  await expect(host.getByRole('switch', { name: '就绪就开跑', exact: true })).toBeVisible();
  await expect(host.getByRole('region', { name: '步骤', exact: true })).toBeVisible();
  const filing = host.getByRole('region', { name: '定时建票', exact: true });
  await filing.getByRole('button', { name: '说明：只有你的主力主机会按规则建票。', exact: true }).click();
  await expect(filing.getByRole('tooltip')).toBeVisible();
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
  await expect(detail(page).getByRole('textbox', { name: '同时跑的工单', exact: true })).toHaveAttribute('readonly', '');
  await expect(detail(page).getByRole('button', { name: '添加仓库' })).toHaveCount(0);
  await section(page, '票管家').getByRole('button', { name: '单独设置', exact: true }).click();
  await expect(section(page, '票管家').locator('.pf-settings-candidates').getByRole('listitem')).toHaveCount(1);
  await settingsTab(page, '工作流').click();
  await expect(detail(page).locator('.pf-project-readonly:visible')).toHaveCount(0);
  await detail(page).getByRole('switch', { name: '就绪就开跑', exact: true }).click();
  await detail(page).getByRole('switch', { name: '跳过', exact: true }).click();
  await section(page, '定时建票').getByRole('button', { name: '添加规则' }).click();
  const rule = section(page, '定时建票').getByRole('group', { name: '添加规则', exact: true });
  await rule.getByLabel('建什么票', { exact: true }).fill('修 bug');
  await rule.getByLabel('工作流', { exact: true }).fill('develop');
  await rule.getByLabel('数哪些类型的票', { exact: true }).fill('bug');
  await rule.getByLabel('数哪些类型的票', { exact: true }).press('Enter');
  await expect(section(page, '定时建票').getByRole('button', { name: /^修 bug/ })).toBeVisible();
  await settingsTab(page, '记忆').click();
  await detail(page).getByRole('textbox', { name: '记下来', exact: true }).fill('bug');
  await detail(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(detail(page).getByText('已保存', { exact: true })).toBeVisible();
  await settingsTab(page, '成员').click();
  await expect(note).toBeVisible();
  const stored = await page.evaluate(() => fetch('/api/projects/default/workbench/settings').then(answer => answer.json()));
  expect(stored.settings).toEqual({
    butler: { ticket: { models: ['pi:gateway-fixture/swift'] }, auto_run: true, file: [{ lane: 'develop', goal: '修 bug', count: ['bug'], min: 1, every_minutes: 60 }] },
    workflows: { develop: { step: { build: { skip: true } } } }, memory_policy: { record: ['bug'] } });
});

const brokenSettings = { butler: { auto_run: true, project: { models: ['pi:fixture/swift'] } }, memory_policy: { record: ['bug'] }, old: 1 };
const problem = (page: Page) => detail(page).getByRole('region', { name: '项目设置有问题', exact: true });
const clearKeys = (page: Page) => problem(page).getByRole('button', { name: '清掉', exact: true });
const unknownKeys = (page: Page) => problem(page).locator('code');
const shotAt = async (page: Page, name: string) => {
  if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: `${process.env.SETTINGS_SHOTS}/${name}.png`, animations: 'disabled' });
};

test('settings with unknown keys open with those keys named; the button removes only them and the page is normal again', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, brokenSettings, 2)).ok()).toBe(true);
  const puts = settingsPuts(page);
  await pickProject(page, 'polyforge');
  await expect(problem(page).getByText('不认识的设置：butler.project、old。修好之前，这个项目的工单不会开跑。')).toBeVisible();
  await expect(problem(page).getByText('文件：/fixture/config/projects/default/polyforge.json', { exact: true })).toBeVisible();
  await projectSettingsTabs(page).getByRole('tab', { name: '记忆', exact: true }).click();
  await expect(detail(page).getByRole('textbox', { name: '记下来', exact: true })).toHaveCount(0);
  await shotAt(page, 'settings-unknown-1280');
  expect(puts).toEqual([]);
  await clearKeys(page).click();
  await expect(problem(page)).toHaveCount(0);
  await expect(detail(page).getByRole('textbox', { name: '记下来', exact: true })).toHaveValue('bug');
  expect(puts).toEqual([{ settings: { butler: { auto_run: true }, memory_policy: { record: ['bug'] } }, expected_rev: '2' }]);
  await shotAt(page, 'settings-cleared-1280');
});

test('unknown keys are not cleared over another writer: the refusal reads the settings again and shows them, once', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, brokenSettings, 2)).ok()).toBe(true);
  const puts = settingsPuts(page);
  await pickProject(page, 'polyforge');
  await expect(clearKeys(page)).toBeVisible();
  const other = { butler: { project: {} }, default_workflow: 'epic' };
  expect((await seedProject(page, other, 7)).ok()).toBe(true);
  await clearKeys(page).click();
  await expect(detail(page).getByText('项目设置已被他人修改，已重新读取，请重试。')).toBeVisible();
  await expect(unknownKeys(page)).toHaveText(['butler.project']);
  await shotAt(page, 'settings-stale-1280');
  expect(puts.map(put => put.expected_rev)).toEqual(['2']);
  await clearKeys(page).click();
  await expect(problem(page)).toHaveCount(0);
  await expect(detail(page).getByText('项目设置已被他人修改')).toHaveCount(0);
  expect(puts[1]).toEqual({ settings: { butler: {}, default_workflow: 'epic' }, expected_rev: '7' });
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
  expect((await seedProject(page, { butler: { auto_run: 'yes' }, old: 1 }, 2)).ok()).toBe(true);
  expect((await seedProject(page, brokenSettings, 2, 4, 'workbench')).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await expect(problem(page)).toContainText('不认识的设置：old。没有写或值不合法：butler.auto_run，改好它才能清掉不认识的。');
  await expect(clearKeys(page)).toHaveCount(0);
  await shotAt(page, 'settings-invalid-1280');
  await pickProject(page, 'workbench');
  await expect(unknownKeys(page)).toHaveText(['butler.project', 'old']);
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
  await expect(scope(page, '项目共用').getByRole('textbox', { name: '同时跑的工单', exact: true })).toBeVisible();
  await scope(page, '仅此主机').getByRole('button', { name: '重试', exact: true }).click();
  await expect(section(page, '票管家')).toBeVisible();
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
  // Another client takes the project out of its workspace: a change here is refused until the page reads that.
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
  await expect(section(page, '票管家')).toBeVisible();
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
  // Typed back to what is saved, nothing would be lost.
  await record.fill('x');
  await record.fill('');
  await pickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', level: 2 })).toBeVisible();
  await pickProject(page, 'polyforge');
  await record.fill('experience.a\nfact.b');
  // The project shown, picked again, loses nothing.
  await pickProject(page, 'polyforge');
  await expect(ask).toHaveCount(0);
  await settingsTab(page, '概况').click();
  const butler = section(page, '票管家'), book = butler.getByRole('textbox', { name: '项目手册', exact: true });
  await butler.getByRole('button', { name: '修改', exact: true }).click();
  await book.fill('新写的一大段');
  await butler.getByRole('button', { name: '收起', exact: true }).click();
  await expect(book).toBeHidden();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(ask).toContainText('记忆、项目手册里没保存的字会丢。');
  if (process.env.RUN_PANE_SHOTS) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/settings-unsaved-close.png` });
  await ask.getByRole('button', { name: '回去保存', exact: true }).click();
  await butler.getByRole('button', { name: '修改', exact: true }).click();
  await expect(book).toHaveValue('新写的一大段');
  // Esc again and again: a browser closes a dialog at last without asking the page.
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
  if (process.env.RUN_PANE_SHOTS) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/settings-unsaved-project.png` });
  await ask.getByRole('button', { name: '回去保存', exact: true }).click();
  await expect(record).toHaveValue('experience.a\nfact.b');
  await detail(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(detail(page).getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  // Saved, only the handbook is asked about; let go, it is gone.
  await pickProject(page, 'workbench');
  await expect(ask).toContainText(/(?<!、)项目手册里没保存的字会丢。/);
  await ask.getByRole('button', { name: '离开', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: 'workbench', level: 2 })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);
});

test('quick changes of one project\'s settings are written one after another, each over the one before', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork, lanes: [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])] });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await settingsTab(page, '工作流').click();
  const puts = settingsPuts(page);
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/projects/default/polyforge/settings', async route => {
    if (route.request().method() === 'PUT') await held;
    await route.fallback();
  });
  await detail(page).getByRole('switch', { name: '就绪就开跑', exact: true }).click();
  await detail(page).getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  answer();
  await expect.poll(() => puts.map(put => put.expected_rev)).toEqual(['2', '3']);
  expect(puts[1].settings).toEqual({ butler: { auto_run: true }, workflows: { develop: { step: { build: { skip: true } } } } });
  await expect(detail(page).getByRole('switch', { name: '就绪就开跑', exact: true })).toBeChecked();
  await expect(detail(page).getByRole('switch', { name: '跳过', exact: true })).toBeChecked();
  await expect(detail(page).getByRole('alert')).toHaveCount(0);
});

test('a filing rule\'s form gives the focus back to the rule\'s name', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  const rule = { lane: 'integrate', goal: '集成本周的票', count: ['bug'], min: 1, every_minutes: 30 };
  expect((await seedProject(page, { butler: { file: [rule] } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await settingsTab(page, '工作流').click();
  const rules = section(page, '定时建票'), name = rules.getByRole('button', { name: /^集成本周的票/ });
  const closing = { Esc: () => page.keyboard.press('Escape'), 取消: () => rules.getByRole('button', { name: '取消', exact: true }).click(),
    保存: () => rules.getByRole('button', { name: '保存', exact: true }).click() };
  for (const [how, close] of Object.entries(closing)) {
    await name.click();
    await expect(rules.getByLabel('建什么票', { exact: true }), how).toBeFocused();
    await close();
    await expect(name, how).toHaveAttribute('aria-expanded', 'false');
    await expect(name, how).toBeFocused();
  }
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
  const select = place(page, 'polyforge'), before = (await select.boundingBox())!;
  await select.selectOption({ label: 'lab' });
  await expect(group(page).getByRole('alert')).toBeVisible();
  const after = (await select.boundingBox())!, reason = (await group(page).getByRole('alert').boundingBox())!;
  expect(Math.abs(after.x - before.x)).toBeLessThan(1);
  expect(reason.y).toBeGreaterThanOrEqual(after.y + after.height);
});
