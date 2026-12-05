// carries: apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/types.ts, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/settings/SettingsProjects.tsx
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createServer as createVite } from 'vite';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

// openSettings(page, { cell, project, focus }) lands where it says (dev.30 SETFRAME): 设置 rendered at a place, against
// the browser fixture's settings read with two AIHubs and its project routes with two projects on each.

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
  await expect(current(page)).toHaveText('连接');
  const list = settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
  await expect(list.getByRole('button', { name: /^team/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByRole('button', { name: /^default/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeFocused();
});

test('{ page: projects, cell, project } opens that AIHub\'s project; the same name on another AIHub stays unselected', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'projects', cell: 'team', project: 'delta' });
  await expect(current(page)).toHaveText('项目');
  const team = settings(page).getByRole('navigation', { name: '项目列表', exact: true }).getByRole('region', { name: 'AIHub team', exact: true });
  await expect(team.getByRole('button', { name: /^delta/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(settings(page).getByRole('region', { name: '项目详情', exact: true }).getByRole('heading', { name: 'delta', exact: true })).toBeVisible();
});

test('{ page: users } for a host that is no AIHub\'s admin lands on AIHub › 连接, the group\'s first page', async ({ page }) => {
  test.setTimeout(90_000);
  await openAt(page, { page: 'users' });
  await expect(current(page)).toHaveText('连接');
  await expect(settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '用户', exact: true })).toHaveCount(0);
});

test('{ page: users, cell } for an AIHub admin opens 用户 on that AIHub, once the host says who its key is', async ({ page }) => {
  test.setTimeout(90_000);
  const admin = { cells: projects.cells.map(cell => ({ ...cell, me: 'usr_root' })) };
  await openAt(page, { page: 'users', cell: 'team' }, admin);
  await expect(current(page)).toHaveText('用户');
  await expect(settings(page).getByRole('group', { name: '选择 AIHub', exact: true }).getByRole('button', { name: 'AIHub team' }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toContainText('AIHub team · 团队共享');
});
