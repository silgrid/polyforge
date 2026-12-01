// carries: v0.3.0/client/src/renderer/App.tsx, v0.3.0/client/src/renderer/SettingsView.tsx, v0.3.0/client/src/renderer/settings/**, v0.3.0/client/src/renderer/settings-view.css, v0.3.0/workstation/service/settings-service.ts, v0.3.0/client/src/shared/workspace-wire.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import type { SettingsHarnessDefaults } from '../src/renderer/settings/types.ts';
import { HttpError, readJson } from '../../workstation/service/http.ts';
import { createSettingsService } from '../../workstation/service/settings-service.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

let server: Server;
let origin: string;
let root: string;
let service: ReturnType<typeof createSettingsService>;
let rejectReads: boolean;
const currentBundle = { id: '00000000-0000-4000-8000-000000000006', version: '0.3.0-dev.6' };
const settings = (page: Page) => page.getByRole('dialog', { name: 'Client App 设置' });
const category = (page: Page, name: string) => settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name, exact: true });
const harnessPanel = (page: Page) => settings(page).getByRole('region', { name: 'Harness 设置', exact: true });
const harnessList = (page: Page) => harnessPanel(page).getByRole('navigation', { name: 'Harness 列表', exact: true });
const harnessDetail = (page: Page) => harnessPanel(page).getByRole('region', { name: 'Harness 详情', exact: true });
const harnessSection = (page: Page, name: string) => harnessDetail(page).getByRole('region', { name, exact: true });
const claudeLogin = (page: Page) => harnessSection(page, '授权状态（登录）').getByRole('region', { name: 'Claude Code 本机登录', exact: true });
const polyTab = (page: Page, name: 'Cells' | '工作空间' | 'Workflow') =>
  settings(page).getByRole('navigation', { name: 'Polyforge 配置' }).getByRole('button', { name, exact: true });
/** The Profile a Cell's details show (its first key-value pair). */
const cellProfile = (page: Page) => settings(page).getByRole('region', { name: 'Cell 详情' }).locator('dl').first().getByRole('definition').first();
// The light theme's --blue-bg and --blue (style.css).
const blueBg = 'rgb(237, 242, 252)';
const blue = 'rgb(36, 91, 206)';

async function expectHarnessSections(page: Page) {
  await expect(harnessDetail(page).getByRole('heading', { name: /^(安装状态|授权状态（登录）|模型列表管理|默认值)$/ }))
    .toHaveText(['安装状态', '授权状态（登录）', '模型列表管理', '默认值']);
}

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function signIn(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置工作站', exact: true }).click();
  await page.getByLabel('工作站密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openSettings(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true });
test.beforeAll(async ({}, info) => {
  root = join(info.project.outputDir, 'settings-fixture');
  mkdirSync(root, { recursive: true });
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  const assets = join(root, 'assets');
  await build({ configFile: false, root: resolve('src/renderer'), base: './', plugins: [react()],
    build: { outDir: assets, emptyOutDir: true }, logLevel: 'warn' });
  server = createFixture({ assets, tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (request, response) => {
    const { pathname } = new URL(request.url ?? '/', origin);
    if (pathname !== '/api/settings' && !pathname.startsWith('/api/settings/')) return fallback.call(server, request, response);
    const verify = () => {
      if (!/(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '')) throw new HttpError(401, 'Fixture login required.');
    };
    try {
      verify();
      if (pathname === '/api/settings/claude-account' && request.method === 'GET') return json(response, { available: true, loggedIn: false });
      if (pathname === '/api/settings' && request.method === 'GET') {
        if (rejectReads) return json(response, { error: '设置读取暂不可用。' }, 503);
        return json(response, await service.read(verify));
      }
      if (pathname === '/api/settings/connections' && request.method === 'GET') return json(response, { connections: [] });
      if (pathname === '/api/settings/session-defaults' && request.method === 'GET') {
        return json(response, { harnessDefaults: [
          { harness: 'pi', model: 'fixture / swift', modelOptions: [{ value: 'fixture / swift', label: 'Fast Model' }],
            effort: 'medium', effortOptions: [{ value: 'medium', label: '中' }], permission: '', permissionOptions: [] },
          { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [], permission: '', permissionOptions: [] },
        ] });
      }
      if (pathname === '/api/settings/components' && request.method === 'GET') return json(response, await service.checkComponents(verify));
      if (pathname === '/api/settings/workflows/validate' && request.method === 'POST') return json(response, await service.validate(verify));
      if (pathname === '/api/settings/config' && request.method === 'POST') {
        const input = await readJson(request, 24 * 1024);
        if (['cell-add', 'cell-rotate-key', 'cell-remove'].includes(input.kind as string) && request.headers.origin !== origin) {
          throw new HttpError(403, 'Fixture origin required.');
        }
        return json(response, await service.write(input, verify));
      }
      json(response, { error: 'Fixture does not run Claude login.' }, 405);
    } catch (error) {
      // Like the station: an HttpError's extra fields (a pf refusal's source and code) ride along.
      json(response, { error: error instanceof Error ? error.message : 'Fixture failed.', ...(error instanceof HttpError ? error.extra : {}) },
        error instanceof HttpError ? error.status : 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  origin = `https://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

let originalConfigHome: string | undefined;
test.afterEach(() => {
  if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalConfigHome;
});

test.beforeEach(async ({ page }, info) => {
  const cwd = info.outputPath('station');
  const bin = join(cwd, 'components', 'releases', currentBundle.id, 'bin', 'pf');
  mkdirSync(dirname(bin), { recursive: true });
  copyFileSync(resolve('../workstation/service/test/fixtures/pf-settings.mjs'), bin);
  chmodSync(bin, 0o700);
  const configHome = join(cwd, 'config');
  mkdirSync(join(configHome, 'polyforge'), { recursive: true });
  // pf runs with the service's environment at call time (pf-run.ts pfEnv), so the test's Cell files stay in place until it ends.
  originalConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  service = createSettingsService({ bin, cwd, piBin: bin, state: cwd });
  rejectReads = false;
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test('opens the general, Harness and version surfaces with honest availability', async ({ page }, info) => {
  expect((await page.request.get(`${origin}/api/settings`)).status()).toBe(401);
  await signIn(page);
  await openSettings(page);
  // 40px from every edge of the 1440x980 viewport, at most 1320x880.
  const expectBox = async (box: [number, number, number, number]) => {
    const dimensions = (await settings(page).boundingBox())!;
    for (const [actual, expected] of [[dimensions.x, box[0]], [dimensions.y, box[1]], [dimensions.width, box[2]], [dimensions.height, box[3]]]) {
      expect(Math.abs(actual - expected)).toBeLessThan(1);
    }
  };
  await expectBox([60, 50, 1320, 880]);
  // A short window keeps the height the minimum window (460px) had before, and the page scrolls.
  await page.setViewportSize({ width: 1000, height: 460 });
  await expectBox([40, 12, 920, 436]);
  const content = settings(page).locator('.pf-settings-content');
  await expect(content).toHaveCSS('overflow-y', 'auto');
  expect(await content.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 980 });
  await expectBox([60, 50, 1320, 880]);
  // The backdrop reaches the right edge: no reserved scrollbar gutter is left uncovered.
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollbarGutter)).toBe('auto');
  // The theme follows the system until a choice is saved.
  await expect(settings(page).getByRole('radio', { name: '跟随系统' })).toBeChecked();
  await page.screenshot({ path: info.outputPath('client-settings-general.png') });
  await settings(page).getByText('深色', { exact: true }).click();
  await expect(settings(page)).toHaveAttribute('data-theme', 'dark');
  await settings(page).getByText('浅色', { exact: true }).click();
  // Boolean preferences are switches: a pill that turns blue when on, operable with Space.
  const preferences = settings(page).getByRole('navigation', { name: '常规分类' }).getByRole('button', { name: '使用偏好', exact: true });
  await preferences.click();
  const compact = settings(page).getByRole('switch', { name: '紧凑列表' });
  await expect(compact).not.toBeChecked();
  await expect(compact).toHaveCSS('appearance', 'none');
  await expect(compact).toHaveCSS('border-radius', '12px');
  await compact.focus();
  await page.keyboard.press('Space');
  await expect(compact).toBeChecked();
  await expect(compact).toHaveCSS('background-color', blue);
  await page.keyboard.press('Space');
  await expect(compact).not.toBeChecked();
  // A selected row keeps its blue under the pointer; an unselected one turns grey.
  await preferences.hover();
  await expect(preferences).toHaveCSS('background-color', blueBg);
  await expect(preferences).toHaveCSS('color', blue);
  await page.screenshot({ path: info.outputPath('client-settings-preferences.png') });
  // App opens the first-use guide in place of Settings; its connection step returns to the Harness page.
  await settings(page).getByRole('button', { name: '入门与演示', exact: true }).click();
  await settings(page).getByRole('button', { name: '打开引导', exact: true }).click();
  const guide = page.getByRole('dialog', { name: '首次使用' });
  await expect(guide).toBeVisible();
  await expect(settings(page)).toBeHidden();
  await expect(guide.getByRole('listitem').first()).toContainText('已完成');
  await guide.getByRole('button', { name: '管理连接', exact: true }).click();
  await expect(guide).toBeHidden();
  await expect(category(page, 'Harness')).toHaveAttribute('aria-current', 'page');
  await category(page, 'Harness').click();
  await expect(harnessPanel(page).getByRole('heading', { name: 'Harness', exact: true })).toHaveCount(1);
  await expect(harnessPanel(page).getByRole('combobox', { name: 'Harness', exact: true })).toHaveCount(0);
  await expect(harnessList(page).getByRole('button')).toHaveText(['Pi', 'Claude Code']);
  await expect(harnessList(page).getByRole('button', { name: 'Pi', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectHarnessSections(page);
  const listBox = (await harnessList(page).boundingBox())!;
  const detailBox = (await harnessDetail(page).boundingBox())!;
  expect(detailBox.x).toBeGreaterThanOrEqual(listBox.x + listBox.width);
  expect(detailBox.y).toBe(listBox.y);
  const defaults = harnessSection(page, '默认值');
  await expect(harnessSection(page, '安装状态').getByRole('status')).toHaveText('暂无安装状态');
  await expect(defaults.getByLabel('新会话默认模型')).toHaveValue('fixture / swift');
  await expect(defaults.getByLabel('新会话默认 Effort')).toHaveValue('medium');
  await expect(defaults.getByRole('combobox', { name: '新会话默认权限' })).toHaveCount(0);
  await expect(defaults.getByText('当前运行时未报告可选的权限档。')).toBeVisible();
  await expect(claudeLogin(page)).toHaveCount(0);
  await expect(harnessDetail(page).getByRole('button', { name: '开始登录', exact: true })).toHaveCount(0);
  await expect(harnessDetail(page).getByRole('button', { name: '核验配置', exact: true })).toHaveCount(0);
  const models = harnessSection(page, '模型列表管理');
  await expect(models.getByText('模型来自 Pi 原生目录。连接凭据和服务可用性需单独验证。')).toBeVisible();
  const swift = models.locator('details').filter({ has: page.getByText('Fast Model', { exact: true }) });
  await swift.locator('summary').click();
  const metadata = (label: string) => swift.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd');
  await expect(metadata('上下文长度（tokens）')).toHaveText('16,000');
  await expect(metadata('图片输入')).toHaveText('支持');
  await page.screenshot({ path: info.outputPath('client-settings.png') });
  await settings(page).getByRole('button', { name: '完成' }).click();
  const trigger = page.locator('summary[aria-label="Polyforge 版本"]');
  await trigger.click();
  const version = page.getByRole('region', { name: '当前版本' });
  const check = version.getByRole('button', { name: '检查更新', exact: true });
  await expect(check).toBeEnabled();
  await expect(version.locator('.pf-version-body')).toHaveText('工作站版本 · 未知');
  await check.click();
  await expect(version.getByRole('status')).toHaveText('✓ 工作站组件已是渠道最新版');
  await expect(version.getByText('工作站版本 · v0.2.27', { exact: true })).toBeVisible();
  const previous = version.getByText('已安装的上一版本 v0.2.26。', { exact: true });
  await expect(previous).toBeHidden();
  await version.getByText('版本回退', { exact: true }).click();
  await expect(previous).toBeVisible();
  await page.screenshot({ path: info.outputPath('client-version-popover.png') });
  await page.keyboard.press('Escape');
  await expect(version).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('shows the installed workstation previous version on open and reopen without checking the channel', async ({ page }, info) => {
  const selection = info.outputPath('station', 'components', 'selection.json');
  const previous = { id: '00000000-0000-4000-8000-000000000005', version: '0.3.0-dev.5' };
  writeFileSync(selection, JSON.stringify({ current: currentBundle, previous, pending: null }));
  let checks = 0;
  await page.route(`${origin}/api/settings/components`, async route => {
    checks++;
    await route.abort();
  });

  await signIn(page);
  const trigger = page.locator('summary[aria-label="Polyforge 版本"]');
  const panel = page.getByRole('region', { name: '当前版本', exact: true });
  async function openRollback() {
    await trigger.click();
    await expect(panel.getByRole('button', { name: '检查工作站更新', exact: true })).toBeEnabled();
    await expect(panel.locator('.pf-version-body')).toHaveText('工作站版本 · 0.3.0-dev.6');
    await panel.getByText('工作站版本回退', { exact: true }).click();
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    await openRollback();
    await expect(panel.getByText('已安装的上一版本 0.3.0-dev.5。', { exact: true })).toBeVisible();
    await trigger.click();
    await expect(panel).toBeHidden();
  }

  writeFileSync(selection, JSON.stringify({ current: currentBundle, previous: null, pending: null }));
  await openRollback();
  await expect(panel.getByText('工作站没有上一版的安装记录。', { exact: true })).toBeVisible();
  expect(checks).toBe(0);
});

test('checks the workstation channel and refreshes installed versions', async ({ page }) => {
  let installed: { version?: string; bundleVersion: string; bundlePreviousVersion?: string | null } =
    { version: 'v0.2.4', bundleVersion: '0.3.0-dev.2' };
  let channel: { latest: string; previous?: string; upgradable: boolean } =
    { latest: '0.3.0-dev.4', previous: '0.3.0-dev.2', upgradable: true };
  let checkedCurrent: string | undefined;
  let checkFailure: Promise<void> | undefined;
  const requests: string[] = [];
  await page.route(`${origin}/api/settings`, async route => {
    requests.push('settings');
    await route.fulfill({ json: installed });
  });
  await page.route(`${origin}/api/settings/components`, async route => {
    expect(route.request().method()).toBe('GET');
    requests.push('components');
    if (checkFailure) {
      await checkFailure;
      return route.fulfill({ status: 503, json: { error: '更新检查暂不可用。' } });
    }
    await route.fulfill({ json: { kind: 'bundle', current: checkedCurrent ?? installed.bundleVersion, ...channel } });
  });

  await signIn(page);
  await page.locator('summary[aria-label="Polyforge 版本"]').click();
  const panel = page.getByRole('region', { name: '当前版本', exact: true });
  const check = panel.getByRole('button', { name: '检查工作站更新', exact: true });
  await expect(check).toBeEnabled();
  await expect(panel.locator('.pf-version-body')).toHaveText('工作站版本 · 0.3.0-dev.2');
  await expect(panel.getByRole('button', { name: '更新本地工作站…', exact: true })).toHaveCount(0);
  expect(requests).toEqual(['settings']);

  installed = { version: 'v0.2.5', bundleVersion: '0.3.0-dev.3' };
  await check.click();
  await expect(panel.getByRole('status')).toHaveText('工作站可升级至 0.3.0-dev.4');
  await expect(panel.getByText('工作站版本 · 0.3.0-dev.3', { exact: true })).toBeVisible();
  const previous = (version: string) => panel.getByText(`已安装的上一版本 ${version}。`, { exact: true });
  await expect(previous('0.3.0-dev.2')).toBeHidden();
  await panel.getByText('工作站版本回退', { exact: true }).click();
  await expect(previous('0.3.0-dev.2')).toBeVisible();
  expect(requests).toEqual(['settings', 'components', 'settings']);

  installed = { bundleVersion: '0.3.0-dev.4', bundlePreviousVersion: null };
  channel = { latest: '0.3.0-dev.3', previous: '0.3.0-dev.3', upgradable: false };
  await check.click();
  await expect(panel.getByRole('status')).toHaveText('工作站暂无可用更新（频道 0.3.0-dev.3）');
  await expect(panel.getByText('工作站版本 · 0.3.0-dev.4', { exact: true })).toBeVisible();
  await expect(panel.getByText('工作站没有上一版的安装记录。', { exact: true })).toBeVisible();
  await expect(check).toBeEnabled();

  checkedCurrent = installed.bundleVersion;
  installed = { bundleVersion: '0.3.0-dev.5' };
  channel = { latest: '0.3.0-dev.5', previous: '0.3.0-dev.3', upgradable: true };
  await check.click();
  await expect(panel.getByRole('status')).toHaveText('工作站版本已变更，请重新检查更新');
  await expect(panel.getByText('工作站版本 · 0.3.0-dev.5', { exact: true })).toBeVisible();
  await expect(panel.getByText('工作站上一版未知。', { exact: true })).toBeVisible();
  await expect(previous('0.3.0-dev.3')).toHaveCount(0);

  const failure = Promise.withResolvers<void>();
  checkFailure = failure.promise;
  await check.click();
  await expect(panel.getByRole('status')).toHaveText('正在检查…');
  await expect(check).toBeDisabled();
  failure.resolve();
  await expect(panel.getByRole('alert')).toHaveText('更新检查暂不可用。');
  await expect(check).toBeEnabled();
});

test('updates an owned local workstation from the version panel with an older seed', async ({ page }) => {
  const firstUpdate = Promise.withResolvers<void>();
  let updates = 0;
  await page.exposeFunction('requestLocalWorkstationUpdate', async () => {
    if (++updates === 1) await firstUpdate.promise;
    else throw new Error('无法启动本地工作站更新。');
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeLocalWorkstation', {
      value: { update: Reflect.get(window, 'requestLocalWorkstationUpdate') },
    });
  });
  await page.route(`${origin}/api/settings/components`, route =>
    route.fulfill({ json: { current: 'v0.2.26', latest: 'v0.2.27' } }));

  await signIn(page);
  const trigger = page.locator('summary[aria-label="Polyforge 版本"]');
  await trigger.click();
  const panel = page.getByRole('region', { name: '当前版本', exact: true });
  const update = panel.getByRole('button', { name: '更新本地工作站…', exact: true });
  await expect(panel.getByText('工作站版本 · 未知', { exact: true })).toBeVisible();
  await expect(update).toBeVisible();
  await expect(update).toBeEnabled();
  await panel.getByRole('button', { name: '检查更新', exact: true }).click();
  await expect(panel.getByRole('status')).toHaveText('工作站渠道最新版 v0.2.27（当前 v0.2.26）');
  await expect(panel.getByText('工作站版本 · v0.2.26', { exact: true })).toBeVisible();
  expect(updates).toBe(0);

  await update.click();
  await expect(update).toBeDisabled();
  await expect(panel.getByText('正在处理本地工作站更新…', { exact: true })).toBeVisible();
  await expect.poll(() => updates).toBe(1);
  await trigger.click();
  await expect(panel).toBeHidden();
  await trigger.click();
  await expect(update).toBeDisabled();
  firstUpdate.resolve();
  await expect(update).toBeEnabled();
  expect(updates).toBe(1);

  await update.click();
  await expect(panel.getByRole('alert')).toHaveText('无法启动本地工作站更新。');
  await expect(update).toBeEnabled();
  expect(updates).toBe(2);
});

test('switches Harness installation and defaults independently on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready' } } })).ok()).toBe(true);
  const rows: SettingsHarnessDefaults[] = [
    { harness: 'pi', model: 'fixture / swift', modelOptions: [{ value: 'fixture / swift', label: 'Fast Model' }],
      effort: 'medium', effortOptions: [{ value: 'medium', label: '中' }], permission: '', permissionOptions: [] },
    { harness: 'claude', model: 'sonnet', modelOptions: [{ value: 'sonnet', label: 'Sonnet' }],
      effort: 'high', effortOptions: [{ value: 'high', label: '高' }], permission: 'default',
      permissionOptions: [{ value: 'default', label: '默认' }, { value: 'plan', label: '计划模式' }],
      permissionDescription: '为新建的 Claude Code 会话选择权限档。' },
  ];
  const defaultsUrl = `${origin}/api/settings/session-defaults`;
  await page.route(defaultsUrl, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { harnessDefaults: rows } });
    const saved = route.request().postDataJSON();
    expect(saved).toEqual({ harness: 'claude', field: 'permission', value: 'plan' });
    rows[1].permission = 'plan';
    await route.fulfill({ json: { harnessDefaults: rows, saved } });
  });
  await signIn(page);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await openSettings(page);
  await category(page, 'Harness').click();
  const pi = harnessList(page).getByRole('button', { name: 'Pi', exact: true });
  const claude = harnessList(page).getByRole('button', { name: 'Claude Code', exact: true });
  const installation = harnessSection(page, '安装状态');
  const defaults = harnessSection(page, '默认值');
  const model = defaults.getByLabel('新会话默认模型');
  await expect(installation.getByRole('status')).toHaveText('已安装');
  await expect(model).toHaveValue('fixture / swift');
  // The read-state line above the page shifts the layout until every settings read settles.
  await expect(settings(page).getByText('正在读取工作站设置…')).toHaveCount(0);
  const listBox = (await harnessList(page).boundingBox())!;
  const detailBox = (await harnessDetail(page).boundingBox())!;
  expect(detailBox.y).toBeGreaterThanOrEqual(listBox.y + listBox.height);
  expect(detailBox.x).toBe(listBox.x);

  await claude.click();
  await expect(claude).toHaveAttribute('aria-pressed', 'true');
  await expectHarnessSections(page);
  await expect(installation.getByRole('status')).toHaveText('未安装');
  await expect(model).toHaveCount(0);
  const initialize = installation.getByRole('button', { name: '初始化 Claude Code', exact: true });
  await initialize.click();
  await expect(installation.getByRole('status')).toHaveText('安装中…');
  expect((await page.request.post(`${origin}/__fixture/harness-finish`, { data: { harness: 'claude' } })).ok()).toBe(true);
  await expect(installation.getByRole('status')).toHaveText('已安装 · 0.1.0-fixture');
  await expect(claudeLogin(page).getByRole('button', { name: '开始登录', exact: true })).toBeEnabled();
  await expect(model).toHaveValue('sonnet');
  await expect(defaults.getByLabel('新会话默认 Effort')).toHaveValue('high');
  const permission = defaults.getByRole('combobox', { name: /新会话默认权限/ });
  await expect(permission).toHaveValue('default');
  await permission.selectOption('plan');
  await expect(permission).toHaveValue('plan');
  await expect(harnessPanel(page)).toHaveCount(1);
  expect(await harnessPanel(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);

  await pi.click();
  await expect(pi).toHaveAttribute('aria-pressed', 'true');
  await expect(claudeLogin(page)).toHaveCount(0);
  await expect(model).toHaveValue('fixture / swift');
  await expect(defaults.getByLabel('新会话默认 Effort')).toHaveValue('medium');
  await expect(permission).toHaveCount(0);
  await expect(defaults.getByText('当前运行时未报告可选的权限档。')).toBeVisible();
  await claude.click();
  await expect(permission).toHaveValue('plan');
});

test('shows one workstation version and every Harness with its install state on the workstation page', async ({ page }, info) => {
  writeFileSync(info.outputPath('station', 'components', 'selection.json'), JSON.stringify({ current: currentBundle, previous: null, pending: null }));
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready' } } })).ok()).toBe(true);
  await signIn(page);
  await openSettings(page);
  await settings(page).getByRole('navigation', { name: '常规分类' }).getByRole('button', { name: '当前工作站', exact: true }).click();
  // 连接与运行环境 and Harness are sibling areas; the version is the Bundle's, and pf is not listed on its own.
  const environment = settings(page).getByRole('region', { name: '连接与运行环境', exact: true });
  await expect(environment.getByRole('term')).toHaveText(['工作站地址', '连接状态', '工作站版本']);
  await expect(environment.getByRole('definition').nth(2)).toHaveText(currentBundle.version);
  const harnesses = settings(page).getByRole('region', { name: 'Harness', exact: true });
  await expect(harnesses.getByRole('term')).toHaveText(['Pi', 'Claude Code']);
  await expect(harnesses.getByRole('definition')).toHaveText([/^已安装/, '未安装']);
  await expect(settings(page).getByRole('region', { name: '常规设置' }).getByText(/Bundle|pf 版本|运行时/)).toHaveCount(0);
  // Every label stays on one line.
  for (const term of await settings(page).getByRole('term').all()) expect((await term.boundingBox())!.height).toBeLessThan(24);
  await page.screenshot({ path: info.outputPath('client-settings-workstation.png') });
});

test('refreshes the Claude catalog after CLI login and retries when the runtime has no catalog', async ({ page }) => {
  await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready', claude: 'ready' } } });
  const settingsUrl = `${origin}/api/settings`;
  expect((await page.request.get(settingsUrl)).status()).toBe(401);
  let reads = 0;
  let loggedIn = false;
  let catalogReady = false;
  let finishRead!: () => void;
  const readPending = new Promise<void>(resolve => { finishRead = resolve; });
  const unavailable = 'Claude CLI 未能读取当前配置的模型目录。';
  await page.route(settingsUrl, async route => {
    reads++;
    if (loggedIn) await readPending;
    await route.fulfill({ json: {
      harnessCatalogs: { pi: [{ provider: 'fixture', id: 'pi-only', name: 'Pi Model' }],
        ...(loggedIn && catalogReady && { claude: [{ id: 'cli-sonnet', name: 'CLI Sonnet' }] }) },
      issues: loggedIn && catalogReady ? undefined : { claudeModels: unavailable },
    } });
  });
  await page.route(`${origin}/api/settings/connections`, route => route.fulfill({ json: { connections: [{
    id: 'claude-gateway', harness: 'claude', name: '团队 Claude 网关', authentication: 'third-party',
    protocol: 'anthropic-messages', version: 'v1', hasApiKey: true, models: [],
  }] } }));
  await page.route(`${settingsUrl}/claude-account`, route => route.fulfill({ json: { available: true, loggedIn } }));
  await page.route(`${settingsUrl}/claude-login?*`, async route => {
    loggedIn = true;
    await route.fulfill({ json: { id: 'fixture-login', state: 'done', output: '' } });
  });
  await page.route(`${settingsUrl}/claude-login`, async route => {
    expect(route.request().postDataJSON()).toEqual({ action: 'start' });
    await route.fulfill({ json: { id: 'fixture-login', state: 'running', output: '' } });
  });
  await signIn(page);
  await openSettings(page);
  await category(page, 'Harness').click();
  await harnessList(page).getByRole('button', { name: 'Claude Code', exact: true }).click();
  const models = harnessSection(page, '模型列表管理');
  const auth = harnessSection(page, '授权状态（登录）');
  const refresh = models.getByRole('button', { name: '刷新模型列表' });
  await expect(auth.getByText('团队 Claude 网关')).toBeVisible();
  await expect(auth.getByRole('button', { name: '添加连接' })).toHaveCount(0);
  await expect(models.getByText(unavailable)).toBeVisible();
  const firstRead = reads;
  await refresh.click();
  await expect.poll(() => reads).toBe(firstRead + 1);
  await expect(models.getByText(unavailable)).toBeVisible();
  const readsBeforeLogin = reads;
  try {
    await claudeLogin(page).getByRole('button', { name: '开始登录' }).click();
    await expect(claudeLogin(page).getByText('已登录', { exact: true })).toBeVisible();
    await expect.poll(() => reads).toBe(readsBeforeLogin + 1);
    await expect(models.getByRole('status')).toHaveText('正在读取模型目录…');
    await expect(refresh).toBeDisabled();
  } finally {
    catalogReady = true;
    finishRead();
  }
  await expect(models.getByText('CLI Sonnet', { exact: false })).toBeVisible();
  await expect(models.getByText('Pi Model', { exact: false })).toHaveCount(0);
  await expect(models.getByText(unavailable)).toHaveCount(0);
  expect(reads).toBe(readsBeforeLogin + 1);
});

test('saves Pi authorization separately from its models and refreshes the catalog after successful writes', async ({ page }) => {
  const settingsUrl = `${origin}/api/settings`;
  const marker = 'fixture-credential-must-stay-out-of-settings';
  const model = { id: 'configured-id', name: 'Configured Model' };
  let reads = 0;
  let saved = false;
  let modelSaved = false;
  let modelAttempts = 0;
  let rejectSave = true;
  let rejectModel = true;
  const connection = { id: 'custom', harness: 'pi', name: 'Pi 网关', authentication: 'third-party',
    protocol: 'openai-completions', version: 'v1', hasApiKey: true };
  await page.route(settingsUrl, async route => {
    reads++;
    await route.fulfill({ json: {
      piAuthorizations: [{ provider: 'native-oauth', method: 'oauth', refresh: marker }, { provider: 'native-key', method: 'api-key', key: marker }],
      harnessCatalogs: { pi: saved ? [{ provider: 'native-key', id: 'reported-id', name: 'Reported Model' },
        ...(modelSaved ? [{ provider: 'custom', ...model }] : [])] : [] },
    } });
  });
  await page.route(`${settingsUrl}/session-defaults`, route => route.fulfill({ json: { harnessDefaults: [
    { harness: 'pi', model: 'fixture / swift', modelOptions: [{ value: 'fixture / swift', label: 'Fast Model' },
      ...(modelSaved ? [{ value: 'custom / configured-id', label: model.name }] : [])],
    effort: '', effortOptions: [], permission: '', permissionOptions: [] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [], permission: '', permissionOptions: [] },
  ] } }));
  await page.route(`${settingsUrl}/connections`, async route => {
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON();
      if (input.action === 'add') {
        expect(input).toEqual({ action: 'add', name: 'Pi 网关', protocol: 'openai-completions',
          address: 'https://example.invalid/v1', apiKey: 'new-fixture-key' });
        if (rejectSave) return route.fulfill({ status: 403, json: { error: '当前工作站拒绝写入。' } });
        saved = true;
      } else {
        expect(input).toEqual({ action: 'add-model', id: 'custom', version: 'v1', modelId: model.id });
        modelAttempts++;
        if (rejectModel) return route.fulfill({ status: 409, json: { error: '当前工作站拒绝添加模型。' } });
        modelSaved = true;
      }
    }
    await route.fulfill({ json: { connections: saved ? [{ ...connection, models: modelSaved ? [model] : [] }] : [] } });
  });
  await signIn(page);
  await openSettings(page);
  await category(page, 'Harness').click();
  const auth = harnessSection(page, '授权状态（登录）');
  const models = harnessSection(page, '模型列表管理');
  await expect(auth.getByText('native-oauth')).toContainText('OAuth 登录');
  await expect(auth.getByText('native-key')).toContainText('API Key');
  await expect(auth.getByLabel('API Key', { exact: true })).toHaveCount(0);
  await expect(auth.getByText(marker)).toHaveCount(0);
  await expect(models.getByText('Pi 未返回可用的原生模型。')).toBeVisible();
  await expect(models.getByText('Fast Model', { exact: false })).toHaveCount(0);
  const readsBeforeSave = reads;
  await auth.getByRole('button', { name: '添加连接' }).click();
  // App passes both writers, so both ways to add a Pi connection are offered.
  const picker = page.getByRole('dialog', { name: '添加连接' });
  await expect(picker.getByRole('button', { name: /^预设服务商 API Key/ })).toBeEnabled();
  await picker.getByRole('button', { name: /^第三方 API/ }).click();
  const form = page.getByRole('dialog', { name: '添加第三方 API' });
  await form.getByLabel('显示名称').fill('Pi 网关');
  await form.getByLabel('接口地址').fill('https://example.invalid/v1');
  await expect(form.getByLabel('模型 ID')).toHaveCount(0);
  await form.getByLabel('API Key').fill('new-fixture-key');
  await form.getByRole('button', { name: '添加连接' }).click();
  await expect(form.getByRole('alert')).toHaveText('当前工作站拒绝写入。');
  expect(reads).toBe(readsBeforeSave);
  rejectSave = false;
  await form.getByRole('button', { name: '添加连接' }).click();
  await expect(form).toHaveCount(0);
  await expect(models.getByText('Reported Model', { exact: false })).toBeVisible();
  const group = models.getByRole('region', { name: '已配置连接 · Pi 网关' });
  await expect(group.getByText('此连接尚未添加模型。')).toBeVisible();
  expect(reads).toBe(readsBeforeSave + 1);

  await group.getByRole('button', { name: '添加模型' }).click();
  const modelForm = page.getByRole('dialog', { name: '添加模型' });
  const modelId = modelForm.getByLabel('模型 ID');
  const submitModel = modelForm.getByRole('button', { name: '添加模型' });
  await modelId.fill('invalid id');
  await submitModel.click();
  await expect(modelForm.getByRole('alert')).toContainText('请输入有效的模型 ID');
  expect(modelAttempts).toBe(0);
  await modelId.fill(` ${model.id} `);
  await submitModel.click();
  await expect(modelForm.getByRole('alert')).toHaveText('当前工作站拒绝添加模型。');
  await expect(modelId).toHaveValue(` ${model.id} `);
  expect(reads).toBe(readsBeforeSave + 1);
  rejectModel = false;
  await submitModel.click();
  await expect(modelForm).toHaveCount(0);
  await expect(group.getByText(model.name, { exact: false })).toBeVisible();
  await expect(models.getByText(model.name, { exact: false })).toHaveCount(1);
  await expect(harnessSection(page, '默认值').getByRole('option', { name: model.name, exact: true })).toHaveCount(1);
  expect(reads).toBe(readsBeforeSave + 2);
});

test('groups models by provider and keeps confirmed capabilities and defaults across failed writes', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const settingsUrl = `${origin}/api/settings`;
  const provider = 'polyforge-12345678-1234-4234-8234-123456789abc';
  const id = 'chat';
  const unknownId = 'unknown-' + 'long-model-id-'.repeat(8);
  const managedValue = JSON.stringify([provider, id]);
  const nativeValue = JSON.stringify(['native-provider', id]);
  const native = { value: '', label: '沿用原生默认值' };
  const connection = { id: provider, harness: 'pi', name: '团队网关', authentication: 'third-party',
    protocol: 'openai-completions', hasApiKey: true };
  const version = 1;
  const reasoning = false;
  let rejectDefault = true;
  let model = nativeValue;
  let effort = '';
  let catalogReads = 0;
  let defaultsReads = 0;
  const defaultsResponse = () => ({ harnessDefaults: [
    { harness: 'pi', model, modelOptions: [native, { value: nativeValue, label: '服务端原生模型标签' },
      { value: managedValue, label: `网关模型 · ${provider}` }], effort,
    effortOptions: model === managedValue && reasoning ? [native, { value: 'xhigh', label: '服务端极高档' }] : [],
    effortDescription: model === managedValue && reasoning ? '保存后应用于新会话。' : '目录未报告当前模型的可用 Effort。',
    permission: '', permissionOptions: [] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [], permission: '', permissionOptions: [] },
  ] });
  await page.route(settingsUrl, route => {
    catalogReads++;
    return route.fulfill({ json: { harnessCatalogs: { pi: [
      { provider, id, name: '网关模型', reasoning, efforts: reasoning ? ['off', 'xhigh'] : ['off'], contextTokens: 64000, imageInput: false },
      { provider: 'native-provider', id, name: id, reasoning: true, efforts: ['low'], contextTokens: 32000, imageInput: true },
    ] } } });
  });
  // App passes the model writers; model-connections.spec.ts covers saving parameters and toggling models end to end.
  const toggles: unknown[] = [];
  await page.route(`${settingsUrl}/connections`, async route => {
    if (route.request().method() === 'POST') {
      toggles.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: '此模型是新会话默认值。请先在「默认值」中改用其他模型，再停用。' } });
    }
    await route.fulfill({ json: { connections: [{ ...connection, version: `v${version}`,
      models: [{ id, name: id, reasoning, inputPrice: 0 }, { id: unknownId, name: unknownId }] }] } });
  });
  await page.route(`${settingsUrl}/session-defaults`, async route => {
    if (route.request().method() === 'GET') {
      defaultsReads++;
      return route.fulfill({ json: defaultsResponse() });
    }
    const saved = route.request().postDataJSON();
    if (saved.field === 'model') {
      expect(saved).toEqual({ harness: 'pi', field: 'model', value: managedValue });
      if (rejectDefault) return route.fulfill({ status: 409, json: { error: '当前默认模型未保存。' } });
      model = saved.value;
    } else {
      expect(saved).toEqual({ harness: 'pi', field: 'effort', value: 'xhigh' });
      effort = saved.value;
    }
    await route.fulfill({ json: { ...defaultsResponse(), saved } });
  });

  await signIn(page);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await openSettings(page);
  await category(page, 'Harness').click();
  const models = harnessSection(page, '模型列表管理');
  const managed = models.getByRole('region', { name: '已配置连接 · 团队网关', exact: true });
  const builtin = models.getByRole('region', { name: 'Pi 原生目录 · native-provider', exact: true });
  await expect(models.getByText('3 个模型 · 1 个已配置连接')).toBeVisible();
  await expect(managed.getByText('2 个模型', { exact: true })).toBeVisible();
  await expect(builtin.getByText('1 个模型', { exact: true })).toBeVisible();
  await expect(builtin.getByRole('button', { name: '添加模型' })).toHaveCount(0);
  await expect(managed.getByRole('button', { name: '添加模型' })).toBeEnabled();
  const managedRow = managed.locator('details').filter({ hasText: '网关模型' });
  const managedSummary = managedRow.locator('summary');
  await expect(managedSummary).toContainText('不支持推理');
  await expect(managedSummary.locator('code')).toHaveText(id);
  await expect(builtin.locator('summary')).toContainText('支持推理');
  await expect(builtin.locator('summary code')).toHaveCount(0);
  const unknown = managed.locator('details').filter({ hasText: unknownId });
  await unknown.locator('summary').click();
  await expect(unknown.locator('summary')).toContainText('推理能力未知');
  // A managed Pi model opens its editable parameters; nothing is configured for this one.
  const unknownForm = unknown.getByRole('form', { name: `${unknownId} · 模型参数` });
  await expect(unknownForm.getByRole('combobox', { name: '图片输入' })).toHaveValue('');
  await expect(unknownForm.getByRole('checkbox', { checked: true })).toHaveAccessibleName('沿用 Pi 默认');
  await expect(unknown.locator('summary code')).toHaveCount(0);
  await unknown.locator('summary').click();
  await managedSummary.click();
  const parameters = managedRow.getByRole('form', { name: '网关模型 · 模型参数' });
  await expect(parameters.getByRole('spinbutton', { name: '上下文长度（tokens）' })).toHaveAttribute('placeholder', 'Pi 当前 64,000');
  await expect(parameters.getByRole('spinbutton', { name: '输入价格（USD／百万 tokens）' })).toHaveValue('0');
  await expect(parameters.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await expect(parameters.getByRole('button', { name: '保存模型参数' })).toBeDisabled();

  const defaults = harnessSection(page, '默认值');
  const modelSelect = defaults.getByRole('combobox', { name: '新会话默认模型' });
  const effortSelect = defaults.getByRole('combobox', { name: '新会话默认 Effort' });
  await expect(modelSelect.getByRole('option')).toHaveText(['沿用原生默认值', '服务端原生模型标签', '网关模型 · 团队网关']);
  await expect(effortSelect).toHaveCount(0);
  await expect(defaults.getByText('目录未报告当前模型的可用 Effort。')).toBeVisible();
  await modelSelect.selectOption(managedValue);
  await expect(defaults.getByRole('alert')).toHaveText('当前默认模型未保存。');
  await expect(modelSelect).toHaveValue(nativeValue);
  rejectDefault = false;
  await modelSelect.selectOption(managedValue);
  await expect(modelSelect).toHaveValue(managedValue);
  await expect(defaults.getByRole('alert')).toHaveCount(0);

  // The workstation refuses to disable the new-session default; the refusal stays on the model row.
  await managed.getByRole('button', { name: '停用 网关模型' }).click();
  await expect(managed.locator('.pf-settings-model-row').filter({ hasText: '网关模型' }).getByRole('alert'))
    .toHaveText('此模型是新会话默认值。请先在「默认值」中改用其他模型，再停用。');
  expect(toggles).toEqual([{ action: 'set-model-enabled', id: provider, version: `v${version}`, modelId: id, enabled: false }]);
  await managedSummary.scrollIntoViewIfNeeded();
  expect(await harnessPanel(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await page.screenshot({ path: info.outputPath('client-managed-models-mobile.png') });
});

test('validates Workflow, saves a browser suggestion, and confirms tier and Cell writes', async ({ page }, info) => {
  await signIn(page);
  await openSettings(page);
  await category(page, 'Polyforge').click();
  await expect(settings(page).getByRole('navigation', { name: 'Polyforge 配置' }).getByRole('button')).toHaveText(['Cells', '工作空间', 'Workflow']);
  const feedback = settings(page).locator('.pf-settings-footer').getByRole('status');
  const cellDetail = settings(page).getByRole('region', { name: 'Cell 详情' });
  await expect(cellDetail.getByText('https://hub.example.test/')).toBeVisible();
  // A Cell row reads its AIHub and project count; the state is the pill on its details.
  const cellRows = settings(page).getByRole('navigation', { name: 'Cell 列表' }).getByRole('button');
  await expect(cellRows).toHaveText(['default（默认 Cell）https://hub.example.test/ · 0 个项目']);
  await expect(cellDetail.getByRole('heading', { name: 'Cell 详情' })).toBeVisible();
  await expect(cellDetail.locator('.pf-settings-section-head').first()).toContainText('运行中');
  await expect(cellProfile(page)).toHaveText('default');
  await cellRows.first().hover();
  await expect(cellRows.first()).toHaveCSS('background-color', blueBg);
  // The Cell's settings read as key-value pairs; editing opens a dialog and the pairs update after a save.
  const cellConfig = cellDetail.getByRole('region', { name: 'Cell 配置' });
  const configValues = cellConfig.getByRole('definition');
  await expect(configValues).toHaveText(['2', '沿用 pf 默认值', '沿用 pf 默认值']);
  await expect(cellDetail.getByRole('textbox')).toHaveCount(0);
  await expect(cellDetail.getByRole('spinbutton')).toHaveCount(0);
  const openEditor = () => cellConfig.getByRole('button', { name: '编辑 Cell', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑 Cell default', exact: true });
  const save = edit.getByRole('button', { name: '保存', exact: true });
  await openEditor();
  await expect(edit.getByLabel('Cell 并发上限')).toBeFocused();
  await expect(save).toBeDisabled();
  // Escape closes only the editor, not Settings.
  await page.keyboard.press('Escape');
  await expect(edit).toHaveCount(0);
  await expect(settings(page)).toBeVisible();
  await openEditor();
  await expect(edit.getByLabel('单步超时')).toHaveAttribute('placeholder', '沿用 pf 默认值');
  await edit.getByLabel('Cell 并发上限').fill('3');
  await edit.getByLabel('单步超时').fill('-5m');
  await save.click();
  // An invalid field is marked and nothing is written.
  await expect(edit.getByRole('alert')).toHaveText('单步超时须为正时长，例如 45m。');
  await expect(edit.getByLabel('单步超时')).toHaveAttribute('aria-invalid', 'true');
  await expect(configValues.first()).toHaveText('2');
  await edit.getByLabel('单步超时').fill('45m');
  await expect(edit.getByRole('alert')).toHaveCount(0);
  await save.click();
  await expect(edit).toHaveCount(0);
  await expect(feedback).toHaveText('Cell 并发上限、单步超时已保存');
  await expect(configValues).toHaveText(['3', '45m', '沿用 pf 默认值']);
  await openEditor();
  await expect(edit.getByLabel('单步超时')).toHaveValue('45m');
  // The same length in another spelling is no change: 2700s and 0h45m0s equal pf's 45m0s.
  for (const same of ['2700s', '0h45m0s']) {
    await edit.getByLabel('单步超时').fill(same);
    await expect(save).toBeDisabled();
  }
  await edit.getByLabel('单步超时').fill('46m');
  await expect(save).toBeEnabled();
  await edit.getByLabel('单步超时').fill('45m');
  await edit.getByLabel('停滞／空闲超时').fill('-1m');
  await save.click();
  await expect(edit).toHaveCount(0);
  await expect(feedback).toHaveText('停滞／空闲超时已保存');
  await expect(configValues).toHaveText(['3', '45m', '-1m']);
  // An emptied field restores pf's default.
  await openEditor();
  await edit.getByLabel('停滞／空闲超时').fill('');
  await save.click();
  await expect(edit).toHaveCount(0);
  await expect(configValues).toHaveText(['3', '45m', '沿用 pf 默认值']);
  await category(page, '能力档').click();
  // 新增档位 and 新增候选 open dialogs; a refused value stays in the dialog with its reason.
  await settings(page).getByRole('button', { name: '新增档位' }).click();
  const addTier = page.getByRole('dialog', { name: '新增档位' });
  await addTier.getByLabel('档位名称').fill('Fast');
  await addTier.getByRole('button', { name: '添加', exact: true }).click();
  await expect(addTier.getByRole('alert')).toContainText('请使用小写字母开头');
  await addTier.getByLabel('档位名称').fill('strong');
  await addTier.getByRole('button', { name: '添加', exact: true }).click();
  await expect(addTier.getByRole('alert')).toHaveText('此档位已存在。');
  await addTier.getByRole('button', { name: '取消' }).click();
  await expect(addTier).toHaveCount(0);
  await settings(page).getByRole('button', { name: '新增候选' }).click();
  const addCandidate = page.getByRole('dialog', { name: '新增候选' });
  const candidate = addCandidate.getByLabel('候选模型');
  await expect(candidate).toBeFocused();
  await candidate.fill('sonnet medium');
  await addCandidate.getByRole('button', { name: '添加', exact: true }).click();
  await expect(addCandidate.getByRole('alert')).toContainText('填写 Harness:模型');
  await expect(candidate).toHaveAttribute('aria-invalid', 'true');
  await candidate.fill('pi:fixture/swift:high');
  await addCandidate.getByRole('button', { name: '添加', exact: true }).click();
  await expect(addCandidate.getByRole('alert')).toHaveText('这个模型候选已存在。');
  await candidate.fill('claude:sonnet:medium');
  await addCandidate.getByRole('button', { name: '添加', exact: true }).click();
  await expect(addCandidate).toHaveCount(0);
  await expect(feedback).toHaveText('已新增候选 claude:sonnet:medium');
  await expect(settings(page).getByText('claude:sonnet:medium', { exact: true })).toBeVisible();
  // Candidates are numbered; the first one reads 首选.
  await expect(settings(page).getByRole('listitem')).toHaveText([/^pi:fixture\/swift:high首选/, /^claude:sonnet:medium/]);
  const handle = settings(page).getByRole('button', { name: '调整候选顺序：claude:sonnet:medium' });
  await handle.press('Home');
  await expect(settings(page).getByRole('listitem').first()).toContainText('claude:sonnet:medium');
  await expect(handle).toBeFocused();
  await expect(settings(page).locator('p.pf-settings-sr[role="status"]')).toHaveText('claude:sonnet:medium：第 1 项，共 2 项。');
  await expect(feedback).toHaveText('strong 的候选顺序已保存');
  // The explainer is the page's bottom band, under the list and the candidates, at the foot of the view.
  const help = settings(page).getByText('一张工单怎么用');
  const band = (await settings(page).locator('.pf-settings-page-footer').boundingBox())!;
  const view = (await settings(page).locator('.pf-settings-content').boundingBox())!;
  const tiers = (await settings(page).getByRole('region', { name: '能力档详情' }).boundingBox())!;
  expect(band.y).toBeGreaterThanOrEqual(tiers.y + tiers.height);
  expect(view.y + view.height - (band.y + band.height)).toBeLessThan(24);
  await help.click();
  await expect(settings(page).getByText('pf override --tier')).toBeVisible();
  await page.screenshot({ path: info.outputPath('client-settings-tiers.png') });
  await category(page, 'Polyforge').click();
  await polyTab(page, 'Workflow').click();
  const graph = settings(page).getByRole('region', { name: '前进路径与同轨回退' });
  await expect(graph.getByRole('list', { name: '首轮前进路径' }).locator('code')).toHaveText(['build', 'review', 'sync', 'merge']);
  await expect(graph.locator('.pf-settings-dag-rewind')).toHaveCount(2);
  await expect(graph.locator('.pf-settings-dag-rewind[data-from="merge"][data-to="sync"]')).toHaveCSS('grid-column-start', '3');
  await expect(graph.getByLabel('sync 能力档建议').locator('option:checked')).toHaveText('cheap');
  await expect(settings(page).getByRole('list', { name: '回退关系' }).getByRole('listitem'))
    .toHaveText([/^review.*回退至.*build/, /^merge.*回退至.*sync/]);
  await expect(settings(page).getByText('自动回退最多 3 次', { exact: false })).toBeVisible();
  await page.screenshot({ path: info.outputPath('client-workflow-develop.png') });
  await settings(page).getByRole('button', { name: /integrate/ }).click();
  await expect(graph.getByRole('list', { name: '回退后补跑路径' }).locator('code')).toHaveText(['repair', 'review', 'full-gate']);
  await expect(graph.getByRole('list', { name: '首轮前进路径' }).locator('code')).toHaveText(['collect', 'full-gate', 'close']);
  await page.screenshot({ path: info.outputPath('client-workflow-graph.png') });
  await settings(page).getByRole('button', { name: /docs-check/ }).click();
  await expect(settings(page).getByText('未配置失败回退。门禁失败时结束工单。')).toBeVisible();
  await settings(page).getByLabel('review 能力档建议').selectOption('strong');
  await settings(page).getByRole('button', { name: '校验工作流集合' }).click();
  await expect(settings(page).getByText('工作站校验未通过 · 契约 v1')).toBeVisible();
  await expect(settings(page).getByText('WFC-110')).toBeVisible();
  await page.screenshot({ path: info.outputPath('client-workflow-settings.png') });
  await settings(page).getByRole('button', { name: '完成' }).click();
  await openSettings(page);
  await category(page, 'Polyforge').click();
  await settings(page).getByRole('button', { name: 'Workflow', exact: true }).click();
  await settings(page).getByRole('button', { name: /docs-check/ }).click();
  await expect(settings(page).getByLabel('review 能力档建议')).toHaveValue('strong');
  const disk = JSON.parse(readFileSync(info.outputPath('station', 'fake-state.json'), 'utf8'));
  expect(disk).toEqual({ limit: 3, step_timeout: '45m', tiers: { strong: ['claude:sonnet:medium', 'pi:fixture/swift:high'] } });
});

test('generates a Docker install command without running it or embedding the key', async ({ page }) => {
  await signIn(page);
  await openSettings(page);
  await settings(page).getByRole('button', { name: '当前工作站', exact: true }).click();
  await settings(page).getByRole('button', { name: '连接工作站', exact: true }).click();
  const add = page.getByRole('dialog', { name: '添加远程工作站' });
  await add.getByRole('button', { name: '新建 Docker 工作站' }).click();
  await expect(add.getByLabel('工作站名称')).toHaveValue('');
  const secret = add.getByLabel('密钥', { exact: true });
  await expect(secret).toHaveAttribute('readonly', '');
  const key = await secret.inputValue();
  expect(key.length).toBeGreaterThanOrEqual(32);
  // This page reaches only the workstation that serves it, so it cannot open the new one.
  await expect(add.getByRole('button', { name: '添加并打开' })).toBeDisabled();
  await expect(add.getByText('当前客户端只连接此页面所在的工作站。新工作站安装完成后，请打开它的地址。')).toBeVisible();
  await expect(add.getByRole('alert')).toContainText('DNS 主机名');
  await add.getByLabel('工作站地址').fill('Office.Example.com');
  await add.getByLabel('对外端口').fill('70000');
  await expect(add.getByRole('alert')).toHaveText('对外端口须为 1–65535。');
  await add.getByLabel('对外端口').fill('8443');
  // Plain HTTP serves only this machine.
  await add.getByRole('combobox', { name: '协议' }).selectOption('http');
  await expect(add.getByRole('alert')).toHaveText('HTTP 只能用于 localhost 或 127.0.0.1（仅本机访问）；其他主机请选择 HTTPS。');
  await add.getByLabel('工作站地址').fill('localhost');
  const command = add.getByLabel('安装命令');
  await expect(command).toContainText("--scheme http --host 'localhost' --port 8443");
  await add.getByRole('combobox', { name: '协议' }).selectOption('https');
  await add.getByLabel('工作站地址').fill('Office.Example.com');
  await add.getByRole('button', { name: '添加挂载目录' }).click();
  const mount = add.getByRole('group', { name: '挂载目录 1' });
  await mount.getByLabel('宿主机目录').fill("/srv/team's repos");
  await mount.getByLabel('容器内目录').fill('/mnt/repos');
  await expect(add.getByRole('alert')).toContainText('容器内目录须为 /workspace/名称');
  await mount.getByLabel('容器内目录').fill('/workspace/repos');
  await mount.getByRole('combobox', { name: '权限' }).selectOption('rw');
  await expect(command).toContainText("--scheme https --host 'office.example.com' --port 8443");
  await expect(command).toContainText("--data-dir '/srv/polyforge/station'");
  await expect(command).toContainText("--mount '/srv/team'\\''s repos:/workspace/repos:rw'");
  await expect(command).toContainText('--key-stdin');
  expect(await command.textContent()).not.toContain(key);
  await add.getByRole('button', { name: '移除挂载目录 1' }).click();
  await expect(command).not.toContainText('--mount');
});

test('workstation settings reports refused authentication before accepting fixture credentials', async ({ page }) => {
  await signIn(page);
  await openSettings(page);
  await settings(page).getByRole('button', { name: '当前工作站', exact: true }).click();
  await expect(settings(page).getByText('已连接', { exact: true })).toBeVisible();
  await settings(page).getByRole('button', { name: '连接工作站', exact: true }).click();
  const connection = page.getByRole('dialog', { name: '添加远程工作站' });
  const address = connection.getByLabel('工作站地址');
  await expect(address).toHaveAttribute('readonly', '');
  await expect(connection.getByRole('button', { name: '测试', exact: true })).toBeDisabled();
  const secret = connection.getByLabel('密钥', { exact: true });
  await secret.fill('refused-by-fixture');
  await connection.getByRole('button', { name: '添加并打开' }).click();
  await expect(connection.getByRole('alert')).toBeVisible();
  await expect(secret).toHaveValue('');
  await secret.fill('fixture-secret');
  await connection.getByRole('button', { name: '添加并打开' }).click();
  await expect(connection).toBeHidden();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
});

test('recovers from a read failure and does not claim a conflicting write saved', async ({ page }, info) => {
  await signIn(page);
  rejectReads = true;
  await openSettings(page);
  await category(page, 'Polyforge').click();
  await expect(settings(page).getByRole('alert')).toContainText('设置读取暂不可用');
  rejectReads = false;
  await settings(page).getByRole('button', { name: '重试' }).click();
  const cellConfig = settings(page).getByRole('region', { name: 'Cell 配置' });
  await expect(cellConfig.getByRole('definition').first()).toHaveText('2');
  writeFileSync(info.outputPath('station', 'fake-state.json'), JSON.stringify({ limit: 5, tiers: {} }));
  await cellConfig.getByRole('button', { name: '编辑 Cell', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑 Cell default', exact: true });
  const limit = edit.getByLabel('Cell 并发上限');
  await limit.fill('4');
  await edit.getByRole('button', { name: '保存', exact: true }).click();
  // The refusal stays on its field in the open dialog.
  await expect(edit.getByRole('alert')).toContainText('Cell 并发上限已变化');
  await expect(limit).toHaveAttribute('aria-invalid', 'true');
  await expect(limit).toHaveValue('4');
  await expect(cellConfig.getByRole('definition').first()).toHaveText('2');
  expect(JSON.parse(readFileSync(info.outputPath('station', 'fake-state.json'), 'utf8')).limit).toBe(5);
});

test('adds a Cell only after confirmation and clears its key on failure and retry', async ({ page }, info) => {
  const key = 'fixture-add-key';
  const path = info.outputPath('station', 'write-failed');
  writeFileSync(path, '1');
  await signIn(page);
  await openSettings(page);
  await category(page, 'Polyforge').click();
  const dialog = settings(page);
  await dialog.getByRole('button', { name: '新增 Cell', exact: true }).click();
  const form = page.getByRole('dialog', { name: '新增 Cell', exact: true });
  const id = form.getByLabel('Cell ID');
  const server = form.getByLabel('AIHub 地址');
  const secret = form.getByLabel('AIHub 密钥 / 密码');
  const submit = form.getByRole('button', { name: '确认新增' });
  await expect(id).toBeFocused();
  await expect(secret).toHaveAttribute('type', 'password');
  await id.fill('default');
  await server.fill('https://other-hub.example.test/');
  await secret.fill(key);
  await submit.click();
  await expect(form.getByRole('alert')).toContainText('不能使用 default');
  await id.fill('team-dev');
  await server.fill('https://other-hub.example.test/v1');
  await submit.click();
  await expect(form.getByRole('alert')).toContainText('HTTP(S) 根地址');
  await server.fill('https://other-hub.example.test/');
  const configUrl = `${origin}/api/settings/config`;
  await page.route(configUrl, async route => {
    const response = await route.fetch();
    // Simulate a faulty proxy's error body and verify it never reaches the settings UI.
    await route.fulfill({ response, json: { error: `upstream diagnostic: ${key}` } });
  });
  const rejected = page.waitForResponse(response => response.url() === configUrl);
  await submit.click();
  expect((await rejected).status()).toBe(409);
  await expect(form.getByRole('alert')).toContainText('请刷新 Cell 列表后核对');
  expect(await dialog.innerText()).not.toContain(key);
  await page.unroute(configUrl);
  await expect(secret).toHaveValue('');
  await expect(dialog.getByRole('button', { name: /team-dev/ })).toHaveCount(0);
  await expect(dialog.getByText('已新增 Cell。')).toHaveCount(0);
  await form.getByRole('button', { name: '刷新 Cell 列表' }).click();
  await expect(id).toBeEnabled();
  await expect(id).toHaveValue('team-dev');
  await expect(server).toHaveValue('https://other-hub.example.test/');
  rmSync(path);
  await secret.fill(key);
  const result = page.waitForResponse(response => response.url() === configUrl);
  await submit.click();
  const receipt = await result;
  expect(receipt.status()).toBe(200);
  expect(receipt.request().postDataJSON()).toEqual({ kind: 'cell-add', id: 'team-dev', server: 'https://other-hub.example.test/', apiKey: key });
  expect(await receipt.text()).not.toContain(key);
  await expect(form).toBeHidden();
  await expect(dialog.getByText('已新增 Cell。')).toBeVisible();
  await expect(dialog.getByRole('navigation', { name: 'Cell 列表' }).getByRole('button', { name: /^team-dev/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(cellProfile(page)).toHaveText('team-dev');
  await expect(dialog.getByRole('region', { name: 'Cell 详情' })).toContainText('https://other-hub.example.test/');
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(key);
  expect(await dialog.innerText()).not.toContain(key);
  await dialog.getByRole('button', { name: '新增 Cell', exact: true }).click();
  await expect(secret).toHaveValue('');
});

test('shows disconnected, denied and unavailable settings with a usable read retry', async ({ page }, info) => {
  await page.goto(origin);
  await openSettings(page);
  await category(page, 'Polyforge').click();
  const dialog = settings(page);
  const add = dialog.getByRole('button', { name: '新增 Cell', exact: true });
  await expect(add).toBeDisabled();
  await expect(dialog.getByText('连接工作站后即可新增 Cell。')).toBeVisible();
  await dialog.getByRole('button', { name: 'Workflow', exact: true }).click();
  await expect(dialog.getByText('连接工作站后即可读取 Workflow。')).toBeVisible();
  await dialog.getByRole('button', { name: '完成' }).click();

  await signIn(page);
  let finishRead!: () => void;
  const readPending = new Promise<void>(resolve => { finishRead = resolve; });
  await page.route(`${origin}/api/settings`, async route => {
    await readPending;
    await route.fulfill({ status: 403, json: { error: 'Forbidden.' } });
  });
  try {
    await openSettings(page);
    await category(page, 'Polyforge').click();
    await expect(add).toBeDisabled();
    await dialog.getByRole('button', { name: 'Workflow', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText('正在读取 Workflow…');
  } finally { finishRead(); }
  await expect(dialog.getByRole('alert')).toContainText('Workflow 读取失败');
  await dialog.getByRole('button', { name: 'Cells', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('当前登录没有读取或新增 Cell 的权限');
  await dialog.getByRole('button', { name: 'Workflow', exact: true }).click();

  await page.unroute(`${origin}/api/settings`);
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    await route.fulfill({ response, json: { ...snapshot, workflows: undefined, issues: {
      ...snapshot.issues, workflows: '当前无法读取工作站的 Workflow。',
      skill: '~/.claude/skills/polyforge 已存在且不是工作站建立的链接，工作站未替换。',
    } } });
  });
  writeFileSync(info.outputPath('station', 'no-daemon'), '1');
  await dialog.getByRole('button', { name: '重试' }).click();
  await expect(dialog.getByText('当前无法读取工作站的 Workflow。')).toBeVisible();
  await expect(dialog.getByText('尚未接入。', { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '校验工作流集合' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cells', exact: true }).click();
  await expect(add).toBeDisabled();
  await expect(dialog.getByText(/当前无法连接 pf daemon 的 Cell 注册表/)).toBeVisible();
  // The station did not replace the operator's own skill entry; the Cells page says so.
  await expect(dialog.getByRole('note')).toHaveText('~/.claude/skills/polyforge 已存在且不是工作站建立的链接，工作站未替换。');
  rmSync(info.outputPath('station', 'no-daemon'));
  await page.unroute(`${origin}/api/settings`);
  await dialog.getByRole('button', { name: '刷新 Cell 列表' }).click();
  await expect(add).toBeEnabled();
  await dialog.getByRole('button', { name: 'Workflow', exact: true }).click();
  await expect(dialog.getByRole('button', { name: /docs-check/ })).toBeVisible();
});

test('binds workspace projects per Cell from candidates or by hand, marks failed checks, and reports a changed Cell file', async ({ page }) => {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    unregistered: [{ path: '/fixture/legacy', profile: 'default', projects: ['sandbox'] }],
    directories: ['/fixture/legacy'],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'manual', state: 'degraded', configHash: 'sha-2' },
      { profile: 'broken', state: 'invalid', configHash: null }, { profile: 'locked', state: 'serving', configHash: null, unreadable: true }],
    candidates: { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }], manual: { reason: 'unsupported' } },
  } } })).ok()).toBe(true);
  await signIn(page);
  await openSettings(page);
  await category(page, 'Polyforge').click();
  await polyTab(page, '工作空间').click();
  const list = settings(page).getByRole('navigation', { name: '工作空间列表' });
  await expect(list.getByRole('button')).toHaveText([/^work\/fixture\/work.*1 个 Cell$/, /^未登记的 pf 映射1$/]);
  // The 工作空间 tab opens on the first workspace.
  await expect(list.getByRole('button', { name: /^work/ })).toHaveAttribute('aria-pressed', 'true');
  await list.getByRole('button', { name: /^work/ }).click();
  const detail = settings(page).getByRole('region', { name: '工作空间详情' });
  await expect(detail.getByRole('heading', { name: 'work', exact: true })).toBeVisible();
  await expect(detail.getByRole('region', { name: 'Cell broken' })).toHaveCount(0);
  // A Cell whose pf config the workstation cannot read says so and cannot be saved.
  const locked = detail.getByRole('region', { name: 'Cell locked' });
  await expect(locked.getByRole('note')).toHaveText('无法读取这个 Cell 的 pf 配置，暂不能保存它的项目。');
  await expect(locked.getByRole('button', { name: '编辑项目' })).toBeDisabled();

  // Each Cell's projects read as a list; editing opens a dialog that closes on save and the list updates.
  const listed = detail.getByRole('region', { name: 'Cell default' });
  await expect(listed.getByRole('list', { name: '项目' }).getByRole('listitem')).toHaveText(['polyforge']);
  await expect(listed.getByRole('checkbox')).toHaveCount(0);
  await listed.getByRole('button', { name: '编辑项目' }).click();
  const editListed = page.getByRole('dialog', { name: '编辑项目 · Cell default', exact: true });
  await expect(editListed.getByRole('checkbox', { name: /^polyforge/ })).toBeChecked();
  await expect(editListed.getByRole('button', { name: '保存项目' })).toBeDisabled();
  await editListed.getByRole('checkbox', { name: /^sandbox/ }).check();
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/binding');
  await editListed.getByRole('button', { name: '保存项目' }).click();
  expect((await saved).postDataJSON()).toEqual({ path: '/fixture/work', profile: 'default', projects: ['polyforge', 'sandbox'], expectHash: 'sha-1' });
  await expect(editListed).toHaveCount(0);
  await expect(listed.getByRole('status')).toContainText('项目已保存。');
  await expect(listed.getByRole('list', { name: '初始化结果' })).toHaveText(['Cell default已初始化，并写入默认记忆策略。']);
  await expect(listed.getByRole('list', { name: '项目' }).getByRole('listitem')).toHaveText(['polyforge', 'sandbox']);
  await expect(list.getByRole('button', { name: /^work/ })).toContainText('1 个 Cell');

  // An AIHub that does not list member projects: names are typed and each is checked before anything is written.
  const typed = detail.getByRole('region', { name: 'Cell manual' });
  await expect(typed).toContainText('未配置项目');
  await typed.getByRole('button', { name: '编辑项目' }).click();
  const editTyped = page.getByRole('dialog', { name: '编辑项目 · Cell manual', exact: true });
  await expect(editTyped).toContainText('不提供成员可见的项目列表');
  const names = editTyped.getByLabel(/项目名/);
  await names.fill('docs, nope');
  await editTyped.getByRole('button', { name: '保存项目' }).click();
  await expect(editTyped.getByRole('alert')).toContainText('以下项目未通过校验，没有写入任何更改：nope');
  await expect(names).toHaveAttribute('aria-invalid', 'true');
  await names.fill('docs bad/name');
  await expect(editTyped.getByRole('alert').filter({ hasText: '格式无效' })).toHaveText('项目名格式无效：bad/name');
  await expect(editTyped.getByRole('button', { name: '保存项目' })).toBeDisabled();
  await names.fill('docs');
  const binding = `${origin}/api/workspaces/binding`;
  // Only pf's own refusal is marked as pf's; the workstation's own 409 reads as its text.
  await page.route(binding, route => route.fulfill({ status: 409, json: { error: '另一个工作空间操作正在进行，请稍后重试。' } }));
  await editTyped.getByRole('button', { name: '保存项目' }).click();
  await expect(editTyped.getByRole('alert')).toContainText('另一个工作空间操作正在进行，请稍后重试。');
  await expect(editTyped.getByRole('alert')).not.toContainText('pf：');
  await page.unroute(binding);
  await page.route(binding, route => route.fulfill({ status: 409,
    json: { error: 'config: the Cell file changed since it was read', code: 'CORE-409', source: 'pf' } }));
  await editTyped.getByRole('button', { name: '保存项目' }).click();
  await expect(editTyped.getByRole('alert')).toContainText('配置已变，刷新后重试。');
  await expect(editTyped.getByRole('alert')).toContainText('pf：config: the Cell file changed since it was read');
  await page.unroute(binding);
  await editTyped.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(editTyped.getByRole('alert')).toHaveCount(0);
  const retried = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/binding');
  await editTyped.getByRole('button', { name: '保存项目' }).click();
  expect((await retried).postDataJSON()).toMatchObject({ profile: 'manual', projects: ['docs'], expectHash: 'sha-2' });
  await expect(editTyped).toHaveCount(0);
  await expect(typed.getByRole('status')).toContainText('项目已保存。');
  await expect(typed.getByRole('list', { name: '项目' }).getByRole('listitem')).toHaveText(['docs']);

  await list.getByRole('button', { name: /^未登记的 pf 映射/ }).click();
  const legacy = settings(page).getByRole('region', { name: '/fixture/legacy', exact: true });
  await expect(legacy).toContainText('default·sandbox');
  await legacy.getByRole('button', { name: '登记', exact: true }).click();
  await expect(legacy.getByRole('status')).toContainText('已登记为工作空间。');
  await expect(legacy.getByRole('list', { name: '初始化结果' })).toHaveText(['Cell default已初始化，并写入默认记忆策略。']);
  await expect(list.getByRole('button', { name: /^legacy/ })).toBeVisible();
  await expect(list.getByRole('button', { name: /^未登记的 pf 映射/ })).toHaveCount(0);
});

test('clearing a Cell\'s only workspace is refused with the reason and a way to that Cell\'s settings', async ({ page }) => {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
    candidates: { default: [{ name: 'polyforge' }, { name: 'sandbox' }] },
  } } })).ok()).toBe(true);
  await signIn(page);
  await openSettings(page);
  await category(page, 'Polyforge').click();
  await polyTab(page, '工作空间').click();
  await settings(page).getByRole('navigation', { name: '工作空间列表' }).getByRole('button', { name: /^work/ }).click();
  const cell = settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('region', { name: 'Cell default' });
  await cell.getByRole('button', { name: '编辑项目' }).click();
  const edit = page.getByRole('dialog', { name: '编辑项目 · Cell default', exact: true });
  await edit.getByRole('checkbox', { name: /^polyforge/ }).uncheck();
  await expect(edit).toContainText('保存空列表会移除这个 Cell 对该目录的映射。');
  await edit.getByRole('button', { name: '保存项目' }).click();
  await expect(edit.getByRole('alert')).toContainText('这是 Cell default 唯一的工作空间：请先给 Cell default 绑定其他工作空间（默认 Cell 不能移除）。');
  await edit.getByRole('button', { name: '打开 Cell default 设置', exact: true }).click();
  await expect(edit).toHaveCount(0);
  // The hint opens the Cells tab on that Cell.
  await expect(polyTab(page, 'Cells')).toHaveAttribute('aria-pressed', 'true');
  await expect(cellProfile(page)).toHaveText('default');
  await expect(settings(page).getByRole('region', { name: 'Cell 详情' }).getByRole('region', { name: '工作区映射' }))
    .toContainText('/fixture/work项目polyforge');
  await expect(settings(page).getByRole('navigation', { name: 'Cell 列表' }).getByRole('button', { name: /^default（默认 Cell）/ }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(settings(page).getByRole('region', { name: '工作空间详情' })).toHaveCount(0);
});

test('设置里配好项目后记忆页与工单页可用', async ({ page }) => {
  // The fixture's workspace `work` maps no project yet; Cell default lists polyforge and sandbox.
  await signIn(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const pairPicker = page.getByRole('group', { name: '数据范围' }).getByRole('combobox', { name: 'Cell · 项目' });
  async function bind(project: string) {
    await openSettings(page);
    await category(page, 'Polyforge').click();
    await polyTab(page, '工作空间').click();
    await settings(page).getByRole('navigation', { name: '工作空间列表' }).getByRole('button', { name: /^work/ }).click();
    const cell = settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('region', { name: 'Cell default' });
    await cell.getByRole('button', { name: '编辑项目' }).click();
    const edit = page.getByRole('dialog', { name: '编辑项目 · Cell default', exact: true });
    await edit.getByRole('checkbox', { name: new RegExp(`^${project}`) }).check();
    await edit.getByRole('button', { name: '保存项目' }).click();
    await expect(cell.getByRole('status')).toContainText('项目已保存。');
    await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  }

  await rail.getByRole('button', { name: '记忆', exact: true }).click();
  const memory = page.getByRole('main', { name: '记忆' });
  await expect(memory.getByText('工作空间「work」尚未配置 Cell·项目。')).toBeVisible();
  await bind('polyforge');
  await expect(pairPicker).toHaveValue(JSON.stringify(['default', 'polyforge']));
  await expect(memory.getByRole('region', { name: '记忆列表' })).toContainText('polyforge 的发布约定');

  await rail.getByRole('button', { name: '工单入口', exact: true }).click();
  const work = page.getByRole('region', { name: '工单列表', exact: true });
  await expect(work).toContainText('检查 polyforge 的发布说明');
  await bind('sandbox');
  await expect(pairPicker.locator('option')).toHaveText(['全部 Cell · 项目', 'default · polyforge', 'default · sandbox']);
  await expect(work).toContainText('检查 sandbox 的发布说明');
  expect(loads).toBe(0);
});

test('shows the workstation\'s failed start precondition in the sidebar and atop the settings', async ({ page }) => {
  const issue = '需要更新 Mac 应用/工作站镜像：工作站的 pf 低于 Bundle 要求的版本。';
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { stationIssue: issue } })).ok()).toBe(true);
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    await route.fulfill({ response, json: { ...snapshot, issues: { ...snapshot.issues, station: issue } } });
  });
  await signIn(page);
  await expect(page.getByRole('complementary', { name: '会话导航' }).getByRole('note')).toHaveText(issue);
  await openSettings(page);
  await expect(settings(page).getByRole('note').filter({ hasText: issue })).toBeVisible();
  await category(page, 'Polyforge').click();
  await expect(settings(page).getByRole('note').filter({ hasText: issue })).toBeVisible();
});

test('rotates a valid Cell\'s token, clears the field on submit, and shows pf\'s outcome', async ({ page }) => {
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    await route.fulfill({ response, json: { ...snapshot, cells: [
      { id: 'default', name: 'default', state: 'serving', server: 'https://hub.example.test/' }, { id: 'broken', name: 'broken', state: 'invalid' },
    ] } });
  });
  const replies: { status: number; json: unknown }[] = [];
  const bodies: unknown[] = [];
  await page.route(`${origin}/api/settings/config`, async route => {
    const body = route.request().postDataJSON();
    if (body?.kind !== 'cell-rotate-key') return route.continue();
    bodies.push(body);
    await route.fulfill(replies.shift()!);
  });
  await signIn(page);
  await openSettings(page);
  await category(page, 'Polyforge').click();
  const detail = settings(page).getByRole('region', { name: 'Cell 详情' });
  await expect(detail.getByText('https://hub.example.test/')).toBeVisible();
  // The detail shows no token field; 更换 Token opens a dialog that closes once pf accepts the token.
  await expect(detail.getByLabel('新的 AIHub Token')).toHaveCount(0);
  await detail.getByRole('button', { name: '更换 Token', exact: true }).click();
  const rotate = page.getByRole('dialog', { name: '更换 Cell default 的 Token', exact: true });
  const secret = rotate.getByLabel('新的 AIHub Token');
  const submit = rotate.getByRole('button', { name: '更换 Token' });
  await expect(secret).toBeFocused();
  await expect(secret).toHaveAttribute('type', 'password');
  const key = 'fixture-rotated-key';
  replies.push({ status: 409, json: { error: 'verify-key: the AIHub did not verify the new api_key (AUTH-401: invalid api key) — nothing was changed' } });
  await secret.fill(key);
  await submit.click();
  await expect(secret).toHaveValue('');
  await expect(rotate.getByRole('alert')).toHaveText('pf 未接受新 Token：verify-key: the AIHub did not verify the new api_key (AUTH-401: invalid api key) — nothing was changed');
  replies.push({ status: 503, json: { error: 'daemon unavailable' } });
  await secret.fill(key);
  await submit.click();
  await expect(rotate.getByRole('alert')).toHaveText('工作站的 pf daemon 未运行，无法校验新 Token，未做任何更改。');
  replies.push({ status: 200, json: { kind: 'cell-rotate-key', id: 'default', status: 'pending-drain', detail: 'pending: same-identity api_key rotation drains' } });
  await secret.fill(key);
  await submit.click();
  await expect(rotate).toHaveCount(0);
  await expect(detail.getByRole('status')).toHaveText('新 Token 已校验并写入。Cell 暂停接新工单，空闲后自动切换。');
  expect(bodies).toEqual(Array(3).fill({ kind: 'cell-rotate-key', id: 'default', apiKey: key }));
  expect(await settings(page).innerText()).not.toContain(key);

  await settings(page).getByRole('navigation', { name: 'Cell 列表' }).getByRole('button', { name: /^broken/ }).click();
  await expect(cellProfile(page)).toHaveText('broken');
  await expect(detail.getByRole('button', { name: '更换 Token' })).toHaveCount(0);
  // A successful rotation rereads the settings; that read may still be in flight.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('removes a Cell only after confirmation, also from a refused only-workspace save, and shows pf\'s refusal', async ({ page }, info) => {
  const station = info.outputPath('station');
  const file = join(station, 'config', 'polyforge', 'cli-team-dev.toml');
  writeFileSync(file, '# fixture\n');
  // The fake pf serves a second Cell; while `holds-work` exists, pf refuses to remove it.
  writeFileSync(join(station, 'fake-state.json'), JSON.stringify({ limit: 2, tiers: { strong: ['pi:fixture/swift:high'] }, added: {
    profile: 'team-dev', file, server: 'https://other-hub.example.test/', valid: true, state: 'serving', workspaces: ['/fixture/work'],
    machine_id: 'fixture-new-id', heartbeat: 'ok' } }));
  writeFileSync(join(station, 'holds-work'), '1');
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'team-dev', projects: ['sandbox'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'team-dev', state: 'serving', configHash: 'sha-2' }],
    candidates: { default: [{ name: 'polyforge' }], 'team-dev': [{ name: 'sandbox' }] },
  } } })).ok()).toBe(true);
  const bodies: unknown[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === `${origin}/api/settings/config`) bodies.push(request.postDataJSON());
  });
  await signIn(page);
  await openSettings(page);
  await category(page, 'Polyforge').click();
  const dialog = settings(page);
  const list = dialog.getByRole('navigation', { name: 'Cell 列表' });
  const details = dialog.getByRole('region', { name: 'Cell 详情' });
  // The default Cell is never removed: its details offer no removal.
  await expect(cellProfile(page)).toHaveText('default');
  await expect(details.getByRole('region', { name: '移除 Cell' })).toHaveCount(0);

  // Clearing team-dev's only workspace is refused; the refusal leads to team-dev's settings, where it can be removed.
  await polyTab(page, '工作空间').click();
  await dialog.getByRole('navigation', { name: '工作空间列表' }).getByRole('button', { name: /^work/ }).click();
  await dialog.getByRole('region', { name: '工作空间详情' }).getByRole('region', { name: 'Cell team-dev' })
    .getByRole('button', { name: '编辑项目' }).click();
  const binding = page.getByRole('dialog', { name: '编辑项目 · Cell team-dev', exact: true });
  await binding.getByRole('checkbox', { name: /^sandbox/ }).uncheck();
  await binding.getByRole('button', { name: '保存项目' }).click();
  await expect(binding.getByRole('alert')).toContainText('或在 Cells 中移除 Cell team-dev。');
  await binding.getByRole('button', { name: '打开 Cell team-dev 设置', exact: true }).click();
  await expect(binding).toHaveCount(0);
  await expect(cellProfile(page)).toHaveText('team-dev');
  const removal = details.getByRole('region', { name: '移除 Cell' });
  const remove = removal.getByRole('button', { name: '移除 Cell', exact: true });
  const confirm = page.getByRole('dialog', { name: '移除 Cell team-dev？' });
  await remove.click();
  await expect(confirm).toContainText(file);
  // Focus starts on cancel; the confirm button is the danger kind (owner 待定，回退时与 RemoveCell 的 danger 一起改).
  await expect(confirm.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await expect(confirm.getByRole('button', { name: '确认移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await expect(confirm).toContainText('工作空间映射一并移除');
  await expect(confirm).toContainText('pf cell cleanup team-dev --confirm team-dev');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(bodies).toEqual([]);

  // pf refuses while the Cell holds work: its reason shows and nothing changes.
  await remove.click();
  await confirm.getByRole('button', { name: '确认移除', exact: true }).click();
  await expect(removal.getByRole('alert')).toHaveText('pf 拒绝移除：Cell "team-dev" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed');
  await expect(confirm).toHaveCount(0);
  expect(existsSync(file)).toBe(true);

  rmSync(join(station, 'holds-work'));
  await remove.click();
  await confirm.getByRole('button', { name: '确认移除', exact: true }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '已移除 Cell' })).toHaveText('已移除 Cell team-dev。它的状态目录仍保留在本机。');
  await expect(list.getByRole('button', { name: /^default（默认 Cell）/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByRole('button', { name: /^team-dev.*已移除/ })).toBeVisible();
  expect(existsSync(file)).toBe(false);
  expect(bodies).toEqual(Array(2).fill({ kind: 'cell-remove', id: 'team-dev' }));
  // A removed Cell offers no second removal.
  await list.getByRole('button', { name: /^team-dev/ }).click();
  await expect(cellProfile(page)).toHaveText('team-dev');
  await expect(details.getByRole('region', { name: '移除 Cell' })).toHaveCount(0);
  await expect(dialog.getByText('已移除 Cell team-dev。')).toHaveCount(0);
});
