// carries: apps/client/src/renderer/settings/AihubIntro.tsx, apps/client/src/renderer/settings/aihub-intro.css, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/settings/SettingsWorkspaces.tsx, apps/client/src/renderer/settings/SettingsProjects.tsx, apps/client/test/fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { aihubRows, expectSettingsPage, goToSettings } from './settings-nav.ts';

// The built-in AIHub's first use (plan-builtin-aihub §7.4, §7.5, P2): on the Mac it starts by default
// (PF_STATION_AIHUB_DEFAULT=on, simulated here by a host whose hub already runs with its identity), a host with no
// project and no binding of it shows one prompt that names it and offers the next step (dismissed once per host), and a
// workspace binds to it through 「新建项目〈目录名〉并绑定」 (D4: no project is made by itself). A remote host stays
// off by default (the hub disabled, the default Cell pf's placeholder): no prompt, nothing to bind.

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** AIHub's 连接 (its 详情 tab) and 项目, and 工作空间: the page names of 设置 (settings-nav.ts). */
const tab = (name: 'AIHub' | '项目' | '工作空间') => name === 'AIHub' ? '连接' : name;
const intro = (page: Page) => settings(page).getByRole('region', { name: '内置 AIHub 已就绪', exact: true });
const workspaceDetail = (page: Page) => settings(page).getByRole('region', { name: '工作空间详情', exact: true });
const builtinBinding = (page: Page) => workspaceDetail(page).getByRole('region', { name: '内置 AIHub', exact: true });
/** The workspace's 项目绑定 tab (dev.31 SETLAYOUT): where its projects are bound. */
const showBindings = (page: Page) => workspaceDetail(page).getByRole('tab', { name: '项目绑定', exact: true }).click();
/** The built-in AIHub picked on AIHub's 项目 tab: its projects (dev.31: a tab of the AIHub page). */
const builtinProjects = (page: Page) => settings(page).getByRole('region', { name: '内置 AIHub', exact: true });
type Trace = { method: string; pathname: string; action?: string }[];

const admin = { userId: 'usr_owner', displayName: '张三', login: 'zhang' };
const running = { supported: true, identity: 'builtin', enabled: true, state: 'running', admin, dataPath: null, snapshots: [] };
const builtinSettingsCell = { id: 'default', name: 'default', state: 'serving', identity: 'builtin', server: 'http://localhost:8420/',
  limit: 0, effectiveLimit: 8, stepTimeout: null, stallWindow: null, workspaces: [] };
const owner = [{ id: 'usr_owner', name: '张三', type: 'human', admin: true }];

/** A host whose built-in AIHub just started for the first time: no project, `list` its workspaces (none bound). */
function firstUse({ list = [{ path: '/fixture/work', name: 'work', bindings: [] as unknown[] }], projects = [] as unknown[],
  hub = running as Record<string, unknown>, extra = {} as Record<string, unknown> } = {}) {
  return {
    settings: { cells: [builtinSettingsCell], canAddCells: true, canWriteCells: true },
    aihub: { view: hub },
    workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-d', builtin: 'running' }],
      candidates: { default: projects.map(project => ({ name: (project as { name: string }).name })) },
      known: projects.map(project => (project as { name: string }).name), list, ...extra },
    projects: { users: owner, cells: [{ profile: 'default', state: 'serving', server: 'http://localhost:8420', me: 'usr_owner',
      builtin: true, projects }] },
  };
}

async function open(page: Page, options: Record<string, unknown>, which: 'AIHub' | '项目' | '工作空间' = 'AIHub', reset = true) {
  if (reset) expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  // Each open signs in afresh (a second open in one test starts signed out).
  await page.context().clearCookies();
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, tab(which));
}

async function writes(page: Page) {
  const trace: Trace = await (await page.request.get('/__fixture/trace')).json();
  return trace.filter(call => (call.pathname === '/api/settings/projects' && call.method === 'POST') ||
    (call.pathname === '/api/workspaces/binding' && call.method === 'PUT')).map(call => `${call.method} ${call.pathname}${call.action ? ` ${call.action}` : ''}`);
}

async function shoot(page: Page, testInfo: TestInfo, name: string) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await settings(page).screenshot({ path: testInfo.outputPath(`aihub-first-use-${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1280, height: 900 } });

test('first use: one prompt names the built-in AIHub and its administrator, and leads to binding a workspace', async ({ page }, testInfo) => {
  await open(page, firstUse());
  await expect(intro(page)).toBeVisible();
  await expect(intro(page)).toContainText('管理员 张三');
  await expect(intro(page)).toContainText('数据只存此主机');
  await expect(intro(page)).toContainText('新建项目并绑定');
  // Its button is a secondary one (K16): the page's one primary is not a pointer elsewhere.
  await expect(intro(page).getByRole('button', { name: '去绑定工作空间', exact: true })).toHaveAttribute('data-kind', 'secondary');
  await shoot(page, testInfo, 'prompt');
  // 连接 alone shows it (K16): not 项目, not 工作空间 (the next step itself).
  await goToSettings(page, tab('项目'));
  const group = builtinProjects(page);
  await expect(group.getByText('还没有项目')).toBeVisible();
  await expect(intro(page)).toHaveCount(0);
  await expect(group.getByText('也可以在「工作空间」里一键「新建项目并绑定」。')).toBeVisible();
  await goToSettings(page, tab('AIHub'));
  await intro(page).getByRole('button', { name: '去绑定工作空间', exact: true }).click();
  // It lands on the workspace's 项目绑定 (its tab).
  await expectSettingsPage(page, tab('工作空间'));
  await expect(workspaceDetail(page).getByRole('tab', { name: '项目绑定', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(builtinBinding(page).getByRole('button', { name: '新建项目 work 并绑定', exact: true })).toBeVisible();
  await expect(intro(page)).toHaveCount(0);
});

test('the prompt is dismissed once per host: 「不再提示」 is kept by the host, not the browser', async ({ page }) => {
  await open(page, firstUse());
  await intro(page).getByRole('button', { name: '不再提示', exact: true }).click();
  await expect(intro(page)).toHaveCount(0);
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.builtinAihubIntro)
    .toMatchObject({ dismissed: true });
  // Signed in again (as another browser profile would be; its saved UI state is the host's): still dismissed.
  await open(page, {}, 'AIHub', false);
  await expect(settings(page).getByRole('heading', { name: 'AIHub', exact: true, level: 2 })).toBeVisible();
  await expect(settings(page).getByRole('navigation', { name: 'AIHub 列表' })).toContainText('运行中');
  await expect(intro(page)).toHaveCount(0);
});

test('no prompt once the built-in AIHub has a project or a bound workspace, or while it is not running', async ({ page }) => {
  const settled = async () => {
    await expect(aihubRows(page).first()).toContainText('内置 AIHub');
    // The prompt's inputs (the workspace index and the project list) are read by now.
    await goToSettings(page, tab('工作空间'));
    await showBindings(page);
    await expect(workspaceDetail(page).getByRole('heading', { name: 'work', exact: true })).toBeVisible();
    await expect(builtinBinding(page)).toBeVisible();
    await expect(builtinBinding(page).getByText('正在读取项目列表…')).toHaveCount(0);
    await expect(intro(page)).toHaveCount(0);
  };
  await open(page, firstUse({ projects: [{ name: 'notes', members: [['usr_owner', 'maintainer']] }] }));
  await settled();
  await open(page, firstUse({ list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['notes'] }] }] }));
  await settled();
  await open(page, firstUse({ hub: { ...running, enabled: false, state: 'stopped' } }));
  await goToSettings(page, tab('工作空间'));
  await showBindings(page);
  await expect(builtinBinding(page).getByRole('note')).toHaveText('内置 AIHub 已停止，启动后可选择它的项目。');
  await expect(intro(page)).toHaveCount(0);
  await expect(builtinBinding(page).getByRole('button', { name: /新建项目/ })).toHaveCount(0);
});

test('「新建项目〈目录名〉并绑定」 creates the project in the built-in AIHub, binds it and reads the workspace again', async ({ page }, testInfo) => {
  await open(page, firstUse({ list: [{ path: '/fixture/My Notes', name: 'My Notes', bindings: [] }] }), '工作空间');
  await showBindings(page);
  const binding = builtinBinding(page);
  await expect(binding.getByText('暂无可见项目')).toBeVisible();
  await shoot(page, testInfo, 'one-click');
  await binding.getByRole('button', { name: '新建项目 my-notes 并绑定', exact: true }).click();
  await expect(binding.getByRole('checkbox', { name: 'my-notes' })).toBeChecked();
  await expect(binding.getByRole('status')).toHaveText('已新建项目 my-notes 并绑定到 My Notes。');
  // The suggestion is gone (the project exists now), the prompt too (a workspace is bound).
  await expect(binding.getByRole('button', { name: /^新建项目 my-notes/ })).toHaveCount(0);
  await expect(intro(page)).toHaveCount(0);
  expect(await writes(page)).toEqual(['POST /api/settings/projects create', 'PUT /api/workspaces/binding']);
  await shoot(page, testInfo, 'bound');
  // The 项目 tab lists it, with me as its maintainer.
  await goToSettings(page, tab('项目'));
  const group = builtinProjects(page);
  await expect(group.getByRole('button', { name: /^my-notes/ })).toContainText('维护者');
});

test('a folder name that is no project name: 「新建项目并绑定」 asks for one, and checks it as the host does', async ({ page }) => {
  await open(page, firstUse({ list: [{ path: '/fixture/笔记', name: '笔记', bindings: [] }] }), '工作空间');
  await showBindings(page);
  const binding = builtinBinding(page);
  await expect(binding.getByRole('button', { name: /^新建项目 .* 并绑定$/ })).toHaveCount(0);
  await binding.getByRole('button', { name: '新建项目并绑定', exact: true }).click();
  const form = binding.getByRole('group', { name: '在内置 AIHub 新建项目并绑定到 笔记', exact: true });
  const name = form.getByRole('textbox', { name: '项目名', exact: true });
  await expect(name).toBeFocused();
  await name.fill('Bad Name');
  await page.keyboard.press('Enter');
  await expect(form.getByText('只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。')).toBeVisible();
  await name.fill('notes');
  await page.keyboard.press('Enter');
  await expect(binding.getByRole('checkbox', { name: 'notes' })).toBeChecked();
  expect(await writes(page)).toEqual(['POST /api/settings/projects create', 'PUT /api/workspaces/binding']);
});

test('the one-click step says which half failed: a refused create binds nothing; a refused bind keeps the new project to tick', async ({ page }, testInfo) => {
  await open(page, firstUse(), '工作空间');
  await showBindings(page);
  const binding = builtinBinding(page);
  // The create is refused (the name is taken in AIHub): nothing is bound, the host's words under 「详情」.
  await page.request.post('/__fixture/projects', { data: { fail: { status: 409, error: '项目名已被占用，请换一个名称。', code: 'CORE-409',
    detail: 'CORE-409: project work already exists' } } });
  await binding.getByRole('button', { name: '新建项目 work 并绑定', exact: true }).click();
  await expect(binding.getByRole('alert')).toContainText('未能新建项目 work：项目名已被占用，请换一个名称。');
  expect(await writes(page)).toEqual(['POST /api/settings/projects create']);

  // The create succeeds but pf refuses the binding: the project is listed (unticked) and the line says so.
  await open(page, firstUse({ extra: { bindRefusals: [{ error: 'config: refused by fixture', code: 'CORE-400' }] } }), '工作空间');
  await showBindings(page);
  await builtinBinding(page).getByRole('button', { name: '新建项目 work 并绑定', exact: true }).click();
  await expect(builtinBinding(page).getByRole('alert')).toContainText('项目 work 已建，绑定失败：config: refused by fixture。勾选它即可重试。');
  await expect(builtinBinding(page).getByRole('checkbox', { name: 'work' })).not.toBeChecked();
  await shoot(page, testInfo, 'bind-refused');
  await builtinBinding(page).getByRole('checkbox', { name: 'work' }).check();
  await expect(builtinBinding(page).getByRole('checkbox', { name: 'work' })).toBeChecked();
  await expect(builtinBinding(page).getByRole('alert')).toHaveCount(0);
});

test('a remote host stays off by default: no prompt, the placeholder default is not offered, no one-click create', async ({ page }) => {
  await open(page, {
    settings: { cells: [{ ...builtinSettingsCell, state: 'degraded', identity: 'placeholder' },
      { id: 'public', name: 'public', state: 'serving', server: 'https://hub.example.test/', limit: 0, effectiveLimit: 8, stepTimeout: null, stallWindow: null, workspaces: [] }],
    canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: true, identity: 'placeholder', enabled: false, state: 'disabled' } },
    workspaces: { cells: [{ profile: 'default', state: 'degraded', configHash: 'sha-d', placeholder: true },
      { profile: 'public', state: 'serving', configHash: 'sha-p' }], candidates: { public: [{ name: 'web' }] },
    list: [{ path: '/fixture/work', name: 'work', bindings: [] }] },
  });
  await expect(aihubRows(page).first()).toContainText('未启用');
  await expect(intro(page)).toHaveCount(0);
  await goToSettings(page, tab('工作空间'));
  await showBindings(page);
  const sections = workspaceDetail(page).locator('.pf-settings-binding');
  await expect(sections).toHaveCount(1);
  await expect(sections.first()).toHaveAccessibleName('AIHub public');
  await expect(workspaceDetail(page).getByRole('button', { name: /新建项目/ })).toHaveCount(0);
  await expect(intro(page)).toHaveCount(0);
});
