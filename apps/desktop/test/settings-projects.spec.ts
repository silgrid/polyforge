// carries: packages/ui/src/hub/SettingsProjects.tsx, packages/ui/src/hub/ProjectSettings.tsx, packages/ui/src/hub/projects-client.ts, packages/ui/src/hub/settings-projects.css, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/kit/settings/types.ts, packages/ui/src/kit/settings/ui.tsx, apps/desktop/src/renderer/pages/SettingsPageView.tsx, apps/desktop/test/fixture.mjs, apps/desktop/src/renderer/workflow-install.tsx, packages/ui/src/workflow/**
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { aihubRows, aihubTab, goToSettings } from './settings-nav.ts';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
// On a desktop the AIHub menu lists each AIHub and its projects; the AIHub's own page has 「新建项目」 and the project
// picked shows its members and repos on the right.
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'AIHub', exact: true });
/** The AIHub picked, its 项目 tab with no project picked: its projects, its state, 「＋ 新建项目」. */
const group = (page: Page, profile = 'default') => settings(page).getByRole('region', { name: `AIHub ${profile}`, exact: true });
/** An AIHub's projects under its row in the list (shown while it is unfolded). */
const projectsOf = (page: Page, profile = 'default') => nav(page).getByRole('group', { name: `AIHub ${profile} 的项目`, exact: true });
const projectRow = (page: Page, name: string, profile = 'default') => projectsOf(page, profile).getByRole('button', { name: new RegExp(`^${name}`) });
/** The project shown: on the AIHub's 项目 tab (a desktop's AIHub 详情), or a level deeper on a phone's 项目 page (项目详情). */
const detail = (page: Page) => settings(page).getByRole('region', { name: /^(AIHub |项目)详情$/ });
/** Opens the collapsed menu in a narrow window (mouse), where selecting a row closes it again. */
async function showMenu(page: Page) {
  const menu = settings(page).getByRole('navigation', { name: '设置分类', exact: true });
  const toggle = menu.locator('.pf-settings-menu-toggle');
  if (await toggle.isVisible() && await menu.getAttribute('data-open') !== 'true') await toggle.click();
}
/** Picks an AIHub in the list: its 项目 tab then lists its projects. */
async function showGroup(page: Page, profile: string) {
  await showMenu(page);
  await aihubRows(page).filter({ hasText: new RegExp(`^${profile}`) }).click();
}
async function clickProject(page: Page, name: string) {
  await showMenu(page);
  await projectRow(page, name).click();
}
/** Picks a project under its AIHub's row, unfolding the row first when it is folded. */
async function pickProject(page: Page, name: string, profile = 'default') {
  await showMenu(page);
  const fold = nav(page).getByRole('button', { name: `AIHub ${profile} 的项目`, exact: true });
  if (await fold.getAttribute('aria-expanded') === 'false') await fold.click();
  await projectRow(page, name, profile).click();
}
const memberList = (page: Page) => detail(page).getByRole('list', { name: '成员列表', exact: true });
const member = (page: Page, name: string) => memberList(page).getByRole('listitem', { name, exact: true });
const roleSelect = (page: Page, name: string) => member(page, name).getByRole('combobox', { name: `${name} 的角色`, exact: true });
const membersSection = (page: Page) => detail(page).getByRole('region', { name: /^成员（\d+）/ });
const reposSection = (page: Page) => detail(page).getByRole('region', { name: /^仓库（\d+）/ });
/** A section's 「?」 help button. */
const sectionNote = (section: Locator) => section.locator('.pf-set-tip-button').first();
const repoList = (page: Page) => reposSection(page).getByRole('list', { name: '仓库列表', exact: true });
const repo = (page: Page, name: string) => repoList(page).getByRole('listitem', { name, exact: true });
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
  await showMenu(page);
}

/** 设置 at AIHub › 项目 with a project picked (polyforge by default), its members and repos shown. */
async function openProject(page: Page, name = 'polyforge') {
  await openProjects(page);
  await pickProject(page, name);
  await expect(detail(page).getByRole('heading', { name, exact: true })).toBeVisible();
}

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
  // The AIHub's own page has its 「新建项目」 group; the projects are its menu subitems.
  const head = group(page).getByRole('heading');
  await expect(head).toContainText('AIHub default');
  await expect(head).toContainText('以 张三 身份');
  await expect(projectRow(page, 'polyforge')).toBeVisible();
  await expect(projectRow(page, 'workbench')).toBeVisible();

  await expect(projectRow(page, 'polyforge')).toHaveAttribute('aria-pressed', 'false');
  await clickProject(page, 'polyforge');
  await expect(projectRow(page, 'polyforge')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(detail(page).getByText('主仓库')).toBeVisible();
  await expect(detail(page).getByRole('heading', { name: '成员（3）' })).toBeVisible();
  await expect(member(page, '张三')).toContainText('张三（我）');
  await expect(member(page, '张三')).toContainText('usr_me · 人');
  await expect(member(page, 'build-bot')).toContainText('usr_bot · 机器');
  await expectRole(roleSelect(page, '李四'), '可写');
  await expect(sectionNote(membersSection(page))).toHaveAccessibleName('说明：成员变动最多两分钟后同步到团队消息的联系人。');
});

test('a plain member reads the member list only: no role menus, no remove, no add', async ({ page }) => {
  await openProjects(page);
  await clickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await expect(membersSection(page).getByText('你是「可写」成员，只能查看成员。')).toBeVisible();
  await expect(member(page, '王五').locator('.pf-settings-badge')).toHaveText('维护者');
  await expect(member(page, '赵六').locator('.pf-settings-badge')).toHaveText('只读');
  await expect(memberList(page).getByRole('combobox')).toHaveCount(0);
  await expect(memberList(page).getByRole('button', { name: '移除' })).toHaveCount(0);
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
  await form.getByLabel('描述（可选）', { exact: true }).fill('试验项目');
  await form.getByLabel('描述（可选）', { exact: true }).press('Enter');
  await expect(form).toHaveCount(0);
  await expect(projectRow(page, 'demo')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { name: 'demo', exact: true })).toBeVisible();
  await expect(detail(page).getByText('试验项目')).toBeVisible();
  await expectRole(roleSelect(page, '张三'), '维护者');
  expect(await writes(page)).toEqual(['create', 'create']);
});

test('adds a member with the user picker: people only, a shared name shows its id, members are greyed', async ({ page }) => {
  await openProject(page);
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
  await expect(detail(page).getByRole('heading', { name: '成员（4）' })).toBeVisible();
  await expectRole(roleSelect(page, '王五'), '只读');
  expect(await writes(page)).toEqual(['member-add']);
});

test('changes a role at once and removes a member after a confirmation', async ({ page }) => {
  await openProject(page);
  await roleSelect(page, '李四').selectOption({ label: '维护者' });
  await expect(member(page, '李四').getByRole('status', { name: '已保存' })).toBeVisible();
  await expectRole(roleSelect(page, '李四'), '维护者');

  await member(page, 'build-bot').getByRole('button', { name: '移除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '从项目移除 build-bot？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['对方将失去此项目的权限。', '对应主机不能再认领此项目的工单。']);
  await expect(confirm.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(member(page, 'build-bot')).toBeVisible();
  expect(await writes(page)).toEqual(['member-role']);

  await member(page, 'build-bot').getByRole('button', { name: '移除', exact: true }).click();
  await page.getByRole('dialog', { name: '从项目移除 build-bot？' }).getByRole('button', { name: '移除', exact: true }).click();
  await expect(member(page, 'build-bot')).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: '成员（2）' })).toBeVisible();
  expect(await writes(page)).toEqual(['member-role', 'member-remove']);
});

test('the last maintainer can be neither removed nor demoted, and AIHub\'s own refusal shows too', async ({ page }) => {
  await openProject(page);
  const me = member(page, '张三');
  await expect(roleSelect(page, '张三')).toBeDisabled();
  await expect(me.getByRole('button', { name: '移除', exact: true })).toBeDisabled();
  await expect(me).toContainText('项目至少要保留一名维护者，不能移除或降级。');

  // With a second maintainer both may change; AIHub meanwhile demotes the other behind the page's back.
  await roleSelect(page, '李四').selectOption({ label: '维护者' });
  await expect(roleSelect(page, '张三')).toBeEnabled();
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    members: [['usr_me', 'maintainer'], ['usr_li', 'writer'], ['usr_bot', 'writer']] } });
  await roleSelect(page, '张三').selectOption({ label: '可写' });
  await expect(me.getByRole('alert')).toHaveText('项目至少要保留一名维护者。');
  await expectRole(roleSelect(page, '张三'), '维护者');
});

test('an old AIHub says it cannot manage projects; a non-serving one says it is not running', async ({ page }) => {
  await openProjects(page, { cells: [
    { profile: 'legacy', state: 'serving', server: 'https://old.example.test', me: 'usr_root', old: true, projects: [
      { name: 'polyforge', members: [['usr_me', 'maintainer']] }] },
    { profile: 'stopped', state: 'invalid', me: 'usr_me', projects: [] },
  ] });
  await expect(group(page, 'legacy').getByRole('status')).toContainText('AIHub 版本过旧，不支持项目管理。');
  await expect(group(page, 'legacy').getByRole('button', { name: '新建项目', exact: true })).toBeDisabled();
  await showGroup(page, 'stopped');
  await expect(group(page, 'stopped').getByRole('status')).toContainText('此 AIHub 当前未运行，无法读取项目。');
  // The old AIHub's admin still reads its projects, read-only and by user id.
  await pickProject(page, 'polyforge', 'legacy');
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(detail(page).locator('.pf-project-readonly')).toHaveCount(0);
  await expect(memberList(page).getByRole('combobox')).toHaveCount(0);
  await expect(member(page, 'usr_me')).toContainText('usr_me · 类型未知');
});

test('lists a project\'s repos; a maintainer adds one in place, re-points it and deletes one after a confirmation', async ({ page }) => {
  await openProject(page);
  await expect(reposSection(page).getByRole('heading', { name: '仓库（1）' })).toBeVisible();
  await expect(repoUrl(page, 'polyforge')).toHaveValue('https://github.com/silgrid/polyforge.git');

  const add = reposSection(page).getByRole('button', { name: '添加仓库', exact: true });
  await add.click();
  const form = reposSection(page).getByRole('group', { name: '添加仓库到 polyforge' });
  const name = form.getByLabel('仓库名', { exact: true });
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
  await expect(reposSection(page).getByRole('heading', { name: '仓库（2）' })).toBeVisible();
  await expect(repoUrl(page, 'pi-web')).toHaveValue('https://git.example.test/team/pi-web.git');
  await expect(repoNote(page, 'pi-web')).toHaveValue('前端');

  // The address is changed where it shows: Enter saves it.
  await repoUrl(page, 'pi-web').fill('git@git.example.test:team/pi-web.git');
  await repoUrl(page, 'pi-web').press('Enter');
  await expect(repo(page, 'pi-web').getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(repoUrl(page, 'pi-web')).toHaveValue('git@git.example.test:team/pi-web.git');

  await repo(page, 'polyforge').getByRole('button', { name: '删除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '从项目删除仓库 polyforge？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['认领工单时不再克隆此仓库。', '登记了它的排队工单将无法认领。', '远端仓库本身不受影响。']);
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(repo(page, 'polyforge')).toBeVisible();
  await repo(page, 'polyforge').getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '从项目删除仓库 polyforge？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(repo(page, 'polyforge')).toHaveCount(0);
  await expect(reposSection(page).getByRole('heading', { name: '仓库（1）' })).toBeVisible();
  expect(await writes(page)).toEqual(['repo-add', 'repo-add', 'repo-edit', 'repo-remove']);
});

test('a repo another client re-pointed since the page read it is not overwritten: the page says so and 刷新 shows the new address', async ({ page }, info) => {
  await openProject(page);
  await expect(repoUrl(page, 'polyforge')).toHaveValue('https://github.com/silgrid/polyforge.git');
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'polyforge', url: 'git@github.com:silgrid/polyforge.git' }] } });
  await repoUrl(page, 'polyforge').fill('https://git.example.test/mirror/polyforge.git');
  await repoUrl(page, 'polyforge').press('Enter');
  await expect(repo(page, 'polyforge').getByRole('alert')).toHaveText('仓库「polyforge」的地址已被他人修改，请刷新后重试。');
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repo-stale.png') });
  // The removal names the address the page showed as well; its refusal stays in the confirm dialog (CU8).
  await repo(page, 'polyforge').getByRole('button', { name: '删除', exact: true }).click();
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
    // A description written elsewhere: once the reason the list was read-only, now one more value to edit.
    await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
      repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git', description: '主干代码' }] } });
    await refresh(page);
    await expect(repoNote(page, 'polyforge')).toHaveValue('主干代码');
    await expect(sectionNote(reposSection(page))).toHaveAccessibleName('说明：认领工单时用主机自己的 git 凭据克隆这些仓库，克隆到工单目录下的 repos/<仓库名>。');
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
    await expect(repoNote(page, 'polyforge')).toHaveAttribute('placeholder', '添加说明');
    expect(await writes(page)).toEqual(['repo-edit', 'repo-edit', 'repo-edit']);
  });
}

test('a description another client changed since the page read it is not overwritten: the page says so', async ({ page }, info) => {
  await openProject(page);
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
  await clickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await expect(reposSection(page).getByText('你是「可写」成员，只能查看仓库。')).toBeVisible();
  await expect(repo(page, 'workbench')).toContainText('git@git.example.test:team/workbench.git');
  await expect(repo(page, 'workbench')).toContainText('团队工作台');
  await expect(repoList(page).getByRole('textbox')).toHaveCount(0);
  await expect(repoList(page).getByRole('button', { name: '删除' })).toHaveCount(0);
  await expect(reposSection(page).getByRole('button', { name: '添加仓库' })).toHaveCount(0);

  // The maintainer's project gets an address with a blank at its end behind the page's back.
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git ', description: '主干代码' }] } });
  await clickProject(page, 'polyforge');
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
  await detail(page).getByRole('button', { name: '添加成员', exact: true }).click();
  await detail(page).getByLabel('用户', { exact: true }).fill('李');
  await expect(detail(page).getByRole('group', { name: '搜索结果' }).getByRole('radio')).toHaveCount(2);
  await expectFits(page, 'add member');
  await page.screenshot({ path: info.outputPath('add-member.png') });
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge',
    repos: [{ name: 'a-rather-long-repository-name-for-the-layout', url: `https://git.example.test/${'deeply/nested/'.repeat(8)}repo.git`,
      description: '一段较长的仓库说明，'.repeat(12) }] } });
  await clickProject(page, 'workbench');
  await clickProject(page, 'polyforge');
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
  await clickProject(page, 'workbench');
  await expect(reposSection(page).getByText('你是「可写」成员，只能查看仓库。')).toBeVisible();
  await expectFits(page, 'read-only repos');
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repos-390-readonly.png') });
  await clickProject(page, 'polyforge');
  await expect(repo(page, 'a-rather-long-repository-name-for-the-layout')).toBeVisible();
  await reposSection(page).getByRole('button', { name: '添加仓库', exact: true }).click();
  const form = reposSection(page).getByRole('group', { name: '添加仓库到 polyforge' });
  await form.getByLabel('仓库名', { exact: true }).fill('a/b');
  await form.getByLabel('地址', { exact: true }).fill(`https://git.example.test/${'x'.repeat(200)}.git`);
  await form.getByLabel('说明', { exact: true }).fill('一段较长的仓库说明，'.repeat(12));
  await form.getByLabel('地址', { exact: true }).press('Enter');
  await expect(form.getByRole('alert')).toHaveCount(1);
  await expectFits(page, 'repos and add-repo');
  await reposSection(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('repos-390-add.png') });
});

// Lanes are installed on each host, on the 工作流 page: a project's 工作流 tab only holds per-step overrides.
test('a project has a 工作流 tab for overrides only: lanes are installed on each host, on the 工作流 page', async ({ page }) => {
  await openProject(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByText('项目还没有绑定这台主机的工作空间。')).toBeVisible();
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
  await expect(group(page, 'alpha').getByRole('button', { name: '更换密钥 ›' })).toHaveCount(0);
  await showGroup(page, 'team');
  await group(page, 'team').getByRole('button', { name: '更换密钥 ›', exact: true }).click();
  await expect(aihubRows(page).filter({ hasText: 'team' })).toHaveAttribute('aria-pressed', 'true');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeFocused();
});

const boundWork = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
  cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
  candidates: { default: [{ name: 'polyforge' }, { name: 'sandbox' }] } };
const projectSettingsTabs = (page: Page, name = 'polyforge') => detail(page).getByRole('tablist', { name: `${name} 设置`, exact: true });
const section = (page: Page, name: string) => detail(page).getByRole('region', { name: new RegExp(`^${name}(?:$|\\s)`) });
const settingsPuts = (page: Page) => {
  const puts: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/projects/default/polyforge/settings') puts.push(request.postDataJSON());
  });
  return puts;
};
const seedProject = (page: Page, settings: Record<string, unknown>, settingsRev = 2, maxRunning = 4, project = 'polyforge') =>
  page.request.post('/__fixture/projects', { data: { profile: 'default', project, settings, settings_rev: settingsRev, max_running: maxRunning } });
/** The default workflow select stays inside the settings content and keeps a usable width at this viewport. */
async function expectDefaultWorkflowControlFits(page: Page) {
  const control = detail(page).getByRole('combobox', { name: '工单执行工作流', exact: true });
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
  const concurrency = detail(page).getByRole('textbox', { name: '最大并发', exact: true });
  const describedBy = await concurrency.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  await expect(page.locator(`[id="${describedBy}"]`)).toContainText('同时运行的工单上限');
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
  await projectSettingsTabs(page).getByRole('tab', { name: '管家', exact: true }).click();
  const ticket = section(page, '票管家');
  // The page holds one model chain, the ticket butler's.
  await expect(detail(page).getByRole('button', { name: '单独设置', exact: true })).toHaveCount(1);
  await expect(ticket.locator('[data-follow]')).toHaveText('跟随主机默认链 · Gateway Model · gateway-fixture');
  // 单独设置 writes a copy of the layer above; removing the last model goes back to following and deletes the key.
  await ticket.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { butler: { auto_run: true,
    ticket: { models: ['pi:gateway-fixture/swift'] } } }, expected_rev: 2 });
  await expect(ticket.locator('.pf-settings-candidates').getByRole('listitem')).toHaveText([/^PiGateway Modelgateway-fixture首选删除$/]);
  await expect(ticket.getByRole('button', { name: '改回跟随', exact: true })).toBeVisible();
  await ticket.getByRole('button', { name: /^删除 / }).click();
  const confirm = page.getByRole('dialog', { name: '从票管家模型链删除模型？' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { butler: { auto_run: true } }, expected_rev: 3 });
  await expect(ticket.locator('[data-follow]')).toHaveText('跟随主机默认链 · Gateway Model · gateway-fixture');
});

test('手册: the project page opens the ticket butler\'s three handbooks; each copy goes back to the shipped one', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork, butler: true });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '管家', exact: true }).click();
  await section(page, '票管家').getByRole('button', { name: '手册', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'polyforge 的管家手册' });
  await expect(dialog.getByRole('radio')).toHaveCount(3);
  const projectText = dialog.getByRole('textbox', { name: '项目手册 · 票管家' });
  await expect(projectText).toHaveValue(/清理台账前先确认/);
  if (process.env.RUN_PANE_SHOTS) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/settings-handbook.png` });
  await projectText.fill('# polyforge 票管家项目手册\n清理前先列编号。');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('已保存，下次管家进程拉起时生效');
  for (const [label, factoryText] of [
    ['通用手册', '# 通用手册\n需要人裁决的事一律问人。'],
    ['票管家手册', '# 票管家手册\n按本票车道推进。'],
  ] as const) {
    await dialog.getByRole('radio', { name: label }).check();
    await expect(dialog.getByRole('button', { name: '恢复出厂' })).toBeDisabled();
    await dialog.getByRole('textbox', { name: label }).fill(`# ${label}\n改过的副本。`);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog).toContainText('已修改');
    await dialog.getByRole('button', { name: '恢复出厂' }).click();
    await expect(dialog.getByRole('textbox', { name: label })).toHaveValue(factoryText);
  }
  const saved = await (await page.request.get('/__fixture/butler')).json() as Record<string, unknown>[];
  expect(saved.flatMap(write => write.handbook ? [write.handbook] : [])).toEqual([
    { cell: 'default', project: 'polyforge', part: 'ticketMemory', text: '# polyforge 票管家项目手册\n清理前先列编号。' },
    { cell: 'default', project: 'polyforge', part: 'common', text: '# 通用手册\n改过的副本。' },
    { cell: 'default', project: 'polyforge', part: 'ticket', text: '# 票管家手册\n改过的副本。' },
  ]);
  await dialog.getByRole('button', { name: /关闭/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(section(page, '票管家')).toBeVisible();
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
  await expect(detail(page).getByRole('combobox', { name: '配置步骤的工作流', exact: true })).toHaveValue('demo');
  await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: /^步骤 / })).toHaveCount(1);
  await expect(build.getByRole('switch', { name: '跳过这一步', exact: true })).toBeChecked();
  await expect(build.getByRole('switch', { name: '人工合并', exact: true })).toHaveCount(0);
  await expect(build.getByLabel('mode', { exact: true })).toHaveValue('fast');
  // 管家: a structured rule form (no raw JSON field) writes the settings with expected_rev.
  await projectSettingsTabs(page).getByRole('tab', { name: '管家', exact: true }).click();
  await expect(section(page, '自动开跑').getByRole('switch', { name: /就绪工单自动开跑/ })).toBeChecked();
  const rule = section(page, '建票规则').getByRole('region', { name: '建票规则 1', exact: true });
  await expect(rule.getByLabel('车道', { exact: true })).toHaveValue('develop');
  await expect(rule.getByLabel('建票目标', { exact: true })).toHaveValue('修 bug');
  await expect(rule.getByRole('textbox', { name: /JSON/ })).toHaveCount(0);
  await rule.getByLabel('建票目标', { exact: true }).fill('修发布问题');
  await rule.getByLabel('建票目标', { exact: true }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect((puts[0]!.settings as Record<string, any>).butler).toEqual({ auto_run: true,
    file: [{ lane: 'develop', goal: '修发布问题', count: ['bug'], min: 1, every_minutes: 60 }] });
  expect(puts[0]!.expected_rev).toBe(2);
  // 记忆: record and skip lists stay structured, and save together.
  await projectSettingsTabs(page).getByRole('tab', { name: '记忆', exact: true }).click();
  const memory = section(page, '记忆');
  await expect(memory.getByLabel('记忆记录', { exact: true })).toHaveValue('doc.decision');
  await expect(memory.getByLabel('记忆跳过', { exact: true })).toHaveValue('noise');
  await memory.getByLabel('记忆记录', { exact: true }).fill('doc.decision\nbug');
  await memory.getByLabel('记忆记录', { exact: true }).press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  expect((puts[1]!.settings as Record<string, any>).memory_policy).toEqual({ record: ['doc.decision', 'bug'], skip: ['noise'] });
  expect(puts[1]!.expected_rev).toBe(3);
  // Another writer moved the revision: the next save is refused with 409, rereads and raises the conflict prompt.
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge', settings: {}, settings_rev: 5 } });
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const step = detail(page).getByRole('region', { name: '步骤 work', exact: true });
  await step.getByRole('button', { name: '添加步骤模型', exact: true }).click();
  const addStep = step.getByRole('group', { name: '添加步骤模型', exact: true });
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).check();
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(3);
  expect(puts[2]!.expected_rev).toBe(4);
  await expect(detail(page).getByRole('alert').filter({ hasText: '项目设置已被他人修改，已重新读取，请重试。' })).toBeVisible();
  // The reread shows the server's settings: nothing of the refused write was merged.
  const reread = detail(page).getByRole('region', { name: '步骤 work', exact: true });
  await expect(reread.locator('.pf-settings-candidates').getByRole('listitem')).toHaveCount(0);
  await expect(reread.locator('[data-follow]')).toHaveText('跟随主机默认链');
  // The conflict left editing enabled: another add succeeds against the reread revision.
  await reread.getByRole('button', { name: '单独设置', exact: true }).click();
  await reread.getByRole('button', { name: '添加步骤模型', exact: true }).click();
  const afterConflict = reread.getByRole('group', { name: '添加步骤模型', exact: true });
  await afterConflict.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await afterConflict.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(4);
  expect(puts[3]!.expected_rev).toBe(5);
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
  await projectSettingsTabs(page).getByRole('tab', { name: '管家', exact: true }).click();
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
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift:high'] } } } } }, expected_rev: 2 });
  await expect(effort).toHaveText('Effort 高');
  await projectSettingsTabs(page).getByRole('tab', { name: '概况', exact: true }).click();
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const reopened = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  const reopenedEffort = reopened.locator('.pf-settings-candidates > li').first().getByRole('button', { name: '选择 Effort', exact: true });
  await expect(reopenedEffort).toHaveText('Effort 高');
  await reopened.getByRole('button', { name: '添加步骤模型', exact: true }).click();
  const add = reopened.getByRole('group', { name: '添加步骤模型', exact: true });
  await expect(add.getByRole('checkbox', { name: /^Fast Model/ })).toHaveCount(0);
  await add.getByRole('button', { name: '撤销修改' }).click();
  await reopenedEffort.click();
  await page.getByRole('option', { name: '默认', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift'] } } } } }, expected_rev: 3 });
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
  expect(puts[0]!.expected_rev).toBe(2);
});

test('effort level read only', async ({ page }) => {
  await openProjects(page, undefined, { harnessCatalogs: effortCatalogs });
  expect((await seedProject(page, { butler: { ticket: { models: ['pi:fixture/swift:high'] } } }, 2, 4, 'workbench')).ok()).toBe(true);
  await clickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await projectSettingsTabs(page, 'workbench').getByRole('tab', { name: '管家', exact: true }).click();
  const models = section(page, '票管家');
  const row = models.locator('.pf-settings-candidates > li').first();
  await expect(row).toContainText('思考 高');
  await expect(row.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(row.locator('[data-picker]')).toHaveCount(0);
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
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift:high'] } } } } }, expected_rev: 2 });
  await expect(effort).toBeFocused();
  await expect(effort).toHaveText('Effort 高');
  await effort.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift'] } } } } }, expected_rev: 3 });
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
  expect(puts[0]).toEqual({ settings: { butler: { ticket: { models: ['claude:opus'] } } }, expected_rev: 2 });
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
  expect(puts[0]).toEqual({ settings: { butler: { ticket: { models: ['pi:fixture/swift:low', 'pi:fixture/swift:high'] } } }, expected_rev: 2 });
  await rows.nth(1).getByRole('button', { name: '删除 Fast Model · fixture · 思考 高' }).click();
  await page.getByRole('dialog', { name: '从票管家模型链删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { butler: { ticket: { models: ['pi:fixture/swift:low'] } } }, expected_rev: 3 });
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
  await expect(tabs.getByRole('tab')).toHaveText(['概况', '工作流', '管家', '记忆']);
  await tabs.getByRole('tab', { name: '工作流', exact: true }).click();
  const defaultSelect = detail(page).getByRole('combobox', { name: '工单执行工作流', exact: true });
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
  await build.getByRole('button', { name: '添加步骤模型', exact: true }).click();
  const addStep = build.getByRole('group', { name: '添加步骤模型', exact: true });
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).check();
  await addStep.getByRole('checkbox', { name: /^Gateway Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: {
    build: { models: ['pi:gateway-fixture/swift'] } } } } }, expected_rev: 2 });
});

test('workflow tab says when the project has no bound workspace', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: { list: [], cells: [], candidates: {} } });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByText('项目还没有绑定这台主机的工作空间。')).toBeVisible();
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
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链 · Gateway Model · gateway-fixture');
});

test('a step without models says only where it comes from when the host default chain is unread', async ({ page }) => {
  const unread = await openEmptyStep(page, {}, {});
  await expect(unread.locator('[data-follow]')).toHaveText('跟随主机默认链');
});

test('a step without models falls back to the Pi default model when the host default chain is empty', async ({ page }) => {
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: [] }] }, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链 · Pi 默认模型');
});

test('a step chain follows the host default, copies it on 单独设置, and deletes the key on 改回跟随', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] }, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链 · Gateway Model · gateway-fixture');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:gateway-fixture/swift'] } } } } }, expected_rev: 2 });
  await expect(build.locator('.pf-settings-candidates > li').first()).toContainText('Gateway Model');
  await build.getByRole('button', { name: '改回跟随', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: 3 });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链 · Gateway Model · gateway-fixture');
});

test('a stored empty chain says 单独设置，没有模型 and its consequence instead of looking like follow', async ({ page }) => {
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] },
    { workflows: { develop: { step: { build: { models: [] } } } } });
  await expect(build.getByText('单独设置，没有模型。不会回退到主机默认链，步骤会直接使用 Pi 默认模型。')).toBeVisible();
  await expect(build.locator('[data-follow]')).toHaveCount(0);
  await expect(build.getByRole('button', { name: '改回跟随', exact: true })).toBeVisible();
});

test('expanding an empty host default chain on a step adds a model and removing the last one returns to follow with the key deleted', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, { tiers: [{ id: 'default', name: 'default', candidates: [] }] }, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链 · Pi 默认模型');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect(build.getByText('还没选模型，现在仍跟随主机默认链。')).toBeVisible();
  await expect(build.getByText(/不会回退/)).toHaveCount(0);
  await build.getByRole('button', { name: '添加步骤模型', exact: true }).click();
  const add = build.getByRole('group', { name: '添加步骤模型', exact: true });
  await add.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await add.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:fixture/swift'] } } } } }, expected_rev: 2 });
  await build.getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('dialog', { name: '从步骤 build 删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: 3 });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链 · Pi 默认模型');
});

test('expanding an unread host default chain on a step adds a model and removing the last one returns to follow with the key deleted', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, {}, {});
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect(build.getByText('还没选模型，现在仍跟随主机默认链。')).toBeVisible();
  await expect(build.getByText(/不会回退/)).toHaveCount(0);
  await build.getByRole('button', { name: '添加步骤模型', exact: true }).click();
  const add = build.getByRole('group', { name: '添加步骤模型', exact: true });
  await add.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await add.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:fixture/swift'] } } } } }, expected_rev: 2 });
  await build.getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('dialog', { name: '从步骤 build 删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: 3 });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机默认链');
});

test('an undeclared stored empty-string param shows 空值 and is deleted in one click', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openEmptyStep(page, {}, { workflows: { develop: { step: { build: { params: { legacy: '' } } } } } });
  const legacy = build.getByLabel('legacy', { exact: true });
  await expect(legacy).toHaveValue('');
  await expect(legacy).toHaveAttribute('placeholder', '空值');
  await build.locator('.pf-set-row').filter({ hasText: 'legacy' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: {}, expected_rev: 2 });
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
  const described = await reviewMerge.getAttribute('aria-describedby');
  expect(described).toBeTruthy();
  await expect(page.locator(`[id="${described}"]`)).toContainText('不能同时开');
  await reviewMerge.click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]!.settings).toEqual({});
  await expect(step('review').getByRole('switch', { name: '人工合并', exact: true })).toHaveCount(0);
});

test('on a merge step 跳过这一步 and 人工合并 clear each other when turned on', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'merge', run: 'tool:merge' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: { develop: { step: { merge: { by: 'human' } } } } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  const puts = settingsPuts(page);
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const merge = detail(page).getByRole('region', { name: '步骤 merge', exact: true });
  await merge.getByRole('switch', { name: '跳过这一步', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { merge: { skip: true } } } } }, expected_rev: 2 });
  await expect(merge.getByRole('switch', { name: '人工合并', exact: true })).not.toBeChecked();
  await merge.getByRole('switch', { name: '人工合并', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { merge: { by: 'human' } } } } }, expected_rev: 3 });
  await expect(merge.getByRole('switch', { name: '跳过这一步', exact: true })).not.toBeChecked();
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
  await expect(step('build').locator('[data-follow]')).toHaveText('跟随主机默认链');
  await expect(step('build').getByLabel('audit', { exact: true })).toHaveAttribute('placeholder', 'on');
  await expect(step('build').locator('.pf-set-row').filter({ hasText: 'audit' }).locator('.pf-set-row-label')).toHaveText('audit');
  await detail(page).getByRole('button', { name: '步骤 publish', exact: true }).click();
  await expect(step('publish').getByRole('button', { name: '改回跟随', exact: true })).toBeVisible();
  await expect(step('publish').getByLabel('audit', { exact: true })).toHaveCount(1);
  await detail(page).getByRole('button', { name: '步骤 sync', exact: true }).click();
  await expect(step('sync').locator('[data-follow]')).toHaveCount(0);
  await expect(step('sync').getByRole('button', { name: '单独设置', exact: true })).toHaveCount(0);
  await expect(step('sync').getByLabel('audit', { exact: true })).toHaveCount(1);
  await detail(page).getByRole('button', { name: '步骤 synced', exact: true }).click();
  await expect(step('synced').locator('[data-follow]')).toHaveText('跟随主机默认链');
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
    params: { audit: '', legacy: 'x', mode: 'slow' } } } } } }, expected_rev: 2 });
  await legacy.fill('');
  await legacy.press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: '', mode: 'slow' } } } } } }, expected_rev: 3 });
  await audit.fill('off');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(3);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[2]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: 'off', mode: 'slow' } } } } } }, expected_rev: 4 });
  await audit.fill('');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(4);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[3]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { mode: 'slow' } } } } } }, expected_rev: 5 });
});

test('the auto-run switch says what it does and saves from its label', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork,
    tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] });
  expect((await seedProject(page, {}, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '管家', exact: true }).click();
  const project = section(page, '自动开跑');
  const auto = project.getByRole('switch', { name: '就绪工单自动开跑', exact: true });
  const described = await auto.getAttribute('aria-describedby');
  expect(described).toBeTruthy();
  await expect(page.locator(`[id="${described}"]`)).toContainText('有就绪工单时');
  await project.getByText('就绪工单自动开跑', { exact: true }).click();
  await expect(auto).toBeChecked();
});

test('a picked project is the only selected row; the AIHub row takes over when clicked or folded', async ({ page }, info) => {
  await openProjects(page);
  const hubs = nav(page);
  const hubRow = aihubRows(page).filter({ hasText: /^default/ });
  const fold = nav(page).getByRole('button', { name: 'AIHub default 的项目', exact: true });
  await expect(hubRow).toHaveAttribute('aria-pressed', 'true');
  await pickProject(page, 'polyforge');
  await expect(projectRow(page, 'polyforge')).toHaveAttribute('aria-pressed', 'true');
  await expect(hubRow).toHaveAttribute('aria-pressed', 'false');
  await expect(hubs.locator('[aria-pressed="true"]')).toHaveCount(1);
  await expect(hubs.locator('[aria-pressed="true"]')).toHaveText(/^polyforge/);
  await settings(page).screenshot({ path: info.outputPath('project-selected.png') });
  await hubRow.click();
  await expect(hubRow).toHaveAttribute('aria-pressed', 'true');
  await expect(projectRow(page, 'polyforge')).toHaveAttribute('aria-pressed', 'false');
  await expect(hubs.locator('[aria-pressed="true"]')).toHaveCount(1);
  await expect(hubs.locator('[aria-pressed="true"]')).toHaveText(/^default/);
  await clickProject(page, 'polyforge');
  await expect(hubRow).toHaveAttribute('aria-pressed', 'false');
  await fold.click();
  await expect(projectsOf(page)).toHaveCount(0);
  await expect(hubRow).toHaveAttribute('aria-pressed', 'true');
  await expect(hubs.locator('[aria-pressed="true"]')).toHaveCount(1);
  await settings(page).screenshot({ path: info.outputPath('group-folded-aihub-selected.png') });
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
  const defaultSelect = detail(page).getByRole('combobox', { name: '工单执行工作流', exact: true });
  await expect(defaultSelect.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 已安装', 'demo · 本地']);
  const select = detail(page).getByRole('combobox', { name: '配置步骤的工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['develop · 已安装', 'demo · 本地', 'broken · 本地']);
  await expect(select).toHaveValue('develop');
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: '步骤 review', exact: true })).toHaveCount(0);
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(build.getByRole('switch', { name: '跳过这一步', exact: true })).toBeChecked();
  await expect(build.getByLabel('mode', { exact: true })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '步骤 review', exact: true }).click();
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toHaveCount(0);
  const review = detail(page).getByRole('region', { name: '步骤 review', exact: true });
  await expect(review.getByRole('switch', { name: '人工合并', exact: true })).toBeChecked();
  await select.selectOption('demo');
  const demoBuild = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(demoBuild.getByRole('switch', { name: '跳过这一步', exact: true })).not.toBeChecked();
  await expect(demoBuild.getByLabel('mode', { exact: true })).toHaveValue('local');
  await demoBuild.getByRole('switch', { name: '跳过这一步', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: {
    develop: { step: { build: { models: ['pi:gateway-fixture/swift'], skip: true }, review: { by: 'human' } } },
    demo: { step: { build: { params: { mode: 'local' }, skip: true } } },
  } }, expected_rev: 2 });
  await select.selectOption('broken');
  await expect(detail(page).getByText('LANE.md 格式错误')).toBeVisible();
  await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toHaveCount(0);
  await expect(detail(page).getByRole('region', { name: /^步骤 / })).toHaveCount(0);
});

test('the default workflow is the first option with installed workflows before local ones', async ({ page }) => {
  const lanes = [workflowLane('audit', 'workspace', [{ id: 'check', run: 'session' }]),
    workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  const select = detail(page).getByRole('combobox', { name: '配置步骤的工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['develop · 已安装', 'audit · 本地']);
  await expect(select).toHaveValue('develop');
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
});

test('the workflow tab says when the workspace list could not be read instead of claiming no binding', async ({ page }) => {
  await page.route(url => url.pathname === '/api/workspaces', route =>
    route.fulfill({ status: 503, json: { error: '主机暂时无法读取工作空间。' } }));
  await openProjects(page, undefined, { workspaces: boundWork });
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expect(detail(page).getByText('无法读取工作空间。', { exact: true })).toBeVisible();
  await expect(detail(page).getByText('项目还没有绑定这台主机的工作空间。')).toHaveCount(0);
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
  await detail(page).getByRole('region', { name: '步骤 build', exact: true }).getByRole('switch', { name: '跳过这一步', exact: true }).click();
  await expect.poll(() => puts.length).toBe(3);
  expect(puts[2]!.settings).toEqual({});
  await expect(unavailable).toHaveCount(0);
});

test('a plain member reads default workflow and workflow overrides disabled, with no delete action', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
  const boundBench = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['workbench'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }], candidates: { default: [{ name: 'workbench' }] } };
  await openProjects(page, undefined, { workspaces: boundBench, lanes });
  expect((await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'workbench',
    settings: { default_workflow: 'develop', workflows: { develop: { step: { build: { skip: true }, ghost: { skip: true } } } } },
    settings_rev: 2, max_running: 4 } })).ok()).toBe(true);
  await clickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await projectSettingsTabs(page, 'workbench').getByRole('tab', { name: '工作流', exact: true }).click();
  const defaultSelect = detail(page).getByRole('combobox', { name: '工单执行工作流', exact: true });
  await expect(defaultSelect.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 已安装']);
  await expect(defaultSelect).toHaveValue('develop');
  await expect(defaultSelect).toBeDisabled();
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(build.getByRole('switch', { name: '跳过这一步', exact: true })).toBeDisabled();
  await expect(detail(page).locator('.pf-project-readonly')).toHaveCount(1);
  await expect(detail(page).locator('.pf-project-readonly')).toHaveText('只读：需要维护者（maintainer）权限才能修改项目设置。');
  const unavailable = detail(page).getByRole('list', { name: '本机不可用的设置', exact: true });
  await expect(unavailable.getByRole('listitem')).toHaveCount(1);
  await expect(unavailable.getByRole('listitem', { name: '本机不可用：develop/ghost', exact: true })).toContainText('本机不可用：develop/ghost');
  await expect(unavailable.getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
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
  const select = detail(page).getByRole('combobox', { name: '工单执行工作流', exact: true });
  await expect(detail(page).getByRole('button', { name: '说明：没指定工作流的工单用它。', exact: true })).toBeVisible();
  const described = await select.getAttribute('aria-describedby');
  expect(described).toBeTruthy();
  await expect(page.locator(`[id="${described}"]`)).toContainText('没指定工作流的工单用它');
  await expect(select.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 已安装', 'epic · 已安装', 'demo · 本地']);
  await expect(select).toHaveValue('demo');
  await select.selectOption('');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]!.expected_rev).toBe(2);
  const cleared = puts[0]!.settings as Record<string, unknown>;
  expect(cleared).toEqual({ workflows: seeded.workflows });
  expect('default_workflow' in cleared).toBe(false);
  await select.selectOption('epic');
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]!.expected_rev).toBe(3);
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
  const select = detail(page).getByRole('combobox', { name: '工单执行工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 已安装', 'demo · 本地', 'ghost · 本机不可用']);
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
  const select = detail(page).getByRole('combobox', { name: '工单执行工作流', exact: true });
  await expect(select.locator('option')).toHaveText(['默认（内置 develop）', 'develop · 已安装', 'broken · 本机不可用']);
  await expect(select).toHaveValue('broken');
});

test('the workflow tab stays usable at 390 wide: the graph scrolls inside the page and nothing sticks out', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' },
    { id: 'merge', run: 'tool:merge' }, { id: 'publish', run: 'tool:publish' }]),
    workflowLane('demo', 'workspace', [{ id: 'work', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  await pickProject(page, 'polyforge');
  await projectSettingsTabs(page).getByRole('tab', { name: '工作流', exact: true }).click();
  await expectDefaultWorkflowControlFits(page);
  await expect(detail(page).getByRole('img', { name: '主路径与返工' })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const graph = content.querySelector('.wf-graph-scroll')!;
    return { pageOverflow: content.scrollWidth - content.clientWidth,
      graphOverflowX: getComputedStyle(graph).overflowX,
      graphFits: graph.getBoundingClientRect().right <= content.getBoundingClientRect().right + 1 };
  });
  expect(fit).toEqual({ pageOverflow: 0, graphOverflowX: 'auto', graphFits: true });
  await settings(page).screenshot({ path: info.outputPath('workflow-tab-390.png') });
});

test('the project tabs sit one step below the project facts, with before and after screenshots', async ({ page }, info) => {
  await openProject(page);
  const roleRow = detail(page).locator('.pf-set-row', { hasText: '我的角色' });
  const tabs = projectSettingsTabs(page);
  const [roleBox, tabBox] = await Promise.all([roleRow.boundingBox(), tabs.boundingBox()]);
  expect(Math.round(tabBox!.y - (roleBox!.y + roleBox!.height))).toBe(17);
  await settings(page).screenshot({ path: info.outputPath('project-spacing-after.png') });
  await tabs.evaluate(element => element.classList.remove('pf-projects-tabs'));
  const beforeBox = await tabs.boundingBox();
  expect(Math.round(beforeBox!.y - (roleBox!.y + roleBox!.height))).toBe(1);
  await settings(page).screenshot({ path: info.outputPath('project-spacing-before.png') });
});

test('a plain member sees stored chains read-only: no 改回跟随 or delete buttons, and params read-only', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on' })];
  const boundBench = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['workbench'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }], candidates: { default: [{ name: 'workbench' }] } };
  await openProjects(page, undefined, { workspaces: boundBench, lanes });
  expect((await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'workbench',
    settings: { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } },
      butler: { ticket: { models: ['pi:fixture/swift'] } } }, settings_rev: 2, max_running: 4 } })).ok()).toBe(true);
  await clickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await expect(detail(page).locator('.pf-project-readonly')).toHaveCount(1);
  await projectSettingsTabs(page, 'workbench').getByRole('tab', { name: '管家', exact: true }).click();
  const project = section(page, '票管家');
  await expect(project.locator('.pf-settings-candidates').getByRole('listitem')).toHaveCount(1);
  await expect(project.getByRole('button', { name: '改回跟随', exact: true })).toHaveCount(0);
  await expect(project.getByRole('button', { name: /^删除 / })).toHaveCount(0);
  await projectSettingsTabs(page, 'workbench').getByRole('tab', { name: '工作流', exact: true }).click();
  const build = detail(page).getByRole('region', { name: '步骤 build', exact: true });
  await expect(build.getByLabel('audit', { exact: true })).toHaveValue('off');
  await expect(build.getByLabel('audit', { exact: true })).toHaveAttribute('readonly', '');
  await expect(build.getByRole('button', { name: '单独设置', exact: true })).toHaveCount(0);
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
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } } }, expected_rev: 2 });
  await build.locator('.pf-set-row').filter({ hasText: 'audit' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: 3 });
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

test('project tabs fit 390 under phone styling and .pf-set-link buttons keep a 44px tap target', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
  await openProjects(page, undefined, { workspaces: boundWork, lanes });
  expect((await seedProject(page, { workflows: { develop: { step: { build: {
    models: ['pi:fixture/swift'], params: { audit: 'off' } } } } },
    butler: { ticket: { models: ['pi:fixture/swift'] },
      file: [{ lane: 'develop', goal: '修 bug', count: ['bug'], min: 1, every_minutes: 60 }] } }, 2)).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await expect(projectSettingsTabs(page)).toBeVisible();
  await settings(page).evaluate(dialog => dialog.setAttribute('data-phone', 'true'));
  const tabs = projectSettingsTabs(page);
  for (const name of ['概况', '工作流', '管家', '记忆']) {
    await tabs.getByRole('tab', { name, exact: true }).click();
    if (name === '工作流') await expect(detail(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
    if (name === '管家') await expect(section(page, '票管家')).toBeVisible();
    const overflow = await settings(page).evaluate(dialog => {
      const content = dialog.querySelector('.pf-settings-content')!;
      return content.scrollWidth - content.clientWidth;
    });
    expect(overflow).toBe(0);
    const heights = await detail(page).locator('.pf-set-link').evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
    for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
  }
});

test('a plain member reads project settings disabled with a maintainer note; workspace binding jumps to the project page', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  await clickProject(page, 'workbench');
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  const concurrency = detail(page).getByRole('textbox', { name: '最大并发', exact: true });
  await expect(concurrency).toHaveAttribute('readonly', '');
  await expect(detail(page).locator('.pf-project-readonly')).toHaveCount(1);
  await expect(detail(page).locator('.pf-project-readonly')).toHaveText('只读：需要维护者（maintainer）权限才能修改项目设置。');
  await projectSettingsTabs(page, 'workbench').getByRole('tab', { name: '管家', exact: true }).click();
  await expect(section(page, '自动开跑').getByRole('switch', { name: /就绪工单自动开跑/ })).toBeDisabled();
  await expect(section(page, '票管家').getByRole('button', { name: '单独设置', exact: true })).toHaveCount(0);
  await expect(section(page, '票管家').getByRole('button', { name: '添加票管家模型', exact: true })).toHaveCount(0);
  // 工作空间 › 项目绑定 › 项目设置 › opens this project's page.
  await goToSettings(page, '工作空间');
  const workDetail = settings(page).getByRole('region', { name: '工作空间详情', exact: true });
  await workDetail.getByRole('tab', { name: '项目绑定', exact: true }).click();
  const cell = workDetail.getByRole('region', { name: 'AIHub default', exact: true });
  await cell.locator('.pf-inline-check-row').filter({ hasText: 'polyforge' }).getByRole('button', { name: 'polyforge 的项目设置 ›', exact: true }).click();
  await expect(projectSettingsTabs(page)).toBeVisible();
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
});

const brokenSettings = { butler: { auto_run: true, project: { models: ['pi:fixture/swift'] } }, memory_policy: { record: ['bug'] }, old: 1 };
const problem = (page: Page) => detail(page).getByRole('region', { name: '项目设置有问题', exact: true });
const clearKeys = (page: Page) => problem(page).getByRole('button', { name: '清掉这几项', exact: true });
const shotAt = async (page: Page, name: string) => {
  if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: `${process.env.SETTINGS_SHOTS}/${name}.png`, animations: 'disabled' });
};

test('settings with unknown keys open with those keys named; the button removes only them and the page is normal again', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, brokenSettings, 2)).ok()).toBe(true);
  const puts = settingsPuts(page);
  await pickProject(page, 'polyforge');
  await expect(problem(page).getByRole('list', { name: '不认识的项', exact: true }).getByRole('listitem')).toHaveText(['butler.project', 'old']);
  await expect(problem(page)).toContainText('修好之前这个项目的工单不会开跑');
  await projectSettingsTabs(page).getByRole('tab', { name: '记忆', exact: true }).click();
  await expect(detail(page).getByLabel('记忆记录', { exact: true })).toHaveCount(0);
  await shotAt(page, 'settings-unknown-1280');
  expect(puts).toEqual([]);
  await clearKeys(page).click();
  await expect(problem(page)).toHaveCount(0);
  await expect(detail(page).getByLabel('记忆记录', { exact: true })).toHaveValue('bug');
  expect(puts).toEqual([{ settings: { butler: { auto_run: true }, memory_policy: { record: ['bug'] } }, expected_rev: 2 }]);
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
  await expect(problem(page).getByRole('listitem')).toHaveText(['butler.project']);
  await shotAt(page, 'settings-stale-1280');
  expect(puts.map(put => put.expected_rev)).toEqual([2]);
  await clearKeys(page).click();
  await expect(problem(page)).toHaveCount(0);
  await expect(detail(page).getByText('项目设置已被他人修改')).toHaveCount(0);
  expect(puts[1]).toEqual({ settings: { butler: {}, default_workflow: 'epic' }, expected_rev: 7 });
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
  await expect(detail(page).getByLabel('记忆记录', { exact: true })).toHaveValue('bug');
  await expect(problem(page)).toHaveCount(0);
  await detail(page).getByLabel('记忆记录', { exact: true }).fill('bug\nfact');
  await detail(page).getByLabel('记忆记录', { exact: true }).press('Enter');
  await expect.poll(() => puts.map(put => put.expected_rev)).toEqual([2, 3]);
  await expect(detail(page).getByText('项目设置已被他人修改')).toHaveCount(0);
});

test('a known key with an invalid value is named without a button; a plain member reads the unknown keys and gets no button', async ({ page }) => {
  await openProjects(page, undefined, { workspaces: boundWork });
  expect((await seedProject(page, { butler: { auto_run: 'yes' }, old: 1 }, 2)).ok()).toBe(true);
  expect((await seedProject(page, brokenSettings, 2, 4, 'workbench')).ok()).toBe(true);
  await pickProject(page, 'polyforge');
  await expect(problem(page)).toContainText('没有写或值不合法：butler.auto_run。这一项改好之后，才能清掉不认识的项。');
  await expect(problem(page).getByRole('listitem')).toHaveText(['old']);
  await expect(clearKeys(page)).toHaveCount(0);
  await shotAt(page, 'settings-invalid-1280');
  await clickProject(page, 'workbench');
  await expect(problem(page).getByRole('listitem')).toHaveText(['butler.project', 'old']);
  await expect(clearKeys(page)).toHaveCount(0);
  await expect(detail(page).locator('.pf-project-readonly')).toBeVisible();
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
