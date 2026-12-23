// carries: apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings/nav.tsx, packages/ui/src/kit/settings/types.ts, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/hub/SettingsProjects.tsx, packages/ui/src/hub/ProjectSettings.tsx, packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/workspace/SettingsWorkspaces.tsx, apps/desktop/src/renderer/settings/SettingsWorkstations.tsx, packages/ui/src/kit/settings/ui.tsx, apps/desktop/test/settings-place-fixture.tsx, apps/desktop/test/fixture.mjs, packages/ui/src/workflow/**
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createServer as createVite } from 'vite';
import { aihubTab, aihubTabs } from './settings-nav.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

// openSettings(page, { cell, project, host, harness, focus, section }) lands where it says (dev.30 SETFRAME): 设置 rendered at a place,
// against the browser fixture's settings read with two AIHubs and its project routes with two projects on each. On a
// desktop (dev.31 SETLAYOUT) 连接, 项目 and 用户 are the tabs of the AIHub page, and a section in a tab opens that tab.

const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="root"></div>' +
  '<script type="module" src="/test/settings-place-fixture.tsx"></script></html>';
const cell = (id: string, server: string) => ({ id, name: id, state: 'serving', server, limit: 0, effectiveLimit: 8,
  workspaces: [] });
const settingsRead = { cells: [cell('default', 'https://hub.example.test/'), cell('team', 'https://team.example.test/')],
  canAddCells: true, canWriteCells: true };
const project = (name: string) => ({ name, members: [['usr_me', 'maintainer']], repos: [] });
const projects = { cells: [
  { profile: 'default', state: 'serving', server: 'https://hub.example.test', me: 'usr_me', projects: [project('alpha'), project('beta')] },
  { profile: 'team', state: 'serving', server: 'https://team.example.test', me: 'usr_me', projects: [project('gamma'), project('delta')] },
] };

let server: Server;
let origin: string;
let closeVite: () => Promise<void>;

test.beforeAll(async ({}, info) => {
  const fixture = createFixture({});
  const handle = fixture.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  // As model-connections.spec.ts: the page served as is, so JSX through esbuild rather than the React plugin's preamble.
  const vite = await createVite({ configFile: false, cacheDir: join(info.project.outputDir, 'settings-place-vite'),
    optimizeDeps: { entries: ['test/settings-place-fixture.tsx'] }, esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, ws: false, watch: null }, logLevel: 'warn' });
  closeVite = () => vite.close();
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(html);
    } else if (path.startsWith('/api/') || path.startsWith('/__fixture/')) handle(request, response);
    else vite.middlewares(request, response);
  });
  await new Promise<void>(listening => server.listen(0, '127.0.0.1', listening));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  server?.closeAllConnections();
  await new Promise(closed => server?.close(closed));
  await closeVite?.();
});

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const current = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类' }).locator('[aria-current="page"]');

async function openAt(page: Page, place: Record<string, unknown>, hub = projects, extra: Record<string, unknown> = {}) {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { ...extra, settings: settingsRead, projects: hub } })).ok()).toBe(true);
  expect((await page.request.post(`${origin}/api/web-auth`, { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto(`${origin}/?place=${encodeURIComponent(JSON.stringify(place))}`);
  // The first page load transforms the settings modules on demand.
  await expect(settings(page)).toBeVisible({ timeout: 30_000 });
}

test.use({ viewport: { width: 1280, height: 900 } });

test('connection details save the selected AIHub revision through the section editor', async ({ page }) => {
  await openAt(page, { page: 'cells', cell: 'team', section: 'config' });
  const limit = settings(page).getByRole('region', { name: 'AIHub 配置' }).getByLabel('并发上限', { exact: true });
  await limit.fill('6');
  await limit.press('Enter');
  await expect(page.locator('output')).toHaveText('["team",{"max_jobs":6},{"cas":"fixture-team"}]');
});

test('{ page: cells, cell, focus: key } selects that AIHub and puts the caret in its key', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'cells', cell: 'team', focus: 'key' });
  await expect(current(page)).toHaveText('AIHub');
  await expect(aihubTab(page, '详情')).toHaveAttribute('aria-selected', 'true');
  const list = settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
  await expect(list.getByRole('button', { name: /^team/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByRole('button', { name: /^default/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeFocused();
});

test('{ page: projects, cell, project } opens that project\'s own page and tabs; the same name on another AIHub stays unselected', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'projects', cell: 'team', project: 'delta' });
  await expect(current(page)).toHaveText('AIHub');
  await expect(aihubTabs(page)).toHaveCount(0);
  const tabs = settings(page).getByRole('tablist', { name: 'delta 设置', exact: true });
  await expect(tabs.getByRole('tab')).toHaveText(['概况', '工作流', '管家', '记忆']);
  await expect(tabs.getByRole('tab', { name: '概况', exact: true })).toHaveAttribute('aria-selected', 'true');
  const list = settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
  await expect(list.getByRole('button', { name: /^team/ })).toHaveAttribute('aria-pressed', 'false');
  const team = list.getByRole('group', { name: 'AIHub team 的项目', exact: true });
  await expect(team.getByRole('button', { name: /^delta/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(team.getByRole('button', { name: /^gamma/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true }).getByRole('heading', { name: 'delta', exact: true })).toBeVisible();
});

test('{ page: projects, cell, project, section: workflows } opens the project\'s 工作流 tab', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'projects', cell: 'team', project: 'delta', section: 'workflows' });
  const tabs = settings(page).getByRole('tablist', { name: 'delta 设置', exact: true });
  await expect(tabs.getByRole('tab', { name: '工作流', exact: true })).toHaveAttribute('aria-selected', 'true');
});

test('{ page: projects, cell, project, section: models } opens the project\'s 工作流 tab too', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'projects', cell: 'team', project: 'delta', section: 'models' });
  const tabs = settings(page).getByRole('tablist', { name: 'delta 设置', exact: true });
  await expect(tabs.getByRole('tab', { name: '工作流', exact: true })).toHaveAttribute('aria-selected', 'true');
});

const laneEntry = (name: string, source: 'factory' | 'workspace', steps: { id: string; run: string }[]) => ({
  name, source, version: source === 'factory' ? 1 : 0, builtin: source === 'factory', readonly: source === 'factory',
  versionLabel: '1', hash: `sha256:${'a'.repeat(64)}`,
  header: { format: 1, lane: name, summary: `${name} 流程`, steps },
});

test('{ page: projects, section: workflows, workflow } selects that workflow and falls back with a note when this host lacks it', async ({ page }) => {
  test.setTimeout(90_000);
  const workspaces = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'team', projects: ['delta'] }] }],
    cells: [], candidates: {} };
  const lanes = [laneEntry('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }]),
    laneEntry('ship', 'workspace', [{ id: 'ship', run: 'session' }])];
  await openAt(page, { page: 'projects', cell: 'team', project: 'delta', section: 'workflows', workflow: 'ship' }, projects,
    { workspaces, lanes });
  await expect(settings(page).getByRole('combobox', { name: '配置步骤的工作流', exact: true })).toHaveValue('ship');
  await expect(settings(page).getByRole('img', { name: '主路径与返工' })).toBeVisible();
  await expect(settings(page).getByRole('region', { name: '步骤 ship', exact: true })).toBeVisible();

  await openAt(page, { page: 'projects', cell: 'team', project: 'delta', section: 'workflows', workflow: 'ghost' }, projects,
    { workspaces, lanes });
  await expect(settings(page).getByRole('combobox', { name: '配置步骤的工作流', exact: true })).toHaveValue('develop');
  await expect(settings(page).getByRole('status').filter({ hasText: 'ghost 本机不可用' })).toBeVisible();
  await expect(settings(page).getByRole('region', { name: '步骤 build', exact: true })).toBeVisible();
});

test('{ page: users } for a host that is no AIHub\'s admin lands on AIHub\'s 详情, its first tab', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'users' });
  await expect(current(page)).toHaveText('AIHub');
  await expect(aihubTabs(page).getByRole('tab')).toHaveText(['详情', '项目']);
  await expect(aihubTab(page, '详情')).toHaveAttribute('aria-selected', 'true');
});

test('{ page: users, cell } for an AIHub admin opens 用户 on that AIHub, once the host says who its key is', async ({ page }) => {
  test.setTimeout(90_000);
  const admin = { cells: projects.cells.map(cell => ({ ...cell, me: 'usr_root' })) };
  await openAt(page, { page: 'users', cell: 'team' }, admin);
  await expect(current(page)).toHaveText('AIHub');
  await expect(aihubTab(page, '用户')).toHaveAttribute('aria-selected', 'true');
  await expect(settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true }).getByRole('button', { name: /^team/ }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team · 团队共享');
});

test('{ page: models, section } opens the Harness tab holding that section', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'models', harness: 'claude', section: 'defaults' });
  await expect(current(page)).toHaveText('Harness');
  const tabs = settings(page).getByRole('tablist', { name: 'Claude Code 设置', exact: true });
  await expect(tabs.getByRole('tab', { name: '默认值' })).toHaveAttribute('aria-selected', 'true');
  await expect(settings(page).getByRole('heading', { name: '默认值', level: 3, exact: true })).toBeVisible();
  await expect(settings(page).getByRole('heading', { name: '安装状态', level: 3, exact: true })).toBeHidden();
});

// The old pages' places: each opening that went to 子代理, 手机, Git 身份 or 这台 Mac 保存的主机
// goes to where that now is; a page id the navigation does not have (no aliases) opens the first page.
test('{ page: models, harness, section: subagents | types } opens that Harness\'s 子代理 tab', async ({ page }) => {
  test.setTimeout(90_000);
  for (const [harness, section, name] of [['claude', 'subagents', 'Claude Code'], ['pi', 'types', 'Pi']] as const) {
    await openAt(page, { page: 'models', harness, section });
    await expect(current(page)).toHaveText('Harness');
    const tabs = settings(page).getByRole('tablist', { name: `${name} 设置`, exact: true });
    await expect(tabs.getByRole('tab', { name: '子代理' })).toHaveAttribute('aria-selected', 'true');
    await expect(settings(page).getByRole('heading', { name: '子代理', level: 3, exact: true })).toBeVisible();
    await expect(settings(page).getByRole('heading', { name: '安装状态', level: 3, exact: true })).toBeHidden();
  }
});

test('{ page: remote, section: devices, focus: pair } opens 对外访问 at 手机 with the caret on 添加手机', async ({ page }) => {
  test.setTimeout(90_000);
  await page.route(url => url.pathname === '/api/devices', route => route.fulfill({ json: { devices: [], max: 32, canPair: true } }));
  await openAt(page, { page: 'remote', section: 'devices', focus: 'pair' });
  await expect(current(page)).toHaveText('主机');
  await expect(settings(page).getByRole('navigation', { name: '主机分类', exact: true }).getByRole('button', { name: '对外访问', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  const add = settings(page).getByRole('region', { name: '手机', exact: true }).getByRole('button', { name: '添加手机', exact: true });
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport();
});

test('{ page: github, section: identity } opens Git 与 GitHub at 提交身份', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'github', section: 'identity' });
  await expect(current(page)).toHaveText('主机');
  await expect(settings(page).getByRole('navigation', { name: '主机分类', exact: true }).getByRole('button', { name: 'Git 与 GitHub', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(settings(page).locator('[data-settings-section="identity"]')).toBeInViewport();
});

test('the pages that went (hosts, devices, git-identity, subagents) are no places: opened at one, 设置 shows its first page', async ({ page }) => {
  test.setTimeout(90_000);
  for (const old of ['hosts', 'devices', 'git-identity', 'subagents']) {
    await openAt(page, { page: old });
    await expect(current(page), old).toHaveText('界面');
    await expect(settings(page).getByRole('navigation', { name: '界面分类', exact: true }).getByRole('button', { name: '外观', exact: true }), old)
      .toHaveAttribute('aria-pressed', 'true');
  }
});

test.describe('in the Mac app with another host saved', () => {
  // workstation-switch.spec.ts's fake bridge: this Mac's own host shown, a remote one saved.
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const rows = [{ id: 'local', local: true, name: '本机', origin: location.origin, current: true, status: 'online' },
        { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'offline' }];
      const done = async () => ({ ok: true });
      (window as unknown as { polyforgeClient: unknown }).polyforgeClient = { setThemeSource() {}, workstations: {
        list: async () => rows, refresh: async () => rows, onChange: () => () => {}, generateKey: async () => 'key', test: done, add: done,
        open: done, update: done, remove: done, signInAgain: done,
      } };
    });
  });

  test('{ page: workstation, host, focus: key } (a refused key, the host menu\'s 管理…) shows that host on 此主机, the caret in its key; 返回此主机 goes back', async ({ page }) => {
    test.setTimeout(90_000);
    await openAt(page, { page: 'workstation', host: 'r-0123456789abcdef', focus: 'key' });
    await expect(current(page)).toHaveText('主机');
    await expect(settings(page).getByRole('navigation', { name: '主机分类', exact: true }).getByRole('button', { name: '此主机', exact: true }))
      .toHaveAttribute('aria-pressed', 'true');
    const detail = settings(page).getByRole('region', { name: '办公室 Linux', exact: true });
    await expect(detail.getByRole('heading', { name: /^办公室 Linux/ })).toHaveText('办公室 Linux离线');
    await expect(detail.getByLabel('主机密钥', { exact: true })).toBeFocused();
    // An offline host is mended or removed here: 从这台 Mac 移除 on its 连接.
    await expect(detail.getByRole('button', { name: '从这台 Mac 移除', exact: true })).toBeVisible();
    await detail.getByRole('button', { name: '返回此主机', exact: true }).click();
    await expect(detail).toHaveCount(0);
    await expect(settings(page).getByRole('heading', { name: /^此主机/, level: 2 })).toBeVisible();
  });
});

test.describe('in the Mac app', () => {
  // The Mac app's host bridge (workstation-switch.spec.ts's fake), this Mac's own host shown.
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const rows = [{ id: 'local', local: true, name: '本机', origin: location.origin, current: true, status: 'online' }];
      const done = async () => ({ ok: true });
      (window as unknown as { polyforgeClient: unknown }).polyforgeClient = { setThemeSource() {}, workstations: {
        list: async () => rows, refresh: async () => rows, onChange: () => () => {}, generateKey: async () => 'key', test: done, add: done,
        open: done, update: done, remove: done, signInAgain: done,
      } };
    });
  });

  test('{ page: workstation, section: versions } opens 此主机\'s 资源与安装 tab, its versions shown', async ({ page }) => {
    test.setTimeout(90_000);
    await openAt(page, { page: 'workstation', section: 'versions' });
    const tabs = settings(page).getByRole('tablist', { name: '主机页签', exact: true });
    await expect(tabs.getByRole('tab')).toHaveText(['连接', '资源与安装']);
    await expect(tabs.getByRole('tab', { name: '资源与安装' })).toHaveAttribute('aria-selected', 'true');
    await expect(settings(page).getByRole('heading', { name: '版本', level: 3, exact: true })).toBeVisible();
    await expect(settings(page).getByRole('heading', { name: '连接', level: 3, exact: true })).toBeHidden();
  });

  test('{ page: workstation, section: default-chain } opens 此主机\'s 资源与安装 tab, the default chain shown', async ({ page }) => {
    test.setTimeout(90_000);
    await openAt(page, { page: 'workstation', section: 'default-chain' });
    const tabs = settings(page).getByRole('tablist', { name: '主机页签', exact: true });
    await expect(tabs.getByRole('tab', { name: '资源与安装' })).toHaveAttribute('aria-selected', 'true');
    await expect(settings(page).getByRole('tabpanel').filter({ has: page.getByRole('region', { name: '主机默认回退链', exact: true }) }))
      .toBeVisible();
  });
});
