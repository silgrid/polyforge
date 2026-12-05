// carries: apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/ui.tsx, apps/client/src/renderer/settings-view.css, apps/client/src/renderer/settings/connections.css, apps/client/src/renderer/settings/SettingsModels.tsx, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/settings/SettingsProjects.tsx, apps/client/src/renderer/settings/SettingsWorkspaces.tsx, apps/client/src/renderer/settings/SettingsTiers.tsx, apps/client/src/renderer/settings/SettingsInterface.tsx, apps/client/test/settings-place-fixture.tsx
// 设置 on a phone, one level deeper (dev.31 PHONESET, the M-DESIGN phone screens): a page that lists objects — Harness,
// AIHub › 连接 and 项目, 工作空间, 能力档 — shows its list; a row goes in to its object on the whole screen, its name in the
// head over its path (设置 › Harness), and ←, Esc and the phone app's back go up one level at a time. Opened at an object
// (openSettings' target), it shows that object. The first level's rows say their page's value at their right (浅色,
// 2 个), from what 设置 has read already; a desktop's navigation says none.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { createServer as createVite } from 'vite';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

declare global {
  interface Window { __pfBack?: () => boolean }
}

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const go = (page: Page, name: string) => nav(page).getByRole('button', { name, exact: true }).click();
const head = (page: Page) => settings(page).locator('.pf-settings-head');
const content = (page: Page) => settings(page).locator('.pf-settings-content');
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found, String(locator)).not.toBeNull();
  return found!;
}

/** The level shown: its title in the head, the path under it (none on the list), and ←'s name. */
async function level(page: Page, title: string, path: string | undefined, backName: string) {
  await expect(head(page).getByRole('heading', { level: 2 })).toHaveText(title);
  if (path) await expect(head(page).locator('small')).toHaveText(path);
  else await expect(head(page).locator('small')).toHaveCount(0);
  await expect(head(page).getByRole('button', { name: backName, exact: true })).toBeVisible();
  if (path) await expect(nav(page)).toBeHidden();
  else await expect(nav(page)).toBeVisible();
}

/** What on the page shown sticks out of the content or is under a finger's 44px. */
function misfits(page: Page, name: string) {
  return content(page).evaluate((root, name) => {
    const found: string[] = [];
    const bounds = root.getBoundingClientRect();
    if (root.scrollWidth > root.clientWidth) found.push(`${name}: scrolls sideways`);
    for (const element of root.querySelectorAll<HTMLElement>('*')) {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !element.checkVisibility()) continue;
      const what = `${name}: ${element.tagName.toLowerCase()} "${(element.textContent ?? '').trim().slice(0, 20)}"`;
      if (rect.right > bounds.right + 1 || rect.left < bounds.left - 1) found.push(`${what} sticks out`);
      if (element.matches('button, select, summary, input:not([type="checkbox"], [type="radio"], [type="range"])') && rect.height < 43.5) {
        found.push(`${what} is ${Math.round(rect.height)}px`);
      }
    }
    return found;
  }, name);
}

const settingsCell = (id: string) => ({ id, name: id, state: 'serving', server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8,
  stepTimeout: null, stallWindow: null, workspaces: [] });
// Pi and Claude Code installed, two AIHubs, two tiers, two workspaces; the fixture's projects (polyforge, workbench).
const data = {
  harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } },
  settings: { cells: [settingsCell('team'), settingsCell('qa')], canAddCells: true, canWriteCells: true,
    tiers: [{ id: 'strong', name: 'strong', candidates: [], builtin: true }, { id: 'fast', name: 'fast', candidates: [], builtin: true }] },
  workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/docs', name: 'docs', bindings: [] }],
    cells: [{ profile: 'team', state: 'serving', configHash: 'sha-1' }] },
};

test.describe('in the page, a phone browser', () => {
  async function signIn(page: Page) {
    expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  }

  async function open(page: Page) {
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await rail(page).getByRole('button', { name: '设置', exact: true }).click();
    await expect(settings(page)).toBeVisible();
  }

  test('the list\'s rows say their page\'s value at their right; a desktop\'s navigation says none', async ({ page, baseURL }) => {
    test.setTimeout(90_000);
    await signIn(page);
    // Harness's value is the installs' read, which Harness reads on entering it.
    await open(page);
    await go(page, 'Harness');
    await head(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
    await level(page, '设置', undefined, '关闭设置');
    const values: [string, string][] = [['外观', '跟随系统'], ['终端', '字号 13'], ['此主机', new URL(baseURL!).host], ['Harness', '已安装 2 个'],
      ['连接', '2 个'], ['工作空间', '2 个']];
    for (const [name, value] of values) {
      const row = nav(page).getByRole('button', { name, exact: true });
      await expect(row, name).toHaveAccessibleDescription(value);
      await expect(row.getByText(value, { exact: true })).toBeVisible();
      // At the row's right, before its chevron; the row stays one line of 48px.
      const [rowBox, valueBox] = await Promise.all([box(row), box(row.getByText(value, { exact: true }))]);
      expect(rowBox.x + rowBox.width - (valueBox.x + valueBox.width), name).toBeLessThanOrEqual(48);
      expect(rowBox.height, name).toBeLessThan(60);
    }
    // A page with no value of its own says none.
    await expect(nav(page).getByRole('button', { name: '使用偏好', exact: true })).toHaveAccessibleDescription('');
    // 外观's value follows the theme chosen.
    await go(page, '外观');
    await settings(page).getByText('深色', { exact: true }).click();
    await head(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
    await expect(nav(page).getByRole('button', { name: '外观', exact: true })).toHaveAccessibleDescription('深色');

    const { height } = page.viewportSize()!;
    await page.setViewportSize({ width: 1000, height });
    await expect(settings(page)).not.toHaveAttribute('data-phone');
    // A desktop's navigation says no value: 外观 is a row of 界面's list there (dev.31 SETLAYOUT).
    await expect(nav(page).getByText('深色', { exact: true })).toHaveCount(0);
    await expect(nav(page).getByRole('button', { name: '界面', exact: true })).toHaveAccessibleDescription('');
    await expect(settings(page).getByRole('navigation', { name: '界面分类', exact: true }).getByRole('button', { name: '外观', exact: true }))
      .toHaveAccessibleDescription('');
  });

  test('Harness lists Pi and Claude Code; one goes in under ← with its path 设置 › Harness; ←, Esc go up one level at a time', async ({ page }) => {
    test.setTimeout(90_000);
    await signIn(page);
    await open(page);
    await go(page, 'Harness');
    await level(page, 'Harness', '设置', '返回设置列表');
    const list = settings(page).getByRole('navigation', { name: 'Harness 列表', exact: true });
    const detail = settings(page).getByRole('region', { name: 'Harness 详情', exact: true });
    await expect(detail).toBeHidden();
    // The rows across the page, one under the other, each a finger's size, each saying its install.
    const [listBox, pi, claude] = await Promise.all([box(list), box(list.getByRole('button', { name: 'Pi', exact: true })),
      box(list.getByRole('button', { name: 'Claude Code', exact: true }))]);
    expect(pi.width).toBeGreaterThanOrEqual(listBox.width - 2);
    expect(claude.y).toBeGreaterThanOrEqual(pi.y + pi.height - 1);
    expect(Math.min(pi.height, claude.height)).toBeGreaterThanOrEqual(44);
    await expect(list.getByRole('button', { name: 'Pi', exact: true })).toContainText('已安装');

    await list.getByRole('button', { name: 'Claude Code', exact: true }).click();
    await level(page, 'Claude Code', '设置 › Harness', '返回 Harness');
    await expect(detail).toBeVisible();
    await expect(list).toBeHidden();
    await expect(detail.getByRole('heading', { name: '安装状态', level: 3 })).toBeVisible();
    // The page's own head (its line, its 刷新) is the list's.
    await expect(settings(page).getByText('改的是 Pi / Claude Code 自己的配置', { exact: false })).toBeHidden();
    expect(await misfits(page, 'Claude Code')).toEqual([]);

    await head(page).getByRole('button', { name: '返回 Harness', exact: true }).click();
    await level(page, 'Harness', '设置', '返回设置列表');
    await expect(list.getByRole('button', { name: 'Claude Code', exact: true })).toBeFocused();
    await expect(detail).toBeHidden();

    await list.getByRole('button', { name: 'Pi', exact: true }).click();
    await level(page, 'Pi', '设置 › Harness', '返回 Harness');
    await page.keyboard.press('Escape');
    await level(page, 'Harness', '设置', '返回设置列表');
    await page.keyboard.press('Escape');
    await level(page, '设置', undefined, '关闭设置');
    await expect(nav(page).getByRole('button', { name: 'Harness', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(settings(page)).toHaveCount(0);
  });

  // Each page that lists objects: its list, its row going in to the object under its name, back to the list at that row.
  for (const [name, path, listName, row, title, detailName] of [
    ['连接', '设置 › AIHub › 连接', 'AIHub 列表', /^qa/, 'AIHub qa', 'AIHub 详情'],
    ['项目', '设置 › AIHub › 项目', '项目列表', /^workbench/, 'workbench', '项目详情'],
    ['工作空间', '设置 › 工作空间', '工作空间列表', /^docs/, 'docs', '工作空间详情'],
    ['能力档', '设置 › 能力档', '能力档列表', /^fast/, 'fast', '能力档详情'],
  ] as const) {
    test(`${name}: a row goes in to its object on the whole screen, and back comes to that row`, async ({ page }) => {
      test.setTimeout(90_000);
      await signIn(page);
      await open(page);
      await go(page, name);
      await level(page, name, path.slice(0, path.lastIndexOf(' › ')), '返回设置列表');
      const list = settings(page).getByRole('navigation', { name: listName, exact: true });
      const detail = settings(page).getByRole('region', { name: detailName, exact: true });
      await expect(list).toBeVisible();
      await expect(detail).toBeHidden();
      expect(await misfits(page, name)).toEqual([]);

      await list.getByRole('button', { name: row }).click();
      await level(page, title, path, `返回${name}`);
      await expect(detail).toBeVisible();
      await expect(list).toBeHidden();
      // The object's name is said once, in the head.
      await expect(settings(page).getByRole('heading', { name: title, exact: true })).toHaveCount(1);
      expect(await misfits(page, title)).toEqual([]);

      await head(page).getByRole('button', { name: `返回${name}`, exact: true }).click();
      await level(page, name, path.slice(0, path.lastIndexOf(' › ')), '返回设置列表');
      await expect(list.getByRole('button', { name: row })).toBeFocused();
      await expect(detail).toBeHidden();
    });
  }
});

// 设置 opened at a place in the phone app (settings-place-fixture.tsx): a fake Android bridge with its back button.
test.describe('opened at an object, the phone app', () => {
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">' +
    '<div id="root"></div>' +
    '<script type="module" src="/test/settings-place-fixture.tsx"></script></html>';
  let server: Server;
  let origin: string;
  let closeVite: () => Promise<void>;

  test.beforeAll(async ({}, info) => {
    const fixture = createFixture({});
    const handle = fixture.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
    // A cache per worker slot: the three phone projects run this file at the same time (playwright.config.ts).
    const vite = await createVite({ configFile: false, cacheDir: join(info.project.outputDir, `mobile-settings-detail-vite-${info.parallelIndex}`),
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

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
        platform: 'android', version: '0.1.0-test',
        onBack(listener: () => boolean) {
          window.__pfBack = listener;
          return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
        },
      }) });
    });
  });

  const back = (page: Page) => page.evaluate(() => window.__pfBack!());

  async function openAt(page: Page, place: Record<string, unknown>) {
    expect((await page.request.post(`${origin}/__fixture/reset`, { data })).ok()).toBe(true);
    expect((await page.request.post(`${origin}/api/web-auth`, { data: { password: 'fixture-secret' } })).ok()).toBe(true);
    await page.goto(`${origin}/?place=${encodeURIComponent(JSON.stringify(place))}`);
    await expect(settings(page)).toBeVisible({ timeout: 30_000 });
  }

  for (const [place, title, path, pageTitle, pagePath, shown] of [
    [{ page: 'models', harness: 'claude', section: 'auth' }, 'Claude Code', '设置 › Harness', 'Harness', '设置', '[data-settings-section="auth"]'],
    [{ page: 'cells', cell: 'qa', focus: 'key' }, 'AIHub qa', '设置 › AIHub › 连接', '连接', '设置 › AIHub', '[data-settings-target="key"]'],
    // (A workspace's place is walked in the app itself, mobile-settings.spec.ts: the workspace index is App's.)
    [{ page: 'projects', cell: 'default', project: 'workbench' }, 'workbench', '设置 › AIHub › 项目', '项目', '设置 › AIHub', undefined],
  ] as const) {
    test(`opened at ${title} it shows that object; back goes to ${pageTitle}'s list at its row, then the list of pages, then closes`, async ({ page }) => {
      test.setTimeout(90_000);
      await openAt(page, place);
      await level(page, title, path, `返回${/^[A-Za-z]/.test(pageTitle) ? ' ' : ''}${pageTitle}`);
      if (shown) await expect(content(page).locator(shown).first()).toBeInViewport();
      expect(await back(page)).toBe(true);
      await level(page, pageTitle, pagePath, '返回设置列表');
      await expect(content(page).locator('[aria-pressed="true"]').first()).toBeFocused();
      expect(await back(page)).toBe(true);
      await level(page, '设置', undefined, '关闭设置');
      expect(await back(page)).toBe(true);
      await expect(settings(page)).toHaveCount(0);
    });
  }

  test('opened at a section of Harness with no Harness named it shows the list; the row picked shows that section', async ({ page }) => {
    test.setTimeout(90_000);
    await openAt(page, { page: 'models' });
    await level(page, 'Harness', '设置', '返回设置列表');
    expect(await back(page)).toBe(true);
    // 使用偏好's 「管理连接」 (as 能力档's link) names Harness's 授权状态 and no Harness: the list (M-DESIGN: only a Harness
    // named goes a level deeper), then the one picked at that section.
    await go(page, '使用偏好');
    await settings(page).getByRole('button', { name: '管理连接', exact: true }).click();
    await level(page, 'Harness', '设置', '返回设置列表');
    await settings(page).getByRole('navigation', { name: 'Harness 列表', exact: true }).getByRole('button', { name: 'Claude Code', exact: true }).click();
    await level(page, 'Claude Code', '设置 › Harness', '返回 Harness');
    await expect(content(page).locator('[data-settings-section="auth"]').first()).toBeInViewport();
    expect(await back(page)).toBe(true);
    await level(page, 'Harness', '设置', '返回设置列表');
    // Back on the list, the place is left: Pi picked now shows from its top.
    await settings(page).getByRole('navigation', { name: 'Harness 列表', exact: true }).getByRole('button', { name: 'Pi', exact: true }).click();
    await level(page, 'Pi', '设置 › Harness', '返回 Harness');
    expect(await content(page).evaluate(element => element.scrollTop)).toBe(0);
  });
});
