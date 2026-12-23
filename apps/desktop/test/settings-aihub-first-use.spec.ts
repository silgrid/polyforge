// carries: packages/ui/src/workspace/aihub-intro.css, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/workspace/SettingsWorkspaces.tsx, packages/ui/src/hub/SettingsProjects.tsx, apps/desktop/test/fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { aihubRows, expectSettingsPage, goToSettings } from './settings-nav.ts';

// The built-in AIHub's first use: a host whose hub runs with its identity and has no project binds a workspace to it
// through 「新建项目〈目录名〉并绑定」 (no project is made by itself). A host whose default Cell is pf's placeholder has
// nothing to bind.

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

const running = { state: 'running' };
const builtinSettingsCell = { id: 'default', name: 'default', state: 'serving', identity: 'builtin', server: 'http://localhost:8420/',
  limit: 0, effectiveLimit: 8, workspaces: [] };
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
  await page.getByLabel('主机密钥').fill('fixture-secret');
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
  // The built-in AIHub's menu lists it; opening it shows me as its maintainer.
  await goToSettings(page, '项目');
  const project = settings(page).getByRole('group', { name: '内置 AIHub 的项目', exact: true }).getByRole('button', { name: /^my-notes/ });
  await expect(project).toBeVisible();
  await project.click();
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true }).getByText('维护者').first()).toBeVisible();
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

test('a remote host stays off by default: no built-in row, the placeholder default is not offered, no one-click create', async ({ page }) => {
  await open(page, {
    settings: { cells: [{ ...builtinSettingsCell, state: 'degraded', identity: 'placeholder' },
      { id: 'public', name: 'public', state: 'serving', server: 'https://hub.example.test/', limit: 0, effectiveLimit: 8, workspaces: [] }],
    canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: true, identity: 'placeholder', enabled: false, state: 'disabled' } },
    workspaces: { cells: [{ profile: 'default', state: 'degraded', configHash: 'sha-d', placeholder: true },
      { profile: 'public', state: 'serving', configHash: 'sha-p' }], candidates: { public: [{ name: 'web' }] },
    list: [{ path: '/fixture/work', name: 'work', bindings: [] }] },
  });
  await expect(aihubRows(page)).toHaveText([/^public/]);
  await expect(intro(page)).toHaveCount(0);
  await goToSettings(page, tab('工作空间'));
  await showBindings(page);
  const sections = workspaceDetail(page).locator('.pf-settings-binding');
  await expect(sections).toHaveCount(1);
  await expect(sections.first()).toHaveAccessibleName('AIHub public');
  await expect(workspaceDetail(page).getByRole('button', { name: /新建项目/ })).toHaveCount(0);
  await expect(intro(page)).toHaveCount(0);
});
