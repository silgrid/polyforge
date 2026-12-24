// carries: apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings/DesktopMenu.tsx, apps/desktop/src/renderer/settings/nav.tsx, apps/desktop/src/renderer/settings-view.css, packages/ui/src/kit/settings/ui.tsx, packages/ui/src/kit/settings/layout.tsx, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/hub/SettingsProjects.tsx, packages/ui/src/workspace/SettingsWorkspaces.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { aihubRows, expectSettingsPage, goToSettings, openSettingsGroup, pickSettings, settingsDialog as settings, settingsGroup, settingsHead,
  settingsNav as nav, settingsPage, settingsTab, settingsTabs } from './settings-nav.ts';
import type { SettingsGroup } from './settings-nav.ts';

// 设置 on a desktop: the menu's groups, one open at a time, and the pages of its objects: a title line, tabs, the body.

const cell = (id: string, state = 'serving') => ({ id, name: id, state, server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8, workspaces: [] });
const project = (name: string) => ({ name, members: [['usr_me', 'maintainer']], repos: [] });
const data = {
  harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } },
  settings: { cells: [cell('default'), cell('team', 'degraded')], canAddCells: true, canWriteCells: true },
  projects: { cells: [
    { profile: 'default', state: 'serving', server: 'https://default.example.test', me: 'usr_me', projects: [project('alpha'), project('beta')] },
    { profile: 'team', state: 'serving', server: 'https://team.example.test', me: 'usr_root', projects: [project('gamma'), project('delta'), project('zeta')] },
  ] },
  workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['alpha'] }, { profile: 'team', projects: ['delta'] }] },
      { path: '/fixture/old', name: 'old', bindings: [], disabled: true }],
    unregistered: [{ path: '/fixture/legacy', profile: 'default', projects: ['docs'] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'team', state: 'serving', configHash: 'sha-2' }],
    candidates: { default: [{ name: 'alpha' }, { name: 'beta' }], team: [{ name: 'gamma' }, { name: 'delta' }, { name: 'zeta' }] },
  },
};

async function open(page: Page, fixture: object = data) {
  expect((await page.request.post('/__fixture/reset', { data: fixture })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
}
const current = (page: Page) => nav(page).locator('[aria-current="page"]');
/** The menu's buttons, top to bottom. */
const rows = (page: Page) => nav(page).getByRole('button');
const heads = ['界面', '主机', 'Harness', 'AIHub', '工作空间'] as const;

test.use({ viewport: { width: 1280, height: 800 } });

test('one group of the menu is open at a time, the shown page\'s first; closing it leaves the page', async ({ page }) => {
  await open(page);
  await expect(rows(page)).toHaveText(['界面', '外观', '使用偏好', '终端', '主机', 'Harness', 'AIHub', '', '工作空间', '', '帮助与反馈']);
  await expect(current(page)).toHaveText('外观');
  const objects = { 界面: ['外观', '使用偏好', '终端'], 主机: ['此主机', '健康检查', 'Git 与 GitHub', '对外访问'],
    Harness: ['Pi', 'Claude Code', 'Antigravity'], AIHub: ['default', 'team'], 工作空间: ['work', 'old', '未登记的映射'] };
  for (const group of [...heads.slice(1), heads[0]]) {
    await settingsHead(page, group).click();
    for (const other of heads) await expect(settingsHead(page, other), other).toHaveAttribute('aria-expanded', String(other === group));
    await expect(settingsGroup(page, group).locator('[data-level="1"]')).toHaveText(objects[group]);
    await expect(nav(page).locator('[data-level="1"]')).toHaveCount(objects[group].length);
    // Opening a group shows no other page.
    await expect(settingsPage(page).getByRole('heading', { name: '外观', level: 2 })).toBeVisible();
  }
  await settingsHead(page, '界面').click();
  await expect(nav(page).locator('[data-level]')).toHaveCount(0);
  await expect(settingsPage(page).getByRole('heading', { name: '外观', level: 2 })).toBeVisible();
  // No arrow: the only icons are the two ＋.
  for (const group of heads) await expect(settingsHead(page, group).locator('svg'), group).toHaveCount(1);
  await settingsHead(page, '主机').click();
  await expect(nav(page).locator('[data-level] svg')).toHaveCount(0);
  await settingsHead(page, '主机').click();
  // 帮助与反馈 has nothing under it: it is its page, and leaves no group open.
  await goToSettings(page, '终端');
  await goToSettings(page, '帮助与反馈');
  await expectSettingsPage(page, '帮助与反馈');
  await expect(nav(page).locator('[data-level]')).toHaveCount(0);
});

test('an AIHub shows the projects a workspace here uses, the rest on asking; another AIHub takes their place', async ({ page }) => {
  await open(page);
  const under = nav(page).locator('[data-level="2"]');
  // The AIHub not serving marks its group while that is closed, and its row while it is open.
  await expect(settingsHead(page, 'AIHub')).toHaveAccessibleDescription('状态异常');
  await openSettingsGroup(page, 'AIHub');
  await expect(settingsHead(page, 'AIHub')).toHaveAccessibleDescription('');
  await expect(aihubRows(page).filter({ hasText: 'team' })).toHaveAccessibleDescription('状态异常');
  await expect(under).toHaveCount(0);
  await pickSettings(page, 'AIHub', 'team');
  await expect(under).toHaveText(['delta', '其余 2 个']);
  await under.last().click();
  await expect(under).toHaveText(['delta', 'gamma', 'zeta', '收起']);
  await expect(under.last()).toBeFocused();
  await pickSettings(page, 'AIHub', 'zeta');
  await expect(current(page)).toHaveText(['zeta']);
  await expect(settingsPage(page).getByRole('heading', { name: 'zeta', level: 2 })).toBeVisible();
  // Folded again, the project shown stays in the list.
  await under.last().click();
  await expect(under).toHaveText(['delta', 'zeta', '其余 2 个']);
  await pickSettings(page, 'AIHub', 'default');
  await expect(current(page)).toHaveText(['default']);
  await expect(under).toHaveText(['alpha', '其余 1 个']);
});

test('「＋」 on AIHub and 工作空间 opens their add forms; Esc goes back to the AIHub shown before', async ({ page }) => {
  await open(page);
  await pickSettings(page, 'AIHub', 'team');
  await nav(page).getByRole('button', { name: '添加 AIHub', exact: true }).click();
  const form = settingsPage(page).getByRole('group', { name: '添加 AIHub', exact: true });
  await expect(form.getByLabel('名称', { exact: true })).toBeFocused();
  await expect(settingsPage(page).getByRole('heading', { name: '添加 AIHub', level: 2 })).toBeVisible();
  await expect(settingsTabs(page)).toHaveCount(0);
  await expect(current(page)).toHaveAccessibleName('添加 AIHub');
  await page.keyboard.press('Escape');
  await expect(settings(page)).toBeVisible();
  await expect(current(page)).toHaveText('team');
  // From another group's page it opens 添加 AIHub's own group.
  await goToSettings(page, '外观');
  await nav(page).getByRole('button', { name: '添加 AIHub', exact: true }).click();
  await expect(settingsHead(page, 'AIHub')).toHaveAttribute('aria-expanded', 'true');
  await expect(form).toBeVisible();
  await nav(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(settingsHead(page, '工作空间')).toHaveAttribute('aria-expanded', 'true');
  await expect(current(page)).toHaveAccessibleName('添加工作空间');
  await expect(settingsPage(page).getByRole('heading', { name: '添加工作空间', level: 2 })).toBeVisible();
  await expect(settingsPage(page).getByRole('navigation', { name: '路径' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(1);
});

test('a host that reports no advanced settings says so on 高级', async ({ page }) => {
  await open(page);
  await pickSettings(page, '主机', '此主机');
  await settingsTab(page, '高级').click();
  await expect(settingsPage(page).getByText('主机没有报告高级设置。', { exact: true })).toBeVisible();
});

test('the menu works from the keyboard: a closed group\'s objects are no stop, and the row used keeps the focus', async ({ page }) => {
  await open(page);
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent);
  await settingsHead(page, '界面').focus();
  const stops = [await focused()];
  for (let step = 0; step < 10; step++) {
    await page.keyboard.press('Tab');
    stops.push(await focused());
  }
  expect(stops).toEqual(['界面', '外观', '使用偏好', '终端', '主机', 'Harness', 'AIHub', '添加 AIHub', '工作空间', '添加工作空间', '帮助与反馈']);
  await settingsHead(page, 'Harness').focus();
  await page.keyboard.press('Enter');
  await expect(settingsHead(page, 'Harness')).toHaveAttribute('aria-expanded', 'true');
  await expect(settingsHead(page, 'Harness')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(settingsPage(page).getByRole('heading', { name: /^Claude Code/, level: 2 })).toBeVisible();
  await expect(current(page)).toHaveText('Claude Code');
  await expect(current(page)).toBeFocused();
  // The mouse leaves it there too.
  await settingsGroup(page, 'Harness').getByRole('button', { name: 'Pi', exact: true }).click();
  await expect(settingsPage(page).getByRole('heading', { name: /^Pi/, level: 2 })).toBeVisible();
  await expect(current(page)).toBeFocused();
});

test('an object\'s tabs: ← and → go through them, and the next object of its kind opens on the same one', async ({ page }) => {
  await open(page);
  await pickSettings(page, 'AIHub', 'team');
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '用户', '高级']);
  await settingsTab(page, '项目').focus();
  await page.keyboard.press('ArrowRight');
  await expect(settingsTab(page, '连接')).toBeFocused();
  await expect(settingsTab(page, '连接')).toHaveAttribute('aria-selected', 'true');
  await expect(settingsPage(page).getByRole('textbox', { name: '地址', exact: true })).toBeVisible();
  // Away and back, on another AIHub.
  await goToSettings(page, '外观');
  await pickSettings(page, 'AIHub', 'default');
  await expect(settingsTab(page, '连接')).toHaveAttribute('aria-selected', 'true');
  // 用户 is an admin's: an AIHub without it shows its first tab.
  await pickSettings(page, 'AIHub', 'team');
  await settingsTab(page, '用户').click();
  await pickSettings(page, 'AIHub', 'default');
  await expect(settingsTab(page, '项目')).toHaveAttribute('aria-selected', 'true');
});

/** A host long in use: eight Pi connections, forty models in one and in each Harness's own list, thirty sub-agent types. */
const many = <T>(count: number, row: (index: number) => T) => Array.from({ length: count }, (_, index) => row(index));
const manyModels = many(40, index => ({ id: `model-${index}`, name: `Model ${index}`, contextTokens: 200_000, imageInput: true, reasoning: true, efforts: ['low', 'high'] }));
const manyConnections = many(8, index => ({ id: `connection-${index}`, version: 'v1', name: `gateway-${index}`, harness: 'pi', authentication: 'third-party',
  protocol: 'openai-completions', address: `https://gateway-${index}.example.test/v1`, hasApiKey: true, models: index ? manyModels.slice(0, 1) : manyModels }));
const chain = { value: 'default', options: [{ value: 'default', label: '主机默认回退链' }], effective: { kind: 'chain', model: 'gateway/model', label: 'Model 1 · gateway-1' } };
const manyTypes = {
  harnesses: { pi: { enabled: true, limit: { value: 8, min: 1, max: 32, default: 8 }, model: chain },
    claude: { enabled: true, limit: { value: null, min: 1, max: 32, native: 20 }, model: chain } },
  types: { dir: '/fixture/agents', truncated: false, builtins: [{ name: 'explore', description: '只读查找' }], thinking: ['low'], tools: { pi: ['read'], claude: ['Read'] },
    items: many(30, index => ({ file: `/fixture/agents/type-${index}.md`, name: `type-${index}`, valid: true, errors: [], harnesses: { pi: { label: 'Pi', model: '跟随' }, claude: { label: 'Claude Code', model: '跟随' } },
      fields: { name: `type-${index}`, description: '审查改动', prompt: 'x', model: 'inherit', piTools: ['read'], claudeTools: ['Read'] } })) },
};
const inUse = { ...data, settings: { ...data.settings, harnessCatalogs: { pi: manyModels.map(model => ({ ...model, provider: 'native' })), claude: manyModels },
  piAuthorizations: many(6, index => ({ provider: `provider-${index}`, method: index % 2 ? 'oauth' : 'api-key' })) } };

test('every object\'s page has no way back, one title and no scrolling as a whole', async ({ page }) => {
  test.setTimeout(120_000);
  await page.route('**/api/settings/connections', route => route.fulfill({ json: { connections: manyConnections } }));
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: manyTypes }));
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults: [] } }));
  await open(page, inUse);
  const objects: [SettingsGroup, string, string[]][] = [
    ['界面', '外观', []], ['界面', '使用偏好', []], ['界面', '终端', []],
    ['主机', '此主机', ['概况', '运行', '默认模型', '高级']], ['主机', '健康检查', []],
    ['主机', 'Git 与 GitHub', ['提交身份', 'GitHub']], ['主机', '对外访问', []],
    ['Harness', 'Pi', ['安装与登录', '模型', '默认值', '子代理', '环境变量', 'AGENTS.md']],
    ['Harness', 'Claude Code', ['安装与登录', '模型', '默认值', '子代理', '环境变量', 'AGENTS.md']],
    // Not installed: the install card alone.
    ['Harness', 'Antigravity', []],
    ['AIHub', 'team', ['项目', '连接', '用户', '高级']], ['AIHub', 'delta', ['概况', '工作流', '记忆', '成员']],
    ['工作空间', 'work', ['项目', '基本信息', '维护']], ['帮助与反馈', '帮助与反馈', []],
  ];
  const long: string[] = [];
  for (const [group, name, tabs] of objects) {
    await pickSettings(page, group, name);
    await expect(current(page)).toHaveText(name);
    await expect(settingsTabs(page)).toHaveText(tabs);
    for (const tab of tabs.length ? tabs : ['']) {
      if (tab) await settingsTab(page, tab).click();
      await expect(settingsPage(page).getByText(/^正在(读取|检查)/).filter({ visible: true })).toHaveCount(0);
      await expect(settings(page).getByRole('button', { name: /^返回/ })).toHaveCount(0);
      await expect(settingsPage(page).getByRole('heading', { level: 2 })).toHaveCount(1);
      const sources = tab === '模型' && name === 'Pi' ? ['gateway-0', '内置', 'gateway-1'] : [''];
      for (const source of sources) {
        if (source) await settingsPage(page).getByRole('radio', { name: source, exact: true }).check();
        const over = await settings(page).locator('.pf-settings-content').evaluate(node => node.scrollHeight - node.clientHeight);
        if (over > 0) long.push(`${name} ${tab} ${source}`.trim());
      }
    }
  }
  expect(long).toEqual([]);
});

/** A host that takes the AIHub `team-dev` once `answer` is called, with one project on it. */
async function addable(page: Page) {
  const added = cell('team-dev'), listed = [...data.settings.cells];
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/settings', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { ...data.settings, cells: listed } }) : route.fallback());
  await page.route('**/api/settings/projects', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const body = await (await route.fetch()).json();
    if (listed.includes(added)) body.cells.push({ profile: 'team-dev', state: 'serving', canCreate: true, projects: [{ id: 'prj_new', name: 'newproj',
      status: 'active', myRole: 'maintainer', memberCount: 1, canManage: true, maxRunning: 8 }] });
    await route.fulfill({ json: body });
  });
  await page.route('**/api/settings/config', async route => {
    await held;
    listed.push(added);
    await route.fulfill({ json: { cell: added } });
  });
  return () => answer();
}
async function addHub(page: Page) {
  await nav(page).getByRole('button', { name: '添加 AIHub', exact: true }).click();
  await settingsPage(page).getByLabel('名称', { exact: true }).fill('team-dev');
  await settingsPage(page).getByLabel('地址', { exact: true }).fill('https://hub.example.test');
  await settingsPage(page).getByLabel('密钥', { exact: true }).fill('fixture-key');
  await settingsPage(page).getByRole('button', { name: '连接', exact: true }).click();
}

test('an AIHub just added shows its projects', async ({ page }) => {
  const answer = await addable(page);
  await open(page);
  await addHub(page);
  answer();
  await expect(settingsPage(page).getByRole('heading', { name: /^team-dev/, level: 2 })).toBeVisible();
  await expect(settingsPage(page).getByRole('combobox', { name: 'newproj 的工作空间', exact: true })).toBeVisible();
});

test('an AIHub added while another page shows is told of, not gone to', async ({ page }) => {
  const answer = await addable(page);
  await open(page);
  await addHub(page);
  await pickSettings(page, '界面', '终端');
  answer();
  await expect(page.getByText('已添加 AIHub team-dev。', { exact: true })).toBeVisible();
  await expect(settingsPage(page).getByRole('heading', { name: '终端', level: 2 })).toBeVisible();
  await openSettingsGroup(page, 'AIHub');
  await expect(aihubRows(page)).toHaveText(['default', 'team', 'team-dev']);
});

test('an AIHub that could not be added while another page shows is told of with the reason', async ({ page }) => {
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/settings/config', async route => {
    await held;
    await route.fulfill({ status: 422, json: { error: 'refused' } });
  });
  await open(page);
  await addHub(page);
  await pickSettings(page, '界面', '终端');
  answer();
  await expect(page.getByRole('alert').filter({ hasText: '添加 AIHub team-dev 出错：主机拒绝了此配置，请检查 AIHub ID、地址和密钥。' })).toBeVisible();
  if (process.env.RUN_PANE_SHOTS) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/settings-add-failed.png` });
  await expect(settingsPage(page).getByRole('heading', { name: '终端', level: 2 })).toBeVisible();
});

test('a menu row\'s title is its whole name, and an unregistered mapping names its button once', async ({ page }) => {
  const long = '一个名字特别特别长的工作空间用来看会不会撑破左边的菜单';
  await open(page, { ...data, workspaces: { ...data.workspaces, list: [{ path: '/fixture/long', name: long, bindings: [] }, ...data.workspaces.list] } });
  await openSettingsGroup(page, '工作空间');
  await expect(settingsGroup(page, '工作空间').getByText(long, { exact: true })).toHaveAttribute('title', long);
  await expect(settingsGroup(page, '工作空间').getByText('old', { exact: true })).toHaveAttribute('title', 'old（已停用）');
  await pickSettings(page, '工作空间', '未登记的映射');
  await expect(settingsPage(page).getByText('登记此目录', { exact: true })).toHaveCount(1);
});
