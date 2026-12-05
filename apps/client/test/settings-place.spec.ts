// carries: apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/types.ts, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/settings/SettingsProjects.tsx, apps/client/src/renderer/settings/SettingsModels.tsx, apps/client/src/renderer/settings/SettingsWorkspaces.tsx, apps/client/src/renderer/settings/SettingsWorkstations.tsx, apps/client/src/renderer/settings/ui.tsx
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

// openSettings(page, { cell, project, focus, section }) lands where it says (dev.30 SETFRAME): 设置 rendered at a place,
// against the browser fixture's settings read with two AIHubs and its project routes with two projects on each. On a
// desktop (dev.31 SETLAYOUT) 连接, 项目 and 用户 are the tabs of the AIHub page, and a section in a tab opens that tab.

const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="root"></div>' +
  '<script type="module" src="/test/settings-place-fixture.tsx"></script></html>';
const cell = (id: string, server: string) => ({ id, name: id, state: 'serving', server, limit: 0, effectiveLimit: 8,
  stepTimeout: null, stallWindow: null, workspaces: [] });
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

async function openAt(page: Page, place: Record<string, unknown>, hub = projects) {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { settings: settingsRead, projects: hub } })).ok()).toBe(true);
  expect((await page.request.post(`${origin}/api/web-auth`, { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto(`${origin}/?place=${encodeURIComponent(JSON.stringify(place))}`);
  // The first page load transforms the settings modules on demand.
  await expect(settings(page)).toBeVisible({ timeout: 30_000 });
}

test.use({ viewport: { width: 1280, height: 900 } });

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

test('{ page: projects, cell, project } opens that AIHub\'s project; the same name on another AIHub stays unselected', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'projects', cell: 'team', project: 'delta' });
  await expect(current(page)).toHaveText('AIHub');
  await expect(aihubTab(page, '项目')).toHaveAttribute('aria-selected', 'true');
  const list = settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
  await expect(list.getByRole('button', { name: /^team/ })).toHaveAttribute('aria-pressed', 'true');
  const team = list.getByRole('group', { name: 'AIHub team 的项目', exact: true });
  await expect(team.getByRole('button', { name: /^delta/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(team.getByRole('button', { name: /^gamma/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true }).getByRole('heading', { name: 'delta', exact: true })).toBeVisible();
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

test.describe('in the Mac app', () => {
  // The Mac app's host bridge (workstation-switch.spec.ts's fake), this Mac's own host shown.
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const rows = [{ id: 'local', local: true, name: '本机', origin: location.origin, current: true, status: 'online' }];
      const done = async () => ({ ok: true });
      (window as unknown as { polyforgeClient: unknown }).polyforgeClient = { setThemeSource() {}, workstations: {
        list: async () => rows, refresh: async () => rows, onChange: () => () => {}, generateKey: async () => 'key', test: done, add: done,
        open: done, update: done, remove: done, signInAgain: done, installerSource: async () => null, removeCurrent: done,
      } };
    });
  });

  test('{ page: workstation, section: image } opens 此主机\'s 资源与安装 tab, its versions shown', async ({ page }) => {
    test.setTimeout(90_000);
    await openAt(page, { page: 'workstation', section: 'image' });
    const tabs = settings(page).getByRole('tablist', { name: '主机页签', exact: true });
    await expect(tabs.getByRole('tab')).toHaveText(['连接', '资源与安装', '数据']);
    await expect(tabs.getByRole('tab', { name: '资源与安装' })).toHaveAttribute('aria-selected', 'true');
    await expect(settings(page).getByRole('heading', { name: '版本', level: 3, exact: true })).toBeVisible();
    await expect(settings(page).getByRole('heading', { name: '连接', level: 3, exact: true })).toBeHidden();
  });
});
