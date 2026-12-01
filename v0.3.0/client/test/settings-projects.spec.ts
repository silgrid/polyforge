// carries: v0.3.0/client/src/renderer/settings/SettingsProjects.tsx, v0.3.0/client/src/renderer/settings/projects-client.ts, v0.3.0/client/src/renderer/settings/settings-projects.css, v0.3.0/client/src/renderer/settings/SettingsPolyforge.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '项目列表', exact: true });
const group = (page: Page, profile = 'default') => nav(page).getByRole('region', { name: `AIHub ${profile}`, exact: true });
const projectRow = (page: Page, name: string, profile = 'default') => group(page, profile).getByRole('button', { name: new RegExp(`^${name}`) });
const detail = (page: Page) => settings(page).getByRole('region', { name: '项目详情', exact: true });
const memberList = (page: Page) => detail(page).getByRole('list', { name: '成员列表', exact: true });
const member = (page: Page, name: string) => memberList(page).getByRole('listitem', { name, exact: true });
const roleSelect = (page: Page, name: string) => member(page, name).getByRole('combobox', { name: `${name} 的角色`, exact: true });
type Trace = { method: string; pathname: string; action?: string }[];

async function reset(page: Page, projects?: Record<string, unknown>) {
  expect((await page.request.post('/__fixture/reset', { data: projects ? { projects } : {} })).ok()).toBe(true);
}

async function openProjects(page: Page, projects?: Record<string, unknown>) {
  await reset(page, projects);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Polyforge', exact: true }).click();
  const tabs = settings(page).getByRole('navigation', { name: 'Polyforge 配置' }).getByRole('button');
  await expect(tabs).toHaveText(['AIHub', '项目', '工作空间', 'Workflow']);
  await tabs.filter({ hasText: '项目' }).click();
  await expect(settings(page).getByRole('heading', { name: '项目', exact: true })).toBeVisible();
}

async function writes(page: Page) {
  const trace: Trace = await (await page.request.get('/__fixture/trace')).json();
  return trace.filter(call => call.pathname === '/api/settings/projects' && call.method === 'POST').map(call => call.action);
}

async function expectRole(select: Locator, role: string) {
  await expect(select.locator('option:checked')).toHaveText(role);
}

test.use({ viewport: { width: 1280, height: 900 } });

test('lists each AIHub\'s projects in a 240px column and shows a project\'s members with their type and role', async ({ page }) => {
  await openProjects(page);
  const head = group(page).getByRole('heading');
  await expect(head).toContainText('default（默认 AIHub）');
  await expect(head).toContainText('以 张三 身份');
  await expect(projectRow(page, 'polyforge')).toContainText('维护者 · 3 名成员');
  await expect(projectRow(page, 'workbench')).toContainText('可写 · 3 名成员');
  const width = await nav(page).evaluate(element => element.getBoundingClientRect().width);
  // The list column is 240px wide (its 16px gutter is padding inside it).
  expect(Math.round(width)).toBe(240);

  // The first project shows until another is picked.
  await expect(projectRow(page, 'polyforge')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(detail(page).getByText('主仓库')).toBeVisible();
  await expect(detail(page).getByRole('heading', { name: '成员（3）' })).toBeVisible();
  await expect(member(page, '张三')).toContainText('张三（我）');
  await expect(member(page, '张三')).toContainText('usr_me · 人');
  await expect(member(page, 'build-bot')).toContainText('usr_bot · 机器');
  await expectRole(roleSelect(page, '李四'), '可写');
  await expect(detail(page).getByText('成员变动最多两分钟后同步到团队消息的联系人。')).toBeVisible();
});

test('a plain member reads the member list only: no role menus, no remove, no add', async ({ page }) => {
  await openProjects(page);
  await projectRow(page, 'workbench').click();
  await expect(detail(page).getByRole('heading', { name: 'workbench', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('note')).toHaveText('你在此项目是「可写」成员，只能查看成员列表。');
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
  const form = group(page).getByRole('group', { name: '在 default 新建项目' });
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
  await expect(projectRow(page, 'demo')).toContainText('维护者 · 1 名成员');
  await expect(projectRow(page, 'demo')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { name: 'demo', exact: true })).toBeVisible();
  await expect(detail(page).getByText('试验项目')).toBeVisible();
  await expectRole(roleSelect(page, '张三'), '维护者');
  expect(await writes(page)).toEqual(['create', 'create']);
});

test('adds a member with the user picker: people only, a shared name shows its id, members are greyed', async ({ page }) => {
  await openProjects(page);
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
  await expect(projectRow(page, 'polyforge')).toContainText('维护者 · 4 名成员');
  expect(await writes(page)).toEqual(['member-add']);
});

test('changes a role at once and removes a member after a confirmation', async ({ page }) => {
  await openProjects(page);
  await roleSelect(page, '李四').selectOption({ label: '维护者' });
  await expect(member(page, '李四').getByRole('status', { name: '已保存' })).toBeVisible();
  await expectRole(roleSelect(page, '李四'), '维护者');

  await member(page, 'build-bot').getByRole('button', { name: '移除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '从项目移除 build-bot？' });
  await expect(confirm).toContainText('对应主机将无法再认领此项目的工单。');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(member(page, 'build-bot')).toBeVisible();
  expect(await writes(page)).toEqual(['member-role']);

  await member(page, 'build-bot').getByRole('button', { name: '移除', exact: true }).click();
  await page.getByRole('dialog', { name: '从项目移除 build-bot？' }).getByRole('button', { name: '确认移除' }).click();
  await expect(member(page, 'build-bot')).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: '成员（2）' })).toBeVisible();
  expect(await writes(page)).toEqual(['member-role', 'member-remove']);
});

test('the last maintainer can be neither removed nor demoted, and AIHub\'s own refusal shows too', async ({ page }) => {
  await openProjects(page);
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
  await expect(group(page, 'stopped').getByRole('status')).toContainText('此 AIHub 当前未运行，无法读取项目。');
  // The old AIHub's admin still reads its projects, read-only and by user id.
  await expect(detail(page).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(memberList(page).getByRole('combobox')).toHaveCount(0);
  await expect(member(page, 'usr_me')).toContainText('usr_me · 类型未知');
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

test('fits at 1280x800 with the new-project and add-member groups open', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openProjects(page);
  await expectFits(page, 'list and detail');
  await group(page).getByRole('button', { name: '新建项目', exact: true }).click();
  await group(page).getByLabel('项目名', { exact: true }).fill('a-very-long-project-name-of-forty-chars');
  await expectFits(page, 'new project');
  await page.screenshot({ path: info.outputPath('new-project.png') });
  await detail(page).getByRole('button', { name: '添加成员', exact: true }).click();
  await detail(page).getByLabel('用户', { exact: true }).fill('李');
  await expect(detail(page).getByRole('group', { name: '搜索结果' }).getByRole('radio')).toHaveCount(2);
  await expectFits(page, 'add member');
  await page.screenshot({ path: info.outputPath('add-member.png') });
});
