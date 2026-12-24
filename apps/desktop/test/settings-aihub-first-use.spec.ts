// carries: packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/workspace/SettingsWorkspaces.tsx, packages/ui/src/hub/SettingsProjects.tsx, apps/desktop/test/fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { aihubRows, goToSettings, settingsPage, settingsTab } from './settings-nav.ts';

// The built-in AIHub's first use: a host whose hub runs with its identity and has no project makes one on its 项目 tab and
// puts it in a workspace (no project is made by itself). A host whose default Cell is pf's placeholder has nothing to
// put in one.

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** AIHub's 连接 (its 详情 tab) and 项目, and 工作空间: the page names of 设置 (settings-nav.ts). */
const tab = (name: 'AIHub' | '项目' | '工作空间') => name === 'AIHub' ? '连接' : name;
const workspaceDetail = (page: Page) => settingsPage(page);
/** The workspace's 项目 tab. */
const showBindings = (page: Page) => workspaceDetail(page).getByRole('tab', { name: '项目', exact: true }).click();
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

test('a project made in the built-in AIHub goes into a workspace from its own page; a refused choice says why and can be made again', async ({ page }, testInfo) => {
  await open(page, firstUse({ extra: { bindRefusals: [{ error: 'config: refused by fixture', code: 'CORE-400' }] } }), '项目');
  const hub = settingsPage(page);
  await expect(hub.getByText('还没有项目', { exact: true })).toBeVisible();
  await hub.getByRole('button', { name: '新建项目', exact: true }).click();
  const form = hub.getByRole('group', { name: '在 内置 AIHub 新建项目', exact: true });
  await form.getByRole('textbox', { name: '项目名', exact: true }).fill('my-notes');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(hub.getByRole('heading', { name: 'my-notes', level: 2 })).toBeVisible();
  await settingsTab(page, '概况').click();
  const place = hub.getByRole('combobox', { name: 'my-notes 的工作空间', exact: true });
  await place.selectOption({ label: 'work' });
  const refused = hub.getByText('config: refused by fixture', { exact: true });
  await expect(refused).toBeVisible();
  await expect(place).toHaveValue('');
  await place.selectOption({ label: 'work' });
  await expect(refused).toHaveCount(0);
  await expect(place).toHaveValue('/fixture/work');
  expect(await writes(page)).toEqual(['POST /api/settings/projects create', 'PUT /api/workspaces/binding', 'PUT /api/workspaces/binding']);
  await shoot(page, testInfo, 'bound');
  await goToSettings(page, '工作空间');
  await showBindings(page);
  await expect(workspaceDetail(page).getByRole('list', { name: '项目列表' }).getByRole('listitem', { name: 'my-notes' })).toContainText('内置 AIHub');
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
});

test('a remote host stays off by default: no built-in row, the placeholder default is not offered', async ({ page }) => {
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
  await goToSettings(page, tab('工作空间'));
  await showBindings(page);
  await expect(workspaceDetail(page).getByRole('combobox', { name: '放一个项目进来' }).locator('option')).toHaveText(['放一个项目进来', 'web（public）']);
});
