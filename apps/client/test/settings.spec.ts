// carries: apps/client/src/renderer/App.tsx, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/**, apps/client/src/renderer/settings-view.css, apps/workstation/service/settings-service.ts, apps/client/src/shared/workspace-wire.ts, apps/workstation/service/test/settings-station.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { aihubRows, expectSettingsPage, goToSettings, settingsEntry, settingsList } from './settings-nav.ts';
import type { SettingsHarnessDefaults } from '../src/renderer/settings/types.ts';
import { HttpError, readJson } from '../../workstation/service/http.ts';
import { createHostImage } from '../../workstation/service/host-image.ts';
import {
  defaultBarLoadThreshold, defaultMaxConcurrentBars, defaultMaxConcurrentJobs, HostSet, hostResources, withEnv,
} from '@polyforge/pf-core/config';
import { createSettingsService } from '../../workstation/service/settings-service.ts';
import { settingsStation } from '../../workstation/service/test/settings-station.ts';
import type { SettingsStation } from '../../workstation/service/test/settings-station.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';
import { defaultPermission, descriptions, points } from './permission-views.ts';
import { scopeButton, scopeChoices } from './scope-picker.ts';
import { fontSize, fontWeight, screens } from './screens.ts';

let server: Server;
let origin: string;
let root: string;
let service: ReturnType<typeof createSettingsService>;
/** The in-process station the settings service's pf runs against (its steering files beside it, see settings-station.ts). */
let station: SettingsStation;
let rejectReads: boolean;
const currentBundle = { id: '00000000-0000-4000-8000-000000000006', version: '0.3.0-dev.6' };
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const category = (page: Page, name: string) => settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name, exact: true });
const harnessPanel = (page: Page) => settings(page).getByRole('region', { name: 'Harness 设置', exact: true });
/** The default Cell's file as text. */
const hostFile = () => readFileSync(join(station.configDir, 'cli.toml'), 'utf8');
/**
 * What the default Cell's file says, as pf reads it: the concurrency limit (0 = unset), the step timeout and stall window
 * in minutes (0 = unset), and the Host's [step_tiers] rows.
 */
const stored = () => {
  const { host } = withEnv(station.env, () => HostSet.load(''));
  const minutes = (ns: bigint) => Number(ns / 60_000_000_000n);
  return { limit: host.daemon.cellMaxConcurrentJobs, stepTimeout: minutes(host.daemon.stepTimeout), stallWindow: minutes(host.daemon.stallWindow),
    tiers: Object.fromEntries(host.stepTiers ?? []) };
};
const harnessList = (page: Page) => harnessPanel(page).getByRole('navigation', { name: 'Harness 列表', exact: true });
const harnessDetail = (page: Page) => harnessPanel(page).getByRole('region', { name: 'Harness 详情', exact: true });
const harnessSection = (page: Page, name: string) => harnessDetail(page).getByRole('region', { name, exact: true });
const claudeLogin = (page: Page) => harnessSection(page, '授权状态（登录）').getByRole('region', { name: 'Claude Code 登录', exact: true });
/** The native catalog folds until asked for (dev.30 Q8): opens it. */
const openNativeCatalog = (page: Page) => harnessSection(page, '模型列表管理').locator('.pf-settings-native-catalog > summary').click();
/** 此主机's 「检查 Bundle 更新」 (K9: named apart from the image's 「检查镜像更新」) and the version popover it opens. */
const versionTrigger = (page: Page) => settings(page).locator('button[aria-haspopup="dialog"]', { hasText: '检查 Bundle 更新' });
/** 此主机's 版本 section: the image's row and the Bundle's. */
const versions = (page: Page) => settings(page).getByRole('region', { name: '版本', exact: true });
const versionPanel = (page: Page) => page.getByRole('dialog', { name: 'Bundle 版本', exact: true });
const versionNumber = (page: Page) => versionPanel(page).locator('.pf-version-number strong');
/** The check a row shows once its value is saved (another row's may still be fading). */
const savedAt = (field: Locator) => field.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " pf-settings-row ")][1]')
  .getByRole('status', { name: '已保存' });
/** The Profile a Cell's details show (its first key-value pair). */
/** The selected AIHub's title on 连接 (its name, then its state badge). */
const cellProfile = (page: Page) => settings(page).getByRole('region', { name: 'AIHub 详情' }).locator('.pf-settings-page-head h2');
// The light theme's --blue-bg and --blue (style.css).
const blueBg = 'rgb(237, 242, 252)';
const blue = 'rgb(36, 91, 206)';

/**
 * A Harness's tab (dev.31 SETLAYOUT): 安装与登录 (安装状态, 授权状态), 模型 (模型列表管理), 默认值, 子代理 (polyforge#314), 环境变量
 * (polyforge#326), AGENTS.md.
 */
const harnessTab = (page: Page, name: '安装与登录' | '模型' | '默认值' | '子代理' | '环境变量' | 'AGENTS.md') => harnessDetail(page).getByRole('tab', { name, exact: true });

async function expectHarnessSections(page: Page) {
  await expect(harnessDetail(page).getByRole('tab')).toHaveText(['安装与登录', '模型', '默认值', '子代理', '环境变量', 'AGENTS.md']);
  await expect(harnessDetail(page).locator('.pf-settings-section-head h3')).toHaveText(['安装状态', '授权状态（登录）', '模型列表管理', '默认值', '主机默认回退链', '子代理', '环境变量', 'AGENTS.md']);
}

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function signIn(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openSettings(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
}

async function openWorkstationPage(page: Page) {
  await openSettings(page);
  await goToSettings(page, '此主机');
}

/** Nothing on the open settings page sticks out sideways or scrolls sideways, the page or anything in it. */
async function expectFits(page: Page, name: string) {
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    const label = (element: Element) => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`;
    const all = [...content.querySelectorAll('*')];
    return {
      dialog: dialog.scrollWidth - dialog.clientWidth,
      content: content.scrollWidth - content.clientWidth,
      sticking: all.filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(label),
      scrolling: all.filter(element => element.scrollWidth > element.clientWidth + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(element).overflowX)).map(label),
    };
  });
  expect(fit, name).toEqual({ dialog: 0, content: 0, sticking: [], scrolling: [] });
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true });
test.beforeAll(async ({}, info) => {
  root = join(info.project.outputDir, 'settings-fixture');
  mkdirSync(root, { recursive: true });
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  const assets = fixtureAssets();
  server = createFixture({ assets, tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  // The real image route (workstation/service/host-image.ts) on an M image's base.json: GET /api/host/image end to end.
  writeFileSync(join(root, 'base.json'), JSON.stringify({ level: 1, version: '0.3.0-dev.26', platform: 'linux/amd64', node: '24.22.2', mise: '2026.12.0' }));
  const hostImage = createHostImage({ baseFile: join(root, 'base.json'), channelFile: join(root, 'no-channel.json'),
    host: {} });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    const { pathname } = url;
    if (pathname === '/api/host/image' || pathname === '/api/host/image/check') {
      const verify = () => {
        if (!/(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '')) throw new HttpError(401, 'Fixture login required.');
      };
      return hostImage.handle(request, response, url, { token: 'fixture.token', verify, origin: new URL(origin) }).catch(error =>
        json(response, { error: (error as Error).message, ...(error instanceof HttpError ? error.extra : {}) }, error instanceof HttpError ? error.status : 500));
    }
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
            effort: 'medium', effortOptions: [{ value: 'medium', label: '中' }] },
          { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [] },
        ] });
      }
      if (pathname === '/api/settings/components' && request.method === 'GET') return json(response, await service.checkComponents(verify));
      if (pathname === '/api/settings/components' && request.method === 'POST') {
        return json(response, await service.checkComponents(verify, { now: true }));
      }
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
  // The installed Bundle's pf path (it tells the Bundle) is the fake Pi the settings probe.
  const bin = join(cwd, 'components', 'releases', currentBundle.id, 'bin', 'pf');
  mkdirSync(dirname(bin), { recursive: true });
  copyFileSync(resolve('../workstation/service/test/fixtures/pi-settings.mjs'), bin);
  chmodSync(bin, 0o700);
  const configHome = join(cwd, 'config');
  mkdirSync(join(configHome, 'polyforge'), { recursive: true });
  // The service names the Cell files' directory from its environment when it is made; the station's pf gets the same
  // directory in its own environment.
  originalConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  station = settingsStation(cwd, configHome);
  service = createSettingsService({ pf: station.pf, bin, cwd, selectPi: () => bin, state: cwd });
  rejectReads = false;
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test('opens the general, Harness and version surfaces with honest availability', async ({ page }, info) => {
  // The host's Bundle: its installed versions, and its channel's answer (the Bundle bootstrap's check).
  writeFileSync(info.outputPath('station', 'components', 'selection.json'), JSON.stringify({ current: currentBundle,
    previous: { id: '00000000-0000-4000-8000-000000000005', version: '0.3.0-dev.5' }, pending: null }));
  await page.route(`${origin}/api/settings/components`, route => route.fulfill({ json: { kind: 'bundle', current: currentBundle.version,
    latest: currentBundle.version, previous: '0.3.0-dev.5', upgradable: false } }));
  expect((await page.request.get(`${origin}/api/settings`)).status()).toBe(401);
  await signIn(page);
  await openSettings(page);
  // 88% of the 1440x980 viewport's width less 40px a side, at most 1161.6; 96.8% of its height less 40px, at most 851.84
  // (dev.30's 1056 × 774.4, 10% larger: owner 12-05).
  const expectBox = async (box: [number, number, number, number]) => {
    const dimensions = (await settings(page).boundingBox())!;
    for (const [actual, expected] of [[dimensions.x, box[0]], [dimensions.y, box[1]], [dimensions.width, box[2]], [dimensions.height, box[3]]]) {
      expect(Math.abs(actual - expected)).toBeLessThan(1);
    }
  };
  await expectBox([139.2, 64.08, 1161.6, 851.84]);
  // A short window keeps the height the minimum window (460px) had before, and the page beside 界面's list scrolls.
  await page.setViewportSize({ width: 1000, height: 460 });
  await expectBox([95.2, 12, 809.6, 436]);
  const content = settings(page).locator('.pf-settings-general .pf-settings-detail');
  await expect(content).toHaveCSS('overflow-y', 'auto');
  expect(await content.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 980 });
  await expectBox([139.2, 64.08, 1161.6, 851.84]);
  // The backdrop reaches the right edge: no reserved scrollbar gutter is left uncovered.
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollbarGutter)).toBe('auto');
  // The theme follows the system until a choice is saved.
  await expect(settings(page).getByRole('radio', { name: '跟随系统' })).toBeChecked();
  await page.screenshot({ path: info.outputPath('client-settings-general.png') });
  // A choice applies at once, with a check that fades; there is no save button.
  const theme = settings(page).getByRole('group', { name: /^主题/ });
  await settings(page).getByText('深色', { exact: true }).click();
  await expect(settings(page)).toHaveAttribute('data-theme', 'dark');
  await expect(theme.getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(theme.getByRole('status')).toHaveCount(0);
  await settings(page).getByText('浅色', { exact: true }).click();
  await expect(settings(page).getByRole('button', { name: /^(保存|取消)$/ })).toHaveCount(0);
  // The Shell panel's terminal settings are a page of their own: 设置 › 界面 › 终端 (dev.30); its 字号 is a slider as
  // every font size (C10).
  await goToSettings(page, '终端');
  const terminal = settings(page).getByRole('region', { name: '终端面板', exact: true });
  await expect(terminal.getByRole('textbox', { name: '历史行数' })).toBeVisible();
  await expect(terminal.getByRole('group', { name: /^光标样式/ }).getByRole('radio', { name: '方块' })).toBeVisible();
  await expect(terminal.getByRole('switch', { name: '光标闪烁' })).toBeVisible();
  await expect(terminal.getByRole('combobox', { name: '字体', exact: true })).toBeVisible();
  await expect(terminal.getByRole('slider', { name: '字号' })).toHaveValue('13');
  await expect(terminal.getByRole('combobox', { name: '字号' })).toHaveCount(0);
  // Boolean preferences are switches: a pill that turns blue when on, operable with Space. 紧凑列表 is a layout choice,
  // on 外观 › 布局 beside 会话宽度 and 窗格最小宽度 (S3).
  await goToSettings(page, '外观');
  const compact = settings(page).getByRole('region', { name: '布局', exact: true }).getByRole('switch', { name: '紧凑列表' });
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
  const preferences = settingsEntry(page, '使用偏好');
  await preferences.click();
  // The send key is the desktop's: on a phone Enter always breaks the line (owner 2026-12-05).
  await expect(settings(page).getByRole('group', { name: /^发送快捷键/ })).toContainText('手机上回车总是换行，用发送按钮发送。');
  await preferences.hover();
  await expect(preferences).toHaveCSS('background-color', blueBg);
  await expect(preferences).toHaveCSS('color', blue);
  await page.screenshot({ path: info.outputPath('client-settings-preferences.png') });
  // 入门 draws its steps in place (S2): the host is connected, and its connection step goes to the Harness page.
  const steps = settings(page).getByRole('region', { name: '入门', exact: true });
  await expect(steps.locator('.pf-settings-row').first()).toContainText('已完成');
  await expect(settings(page).getByRole('button', { name: '打开引导', exact: true })).toHaveCount(0);
  await steps.getByRole('button', { name: '管理连接', exact: true }).click();
  await expect(settings(page)).toBeVisible();
  await expectSettingsPage(page, 'Harness');
  await goToSettings(page, 'Harness');
  await expect(harnessPanel(page).getByRole('heading', { name: 'Harness', exact: true })).toHaveCount(1);
  await expect(harnessPanel(page).getByRole('combobox', { name: 'Harness', exact: true })).toHaveCount(0);
  await expect(harnessList(page).getByRole('button')).toHaveText(['Pi', 'Claude Code']);
  await expect(harnessList(page).getByRole('button', { name: 'Pi', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectHarnessSections(page);
  // Pi and Claude Code are a list left of the details (dev.29's layout, dev.31); the chosen one is blue.
  await expect(harnessList(page).getByRole('button', { name: 'Pi', exact: true })).toHaveCSS('background-color', blueBg);
  await expect(harnessList(page).getByRole('button', { name: 'Claude Code', exact: true })).not.toHaveCSS('background-color', blueBg);
  const listBox = (await harnessList(page).boundingBox())!;
  const detailBox = (await harnessDetail(page).boundingBox())!;
  expect(detailBox.x).toBeGreaterThanOrEqual(listBox.x + listBox.width);
  expect(Math.abs(detailBox.y - listBox.y)).toBeLessThan(1);
  expect(detailBox.width).toBeGreaterThan(listBox.width * 1.5);
  // Each section says once where it writes, on its tab.
  for (const [tab, names] of [['安装与登录', ['安装状态', '授权状态（登录）']], ['模型', ['模型列表管理']], ['默认值', ['默认值', '主机默认回退链']]] as const) {
    await harnessTab(page, tab).click();
    for (const name of names) await expect(harnessSection(page, name).locator('.pf-settings-section-head .pf-settings-scope-tag')).toHaveCount(0);
  }
  // Where they write is the page's: said once beside its title (UI-COPY A22).
  await expect(harnessPanel(page).locator('.pf-settings-page-scope')).toHaveText('此主机');
  const defaults = harnessSection(page, '默认值');
  await harnessTab(page, '安装与登录').click();
  await expect(harnessSection(page, '安装状态').getByRole('status')).toHaveText('已安装');
  await harnessTab(page, '默认值').click();
  await expect(defaults.getByLabel('新会话默认模型')).toHaveValue('fixture / swift');
  await expect(defaults.getByLabel('新会话默认思考档位')).toHaveValue('medium');
  await expect(defaults.getByRole('combobox', { name: '新会话默认权限' })).toHaveCount(0);
  await expect(defaults.getByText('当前运行时未报告可选的权限。')).toBeVisible();
  await expect(claudeLogin(page)).toHaveCount(0);
  await expect(harnessDetail(page).getByRole('button', { name: '开始登录', exact: true })).toHaveCount(0);
  await expect(harnessDetail(page).getByRole('button', { name: '测试连接', exact: true })).toHaveCount(0);
  await harnessTab(page, '模型').click();
  const models = harnessSection(page, '模型列表管理');
  await expect(models.getByText('模型来自 Pi 目录，可用性需单独核验。')).toBeVisible();
  // The native catalog only reads: folded until asked for (Q8).
  await expect(models.getByText('Fast Model', { exact: true })).toBeHidden();
  await openNativeCatalog(page);
  const swift = models.locator('.pf-settings-model-row details').filter({ has: page.getByText('Fast Model', { exact: true }) });
  await swift.locator('summary').click();
  const metadata = (label: string) => swift.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd');
  await expect(metadata('上下文长度（tokens）')).toHaveText('16,000');
  await expect(metadata('图片输入')).toHaveText('支持');
  await page.screenshot({ path: info.outputPath('client-settings.png') });
  // The workstation's version and its check are on 主机 → 此主机; the popover checks as it opens.
  await goToSettings(page, '此主机');
  const trigger = versionTrigger(page);
  await trigger.click();
  const version = versionPanel(page);
  await expect(version.getByRole('status')).toHaveText('已是最新版本');
  await expect(versionNumber(page)).toHaveText(currentBundle.version);
  await expect(version.getByRole('button', { name: '检查更新', exact: true })).toBeEnabled();
  const previous = version.getByText('上一版本 0.3.0-dev.5。', { exact: true });
  await expect(previous).toBeHidden();
  await version.getByText('版本回退', { exact: true }).click();
  await expect(previous).toBeVisible();
  await page.screenshot({ path: info.outputPath('client-version-popover.png') });
  await page.keyboard.press('Escape');
  await expect(version).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(settings(page)).toBeVisible();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
});

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('「检查 Bundle 更新」 opens the version popover under it and checks at once; Esc or a click outside closes it @host30', async ({ page }, info) => {
    writeFileSync(info.outputPath('station', 'components', 'selection.json'), JSON.stringify({ current: currentBundle, previous: null, pending: null }));
    let latest = currentBundle.version;
    const checks: string[] = [];
    await page.route(`${origin}/api/settings/components`, route => {
      checks.push(latest);
      return route.fulfill({ json: { kind: 'bundle', current: currentBundle.version, latest, upgradable: latest !== currentBundle.version } });
    });

    await signIn(page);
    await openWorkstationPage(page);
    const environment = versions(page);
    const trigger = versionTrigger(page);
    const panel = versionPanel(page);
    // The read-state line above the page shifts the layout until every settings read settles.
    await expect(settings(page).getByText('正在读取主机设置…')).toHaveCount(0);
    // The button is the Bundle 版本 row's (the 镜像版本 row above has the image's own 「检查镜像更新」).
    await expect(environment.locator('.pf-settings-row', { hasText: 'Bundle 版本' }).getByRole('button')).toHaveText('检查 Bundle 更新');
    await expect(environment.locator('.pf-settings-row', { hasText: '镜像版本' }).getByRole('button')).toHaveText('检查镜像更新');
    const button = (await trigger.boundingBox())!;
    // The page's background check on connecting (the brand's newer-version mark, polyforge#313), then the popover's own.
    await expect.poll(() => checks).toEqual([currentBundle.version]);
    await trigger.click();
    await expect(panel.getByRole('status')).toHaveText('已是最新版本');
    expect(checks).toEqual([currentBundle.version, currentBundle.version]);
    // Under the button, right edges aligned, about 245px wide (10% under the former 272, owner 2026-12-03), in the menu's
    // radius and shadow.
    const box = (await panel.boundingBox())!;
    expect(box.y - (button.y + button.height)).toBeGreaterThan(0);
    expect(box.y - (button.y + button.height)).toBeLessThan(10);
    expect(Math.abs(box.x + box.width - (button.x + button.width))).toBeLessThan(1);
    expect(box.width).toBeGreaterThanOrEqual(240);
    expect(box.width).toBeLessThanOrEqual(250);
    await expect(panel).toHaveCSS('border-radius', '7px');
    await expect(panel.getByRole('heading', { name: 'Bundle 版本', exact: true })).toBeVisible();
    // Layout rounds a scaled height to 1/64 px.
    const check = panel.getByRole('button', { name: '检查更新', exact: true });
    await expect.poll(async () => parseFloat(await check.evaluate(node => getComputedStyle(node).height))).toBeCloseTo(28 * screen.scale, 1);
    // Up to date: the version alone, large and bold, with a green round check.
    await expect(versionNumber(page)).toHaveText(currentBundle.version);
    await expect(versionNumber(page)).toHaveCSS('font-size', fontSize(screen, 24));
    await expect(versionNumber(page)).toHaveCSS('font-weight', fontWeight(screen, 700, 24));
    const badge = panel.locator('.pf-version-latest');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveCSS('background-color', 'rgb(22, 100, 75)');
    expect((await badge.boundingBox())!.width).toBe(18);
    await expect(panel.getByText(/主机版本|Client App|自动更新/)).toHaveCount(0);
    await expect(panel.getByRole('button', { name: /^更新/ })).toHaveCount(0);
    // 查看发布: a GitHub mark before it, the secondary text colour, no underline.
    const releases = panel.getByRole('link', { name: '查看发布', exact: true });
    await expect(releases).toHaveAttribute('href', 'https://github.com/silgrid/polyforge/releases');
    await expect(releases).toHaveCSS('text-decoration-line', 'none');
    await expect(releases).toHaveCSS('color', 'rgb(73, 73, 79)');
    await expect(releases.locator('svg')).toHaveCount(1);
    // 版本回退 starts collapsed, a clock before it and a chevron after it.
    const rollback = panel.locator('details.pf-version-rollback');
    await expect(rollback).not.toHaveAttribute('open');
    await expect(rollback.locator('summary svg')).toHaveCount(2);
    await expect(panel.getByText('主机无上一版记录。', { exact: true })).toBeHidden();
    await page.screenshot({ path: info.outputPath('version-latest.png') });
    // Esc closes the popover alone and hands focus back to the button.
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(settings(page)).toBeVisible();

    // An update: 「可更新到 X」, no badge, and 「更新到 X」, which asks first (K6; the host's update route, host-update.spec.ts).
    latest = '0.3.0-dev.7';
    await trigger.click();
    await expect(panel.getByRole('status')).toHaveText('可更新到 0.3.0-dev.7');
    expect(checks).toEqual([currentBundle.version, currentBundle.version, '0.3.0-dev.7']);
    await expect(versionNumber(page)).toHaveText(currentBundle.version);
    await expect(badge).toHaveCount(0);
    await panel.getByRole('button', { name: '更新到 0.3.0-dev.7', exact: true }).click();
    await expect(panel.getByRole('alert')).toHaveText('更新会重启主机服务，页面会重新连接。');
    await panel.getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel.getByRole('button', { name: '更新到 0.3.0-dev.7', exact: true })).toBeVisible();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: info.outputPath('version-updatable-dark.png') });
    await page.emulateMedia({ colorScheme: 'light' });
    // A click outside closes it and focus goes back to the button.
    await environment.getByRole('heading', { name: '版本', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(settings(page)).toBeVisible();
  });
});

test('the version popover shows the installed previous version on every opening, even when the channel check fails', async ({ page }, info) => {
  const selection = info.outputPath('station', 'components', 'selection.json');
  const previous = { id: '00000000-0000-4000-8000-000000000005', version: '0.3.0-dev.5' };
  writeFileSync(selection, JSON.stringify({ current: currentBundle, previous, pending: null }));
  let checks = 0;
  await page.route(`${origin}/api/settings/components`, async route => {
    checks++;
    await route.abort();
  });

  await signIn(page);
  await openWorkstationPage(page);
  const trigger = versionTrigger(page);
  const panel = versionPanel(page);
  const rollback = panel.getByText('版本回退', { exact: true });
  // The failed check reads the host's settings again: the read-state line above the page shows until it settles and the
  // popover, under its button, moves with the page. A click aimed before the line goes lands beside the popover and
  // closes it (a click outside), so each click waits for the read to settle.
  const settled = () => expect(settings(page).getByText('正在读取主机设置…')).toHaveCount(0);
  // The page's background check on connecting failed too (polyforge#313): no mark, no message, no settings read.
  await expect.poll(() => checks).toBe(1);
  for (let opening = 1; opening <= 2; opening++) {
    await trigger.click();
    await expect(panel.getByRole('alert')).toBeVisible();
    await settled();
    expect(checks).toBe(opening + 1);
    await expect(versionNumber(page)).toHaveText('0.3.0-dev.6');
    const shown = panel.getByText('上一版本 0.3.0-dev.5。', { exact: true });
    await expect(shown).toBeHidden();
    await rollback.click();
    await expect(shown).toBeVisible();
    await trigger.click();
    await expect(panel).toBeHidden();
  }

  // A failed check still reads the installed versions again.
  writeFileSync(selection, JSON.stringify({ current: currentBundle, previous: null, pending: null }));
  await trigger.click();
  await expect(panel.getByRole('alert')).toBeVisible();
  await settled();
  await rollback.click();
  await expect(panel.getByText('主机无上一版记录。', { exact: true })).toBeVisible();
});

test('checks the workstation channel and refreshes installed versions @host30', async ({ page }) => {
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
  // GET answers the host's last check (the background read, the popover opening); POST has the host check its
  // channels now (the popover's 「检查更新」).
  await page.route(`${origin}/api/settings/components`, async route => {
    const method = route.request().method();
    requests.push(method === 'POST' ? 'check-now' : 'components');
    if (checkFailure) {
      await checkFailure;
      return route.fulfill({ status: 503, json: { error: '更新检查暂不可用。' } });
    }
    await route.fulfill({ json: { kind: 'bundle', current: checkedCurrent ?? installed.bundleVersion, ...channel } });
  });

  await signIn(page);
  // One settings read on connecting: the rail's brand and the settings dialog share that snapshot, so opening the dialog
  // reads nothing more; a version check renews it for both. The page's background check (polyforge#313) reads no
  // settings: it marks the brand's newer version.
  await expect(page.locator('.shell-brand small')).toHaveText('0.3.0-dev.2 · dev.4 ↑');
  expect(requests).toEqual(['settings', 'components']);
  await openWorkstationPage(page);
  await expect(versions(page).getByText('0.3.0-dev.2', { exact: true })).toBeVisible();
  expect(requests).toEqual(['settings', 'components']);
  await versionTrigger(page).click();
  const panel = versionPanel(page);
  const check = panel.getByRole('button', { name: '检查更新', exact: true });
  await expect(panel.getByRole('status')).toHaveText('可更新到 0.3.0-dev.4');
  await expect(versionNumber(page)).toHaveText('0.3.0-dev.2');
  await expect(panel.getByRole('button', { name: '更新到 0.3.0-dev.4', exact: true })).toBeVisible();
  expect(requests).toEqual(['settings', 'components', 'components', 'settings']);

  installed = { version: 'v0.2.5', bundleVersion: '0.3.0-dev.3' };
  await check.click();
  await expect(panel.getByRole('status')).toHaveText('可更新到 0.3.0-dev.4');
  await expect(versionNumber(page)).toHaveText('0.3.0-dev.3');
  const previous = (version: string) => panel.getByText(`上一版本 ${version}。`, { exact: true });
  await expect(previous('0.3.0-dev.2')).toBeHidden();
  await panel.getByText('版本回退', { exact: true }).click();
  await expect(previous('0.3.0-dev.2')).toBeVisible();
  expect(requests).toEqual(['settings', 'components', 'components', 'settings', 'check-now', 'settings']);
  await expect(page.locator('.shell-brand small')).toHaveText('0.3.0-dev.3 · dev.4 ↑');

  installed = { bundleVersion: '0.3.0-dev.4', bundlePreviousVersion: null };
  channel = { latest: '0.3.0-dev.3', previous: '0.3.0-dev.3', upgradable: false };
  await check.click();
  await expect(panel.getByRole('status')).toHaveText('暂无可用更新（频道 0.3.0-dev.3）');
  await expect(versionNumber(page)).toHaveText('0.3.0-dev.4');
  await expect(panel.locator('.pf-version-latest')).toHaveCount(0);
  await expect(panel.getByText('主机无上一版记录。', { exact: true })).toBeVisible();
  await expect(check).toBeEnabled();

  checkedCurrent = installed.bundleVersion;
  installed = { bundleVersion: '0.3.0-dev.5' };
  channel = { latest: '0.3.0-dev.5', previous: '0.3.0-dev.3', upgradable: true };
  await check.click();
  await expect(panel.getByRole('status')).toHaveText('版本已变更，请重新检查');
  await expect(versionNumber(page)).toHaveText('0.3.0-dev.5');
  await expect(panel.getByText('主机上一版未知。', { exact: true })).toBeVisible();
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

test('updates an owned local workstation from the version popover with an older seed, after asking @host30', async ({ page }, info) => {
  const firstUpdate = Promise.withResolvers<void>();
  let updates = 0;
  await page.exposeFunction('requestLocalWorkstationUpdate', async () => {
    if (++updates === 1) await firstUpdate.promise;
    else throw new Error('无法启动本机更新。');
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeLocalWorkstation', {
      value: { update: Reflect.get(window, 'requestLocalWorkstationUpdate') },
    });
  });
  await page.route(`${origin}/api/settings/components`, route =>
    route.fulfill({ json: { kind: 'bundle', current: 'v0.2.26', latest: 'v0.2.27', upgradable: true } }));

  await signIn(page);
  await openWorkstationPage(page);
  const trigger = versionTrigger(page);
  await trigger.click();
  const panel = versionPanel(page);
  const update = panel.getByRole('button', { name: '更新到 v0.2.27', exact: true });
  const confirm = panel.getByRole('button', { name: '确认更新', exact: true });
  await expect(panel.getByRole('status')).toHaveText('可更新到 v0.2.27');
  await expect(versionNumber(page)).toHaveText('v0.2.26');
  await expect(update).toBeEnabled();
  // 28px on a 高清屏; this spec's device scale 1 is a 普通屏 (./screens.ts), layout rounding to 1/64 px.
  await expect.poll(async () => parseFloat(await update.evaluate(node => getComputedStyle(node).height))).toBeCloseTo(28 * screens[0].scale, 1);
  await page.screenshot({ path: info.outputPath('version-local-updatable.png') });
  expect(updates).toBe(0);

  await update.click();
  await expect(panel.getByRole('alert')).toHaveText('更新会重启主机服务，页面会重新连接。');
  expect(updates).toBe(0);
  await confirm.click();
  await expect(update).toBeDisabled();
  await expect(panel.getByRole('status')).toHaveText('正在更新本机…');
  await expect.poll(() => updates).toBe(1);
  await trigger.click();
  await expect(panel).toBeHidden();
  await trigger.click();
  await expect(update).toBeDisabled();
  firstUpdate.resolve();
  await expect(update).toBeEnabled();
  expect(updates).toBe(1);

  await update.click();
  await confirm.click();
  await expect(panel.getByRole('alert')).toHaveText('无法启动本机更新。');
  await expect(update).toBeEnabled();
  expect(updates).toBe(2);
});

test('此主机 signs a browser out at its end after asking; the Mac app\'s local workstation signs in by itself and has no sign-out @host30', async ({ page, context }) => {
  let refuse = true;
  await page.route(`${origin}/api/web-auth`, route => route.request().method() !== 'DELETE' ? route.fallback()
    : refuse ? route.fulfill({ status: 503, json: { error: '主机暂时无法退出登录。' } })
      : route.fulfill({ json: { ok: true }, headers: { 'set-cookie': 'pi_web_session=; Path=/; HttpOnly; Secure; Max-Age=0' } }));
  await signIn(page);
  // A browser's host menu lists the page's own host only (named by its host and port; 本机 is the Mac's own host):
  // no authentication item, nothing to add without the Mac app.
  await page.locator('.shell-station-menu summary').click();
  await expect(page.locator('.shell-station-popover').getByRole('button')).toHaveText([/^127\.0\.0\.1:\d+/]);
  await page.keyboard.press('Escape');
  await openWorkstationPage(page);
  await expect(settings(page).getByRole('button', { name: /断开连接|退出主机|退出登录|刷新配置/ })).toHaveCount(0);
  // 「退出此浏览器」 is the page's last section (K7), named for what it signs out (K10), and asks first.
  const login = settings(page).getByRole('region', { name: '登录', exact: true });
  await expect(settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-group').last()).toHaveAttribute('aria-labelledby',
    await login.getAttribute('aria-labelledby') ?? '');
  await expect(login).toContainText('本设备');
  const signOut = login.getByRole('button', { name: '退出此浏览器', exact: true });
  const confirm = page.getByRole('dialog', { name: '退出此浏览器？', exact: true });
  await signOut.click();
  await expect(confirm).toContainText('此浏览器会退出此主机，再打开时需输入主机密钥。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  // A refused sign-out keeps the connection, and the dialog says why (CU8).
  await signOut.click();
  await confirm.getByRole('button', { name: '退出', exact: true }).click();
  await expect(confirm.getByRole('alert')).toContainText('主机暂时无法退出登录。');
  await expect(settings(page).getByText('已连接', { exact: true })).toBeVisible();
  refuse = false;
  await confirm.getByRole('button', { name: '退出', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '连接主机', exact: true })).toBeVisible();

  await context.clearCookies();
  const local = await context.newPage();
  await local.addInitScript(() => Object.defineProperty(window, 'polyforgeLocalWorkstation', { value: { update: async () => {} } }));
  await signIn(local);
  await openWorkstationPage(local);
  await expect(settings(local).getByText('已连接', { exact: true })).toBeVisible();
  // The 版本 section reads itself again (C7); no page-wide 「刷新配置」 (K7).
  await expect(versions(local).getByRole('button', { name: '刷新', exact: true })).toBeVisible();
  await expect(settings(local).getByRole('button', { name: /刷新配置|退出登录|退出此浏览器|断开连接|退出主机/ })).toHaveCount(0);
});

test('the settings dialog is 88% of the window\'s width, 96.8% of its height, and every page fits at 1280x800 and 1440x900', async ({ page }, info) => {
  writeFileSync(info.outputPath('station', 'components', 'selection.json'), JSON.stringify({ current: currentBundle, previous: null, pending: null }));
  await signIn(page);
  const pages: [string, () => Promise<void>][] = [
    ...['外观', '使用偏好', '终端', '此主机', '对外访问'].map(name => [name, () => goToSettings(page, name)] as [string, () => Promise<void>]),
    ['Harness · Pi', () => goToSettings(page, 'Harness')],
    ['Harness · Claude Code', () => harnessList(page).getByRole('button', { name: 'Claude Code', exact: true }).click()],
    ...['连接', '项目', '工作空间'].map(name => [name, () => goToSettings(page, name)] as [string, () => Promise<void>]),
  ];
  for (const [width, height] of [[1280, 800], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await openSettings(page);
    // 88% of the window's width less 40px a side (at most 1161.6) and 96.8% of its height (at most 851.84): dev.30's size
    // 10% larger (owner 12-05), centred inside the window.
    const box = (await settings(page).boundingBox())!;
    const expected = { width: Math.min(1161.6, (width - 80) * .88), height: Math.min(851.84, (height - 80) * .968) };
    expect(Math.abs(box.width - expected.width)).toBeLessThan(1);
    expect(Math.abs(box.height - expected.height)).toBeLessThan(1);
    expect(Math.abs(box.x - (width - expected.width) / 2)).toBeLessThan(1);
    expect(Math.abs(box.y - (height - expected.height) / 2)).toBeLessThan(1);
    for (const [name, open] of pages) {
      await open();
      // Claude Code is installed: its login stays mounted, hidden, off the Harness page (SettingsModels claudePanel).
      await expect(settings(page).getByText('正在读取', { exact: false }).filter({ visible: true })).toHaveCount(0);
      await expectFits(page, `${width}x${height} ${name}`);
      // Every page in the Harness page's style (owner, dev.19): no rule under its title, a list column 240px wide (dev.23);
      // 界面's and 主机's pages beside their list (dev.29's layout again, dev.31).
      expect(await settings(page).evaluate(dialog => {
        const shown = dialog.querySelector<HTMLElement>('.pf-settings-content > .pf-settings-general')
          ?? [...dialog.querySelectorAll<HTMLElement>('.pf-settings-content > section')].find(section => !section.hidden);
        const head = shown?.querySelector(':scope > .pf-settings-page-head');
        const list = shown?.querySelector('.pf-settings-split')?.firstElementChild;
        return { rule: head ? getComputedStyle(head).borderBottomStyle : 'none', list: list ? Math.round(list.getBoundingClientRect().width) : 240 };
      }), `${width}x${height} ${name}`).toEqual({ rule: 'none', list: 240 });
    }
    await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  }
});

// A host can give a default model without options: an older host's session-defaults route is missing and the settings read's
// row (settings-service.ts) has a native default but an empty catalog, say. The read-only line then names the model by its
// own ID, never by a managed connection's internal key (polyforge-<uuid>), in any of the value shapes hosts send.
test('a default model given without options never shows a managed connection\'s internal key', async ({ page }) => {
  const managed = 'polyforge-b6857920-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
  const values = [[`${managed} / gpt-6.2-sol`, 'gpt-6.2-sol'], [JSON.stringify([managed, 'gpt-6.2-sol']), 'gpt-6.2-sol'],
    [`pi:${managed}/gpt-6.2-sol`, 'gpt-6.2-sol'], ['native-key / reported-id', 'reported-id · native-key'], ['bare-id', 'bare-id']];
  let value = values[0][0];
  await page.route(`${origin}/api/settings/session-defaults`, route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, harnessDefaults: [{ harness: 'pi', model: value, modelOptions: [], effort: undefined,
      effortDescription: '可用档位由模型决定。' }] } });
  });
  await signIn(page);
  for (const [next, shown] of values) {
    value = next;
    await page.reload();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await openSettings(page);
    await goToSettings(page, 'Harness');
    await harnessTab(page, '默认值').click();
    const line = harnessSection(page, '默认值').locator('.pf-settings-default-readonly').filter({ hasText: '新会话默认模型' });
    await expect(line.locator('.pf-settings-row-control > span'), next).toHaveText(shown);
    expect(await settings(page).evaluate(dialog => dialog.textContent), next).not.toMatch(/polyforge-[0-9a-f]{8}-/);
  }
});

test('switches Harness installation and defaults independently on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready' } } })).ok()).toBe(true);
  const rows: SettingsHarnessDefaults[] = [
    { harness: 'pi', model: 'fixture / swift', modelOptions: [{ value: 'fixture / swift', label: 'Fast Model' }],
      effort: 'medium', effortOptions: [{ value: 'medium', label: '中' }] },
    // The host's preset table for Claude's new sessions: no session to resume yet, so no hard point.
    { harness: 'claude', model: 'sonnet', modelOptions: [{ value: 'sonnet', label: 'Sonnet' }],
      effort: 'high', effortOptions: [{ value: 'high', label: '高' }],
      permission: defaultPermission('claude', 'allow-all', { workspace: '需要可续接的 Claude 会话。', 'read-only': '需要可续接的 Claude 会话。' }) },
  ];
  const defaultsUrl = `${origin}/api/settings/session-defaults`;
  await page.route(defaultsUrl, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { harnessDefaults: rows } });
    const saved = route.request().postDataJSON();
    expect(saved).toEqual({ harness: 'claude', access: points.guard });
    rows[1].permission = defaultPermission('claude', 'guard', { workspace: '需要可续接的 Claude 会话。', 'read-only': '需要可续接的 Claude 会话。' });
    await route.fulfill({ json: { harnessDefaults: rows, saved } });
  });
  await signIn(page);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await openSettings(page);
  await goToSettings(page, 'Harness');
  const pi = harnessList(page).getByRole('button', { name: 'Pi', exact: true });
  const claude = harnessList(page).getByRole('button', { name: 'Claude Code', exact: true });
  const installation = harnessSection(page, '安装状态');
  const defaults = harnessSection(page, '默认值');
  const model = defaults.getByLabel('新会话默认模型');
  await expect(installation.getByRole('status')).toHaveText('已安装');
  await harnessTab(page, '默认值').click();
  await expect(model).toHaveValue('fixture / swift');
  // The read-state line above the page shifts the layout until every settings read settles.
  await expect(settings(page).getByText('正在读取主机设置…')).toHaveCount(0);
  // A narrow window stacks the list above the details.
  const listBox = (await harnessList(page).boundingBox())!;
  const detailBox = (await harnessDetail(page).boundingBox())!;
  expect(detailBox.y).toBeGreaterThanOrEqual(listBox.y + listBox.height);
  expect(detailBox.x).toBe(listBox.x);

  // The tab shown stays from one Harness to the other.
  await claude.click();
  await expect(claude).toHaveAttribute('aria-pressed', 'true');
  await expectHarnessSections(page);
  await expect(model).toHaveCount(0);
  await harnessTab(page, '安装与登录').click();
  await expect(installation.getByRole('status')).toHaveText('未安装');
  const initialize = installation.getByRole('button', { name: '初始化 Claude Code', exact: true });
  await initialize.click();
  await expect(installation.getByRole('status')).toHaveText('安装中…');
  expect((await page.request.post(`${origin}/__fixture/harness-finish`, { data: { harness: 'claude' } })).ok()).toBe(true);
  await expect(installation.getByRole('status')).toHaveText('已安装 · 0.1.0-fixture');
  await expect(claudeLogin(page).getByRole('button', { name: '开始登录', exact: true })).toBeEnabled();
  await harnessTab(page, '默认值').click();
  await expect(model).toHaveValue('sonnet');
  await expect(defaults.getByLabel('新会话默认思考档位')).toHaveValue('high');
  const permission = defaults.getByRole('combobox', { name: /新会话默认权限/ });
  await expect(permission).toHaveValue('allow-all');
  // The host's words: each preset with its tag, one this host cannot start listed but not choosable, and why.
  await expect(permission.locator('option')).toHaveText(['全部放行', '按需确认 · 软约束', '防误操作 · 软约束', '项目内隔离 · 隔离（本机不可用）',
    '只读隔离 · 隔离（本机不可用）']);
  await expect(permission.locator('option[value="workspace"]')).toHaveAttribute('disabled', '');
  await expect(defaults).toContainText('本机不可用——项目内隔离：需要可续接的 Claude 会话。');
  await expect(defaults).toContainText(descriptions.claude['allow-all']);
  await permission.selectOption('guard');
  await expect(permission).toHaveValue('guard');
  await expect(defaults).toContainText(descriptions.claude.guard);
  await expect(harnessPanel(page)).toHaveCount(1);
  expect(await harnessPanel(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);

  await pi.click();
  await expect(pi).toHaveAttribute('aria-pressed', 'true');
  await expect(claudeLogin(page)).toHaveCount(0);
  await expect(model).toHaveValue('fixture / swift');
  await expect(defaults.getByLabel('新会话默认思考档位')).toHaveValue('medium');
  await expect(permission).toHaveCount(0);
  await expect(defaults.getByText('当前运行时未报告可选的权限。')).toBeVisible();
  await claude.click();
  await expect(permission).toHaveValue('guard');
});

// Each default applies on change (dev.23): a second one changed while the first saves waits for it rather than being refused
// with 「已有一项会话默认值正在保存。」 (found by e2e:workstation, which sets the model and then the Effort at once).
test('a default changed while another one saves is saved after it, and both are kept', async ({ page }) => {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready' } } })).ok()).toBe(true);
  const rows: SettingsHarnessDefaults[] = [
    { harness: 'pi', model: 'fixture / swift', effort: '',
      modelOptions: [{ value: 'fixture / swift', label: 'Fast Model' }, { value: 'fixture / deep', label: 'Deep Model' }],
      effortOptions: [{ value: '', label: '沿用原生默认值' }, { value: 'medium', label: '中' }, { value: 'high', label: '高' }] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [] },
  ];
  const posts: { field: string; value: string; overlapping: boolean }[] = [];
  let inFlight = 0;
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
  await page.route(`${origin}/api/settings/session-defaults`, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { harnessDefaults: rows } });
    const saved = route.request().postDataJSON() as { harness: 'pi'; field: 'model' | 'effort'; value: string };
    posts.push({ field: saved.field, value: saved.value, overlapping: inFlight > 0 });
    inFlight++;
    if (posts.length === 1) await firstHeld;
    rows[0] = { ...rows[0], [saved.field]: saved.value };
    inFlight--;
    await route.fulfill({ json: { harnessDefaults: rows, saved } });
  });
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, 'Harness');
  await harnessTab(page, '默认值').click();
  const defaults = harnessSection(page, '默认值');
  const model = defaults.getByLabel('新会话默认模型');
  const effort = defaults.getByLabel('新会话默认思考档位');
  await expect(model).toHaveValue('fixture / swift');
  await model.selectOption('fixture / deep');
  await expect.poll(() => posts.length).toBe(1);
  // The model's save is still on its way: the Effort waits, without an error.
  await effort.selectOption('high');
  await expect(effort).toHaveValue('high');
  await expect(defaults.getByRole('alert')).toHaveCount(0);
  expect(posts).toHaveLength(1);
  releaseFirst();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts).toEqual([{ field: 'model', value: 'fixture / deep', overlapping: false }, { field: 'effort', value: 'high', overlapping: false }]);
  await expect(model).toHaveValue('fixture / deep');
  await expect(effort).toHaveValue('high');
  await expect(defaults.getByText('已有一项会话默认值正在保存。')).toHaveCount(0);
});

// The install reads at sign-in (the connection's, then the page's) were the only ones before the settings closed: when they
// failed (dev.21 full run), the Harness page kept 「暂无安装状态」. The Harness page now reads the installs again when it opens.
for (const fault of ['network', '404'] as const) {
  test(`failed install reads at sign-in (${fault}) are read again by the Harness page`, async ({ page }) => {
    expect((await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready' } } })).ok()).toBe(true);
    let reads = 0;
    await page.route(`${origin}/api/harnesses`, route => {
      if (route.request().method() !== 'GET' || ++reads > 2) return route.continue();
      return fault === 'network' ? route.abort('failed') : route.fulfill({ status: 404, json: { error: 'Not found' } });
    });
    await signIn(page);
    await expect.poll(() => reads).toBe(2);
    await openSettings(page);
    await goToSettings(page, 'Harness');
    await expect(harnessSection(page, '安装状态').getByRole('status')).toHaveText('已安装');
    expect(reads).toBeGreaterThan(2);
  });
}

test('a saved Harness setting and a closed settings dialog bring every open session\'s model choice up to date at once', async ({ page }) => {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready' } } })).ok()).toBe(true);
  const rows: SettingsHarnessDefaults[] = [
    { harness: 'pi', model: 'fixture / swift', effort: '', effortOptions: [],
      modelOptions: [{ value: 'fixture / swift', label: 'Fast Model' }, { value: 'fixture / deep', label: 'Deep Model' }] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [] },
  ];
  const model = (id: string, name: string) => ({ provider: 'fixture', id, name, efforts: ['low', 'high'] });
  let catalog = { models: [model('swift', 'Fast Model'), model('deep', 'Deep Model')], defaultModel: { provider: 'fixture', id: 'swift' } };
  const catalogReads: string[] = [];
  await page.route(`${origin}/api/settings/session-defaults`, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { harnessDefaults: rows } });
    const saved = route.request().postDataJSON();
    expect(saved).toEqual({ harness: 'pi', field: 'model', value: 'fixture / deep' });
    rows[0].model = saved.value;
    // The workstation's catalog names the new default from now on.
    catalog = { ...catalog, defaultModel: { provider: 'fixture', id: 'deep' } };
    await route.fulfill({ json: { harnessDefaults: rows, saved } });
  });
  await page.route(`${origin}/api/agent/seed-pi`, async route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'get_harness_options') return route.fallback();
    if (body.catalog) catalogReads.push(catalog.defaultModel.id);
    await route.fulfill({ json: { requested: {}, runtime: {}, locked: false, ...(body.catalog ? { catalog } : {}) } });
  });
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const chip = page.getByRole('button', { name: '选择模型', exact: true });
  await expect(chip).toHaveText('Fast Model');
  await openSettings(page);
  await goToSettings(page, 'Harness');
  await harnessTab(page, '默认值').click();
  const defaults = harnessSection(page, '默认值');
  await expect(defaults.getByLabel('新会话默认模型')).toHaveValue('fixture / swift');
  await defaults.getByLabel('新会话默认模型').selectOption('fixture / deep');
  // The session behind the dialog follows the saved default without a reload.
  await expect(chip).toHaveText('Deep Model');
  expect(catalogReads).toEqual(['swift', 'deep']);
  // Closing the dialog reads every open session's options once more.
  catalog = { models: [model('wide', 'Wide Model')], defaultModel: { provider: 'fixture', id: 'wide' } };
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await expect(chip).toHaveText('Wide Model');
  expect(catalogReads).toEqual(['swift', 'deep', 'wide']);
});

test('此主机 shows the host, its two layers and a pointer to Harness instead of its install states @host30', async ({ page }, info) => {
  writeFileSync(info.outputPath('station', 'components', 'selection.json'), JSON.stringify({ current: currentBundle, previous: null, pending: null }));
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready' } } })).ok()).toBe(true);
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '此主机');
  // The page's title is the page's name with its connection as a badge (Q3; 连接状态 is no row of its own).
  await expect(settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-page-head h2')).toHaveText('此主机已连接');
  const row = (region: string, label: string) => settings(page).getByRole('region', { name: region, exact: true })
    .locator('.pf-settings-row', { has: page.locator('.pf-settings-row-label', { hasText: label }) });
  // On 此主机 its rows say 名称 and 地址: the page says whose (UI-COPY A25).
  await expect(row('连接', '地址')).toHaveText(/127\.0\.0\.1:\d+$/);
  await expect(settings(page).getByRole('region', { name: '连接', exact: true }).locator('.pf-settings-row-label')).toHaveText(['名称', '地址']);
  // Two layers (owner 2026-12-03): 镜像版本 (the real GET /api/host/image on an M image's base.json) and the Bundle's
  // version with its popover, each with a check of its own name (K9).
  const environment = versions(page);
  await expect(environment.locator('.pf-settings-row-label')).toHaveText(['镜像版本', 'Bundle 版本', '更新频道', 'Harness']);
  await expect(row('版本', '镜像版本').locator('code')).toHaveText('0.3.0-dev.26 · base level 1 · 启动器 v1');
  // Its check reaches the real route too: an image whose channel.json is unreadable cannot be checked, and says so.
  await row('版本', '镜像版本').getByRole('button', { name: '检查镜像更新', exact: true }).click();
  await expect(settings(page).getByRole('group', { name: '镜像版本' }).getByRole('alert'))
    .toHaveText('主机镜像的频道文件（channel.json）缺失或无效，无法检查镜像更新。');
  await expect(row('版本', 'Bundle 版本').locator('code')).toHaveText(currentBundle.version);
  await expect(row('版本', 'Bundle 版本').getByRole('button')).toHaveText('检查 Bundle 更新');
  // Without the Mac app there is no host list, no 「添加远程主机」 and no line about updating the app.
  await expect(settingsList(page, '主机').getByRole('button', { name: '此主机', exact: true })).toBeVisible();
  await expect(settings(page).getByRole('button', { name: '添加远程主机' })).toHaveCount(0);
  await expect(settings(page).getByText(/更新 Polyforge Mac 应用/)).toHaveCount(0);
  // The Harness install states are the Harness page's alone (S4): here one line and the way there.
  await expect(settings(page).getByRole('region', { name: 'Harness', exact: true })).toHaveCount(0);
  await expect(row('版本', 'Harness')).toContainText('安装状态、更新与模型都在 Harness 页。');
  // The Bundle is named once, as 「Bundle 版本」 (the two layers); pf and the runtime are not listed on their own.
  await expect(row('版本', 'Bundle 版本').getByText(/Bundle/)).toHaveText(['Bundle 版本', '检查 Bundle 更新']);
  await expect(settings(page).getByRole('region', { name: '此主机设置' }).getByText(/pf 版本|运行时/)).toHaveCount(0);
  // Every label stays on one line.
  for (const label of await settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-row-label').all()) {
    expect((await label.boundingBox())!.height).toBeLessThan(24);
  }
  await page.screenshot({ path: info.outputPath('client-settings-workstation.png') });
  await row('版本', 'Harness').getByRole('button', { name: '前往 Harness', exact: true }).click();
  await expectSettingsPage(page, 'Harness');
});

test('此主机 › 运行容量 shows the resource defaults, saves a value to the Host file and a blank one back to the default', async ({ page }, info) => {
  const writes: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === `${origin}/api/settings/config`) writes.push(request.postDataJSON());
  });
  const resources = hostResources();
  const jobsDefault = defaultMaxConcurrentJobs(resources);
  await signIn(page);
  await openWorkstationPage(page);
  const capacity = settings(page).getByRole('region', { name: '运行容量', exact: true });
  await expect(capacity.locator('.pf-settings-row-label').first()).toHaveText('默认值依据');
  await expect(capacity).toContainText(`本机 ${resources.cpus} 核`);
  const jobs = capacity.getByRole('textbox', { name: '同时运行的工单', exact: true });
  const bars = capacity.getByRole('textbox', { name: '同时运行的重任务', exact: true });
  const gate = capacity.getByRole('textbox', { name: '重任务负载闸门', exact: true });
  for (const [field, value] of [[jobs, jobsDefault], [bars, defaultMaxConcurrentBars(resources)], [gate, defaultBarLoadThreshold(resources)]] as const) {
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('placeholder', `默认 ${value}`);
  }
  await expect(capacity.getByText(`留空用默认值 ${jobsDefault}。`)).toBeVisible();
  // An invalid value is not written: its reason shows under it.
  await bars.fill('1.5');
  await bars.press('Enter');
  await expect(capacity.getByRole('alert')).toHaveText('须为正整数。');
  await capacity.getByRole('button', { name: '撤销「同时运行的重任务」的修改' }).click();
  await gate.fill('40.5');
  await gate.press('Enter');
  await expect(savedAt(gate)).toBeVisible();
  await expect(gate).toHaveValue('40.5');
  await jobs.fill('20');
  await jobs.press('Enter');
  await expect(savedAt(jobs)).toBeVisible();
  const hostFile = () => readFileSync(join(process.env.XDG_CONFIG_HOME!, 'polyforge', 'cli.toml'), 'utf8');
  expect(hostFile()).toMatch(/^max_concurrent_jobs = 20$/m);
  expect(hostFile()).toMatch(/^bar_load_threshold = 40\.5$/m);
  await page.screenshot({ path: info.outputPath('client-settings-capacity.png') });
  // Emptied, the key is unset and the default applies again.
  await jobs.fill('');
  await jobs.press('Enter');
  await expect(savedAt(jobs)).toBeVisible();
  await expect(jobs).toHaveValue('');
  expect(hostFile()).not.toMatch(/^max_concurrent_jobs = /m);
  expect(writes).toEqual([
    { kind: 'host-capacity', key: 'bar_load_threshold', value: 40.5, expected: null },
    { kind: 'host-capacity', key: 'max_concurrent_jobs', value: 20, expected: null },
    { kind: 'host-capacity', key: 'max_concurrent_jobs', value: null, expected: 20 },
  ]);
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
  await goToSettings(page, 'Harness');
  await harnessList(page).getByRole('button', { name: 'Claude Code', exact: true }).click();
  const models = harnessSection(page, '模型列表管理');
  const auth = harnessSection(page, '授权状态（登录）');
  // One 「刷新」, at the page's head: the catalog is one read with the rest of the page (K14).
  await expect(harnessPanel(page).getByRole('button', { name: '刷新模型列表' })).toHaveCount(0);
  const refresh = harnessPanel(page).locator('.pf-settings-page-head').getByRole('button', { name: '刷新', exact: true });
  await expect(auth.getByText('团队 Claude 网关')).toBeVisible();
  await expect(auth.getByRole('button', { name: '添加连接' })).toHaveCount(0);
  await harnessTab(page, '模型').click();
  await expect(models.getByText(unavailable)).toBeVisible();
  const firstRead = reads;
  await refresh.click();
  await expect.poll(() => reads).toBe(firstRead + 1);
  await expect(models.getByText(unavailable)).toBeVisible();
  const readsBeforeLogin = reads;
  try {
    await harnessTab(page, '安装与登录').click();
    await claudeLogin(page).getByRole('button', { name: '开始登录' }).click();
    await expect(claudeLogin(page).getByText('已登录', { exact: true })).toBeVisible();
    await expect.poll(() => reads).toBe(readsBeforeLogin + 1);
    await harnessTab(page, '模型').click();
    await expect(models.getByRole('status')).toHaveText('正在读取模型目录…');
    await expect(refresh).toBeDisabled();
  } finally {
    catalogReady = true;
    finishRead();
  }
  await openNativeCatalog(page);
  await expect(models.getByText('CLI Sonnet', { exact: false })).toBeVisible();
  await expect(models.getByText('Pi Model', { exact: false })).toHaveCount(0);
  await expect(models.getByText(unavailable)).toHaveCount(0);
  expect(reads).toBe(readsBeforeLogin + 1);
});

test('a Claude Code model lists only what Claude Code reports and says a session picks its thinking level', async ({ page }) => {
  await page.request.post(`${origin}/__fixture/reset`, { data: { harnesses: { pi: 'ready', claude: 'ready' } } });
  // Claude Code reports a model's Effort levels, never its context window or image input (claude-options.ts).
  await page.route(`${origin}/api/settings`, route => route.fulfill({ json: { harnessCatalogs: { claude: [
    { id: 'opus', name: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'haiku', name: 'Haiku', efforts: [] },
    { id: 'gateway-model', name: 'Gateway Model' },
  ] } } }));
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, 'Harness');
  await harnessList(page).getByRole('button', { name: 'Claude Code', exact: true }).click();
  await harnessTab(page, '模型').click();
  const models = harnessSection(page, '模型列表管理');
  await expect(models.getByText('Claude Code 的模型参数只读；默认思考档位在「默认值」设。')).toBeVisible();
  await openNativeCatalog(page);
  const row = (name: string) => models.locator('.pf-settings-model-row details').filter({ has: page.getByText(name, { exact: true }) });
  await expect(row('Opus').locator('summary .pf-settings-badge')).toHaveText('思考档位按会话选择');
  await expect(row('Haiku').locator('summary .pf-settings-badge')).toHaveText('不支持思考档位');
  await expect(row('Gateway Model').locator('summary .pf-settings-badge')).toHaveText('未报告思考档位');
  for (const name of ['Opus', 'Haiku', 'Gateway Model']) await row(name).locator('summary').click();
  // A value Claude Code does not report has no row; there is no 「未知」.
  await expect(row('Opus').getByRole('term')).toHaveText(['支持的思考档位']);
  await expect(row('Opus').getByRole('list', { name: '目录报告的思考档位' }).getByRole('listitem')).toHaveText(['低', '中', '高', '极高', '最高']);
  await expect(row('Haiku').getByRole('definition')).toHaveText(['不支持。']);
  await expect(row('Gateway Model').getByRole('term')).toHaveCount(0);
  await expect(row('Gateway Model').getByText('Claude Code 未报告此模型的参数。', { exact: true })).toBeVisible();
  await expect(models).not.toContainText('未知');
  await expect(models.getByRole('spinbutton')).toHaveCount(0);
});

test('saves Pi authorization separately from its models and refreshes the catalog after successful writes', async ({ page }) => {
  const settingsUrl = `${origin}/api/settings`;
  const marker = 'fixture-credential-must-stay-out-of-settings';
  const model = { id: 'configured-id', name: 'Configured Model' };
  const second = { id: 'second-id', name: 'Second Model', contextTokens: 128000, imageInput: true };
  let reads = 0;
  let saved = false;
  let savedModels: { id: string; name: string }[] = [];
  let probes = 0;
  let rejectSave = true;
  let rejectModel = true;
  const writes: unknown[] = [];
  const connection = { id: 'custom', harness: 'pi', name: 'Pi 网关', authentication: 'third-party',
    protocol: 'openai-completions', version: 'v1', hasApiKey: true };
  await page.route(settingsUrl, async route => {
    reads++;
    await route.fulfill({ json: {
      piAuthorizations: [{ provider: 'native-oauth', method: 'oauth', refresh: marker }, { provider: 'native-key', method: 'api-key', key: marker }],
      harnessCatalogs: { pi: saved ? [{ provider: 'native-key', id: 'reported-id', name: 'Reported Model' },
        ...savedModels.map(row => ({ provider: 'custom', ...row }))] : [] },
    } });
  });
  await page.route(`${settingsUrl}/session-defaults`, route => route.fulfill({ json: { harnessDefaults: [
    { harness: 'pi', model: 'fixture / swift', modelOptions: [{ value: 'fixture / swift', label: 'Fast Model' },
      ...savedModels.map(row => ({ value: `custom / ${row.id}`, label: row.name }))],
    effort: '', effortOptions: [] },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [] },
  ] } }));
  // The host reads the gateway's list: a new connection's first read fails, a saved one's lists two models.
  await page.route(`${settingsUrl}/connections/models`, async route => {
    const input = route.request().postDataJSON();
    probes++;
    if (input.apiKey) {
      expect(input).toEqual({ protocol: 'openai-completions', address: 'https://example.invalid/v1', apiKey: 'new-fixture-key' });
      return route.fulfill({ status: 502, json: { error: '网关没有模型列表接口（HTTP 404），请检查地址与协议。' } });
    }
    expect(input).toEqual({ id: 'custom', version: 'v1' });
    await route.fulfill({ json: { models: [model, second] } });
  });
  await page.route(`${settingsUrl}/connections`, async route => {
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON();
      writes.push(input);
      if (input.action === 'add') {
        expect(input).toEqual({ action: 'add', harness: 'pi', name: 'Pi 网关', protocol: 'openai-completions',
          address: 'https://example.invalid/v1', apiKey: 'new-fixture-key', models: [{ id: model.id }] });
        if (rejectSave) return route.fulfill({ status: 403, json: { error: '当前主机拒绝写入。' } });
        saved = true;
        savedModels = [model];
      } else {
        expect(input).toEqual({ action: 'set-models', id: 'custom', version: 'v1', add: [{ id: second.id, contextTokens: 128000, imageInput: true }] });
        if (rejectModel) return route.fulfill({ status: 409, json: { error: '当前主机拒绝添加模型。' } });
        savedModels = [model, second];
      }
    }
    await route.fulfill({ json: { connections: saved ? [{ ...connection, version: savedModels.length > 1 ? 'v2' : 'v1',
      models: savedModels.map(row => ({ ...row, enabled: true })) }] : [] } });
  });
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, 'Harness');
  const auth = harnessSection(page, '授权状态（登录）');
  const models = harnessSection(page, '模型列表管理');
  const authorization = (provider: string) => auth.locator(`.pf-settings-pi-authorization[data-provider="${provider}"]`);
  await expect(authorization('native-oauth')).toContainText('OAuth 登录');
  await expect(authorization('native-key')).toContainText('API Key');
  // A stored key is replaced in place: 「已配置」, never the key.
  await expect(auth.getByLabel('native-key API Key', { exact: true })).toHaveAttribute('placeholder', '已配置');
  await expect(auth.getByLabel('native-oauth API Key', { exact: true })).toHaveCount(0);
  await expect(auth.getByText(marker)).toHaveCount(0);
  await harnessTab(page, '模型').click();
  await expect(models.getByText('暂无 Pi 原生模型')).toBeVisible();
  await expect(models.getByText('Fast Model', { exact: false })).toHaveCount(0);
  await harnessTab(page, '安装与登录').click();
  const readsBeforeSave = reads;
  // App passes both writers: 「＋ 添加 API Key」 ends the authorizations, 「＋ 添加连接」 the connections (S9).
  await expect(auth.getByRole('button', { name: '添加 API Key' })).toBeEnabled();
  await auth.getByRole('button', { name: '添加连接' }).click();
  const form = auth.getByRole('group', { name: '添加连接' });
  await expect(form.getByRole('tab')).toHaveCount(0);
  await expect(form.getByLabel('显示名称')).toBeFocused();
  await form.getByLabel('显示名称').fill('Pi 网关');
  await form.getByLabel('接口地址').fill('https://example.invalid/v1');
  await form.getByLabel('API Key', { exact: true }).fill('new-fixture-key');
  // The gateway has no list: the host's reason, and the model ID typed by hand.
  await form.getByRole('button', { name: '读取模型列表' }).click();
  await expect(form.getByRole('alert')).toContainText('网关没有模型列表接口（HTTP 404）');
  const manual = form.getByLabel('手动输入模型 ID');
  await manual.fill('invalid id');
  await manual.press('Enter');
  await expect(form.getByText('请输入有效的模型 ID（最多 160 个字符）。')).toBeVisible();
  await manual.fill(` ${model.id} `);
  await manual.press('Enter');
  await expect(form.getByRole('checkbox', { name: model.id })).toBeChecked();
  expect(writes).toEqual([]);
  await form.getByLabel('显示名称').press('Enter');
  await expect(form.getByRole('alert').last()).toHaveText('当前主机拒绝写入。');
  expect(reads).toBe(readsBeforeSave);
  rejectSave = false;
  await form.getByLabel('显示名称').press('Enter');
  await expect(form).toHaveCount(0);
  await harnessTab(page, '模型').click();
  await openNativeCatalog(page);
  await expect(models.getByText('Reported Model', { exact: false })).toBeVisible();
  const group = models.getByRole('region', { name: '已配置连接 · Pi 网关' });
  await expect(group.locator('.pf-settings-model-row').filter({ hasText: model.name })).toHaveCount(1);
  expect(reads).toBe(readsBeforeSave + 1);

  // A saved connection's 「选择模型」: the gateway's list, the saved model checked; a check adds at once.
  await group.getByRole('button', { name: '选择模型' }).click();
  const picker = group.getByRole('group', { name: 'Pi 网关 · 选择模型' });
  await expect(picker.getByRole('checkbox', { name: model.id })).toBeChecked();
  await expect(picker.getByRole('listitem').filter({ hasText: second.id })).toContainText('上下文 128K');
  await picker.getByLabel('搜索模型').fill('second');
  await expect(picker.getByRole('checkbox')).toHaveCount(1);
  await picker.getByRole('checkbox', { name: second.id }).click();
  await expect(picker.getByRole('alert')).toHaveText('当前主机拒绝添加模型。');
  await expect(picker.getByRole('checkbox', { name: second.id })).not.toBeChecked();
  rejectModel = false;
  await picker.getByRole('checkbox', { name: second.id }).check();
  await expect(group.locator('.pf-settings-model-row').filter({ hasText: second.name })).toHaveCount(1);
  await harnessTab(page, '默认值').click();
  await expect(harnessSection(page, '默认值').getByRole('option', { name: second.name, exact: true })).toHaveCount(1);
  expect(probes).toBe(2);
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
    // The host names a managed connection's model by the connection (session-defaults.ts), never by its provider key.
    { harness: 'pi', model, modelOptions: [native, { value: nativeValue, label: '服务端原生模型标签' },
      { value: managedValue, label: '网关模型 · 团队网关' }], effort,
    effortOptions: model === managedValue && reasoning ? [native, { value: 'xhigh', label: '服务端极高档' }] : [],
    effortDescription: model === managedValue && reasoning ? '保存后应用于新会话。' : '目录未报告当前模型的可用 Effort。' },
    { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [] },
  ] });
  await page.route(settingsUrl, route => {
    catalogReads++;
    return route.fulfill({ json: { harnessCatalogs: { pi: [
      { provider, id, name: '网关模型', reasoning, efforts: reasoning ? ['off', 'xhigh'] : ['off'], contextTokens: 64000, imageInput: false },
      { provider: 'native-provider', id, name: id, reasoning: true, efforts: ['low'], contextTokens: 32000, imageInput: true },
      // Pi still lists a connection whose entry in 设置 is gone; the host names its key (settings-service.ts).
      { provider: 'polyforge-87654321-4321-4321-8321-cba987654321', providerName: '第三方网关', id: 'old', name: 'Old Model' },
    ] } } });
  });
  // App passes the model writers; model-connections.spec.ts covers saving parameters and toggling models end to end.
  const toggles: unknown[] = [];
  await page.route(`${settingsUrl}/connections`, async route => {
    if (route.request().method() === 'POST') {
      toggles.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: '此模型是新会话默认值，请先在「默认值」中改用其他模型。' } });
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
  await goToSettings(page, 'Harness');
  await harnessTab(page, '模型').click();
  const models = harnessSection(page, '模型列表管理');
  const managed = models.getByRole('region', { name: '已配置连接 · 团队网关', exact: true });
  const builtin = models.getByRole('region', { name: 'Pi 原生目录 · native-provider', exact: true });
  await expect(models.getByText('4 个模型 · 1 个已配置连接')).toBeVisible();
  // The configured connection is one card, open; the native catalog folds with its count, its providers inside.
  await expect(managed).toHaveClass(/pf-settings-card/);
  await expect(builtin).toBeHidden();
  await expect(models.locator('.pf-settings-native-catalog > summary')).toHaveText('Pi 原生目录 · 2 个模型');
  await openNativeCatalog(page);
  await expect(models.getByRole('region', { name: 'Pi 原生目录 · 第三方网关', exact: true })).toContainText('Old Model');
  await expect(models).not.toContainText('polyforge-');
  await expect(managed.getByText('2 个模型', { exact: true })).toBeVisible();
  await expect(builtin.getByText('1 个模型', { exact: true })).toBeVisible();
  await expect(builtin.getByRole('button', { name: '选择模型' })).toHaveCount(0);
  await expect(managed.getByRole('button', { name: '选择模型' })).toBeEnabled();
  // No box inside the card: an open model's parameters sit in it unframed (Q8).
  const managedRow = managed.locator('details').filter({ hasText: '网关模型' });
  const managedSummary = managedRow.locator('summary');
  await expect(managedSummary).toContainText('未开启思考');
  await expect(managedSummary.locator('code')).toHaveText(id);
  await expect(builtin.locator('summary')).toContainText('思考 低');
  await expect(builtin.locator('summary code')).toHaveCount(0);
  const unknown = managed.locator('details').filter({ hasText: unknownId });
  await unknown.locator('summary').click();
  await expect(unknown.locator('summary')).toContainText('思考：Pi 默认');
  // A managed Pi model opens its editable parameters; nothing is configured for this one.
  const unknownForm = unknown.getByRole('group', { name: `${unknownId} · 模型参数` });
  await expect(unknownForm.getByRole('combobox', { name: '图片输入' })).toHaveValue('');
  await expect(unknownForm.getByRole('checkbox', { checked: true })).toHaveAccessibleName('沿用 Pi 默认');
  await expect(unknown.locator('summary code')).toHaveCount(0);
  await unknown.locator('summary').click();
  await managedSummary.click();
  const parameters = managedRow.getByRole('group', { name: '网关模型 · 模型参数' });
  await expect(parameters.getByRole('textbox', { name: '上下文长度（tokens）' })).toHaveAttribute('placeholder', 'Pi 当前 64,000');
  await expect(parameters.getByRole('textbox', { name: '输入价格（USD／百万 tokens）' })).toHaveValue('0');
  await expect(parameters.getByRole('checkbox', { checked: true })).toHaveCount(0);
  // Edited in place: nothing to revert until a value changes.
  await expect(parameters.getByRole('button', { name: '撤销修改' })).toHaveCount(0);
  await expect(managedRow.locator('.pf-settings-model-metadata')).toHaveCSS('border-top-width', '0px');
  await expect(parameters.locator('.pf-settings-effort-options')).toHaveCSS('border-top-width', '0px');

  await harnessTab(page, '默认值').click();
  const defaults = harnessSection(page, '默认值');
  const modelSelect = defaults.getByRole('combobox', { name: '新会话默认模型' });
  const effortSelect = defaults.getByRole('combobox', { name: '新会话默认思考档位' });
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

  // The workstation refuses to disable the new-session default; the switch goes back and the refusal stays on the model row.
  await harnessTab(page, '模型').click();
  const enabled = managed.getByRole('switch', { name: '启用 网关模型' });
  await enabled.click();
  await expect(managed.locator('.pf-settings-model-row').filter({ hasText: '网关模型' }).getByRole('alert'))
    .toHaveText('此模型是新会话默认值，请先在「默认值」中改用其他模型。');
  await expect(enabled).toBeChecked();
  await expect(managed.getByRole('button', { name: '去默认值 ›', exact: true })).toBeVisible();
  expect(toggles).toEqual([{ action: 'set-model-enabled', id: provider, version: `v${version}`, modelId: id, enabled: false }]);
  await managedSummary.scrollIntoViewIfNeeded();
  expect(await harnessPanel(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await page.screenshot({ path: info.outputPath('client-managed-models-mobile.png') });
});

test('edits Cell settings in place; the Workflow tab is gone (工作流 is its own page)', async ({ page }, info) => {
  const writes: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === `${origin}/api/settings/config`) writes.push(request.postDataJSON());
  });
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  // The workflows moved to the rail's 「工作流」 page (dev.28 WF design §8): 设置 has no Workflow page.
  await expect(settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: /Workflow|工作流/ })).toHaveCount(0);
  const cellDetail = settings(page).getByRole('region', { name: 'AIHub 详情' });
  await expect(cellDetail.getByText('https://hub.example.test/')).toBeVisible();
  // A Cell row reads its AIHub and project count; the state is the pill on its details.
  const cellRows = aihubRows(page);
  await expect(cellRows).toHaveText(['defaulthttps://hub.example.test/ · 0 个项目']);
  await expect(cellProfile(page)).toHaveText('AIHub default运行中');
  await cellRows.first().hover();
  await expect(cellRows.first()).toHaveCSS('background-color', blueBg);
  // The Cell's settings are edited where they show: no edit button and no dialog.
  const cellConfig = cellDetail.getByRole('region', { name: '运行参数' });
  const limit = cellConfig.getByRole('textbox', { name: '并发上限', exact: true });
  const stepTimeout = cellConfig.getByRole('textbox', { name: '单步超时', exact: true });
  const stall = cellConfig.getByRole('textbox', { name: '停滞／空闲超时', exact: true });
  await expect(limit).toHaveValue('2');
  await expect(cellConfig.getByText('0 表示沿用主机上限。')).toBeVisible();
  for (const field of [stepTimeout, stall]) {
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('placeholder', '沿用默认值');
  }
  await expect(cellConfig.getByRole('button', { name: '编辑 AIHub' })).toHaveCount(0);
  // A change shows ×; Esc reverts only the field, not Settings, and focus leaving drops the draft.
  await limit.click();
  await limit.fill('3');
  await expect(cellConfig.getByRole('button', { name: '撤销「并发上限」的修改' })).toBeVisible();
  await limit.press('Escape');
  await expect(limit).toHaveValue('2');
  await expect(settings(page)).toBeVisible();
  await limit.fill('3');
  await stepTimeout.click();
  await expect(limit).toHaveValue('2');
  expect(writes).toEqual([]);
  // Enter saves: a spinner, then a check (no footer line, owner Q10).
  await limit.fill('3');
  await limit.press('Enter');
  await expect(savedAt(limit)).toBeVisible();
  await expect(limit).toHaveValue('3');
  // An invalid value is not written: its reason shows in red under it, and × reverts it.
  await stepTimeout.fill('-5m');
  await stepTimeout.press('Enter');
  await expect(cellConfig.getByRole('alert')).toHaveText('单步超时须为正时长，例如 45m。');
  await expect(stepTimeout).toHaveAttribute('aria-invalid', 'true');
  await expectFits(page, '运行参数 with a refused value');
  await page.screenshot({ path: info.outputPath('client-settings-cells.png') });
  await cellConfig.getByRole('button', { name: '撤销「单步超时」的修改' }).click();
  await expect(stepTimeout).toHaveValue('');
  await expect(cellConfig.getByRole('alert')).toHaveCount(0);
  await stepTimeout.fill('45m');
  await stepTimeout.press('Enter');
  await expect(savedAt(stepTimeout)).toBeVisible();
  await expect(stepTimeout).toHaveValue('45m');
  // The same length in another spelling is no change: 2700s equals pf's 45m0s, and Enter writes nothing.
  await expect.poll(() => writes.length).toBe(2);
  await stepTimeout.fill('2700s');
  await stepTimeout.press('Enter');
  await expect(cellConfig.getByRole('button', { name: '撤销「单步超时」的修改' })).toHaveCount(0);
  await stall.fill('-1m');
  await stall.press('Enter');
  await expect(savedAt(stall)).toBeVisible();
  await expect(stall).toHaveValue('-1m');
  // An emptied field restores pf's default.
  await stall.fill('');
  await stall.press('Enter');
  await expect.poll(() => writes.length).toBe(4);
  await expect(stall).toHaveValue('');
  expect(writes).toMatchObject([
    { kind: 'cell-limit', id: 'default', limit: 3, expected: 2 },
    { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m', expected: null },
    { kind: 'cell-timeout', id: 'default', key: 'stall_window', value: '-1m', expected: null },
    { kind: 'cell-timeout', id: 'default', key: 'stall_window', value: null },
  ]);
  // The last write (the emptied field) may still be on its way to the host: read the disk until it lands.
  await expect.poll(stored).toEqual({ limit: 3, stepTimeout: 45, stallWindow: 0, tiers: { default: ['pi:fixture/swift:high'] } });
});

test('recovers from a read failure and does not claim a conflicting write saved', async ({ page }, info) => {
  // The settings are read once, on connecting (the brand and the dialog share that snapshot): that read fails here.
  rejectReads = true;
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  // One alert says it, not an alert inside an alert (PageNotices around ReadState).
  await expect(settings(page).getByRole('alert').filter({ hasText: '设置读取暂不可用' })).toHaveCount(1);
  rejectReads = false;
  await settings(page).getByRole('button', { name: '重试' }).click();
  const cellConfig = settings(page).getByRole('region', { name: '运行参数' });
  const limit = cellConfig.getByRole('textbox', { name: '并发上限', exact: true });
  await expect(limit).toHaveValue('2');
  station.state({ limit: 5, tiers: {} });
  await limit.fill('4');
  await limit.press('Enter');
  // The refusal stays in red on its field with the draft, and nothing claims a save; Esc goes back to the value read.
  await expect(cellConfig.getByRole('alert')).toContainText('AIHub 并发上限已变化');
  await expect(limit).toHaveAttribute('aria-invalid', 'true');
  await expect(limit).toHaveValue('4');
  await expect(settings(page).getByText('并发上限已保存')).toHaveCount(0);
  await limit.press('Escape');
  await expect(limit).toHaveValue('2');
  await expect(cellConfig.getByRole('alert')).toHaveCount(0);
  expect(stored().limit).toBe(5);
  // Removing a candidate applies once confirmed; refused (the host's chain changed since it was read), the list stays as it
  // was and the confirmation says why.
  const chain = await openChain(page);
  await chain.getByRole('button', { name: '删除 Fast Model · fixture · 思考 高' }).click();
  const confirm = page.getByRole('dialog', { name: '从主机默认回退链删除模型？' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('主机默认回退链已变化，请刷新后重试。');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(chain.getByRole('listitem')).toHaveText([/^Fast Model\s*fixture · 思考 高\s*首选/]);
  await expect(settings(page).getByText('已删除 Fast Model · fixture · 思考 高')).toHaveCount(0);
});

// 主机默认回退链 (polyforge#316: where 能力档 was), Harness › 默认值: the host's [step_tiers] default row — 未配置 until models
// are picked from the host's model connections; pf stores no empty row, so the last model's removal unsets it.
const storedTiers = (_info: TestInfo) => stored().tiers;
const tierWrites = (writes: Record<string, unknown>[]) => writes.filter(write => write.kind === 'tier');

function recordWrites(page: Page) {
  const writes: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === `${origin}/api/settings/config`) writes.push(request.postDataJSON());
  });
  return writes;
}

/** Harness › 默认值 › 主机默认回退链. */
async function openChain(page: Page) {
  await goToSettings(page, 'Harness');
  await harnessTab(page, '默认值').click();
  return harnessSection(page, '主机默认回退链');
}

test('主机默认回退链 reads 未配置, adds models in the order checked, and reorders them', async ({ page }, info) => {
  station.state({ limit: 2, tiers: {} });
  const writes = recordWrites(page);
  await signIn(page);
  await openSettings(page);
  const chain = await openChain(page);
  // The Harness page says once, beside its title, that it is this host's (UI-COPY A22); the section does not say it again.
  await expect(settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-page-scope')).toHaveText('此主机');
  await expect(chain.locator('.pf-settings-scope-tag')).toHaveCount(0);
  await expect(chain.getByText('未配置：选择模型后，没有自己模型的步骤按顺序使用它们。')).toBeVisible();
  // 添加模型 picks from the host's configured models (no ID typed by hand); they join in the order checked.
  await chain.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = chain.getByRole('group', { name: '添加模型', exact: true });
  const picker = add.getByRole('group', { name: '选择模型', exact: true });
  await expect(picker.getByRole('checkbox')).toHaveCount(3);
  await expect(picker.getByRole('textbox', { name: '手动输入模型 ID' })).toHaveCount(0);
  // Edited in place (owner 2026-12-01): no save button, Enter adds.
  await expect(add.getByRole('button', { name: '添加', exact: true })).toHaveCount(0);
  await picker.getByRole('checkbox').first().press('Enter');
  await expect(add.getByRole('alert')).toHaveText('请至少选择一个模型。');
  await picker.getByRole('searchbox', { name: '搜索模型' }).fill('swift');
  await expect(picker.getByRole('checkbox')).toHaveCount(2);
  await picker.getByRole('checkbox', { name: /^Gateway Model/ }).check();
  await picker.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await expect(add.getByText('按勾选顺序加入：Gateway Model · gateway-fixture → Fast Model · fixture')).toBeVisible();
  await expectFits(page, '主机默认回退链 adding models');
  await page.screenshot({ path: info.outputPath('client-settings-default-chain-picker.png') });
  await picker.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect(add).toHaveCount(0);
  const feedback = chain.locator('.pf-settings-sr[role="status"]');
  await expect(feedback).toHaveText('已添加 2 个模型');
  await expect(chain.getByRole('listitem')).toHaveText([/^Gateway Model\s*gateway-fixture.*首选/, /^Fast Model\s*fixture/]);
  expect(storedTiers(info)).toEqual({ default: ['pi:gateway-fixture/swift', 'pi:fixture/swift'] });
  // The order stays editable: Home moves a model first and saves at once.
  await chain.getByRole('button', { name: '调整候选顺序：Fast Model · fixture' }).press('Home');
  // Saved, the moved model's new place is announced (no footer line, owner Q10).
  await expect(feedback).toHaveText('Fast Model · fixture：第 1 项，共 2 项。');
  expect(storedTiers(info)).toEqual({ default: ['pi:fixture/swift', 'pi:gateway-fixture/swift'] });
  // A model already in the chain is not offered again.
  await chain.getByRole('button', { name: '添加模型', exact: true }).click();
  await expect(add.getByRole('group', { name: '选择模型', exact: true }).getByRole('checkbox')).toHaveCount(1);
  await add.getByRole('button', { name: '撤销修改' }).click();
  await page.screenshot({ path: info.outputPath('client-settings-default-chain.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(settings(page)).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: info.outputPath('client-settings-default-chain-dark.png'), animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  expect(tierWrites(writes)).toEqual([
    { kind: 'tier', id: 'default', candidates: ['pi:gateway-fixture/swift', 'pi:fixture/swift'], expected: null },
    { kind: 'tier', id: 'default', candidates: ['pi:fixture/swift', 'pi:gateway-fixture/swift'], expected: ['pi:gateway-fixture/swift', 'pi:fixture/swift'] },
  ]);
  // There is no 能力档 page any more (polyforge#316).
  await expect(settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '能力档' })).toHaveCount(0);
});

// pf reads a candidate as <harness>:<model>[:<effort>] and takes the last `:` segment as the effort only when it is an effort word
// (internal/common/harness ParseCandidate; Q8 #8): `qwen3:32b` is offered and saved whole, a model whose ID itself ends in an
// effort word is not, and the picker says why.
test('主机默认回退链 offers a model whose ID has a colon, not one whose ID ends in an effort word, and says why under the picker', async ({ page }, info) => {
  station.state({ limit: 2, tiers: {} });
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const pi = [...snapshot.harnessCatalogs?.pi ?? [], { id: 'qwen3:32b', name: 'Qwen3 32B', provider: 'fixture', providerName: 'fixture' },
      { id: 'deep:high', name: 'Deep', provider: 'fixture', providerName: 'fixture' }];
    await route.fulfill({ response, json: { ...snapshot, harnessCatalogs: { ...snapshot.harnessCatalogs, pi } } });
  });
  await signIn(page);
  await openSettings(page);
  const chain = await openChain(page);
  await chain.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = chain.getByRole('group', { name: '添加模型', exact: true });
  await expect(add.getByRole('checkbox', { name: /^Fast Model/ })).toHaveCount(1);
  await expect(add.getByRole('checkbox', { name: /^Deep/ })).toHaveCount(0);
  await expect(add.getByText('ID 以 :high 等思考档位名结尾的模型不能加入：deep:high', { exact: true })).toBeVisible();
  const qwen = add.getByRole('checkbox', { name: /^Qwen3 32B/ });
  await qwen.check();
  await qwen.press('Enter');
  await expect(add).toHaveCount(0);
  expect(storedTiers(info)).toEqual({ default: ['pi:fixture/qwen3:32b'] });
  await expect(chain.getByRole('listitem')).toHaveText([/^Qwen3 32B\s*fixture.*首选/]);
});

// A model added in 设置 → Harness is listed by Pi under its connection's internal key (`polyforge-<uuid>`), so its chain candidate
// reads `pi:polyforge-<uuid>/<model>`. The page names it by the model's name and the connection's (P, dev.19), never by that ID:
// not in the picker, the chain's list, the order and delete buttons, nor the messages (owner 2026-12-02: it had come back).
test('主机默认回退链 names a connection\'s model by its name and the connection, never by its pi:polyforge-<uuid>/… ID', async ({ page }, info) => {
  const key = 'polyforge-b6857920-0589-438d-bb45-f097e4bd6513';
  const gone = 'polyforge-0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f';
  const internal = /polyforge-[0-9a-f]{8}-[0-9a-f]{4}-/;
  station.state({ limit: 2, tiers: { default: [`pi:${key}/gpt-6.2-sol:high`, `pi:${gone}/old-model`] } });
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const pi = [...snapshot.harnessCatalogs?.pi ?? [],
      { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', provider: key, providerName: 'gmi-sub2' },
      { id: 'qwen-max-0901', name: 'Qwen Max', provider: key, providerName: 'gmi-sub2' }];
    await route.fulfill({ response, json: { ...snapshot, harnessCatalogs: { ...snapshot.harnessCatalogs, pi } } });
  });
  /** Every name a person can see or hear on the open page: its text, labels and tooltips. */
  const shown = () => settings(page).evaluate(dialog => [dialog.textContent ?? '',
    ...[...dialog.querySelectorAll('[aria-label], [title], [placeholder]')].flatMap(element =>
      ['aria-label', 'title', 'placeholder'].map(name => element.getAttribute(name) ?? ''))].join('\n'));
  await signIn(page);
  await openSettings(page);
  const chain = await openChain(page);
  // The chain's list: the model's name first, the connection after it; a model no connection lists any more keeps its own ID.
  const rows = chain.locator('.pf-settings-candidates').getByRole('listitem'); // the chain's own rows, not its confirmation's points
  await expect(rows).toHaveText([/^gpt-6\.2-sol\s*gmi-sub2 · 思考 高\s*首选/, /^old-model\s*未在已配置的模型中/]);
  await expect(chain.getByRole('button', { name: '调整候选顺序：gpt-6.2-sol · gmi-sub2' })).toBeVisible();
  await expect(chain.getByRole('button', { name: '删除 old-model' })).toBeVisible();
  expect(await shown()).not.toMatch(internal);
  // The picker: name first, connection second; the search still finds a model by its ID or its name.
  await chain.getByRole('button', { name: '添加模型', exact: true }).click();
  const picker = chain.getByRole('group', { name: '添加模型', exact: true }).getByRole('group', { name: '选择模型', exact: true });
  const qwen = picker.locator('.pf-model-picker-row').filter({ hasText: 'Qwen Max' });
  await expect(qwen).toHaveText(/^Qwen Max\s*gmi-sub2$/);
  await expect(qwen.locator('code')).toHaveCount(0);
  expect(await shown()).not.toMatch(internal);
  const search = picker.getByRole('searchbox', { name: '搜索模型' });
  await search.fill('qwen-max-0901');
  await expect(picker.getByRole('checkbox')).toHaveCount(1);
  await search.fill(key.slice(0, 18));
  await expect(picker.getByRole('checkbox')).toHaveCount(2);
  await search.fill('gmi-sub2');
  await expect(picker.getByRole('checkbox')).toHaveCount(2);
  await search.fill('qwen max');
  await picker.getByRole('checkbox', { name: /^Qwen Max/ }).check();
  await expect(chain.getByText('按勾选顺序加入：Qwen Max · gmi-sub2')).toBeVisible();
  await expectFits(page, '主机默认回退链 a connection\'s models');
  await page.screenshot({ path: info.outputPath('client-settings-default-chain-names.png') });
  await picker.getByRole('checkbox', { name: /^Qwen Max/ }).press('Enter');
  const feedback = chain.locator('.pf-settings-sr[role="status"]');
  await expect(feedback).toHaveText('已添加 1 个模型');
  expect(storedTiers(info)).toEqual({ default: [`pi:${key}/gpt-6.2-sol:high`, `pi:${gone}/old-model`, `pi:${key}/qwen-max-0901`] });
  await expect(rows).toHaveText([/^gpt-6\.2-sol/, /^old-model/, /^Qwen Max\s*gmi-sub2/]);
  // Moving and deleting say what moved by its name.
  await chain.getByRole('button', { name: '调整候选顺序：Qwen Max · gmi-sub2' }).press('Home');
  await expect(feedback).toHaveText('Qwen Max · gmi-sub2：第 1 项，共 3 项。');
  await chain.getByRole('button', { name: '删除 old-model' }).click();
  await page.getByRole('dialog', { name: '从主机默认回退链删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(feedback).toHaveText('已删除 old-model');
  expect(storedTiers(info)).toEqual({ default: [`pi:${key}/qwen-max-0901`, `pi:${key}/gpt-6.2-sol:high`] });
  expect(await shown()).not.toMatch(internal);
});

test('主机默认回退链: the last model\'s removal returns it to 未配置 once confirmed; an older release\'s other rows stay unread', async ({ page }, info) => {
  station.state({ limit: 2, tiers: { default: ['pi:fixture/swift'], strong: ['pi:fixture/swift:high'] } });
  await signIn(page);
  await openSettings(page);
  const chain = await openChain(page);
  // Only the default row is listed: strong is an older release's capability tier, never read (polyforge#316).
  await expect(chain.getByRole('listitem')).toHaveText([/^Fast Model\s*fixture\s*首选/]);
  const feedback = chain.locator('.pf-settings-sr[role="status"]');
  const remove = chain.getByRole('button', { name: '删除 Fast Model · fixture', exact: true });
  // A small plain button: not louder than the model's name.
  await expect(remove).toHaveAttribute('data-kind', 'plain');
  await expect(remove).toHaveAttribute('data-size', 'small');
  await remove.click();
  const confirm = page.getByRole('dialog', { name: '从主机默认回退链删除模型？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['Fast Model', '最后一个模型，主机默认回退链恢复为未配置。']);
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await page.screenshot({ path: info.outputPath('client-settings-default-chain-delete.png') });
  // 取消 keeps it, 删除 removes the row (pf unsets it).
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  expect(storedTiers(info)).toEqual({ default: ['pi:fixture/swift'], strong: ['pi:fixture/swift:high'] });
  await remove.click();
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(feedback).toHaveText('主机默认回退链已恢复为未配置');
  await expect(chain.getByRole('listitem')).toHaveCount(0);
  await expect(chain.getByText('未配置：选择模型后，没有自己模型的步骤按顺序使用它们。')).toBeVisible();
  expect(storedTiers(info)).toEqual({ strong: ['pi:fixture/swift:high'] });
});

test('主机默认回退链: a refused reorder says why under the moved row, a refused removal in its confirmation', async ({ page }) => {
  station.state({ limit: 2, tiers: { default: ['pi:fixture/swift', 'pi:gateway-fixture/swift'] } });
  await signIn(page);
  await openSettings(page);
  const chain = await openChain(page);
  const rows = chain.locator('.pf-settings-candidates').getByRole('listitem'); // the chain's own rows, not its confirmation's points
  await expect(rows).toHaveCount(2);
  // The host's list changed since it was read: pf refuses the write.
  station.state({ limit: 2, tiers: { default: ['pi:gateway-fixture/swift'] } });
  await chain.getByRole('button', { name: '调整候选顺序：Gateway Model · gateway-fixture' }).press('Home');
  await expect(rows.nth(1).getByRole('alert')).toHaveText('主机默认回退链已变化，请刷新后重试。');
  await expect(rows.nth(0).getByRole('alert')).toHaveCount(0);
  await expect(rows).toHaveText([/^Fast Model/, /^Gateway Model.*主机默认回退链已变化/]);
  await chain.getByRole('button', { name: '删除 Fast Model · fixture', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '从主机默认回退链删除模型？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['Fast Model', '步骤不再尝试这个模型。']);
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('主机默认回退链已变化，请刷新后重试。');
  await expect(rows).toHaveCount(2);
  // Closed while a removal runs, its refusal comes as a toast.
  const held = Promise.withResolvers<void>();
  await page.route(`${origin}/api/settings/config`, async route => { await held.promise; await route.continue(); }, { times: 1 });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  held.resolve();
  await expect(page.getByRole('alert').filter({ hasText: '删除 Fast Model · fixture 出错' }))
    .toHaveText('删除 Fast Model · fixture 出错：主机默认回退链已变化，请刷新后重试。');
});

test('主机默认回退链 without a model connection points to 安装与登录 instead of a picker', async ({ page }, info) => {
  writeFileSync(info.outputPath('station', 'no-models'), '1');
  const before = hostFile();
  await signIn(page);
  await openSettings(page);
  const chain = await openChain(page);
  await expect(chain.getByText('请先在「安装与登录」里配置模型连接')).toBeVisible();
  await expect(chain.getByRole('button', { name: '添加模型' })).toHaveCount(0);
  await expectFits(page, '主机默认回退链 without connections');
  await page.screenshot({ path: info.outputPath('client-settings-default-chain-no-connections.png') });
  await chain.getByRole('button', { name: '去安装与登录 ›' }).click();
  // It lands on 授权状态（登录）, where a connection is added.
  await expect(harnessSection(page, '授权状态（登录）')).toBeInViewport();
  // Nothing was written: the default Cell's file is as it was, and pf asked no reload.
  expect(hostFile()).toBe(before);
  expect(station.seen.filter(line => line.includes('/config/reload'))).toEqual([]);
});

test('adds a Cell in place: each field is checked, a refusal keeps the draft beside a list refresh, and a retry adds it', async ({ page }, info) => {
  const key = 'fixture-add-key';
  const path = info.outputPath('station', 'write-failed');
  writeFileSync(path, '1');
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  const dialog = settings(page);
  // 「＋ 添加 AIHub」 under the list opens a blank row in place, not a dialog.
  const add = dialog.getByRole('button', { name: '添加 AIHub', exact: true });
  const form = dialog.getByRole('group', { name: '添加 AIHub', exact: true });
  const id = form.getByRole('textbox', { name: 'AIHub ID', exact: true });
  const server = form.getByRole('textbox', { name: 'AIHub 地址', exact: true });
  const secret = form.getByLabel('AIHub 密钥', { exact: true });
  await add.click();
  await expect(id).toBeFocused();
  await expect(secret).toHaveAttribute('type', 'password');
  await expect(page.getByRole('dialog')).toHaveCount(1);
  // Focus leaving the row drops it.
  await id.fill('team-dev');
  await dialog.getByRole('navigation', { name: 'AIHub 列表' }).getByRole('button').first().click();
  await expect(form).toHaveCount(0);
  await add.click();
  await expect(id).toHaveValue('');
  // Each field's reason shows under it and the caret goes to the first; nothing is sent.
  await id.fill('default');
  await server.fill('http://other-hub.example.test/v1');
  await expect(form.getByText('HTTP 连接不加密。')).toBeVisible();
  await secret.fill(key);
  await secret.press('Enter');
  await expect(form.getByRole('alert')).toHaveText([/不能用 default/, /HTTP\(S\) 根地址/]);
  await expect(id).toBeFocused();
  await expectFits(page, 'AIHub adding a Cell');
  await page.screenshot({ path: info.outputPath('client-settings-cell-add.png') });
  await id.fill('team-dev');
  await server.fill('https://other-hub.example.test/');
  const configUrl = `${origin}/api/settings/config`;
  await page.route(configUrl, async route => {
    const response = await route.fetch();
    // Simulate a faulty proxy's error body and verify it never reaches the settings UI.
    await route.fulfill({ response, json: { error: `upstream diagnostic: ${key}` } });
  });
  const rejected = page.waitForResponse(response => response.url() === configUrl);
  await secret.press('Enter');
  expect((await rejected).status()).toBe(409);
  await expect(form.getByRole('alert')).toContainText('请刷新列表核对');
  expect(await dialog.innerText()).not.toContain(key);
  await page.unroute(configUrl);
  await expect(dialog.getByRole('button', { name: /team-dev/ })).toHaveCount(0);
  await expect(dialog.getByText(/^已添加 AIHub/)).toHaveCount(0);
  // 刷新并核对 rereads the list to check what landed; the row and its draft stay.
  const reread = page.waitForResponse(response => response.url() === `${origin}/api/settings`);
  await form.getByRole('button', { name: '刷新并核对' }).click();
  await reread;
  await expect(dialog.getByText('正在读取 AIHub…')).toHaveCount(0);
  await expect(id).toHaveValue('team-dev');
  await expect(server).toHaveValue('https://other-hub.example.test/');
  rmSync(path);
  const result = page.waitForResponse(response => response.url() === configUrl);
  await secret.press('Enter');
  const receipt = await result;
  expect(receipt.status()).toBe(200);
  expect(receipt.request().postDataJSON()).toEqual({ kind: 'cell-add', id: 'team-dev', server: 'https://other-hub.example.test/', apiKey: key });
  expect(await receipt.text()).not.toContain(key);
  await expect(form).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(dialog.getByText('已添加 AIHub team-dev。')).toBeVisible();
  await expect(dialog.getByRole('navigation', { name: 'AIHub 列表' }).getByRole('button', { name: /^team-dev/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(cellProfile(page)).toContainText('AIHub team-dev');
  await expect(dialog.getByRole('region', { name: 'AIHub 详情' })).toContainText('https://other-hub.example.test/');
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(key);
  expect(await dialog.innerText()).not.toContain(key);
  await add.click();
  await expect(secret).toHaveValue('');
});

test('shows disconnected, denied and unavailable settings with a usable read retry', async ({ page }, info) => {
  await page.goto(origin);
  await openSettings(page);
  await goToSettings(page, '连接');
  const dialog = settings(page);
  const add = dialog.getByRole('button', { name: '添加 AIHub', exact: true });
  await expect(add).toBeDisabled();
  await expect(dialog.getByText('未连接主机', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Workflow', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '关闭设置', exact: true }).click();

  // The settings are read once, on connecting, and the dialog shows that read: it is still pending, then refused.
  let finishRead!: () => void;
  const readPending = new Promise<void>(resolve => { finishRead = resolve; });
  await page.route(`${origin}/api/settings`, async route => {
    await readPending;
    await route.fulfill({ status: 403, json: { error: 'Forbidden.' } });
  });
  await signIn(page);
  try {
    await openSettings(page);
    await goToSettings(page, '连接');
    await expect(add).toBeDisabled();
  } finally { finishRead(); }
  await expect(dialog.getByRole('alert').first()).toContainText('当前账号无权读取或添加 AIHub');

  await page.unroute(`${origin}/api/settings`);
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    await route.fulfill({ response, json: { ...snapshot, issues: {
      ...snapshot.issues,
      skill: '~/.claude/skills/polyforge 已存在且不是主机建立的链接，主机未替换。',
    } } });
  });
  writeFileSync(info.outputPath('station', 'no-daemon'), '1');
  await dialog.getByRole('button', { name: '重试' }).click();
  await expect(dialog.getByText('尚未接入。', { exact: true })).toHaveCount(0);
  await expect(add).toBeDisabled();
  await expect(dialog.getByText(/无法连接 Polyforge 服务/)).toBeVisible();
  // The station did not replace the operator's own skill entry: a link for Harness sessions, so Harness says so, not 连接
  // (inventory b10).
  await expect(dialog.getByRole('button', { name: /^另有/ })).toHaveCount(0);
  await expect(dialog.getByRole('note').filter({ hasText: 'skills' })).toHaveCount(0);
  await goToSettings(page, 'Harness');
  await expect(dialog.getByRole('note').filter({ hasText: 'skills' })).toHaveText('~/.claude/skills/polyforge 已存在且不是主机建立的链接，主机未替换。');
  await goToSettings(page, '连接');
  rmSync(info.outputPath('station', 'no-daemon'));
  await page.unroute(`${origin}/api/settings`);
  await dialog.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(add).toBeEnabled();
});

// A settings read pf did not answer (owner 2026-12-02, Q8 #14): the page's sentence, then pf's cause with 「复制详情」, as the
// work items page shows a list it could not read.
test('a settings area pf could not read names pf\'s cause and copies the details', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  writeFileSync(info.outputPath('station', 'no-daemon'), '1');
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  const dialog = settings(page);
  await expect(dialog.getByText('无法读取 AIHub 列表。', { exact: true })).toBeVisible();
  const failure = dialog.locator('.read-failure');
  await expect(failure.locator('.read-failure-reason')).toContainText('fixture-daemon-diagnostic');
  await failure.getByRole('button', { name: '复制详情', exact: true }).click();
  await expect(failure.getByText('已复制', { exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  // D12: the details name the in-process call, not a pf command line.
  expect(copied).toContain('调用：进程内调用 cell list');
  expect(copied.split('\n')[0]).toBe(await failure.locator('.read-failure-reason').textContent());
});

test('binds workspace projects per Cell in place, from candidates or by hand, marks failed checks, and reports a changed Cell file', async ({ page }) => {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    unregistered: [{ path: '/fixture/legacy', profile: 'default', projects: ['docs'] },
      { path: '/fixture/team/deep', profile: 'manual', projects: ['docs'] }],
    directories: ['/fixture/legacy', '/fixture/team/deep'],
    hostRoot: '/srv/polyforge/workspace',
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'manual', state: 'degraded', configHash: 'sha-2' },
      { profile: 'broken', state: 'invalid', configHash: null }, { profile: 'locked', state: 'serving', configHash: null, unreadable: true }],
    candidates: { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }], manual: { reason: 'unavailable' } },
  } } })).ok()).toBe(true);
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  await goToSettings(page, '工作空间');
  const list = settings(page).getByRole('navigation', { name: '工作空间列表' });
  // Each workspace reads as where it lives on the host.
  await expect(list.getByRole('button')).toHaveText([/^work\/srv\/polyforge\/workspace\/work.*1 个 AIHub$/, '添加工作空间', /^未登记的映射2$/]);
  // The 工作空间 tab opens on the first workspace.
  await expect(list.getByRole('button', { name: /^work/ })).toHaveAttribute('aria-pressed', 'true');
  await list.getByRole('button', { name: /^work/ }).click();
  const detail = settings(page).getByRole('region', { name: '工作空间详情' });
  await expect(detail.getByRole('heading', { name: 'work', exact: true })).toBeVisible();
  await expect(detail.locator('.pf-settings-page-head p')).toHaveText('主机位置：/srv/polyforge/workspace/work');
  // Finder is the Mac app's own workstation's only.
  await expect(detail.getByRole('button', { name: '在访达中显示' })).toHaveCount(0);
  // The bindings are the workspace's 项目绑定 tab (dev.31 SETLAYOUT).
  await detail.getByRole('tab', { name: '项目绑定', exact: true }).click();
  await expect(detail.getByRole('region', { name: 'AIHub default' })).toBeVisible();
  await expect(detail.getByRole('region', { name: 'AIHub broken' })).toHaveCount(0);
  // A Cell whose pf config the workstation cannot read says so and cannot be saved.
  const locked = detail.getByRole('region', { name: 'AIHub locked' });
  await expect(locked.getByRole('note')).toHaveText('无法读取此 AIHub 的配置，暂不能保存项目。');
  await expect(locked.getByRole('textbox', { name: '项目名（逗号或空格分隔）' })).toHaveAttribute('readonly', '');

  // Each Cell's projects are ticked in place: a tick saves with the Cell's hash, the next with the hash it left.
  const listed = detail.getByRole('region', { name: 'AIHub default' });
  await expect(listed.getByRole('checkbox', { name: /^polyforge/ })).toBeChecked();
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/binding');
  await listed.getByRole('checkbox', { name: /^sandbox/ }).check();
  expect((await saved).postDataJSON()).toEqual({ path: '/fixture/work', profile: 'default', projects: ['polyforge', 'sandbox'], expectHash: 'sha-1' });
  await expect(listed.getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(listed.getByRole('checkbox', { name: /^sandbox/ })).toBeChecked();
  await expect(list.getByRole('button', { name: /^work/ })).toContainText('1 个 AIHub');
  const next = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/binding');
  await listed.getByRole('checkbox', { name: /^sandbox/ }).uncheck();
  expect((await next).postDataJSON()).toEqual({ path: '/fixture/work', profile: 'default', projects: ['polyforge'], expectHash: 'sha-1+' });
  await expect(listed.getByRole('checkbox', { name: /^sandbox/ })).not.toBeChecked();

  // An AIHub whose project list cannot be read: names are typed and Enter saves; each is checked before anything is written.
  const typed = detail.getByRole('region', { name: 'AIHub manual' });
  await expect(typed).toContainText('无法读取项目列表，请手动填写。');
  const names = typed.getByRole('textbox', { name: '项目名（逗号或空格分隔）' });
  await names.fill('docs bad/name');
  await names.press('Enter');
  await expect(typed.getByRole('alert')).toHaveText('项目名格式无效：bad/name');
  await names.fill('sandbox, nope');
  await names.press('Enter');
  await expect(typed.getByRole('alert')).toHaveText('以下项目无法通过该 AIHub 读取，未做更改：nope');
  const binding = `${origin}/api/workspaces/binding`;
  // The workstation's own refusal reads as its text; a changed Cell file asks for a refresh.
  await page.route(binding, route => route.fulfill({ status: 409, json: { error: '另一个工作空间操作正在进行，请稍后重试。' } }));
  await names.fill('sandbox');
  await names.press('Enter');
  await expect(typed.getByRole('alert')).toHaveText('另一个工作空间操作正在进行，请稍后重试。');
  await page.unroute(binding);
  await page.route(binding, route => route.fulfill({ status: 409,
    json: { error: 'config: the Cell file changed since it was read', code: 'CORE-409', source: 'pf' } }));
  await names.press('Enter');
  await expect(typed.getByRole('alert')).toHaveText('配置已变，请刷新后重试。');
  await page.unroute(binding);
  const retried = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/binding');
  await names.press('Enter');
  expect((await retried).postDataJSON()).toMatchObject({ profile: 'manual', projects: ['sandbox'], expectHash: 'sha-2' });
  await expect(typed.getByRole('alert')).toHaveCount(0);
  await expect(names).toHaveValue('sandbox');

  await list.getByRole('button', { name: /^未登记的映射/ }).click();
  // Only a first-level folder of the root can be registered; a deeper mapping says so and offers nothing.
  const deep = settings(page).getByRole('region', { name: '/fixture/team/deep', exact: true });
  await expect(deep).toContainText('manual·docs');
  await expect(deep.getByRole('note')).toHaveText('只有主机根目录下的一级文件夹能登记，此目录不能。');
  await expect(deep.getByRole('button', { name: '登记', exact: true })).toHaveCount(0);
  const legacy = settings(page).getByRole('region', { name: '/fixture/legacy', exact: true });
  await expect(legacy).toContainText('default·docs');
  const registered = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces' && request.method() === 'POST');
  await legacy.getByRole('button', { name: '登记', exact: true }).click();
  expect((await registered).postDataJSON()).toEqual({ name: 'legacy', create: false, bindings: [] });
  await expect(legacy.getByRole('status')).toContainText('已登记为工作空间。');
  await expect(legacy.getByRole('list', { name: '初始化结果' })).toHaveText(['AIHub default已初始化，并写入默认记忆策略。']);
  await expect(list.getByRole('button', { name: /^legacy/ })).toBeVisible();
  await expect(list.getByRole('button', { name: /^未登记的映射/ })).toHaveText(/^未登记的映射1$/);
});

test('on the Mac app\'s own workstation a workspace\'s page shows it in Finder, read-only, and says when Finder cannot', async ({ page }) => {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/team/app', name: 'app', bindings: [] }],
  } } })).ok()).toBe(true);
  await page.addInitScript(() => {
    const state = window as unknown as { revealed: (string | null)[]; revealAnswer: boolean };
    state.revealed = [];
    state.revealAnswer = true;
    Object.defineProperty(window, 'polyforgeLocalWorkstation', { value: {
      revealWorkspace: async (name: string | null) => { state.revealed.push(name); return state.revealAnswer; },
    } });
  });
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  await goToSettings(page, '工作空间');
  const list = settings(page).getByRole('navigation', { name: '工作空间列表' });
  // Without a host path the location is the workstation's own root.
  await expect(list.getByRole('button')).toHaveText([/^work\/fixture\/work/, /^app\/fixture\/team\/app/, '添加工作空间']);
  const detail = settings(page).getByRole('region', { name: '工作空间详情' });
  await expect(detail.locator('.pf-settings-page-head p')).toHaveText('主机位置：/fixture/work');
  const reveal = detail.getByRole('button', { name: '在访达中显示', exact: true });
  await reveal.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { revealed: unknown[] }).revealed)).toEqual(['work']);
  await page.evaluate(() => { (window as unknown as { revealAnswer: boolean }).revealAnswer = false; });
  await reveal.click();
  await expect(page.getByText('访达里暂时看不到这个文件夹，请确认本机正在运行。')).toBeVisible();
  // A workspace below the first level has no single folder name to show.
  await list.getByRole('button', { name: /^app/ }).click();
  await expect(detail.getByRole('heading', { name: 'app', exact: true })).toBeVisible();
  await expect(reveal).toHaveCount(0);
});

test('clearing a Cell\'s only workspace unbinds it: the Cell may be left with no workspace', async ({ page }) => {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
    candidates: { default: [{ name: 'polyforge' }, { name: 'sandbox' }] },
  } } })).ok()).toBe(true);
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  await goToSettings(page, '工作空间');
  const list = settings(page).getByRole('navigation', { name: '工作空间列表' });
  await settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('tab', { name: '项目绑定', exact: true }).click();
  const cell = settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('region', { name: 'AIHub default' });
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/binding');
  await cell.getByRole('checkbox', { name: /^polyforge/ }).uncheck();
  expect((await saved).postDataJSON()).toEqual({ path: '/fixture/work', profile: 'default', projects: [], expectHash: 'sha-1' });
  await expect(cell.getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(cell.getByRole('alert')).toHaveCount(0);
  await expect(list.getByRole('button', { name: /^work/ })).toContainText('未配置项目');
});

test('设置里配好项目后记忆页与工单页可用', async ({ page }) => {
  // The fixture's workspace `work` maps no project yet; Cell default lists polyforge and sandbox.
  await signIn(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  const rail = page.getByRole('complementary', { name: '会话导航' });
  async function bind(project: string) {
    await openSettings(page);
    await goToSettings(page, '连接');
    await goToSettings(page, '工作空间');
    await settings(page).getByRole('navigation', { name: '工作空间列表' }).getByRole('button', { name: /^work/ }).click();
    await settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('tab', { name: '项目绑定', exact: true }).click();
    const cell = settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('region', { name: 'AIHub default' });
    await cell.getByRole('checkbox', { name: new RegExp(`^${project}`) }).check();
    await expect(cell.getByRole('status', { name: '已保存' })).toBeVisible();
    await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  }

  await rail.getByRole('button', { name: '记忆', exact: true }).click();
  const memory = page.getByRole('main', { name: '记忆' });
  await expect(memory.getByText('工作空间「work」未配置 AIHub · 项目')).toBeVisible();
  await bind('polyforge');
  await expect(scopeButton(page)).toHaveText('polyforge');
  await expect(memory.getByRole('region', { name: '记忆列表' })).toContainText('polyforge 的发布约定');

  await rail.getByRole('button', { name: '工单入口', exact: true }).click();
  const work = page.getByRole('region', { name: '工单列表', exact: true });
  await expect(work).toContainText('检查 polyforge 的发布说明');
  await bind('sandbox');
  expect(await scopeChoices(page)).toEqual({ work: ['全部项目', 'default.polyforge', 'default.sandbox'] });
  await expect(work).toContainText('检查 sandbox 的发布说明');
  expect(loads).toBe(0);
});

test('shows the workstation\'s failed start precondition in the sidebar and atop the settings', async ({ page }) => {
  const issue = '需要更新 Mac 应用/主机镜像：主机的 pf 低于 Bundle 要求的版本。';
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
  await goToSettings(page, '连接');
  await expect(settings(page).getByRole('note').filter({ hasText: issue })).toBeVisible();
});

test('rotates a valid Cell\'s token in place, keeps a refused token for a retry, and shows pf\'s outcome', async ({ page }, info) => {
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
  await goToSettings(page, '连接');
  const detail = settings(page).getByRole('region', { name: 'AIHub 详情' });
  await expect(detail.getByText('https://hub.example.test/')).toBeVisible();
  // The token is a secret row of the Cell's settings: 「已配置」 until a new token and Enter replace it.
  // The key is a secret row of the connection: 「已配置」 until a new key and Enter replace it.
  const config = detail.getByRole('region', { name: /^连接/ });
  const secret = config.getByLabel('AIHub 密钥', { exact: true });
  await expect(detail.getByRole('button', { name: /更换/ })).toHaveCount(0);
  // This Cell reports no limit or timeouts: they read 未知 and stay read only, and the section says why.
  const settingsSection = detail.getByRole('region', { name: /^运行参数/ });
  const limit = settingsSection.getByRole('textbox', { name: '并发上限', exact: true });
  await expect(limit).toHaveAttribute('readonly', '');
  await expect(limit).toHaveAttribute('placeholder', '未知');
  await expect(settingsSection.locator('.pf-settings-help').first()).toHaveText('主机未报告这些设置。');
  await expect(secret).toHaveAttribute('type', 'password');
  await expect(secret).toHaveAttribute('placeholder', '已配置');
  await expect(secret).toHaveValue('');
  const key = 'fixture-rotated-key';
  // A refusal shows in red with pf's words under 「详情」; the token stays for a retry, and Esc drops both.
  replies.push({ status: 409, json: { error: 'verify-key: the AIHub did not verify the new api_key (AUTH-401: invalid api key) — nothing was changed' } });
  await secret.fill(key);
  await secret.press('Enter');
  await expect(config.getByRole('alert')).toHaveText('新密钥未通过校验，未做更改。');
  await expect(config.locator('details')).toContainText('verify-key: the AIHub did not verify the new api_key (AUTH-401: invalid api key) — nothing was changed');
  await expect(secret).toHaveValue(key);
  await page.screenshot({ path: info.outputPath('client-settings-cell-token-refused.png') });
  await secret.press('Escape');
  await expect(secret).toHaveValue('');
  await expect(config.getByRole('alert')).toHaveCount(0);
  await expect(config.locator('details')).toHaveCount(0);
  replies.push({ status: 503, json: { error: 'daemon unavailable' } });
  await secret.fill(key);
  await secret.press('Enter');
  await expect(config.getByRole('alert')).toHaveText('Polyforge 服务未运行，无法校验新密钥，未做更改。');
  await expect(config.locator('details')).toHaveCount(0);
  replies.push({ status: 200, json: { kind: 'cell-rotate-key', id: 'default', status: 'pending-drain', detail: 'pending: same-identity api_key rotation drains' } });
  await secret.press('Enter');
  await expect(config.getByText('已写入，AIHub 暂停接单，空闲后切换。')).toBeVisible();
  await expect(secret).toHaveValue('');
  await expect(config.getByRole('alert')).toHaveCount(0);
  expect(bodies).toEqual(Array(3).fill({ kind: 'cell-rotate-key', id: 'default', apiKey: key }));
  expect(await settings(page).innerText()).not.toContain(key);

  await settings(page).getByRole('navigation', { name: 'AIHub 列表' }).getByRole('button', { name: /^broken/ }).click();
  await expect(cellProfile(page)).toContainText('AIHub broken');
  await expect(detail.getByLabel('AIHub 密钥', { exact: true })).toHaveCount(0);
  // A successful rotation rereads the settings; that read may still be in flight.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('moves a named Cell to another address of its AIHub behind 修改 and shows pf\'s outcome', async ({ page }, info) => {
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    await route.fulfill({ response, json: { ...snapshot, cells: [
      { id: 'default', name: 'default', state: 'serving', server: 'https://hub.example.test/' },
      { id: 'lab', name: 'lab', state: 'serving', server: 'http://10.0.0.1:8080/' },
    ] } });
  });
  const replies: { status: number; json: unknown }[] = [];
  const bodies: unknown[] = [];
  await page.route(`${origin}/api/settings/config`, async route => {
    const body = route.request().postDataJSON();
    if (body?.kind !== 'cell-server') return route.continue();
    bodies.push(body);
    await route.fulfill(replies.shift()!);
  });
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '连接');
  const detail = settings(page).getByRole('region', { name: 'AIHub 详情' });
  const connection = detail.getByRole('region', { name: /^连接/ });
  // the default Cell's address is the host's own: no 修改
  await expect(connection.getByText('https://hub.example.test/')).toBeVisible();
  await expect(connection.getByRole('button', { name: '修改', exact: true })).toHaveCount(0);
  await settings(page).getByRole('navigation', { name: 'AIHub 列表' }).getByRole('button', { name: /^lab/ }).click();
  await expect(connection.getByText('http://10.0.0.1:8080/')).toBeVisible();
  await connection.getByRole('button', { name: '修改', exact: true }).click();
  const address = connection.getByRole('textbox', { name: 'AIHub 地址', exact: true });
  await expect(address).toHaveValue('http://10.0.0.1:8080/');
  await expect(connection.getByText('须是同一 AIHub、同一用户；有工单时等空闲后切换。')).toBeVisible();
  replies.push({ status: 409, json: { error: 'prepare-server: https://other.example.test:443 answers this Cell\'s api_key for another Hub user', source: 'pf', code: 'DAEMON-409' } });
  await address.fill('https://other.example.test');
  await address.press('Enter');
  await expect(connection.getByRole('alert')).toHaveText('新地址未通过校验，未做更改。');
  await expect(connection.locator('details')).toContainText('another Hub user');
  await page.screenshot({ path: info.outputPath('client-settings-cell-server-refused.png') });
  replies.push({ status: 200, json: { kind: 'cell-server', id: 'lab', status: 'pending' } });
  await address.fill('https://hub-lab.example.test');
  await address.press('Enter');
  await expect(connection.getByText('已写入，AIHub 暂停接单，空闲后切换到新地址。')).toBeVisible();
  await expect(connection.getByRole('textbox', { name: 'AIHub 地址', exact: true })).toHaveCount(0);
  await connection.getByRole('button', { name: '修改', exact: true }).click();
  replies.push({ status: 200, json: { kind: 'cell-server', id: 'lab', status: 'switched' } });
  await connection.getByRole('textbox', { name: 'AIHub 地址', exact: true }).fill('https://hub-lab.example.test');
  await connection.getByRole('textbox', { name: 'AIHub 地址', exact: true }).press('Enter');
  await expect(connection.getByText('已切换到新地址。')).toBeVisible();
  expect(bodies).toEqual([
    { kind: 'cell-server', id: 'lab', server: 'https://other.example.test' },
    { kind: 'cell-server', id: 'lab', server: 'https://hub-lab.example.test' },
    { kind: 'cell-server', id: 'lab', server: 'https://hub-lab.example.test' },
  ]);
  // a phone only reads the address: mobile-settings-detail.spec.ts
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('removes a Cell only after confirmation and shows pf\'s refusal', async ({ page }, info) => {
  const dir = info.outputPath('station');
  const file = join(station.configDir, 'cli-team-dev.toml');
  // A second Cell's file; while `holds-work` exists, the Host refuses to remove it.
  station.cell('team-dev', { server: 'https://other-hub.example.test/', apiKey: 'fixture-team-key' });
  writeFileSync(join(dir, 'holds-work'), '1');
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
  await goToSettings(page, '连接');
  const dialog = settings(page);
  const list = dialog.getByRole('navigation', { name: 'AIHub 列表' });
  const details = dialog.getByRole('region', { name: 'AIHub 详情' });
  // The default Cell is never removed: its details offer no removal.
  await expect(cellProfile(page)).toContainText('AIHub default');
  await expect(details.getByRole('region', { name: '危险操作' })).toHaveCount(0);

  await list.getByRole('button', { name: /^team-dev/ }).click();
  await expect(cellProfile(page)).toContainText('AIHub team-dev');
  const removal = details.getByRole('region', { name: '危险操作' });
  const remove = removal.getByRole('button', { name: '移除 AIHub', exact: true });
  const confirm = page.getByRole('dialog', { name: '移除 AIHub team-dev？' });
  // The file's path is a row of the details (K26); the confirmation names what goes, the cleanup command folded.
  await expect(details.locator('.pf-settings-row').filter({ hasText: '配置文件' })).toContainText(file);
  await remove.click();
  // Focus starts on cancel; the confirm button is the danger kind.
  await expect(confirm.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await expect(confirm.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await expect(confirm).toContainText('删除地址、密钥和映射');
  await confirm.getByText('了解更多').click();
  await expect(confirm).toContainText('pf cell cleanup team-dev --confirm team-dev');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(bodies).toEqual([]);

  // pf refuses while the Cell holds work: its reason stays in the confirmation (CU8) and nothing changes.
  await remove.click();
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(confirm.getByRole('alert').locator('p')).toHaveText('无法移除 AIHub，未做更改。');
  await expect(confirm.getByRole('alert').locator('details')).toContainText('Cell "team-dev" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed');
  expect(existsSync(file)).toBe(true);

  rmSync(join(dir, 'holds-work'));
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.locator('.desktop-toast')).toHaveText('已移除 AIHub team-dev，本机历史保留。');
  await expect(list.getByRole('button', { name: /^default/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByRole('button', { name: /^team-dev.*已移除/ })).toBeVisible();
  expect(existsSync(file)).toBe(false);
  expect(bodies).toEqual(Array(2).fill({ kind: 'cell-remove', id: 'team-dev' }));
  // A removed Cell offers no second removal.
  await list.getByRole('button', { name: /^team-dev/ }).click();
  await expect(cellProfile(page)).toContainText('AIHub team-dev');
  await expect(details.getByRole('region', { name: '危险操作' })).toHaveCount(0);
});

// SETFIX C1, owner Q5 (dev.30), as owner 12-06 changed it (UI-COPY A22): where a page's changes are written is said once,
// beside the page's title, in one of four ways; a section says it only where it writes somewhere else.
test('a page says once where its changes are written; a section only where it writes elsewhere', async ({ page }) => {
  await signIn(page);
  await openSettings(page);
  const dialog = settings(page);
  const shownPage = dialog.locator('.pf-settings-page:not([hidden])');
  const pageScope = shownPage.locator('.pf-settings-page-scope');
  const sectionScopes = shownPage.locator('.pf-settings-section-head .pf-settings-scope-tag');
  // 外观, 使用偏好 and 终端 are the shown host's client state: another host has its own, every device on this one shares it.
  for (const name of ['外观', '使用偏好', '终端']) {
    await goToSettings(page, name);
    await expect(pageScope, name).toHaveText('此主机');
    await expect(sectionScopes, name).toHaveCount(0);
  }
  // Git 与 GitHub writes on the host, but GitHub's account is an outside one: that section says so.
  await goToSettings(page, 'Git 与 GitHub');
  await expect(pageScope).toHaveText('此主机');
  await expect(sectionScopes).toHaveText(['外部账号']);
  // 此主机's title says it already; a section of it says only 本设备 (this Mac's own record or limits).
  await goToSettings(page, '此主机');
  await expect(pageScope).toHaveCount(0);
  await expect(sectionScopes.filter({ hasText: '此主机' })).toHaveCount(0);
  // Harness writes Pi's and Claude Code's own configuration on the host, which they use outside Polyforge as well.
  await goToSettings(page, 'Harness');
  await expect(harnessPanel(page).getByRole('heading', { name: 'Harness', exact: true }).locator('xpath=..').getByRole('paragraph'))
    .toHaveText('改的是 Pi / Claude Code 自己的配置，直接使用它们时也生效。');
});

// SETFIX C3: a preference's ✓ means the host stored it. One the host did not store says why under it, with no ✓.
test('a preference the host did not store says why under it and shows no check', async ({ page }) => {
  let reply = 503;
  await page.route(`${origin}/api/client-state`, async route => {
    if (route.request().method() !== 'PATCH' || reply === 200) return route.continue();
    await route.fulfill({ status: reply, json: { error: 'Refused by the fixture.' } });
  });
  await signIn(page);
  await openSettings(page);
  await goToSettings(page, '外观');
  const dialog = settings(page);
  const compact = dialog.getByRole('switch', { name: /^紧凑列表/ });
  const saved = dialog.getByRole('status', { name: '已保存' });
  const reason = dialog.getByRole('alert');
  await compact.click();
  await expect(reason).toHaveText('未能保存到主机（HTTP 503），下次改动时会再试。');
  await expect(saved).toHaveCount(0);
  reply = 413;
  await compact.click();
  await expect(reason).toHaveText('主机拒绝保存（HTTP 413），改动只在此页面生效。');
  await expect(saved).toHaveCount(0);
  reply = 200;
  await compact.click();
  await expect(saved).toBeVisible();
  await expect(reason).toHaveCount(0);
});

test('a preference changed before the host\'s saved state was read says it was not stored', async ({ page }) => {
  await page.route(`${origin}/api/client-state`, route => route.request().method() === 'GET'
    ? route.fulfill({ status: 503, json: { error: 'Unavailable.' } }) : route.continue());
  const patches: unknown[] = [];
  page.on('request', sent => {
    if (sent.method() === 'PATCH' && new URL(sent.url()).pathname === '/api/client-state') patches.push(sent.postDataJSON());
  });
  await signIn(page);
  await openSettings(page);
  const dialog = settings(page);
  await dialog.getByRole('group', { name: /^主题/ }).getByText('深色', { exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('未保存到主机：还没读到主机上的界面设置，改动只在此页面生效。');
  await expect(dialog.getByRole('status', { name: '已保存' })).toHaveCount(0);
  expect(patches).toEqual([]);
});

// SETFIX C4/K25: the read state atop a page (its error and 「重试」) is that page's own read; another area's failure stays
// on its own page.
test('a read failure shows atop only the pages that read it', async ({ page }) => {
  await page.route(`${origin}/api/settings/connections`, route => route.fulfill({ status: 503, json: { error: '模型连接读取暂不可用。' } }));
  await signIn(page);
  await openSettings(page);
  const dialog = settings(page);
  // The page's top read state, in its one notice place (a section's own read state shares its look).
  const readState = dialog.locator('.pf-settings-notices .pf-settings-read-state');
  for (const name of ['此主机', 'Git 与 GitHub', '对外访问', '开发环境']) {
    await goToSettings(page, name);
    await expectSettingsPage(page, name);
    await expect(readState, name).toHaveCount(0);
    // (The Harness page stays mounted, hidden, with its own copy of the reason.)
    await expect(dialog.getByText('模型连接读取暂不可用。').filter({ visible: true }), name).toHaveCount(0);
  }
  await goToSettings(page, 'Harness');
  await expect(readState.getByRole('alert')).toHaveText('模型连接读取暂不可用。');
  await expect(readState.getByRole('button', { name: '重试', exact: true })).toBeVisible();

  // The host's settings read is the 主机 and Harness pages' own; GitHub reads nothing of it.
  await page.unroute(`${origin}/api/settings/connections`);
  rejectReads = true;
  await readState.getByRole('button', { name: '重试', exact: true }).click();
  await expect(readState.getByRole('alert')).toHaveText('设置读取暂不可用。');
  await goToSettings(page, '此主机');
  await expect(readState.getByRole('alert')).toHaveText('设置读取暂不可用。');
  await goToSettings(page, 'Git 与 GitHub');
  await expectSettingsPage(page, 'Git 与 GitHub');
  await expect(readState).toHaveCount(0);
});

// SETFIX C16: the host's 「执行引擎未运行」 sentence (F2) shows once atop every AIHub page and 工作空间, in the page's
// one notice place above its title.
test('the engine-down sentence shows once atop each AIHub page and 工作空间', async ({ page }) => {
  const engine = '执行引擎未运行：工作空间 /gone 不存在。修正配置后会自动恢复。';
  await page.route(`${origin}/api/settings`, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    await route.fulfill({ response, json: { ...snapshot, issues: { ...snapshot.issues, engine } } });
  });
  await signIn(page);
  await openSettings(page);
  const dialog = settings(page);
  for (const name of ['连接', '项目', '工作空间']) {
    await goToSettings(page, name);
    const notice = dialog.getByText(engine, { exact: true });
    await expect(notice, name).toHaveCount(1);
    await expect(notice, name).toHaveAttribute('role', 'alert');
    const title = dialog.locator('.pf-settings-page:not([hidden]) .pf-settings-page-head h2').first();
    const [above, below] = [await notice.boundingBox(), await title.boundingBox()];
    expect(above!.y + above!.height, name).toBeLessThanOrEqual(below!.y);
  }
  // Pages that do not read pf's engine do not show it.
  await goToSettings(page, '外观');
  await expect(dialog.getByText(engine, { exact: true })).toHaveCount(0);
});
