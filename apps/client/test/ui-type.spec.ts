// carries: apps/client/src/renderer/style.css, apps/client/src/renderer/screen-density.ts, apps/client/src/renderer/shell-preferences.ts, apps/client/src/renderer/**/*.css, apps/client/src/renderer/fonts/**
// The interface type on a 普通屏 (owner 12-04: small medium-weight text blurred on a 2K screen at 1x). Every visible text
// outside the conversation's, in the shell, its side panels, its pages and every 设置 page, is read twice on one page:
// at device scale 2 (a 高清屏: the design) and 1 (a 普通屏), with 界面字号 at the design's 12 on both. On the 普通屏 a
// text of 13px or less drawn at 500–650 takes 400, one at 700 or more takes 600, larger text keeps its weight, and no
// text is under 11px. The pull-to-refresh note (pull-refresh.css) only shows under a finger, so on a phone's 高清屏.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';
import { openLookSession, scrollThread } from './session-look-fixture.ts';
import { rebuildList } from './fixtures/rebuild-view.ts';

type Text = { key: string; size: number; weight: number; text: string };

/** Each visible element with text of its own, outside the conversation text, terminals and drawings. */
const texts = (page: Page) => page.evaluate(() => {
  const path = (element: Element) => {
    const parts: string[] = [];
    for (let node: Element | null = element; node && node !== document.documentElement; node = node.parentElement) {
      const index = node.parentElement ? Array.prototype.indexOf.call(node.parentElement.children, node) : 0;
      parts.unshift(`${node.tagName.toLowerCase()}${[...node.classList].map(name => `.${name}`).join('')}:${index}`);
    }
    return parts.join('>');
  };
  const found: Text[] = [];
  for (const element of document.querySelectorAll('body *')) {
    if (element.closest('.session-message-body, .xterm, svg, .shell-pull')) continue;
    const own = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE && node.textContent!.trim())
      .map(node => node.textContent!.trim()).join(' ');
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (!own || !box.width || !box.height || style.visibility === 'hidden') continue;
    found.push({ key: path(element), size: parseFloat(style.fontSize), weight: Number(style.fontWeight), text: own.slice(0, 30) });
  }
  return found;
});

test.use({ viewport: { width: 1440, height: 980 } });

test('on a 普通屏 small interface text takes the regular weight, its bold titles semibold, and none is under 11px', async ({ page, request }) => {
  test.setTimeout(120_000);
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', clientState: { uiFontSizeStandard: '12' } } })).ok()).toBe(true);
  await page.goto('/');
  // Chromium's emulated device scale alone does not re-evaluate media queries (a real move between screens does), so
  // each switch nudges the window's height by a pixel and back.
  const cdp = await page.context().newCDPSession(page);
  const screen = async (deviceScaleFactor: number) => {
    for (const height of [979, 980]) await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor, mobile: false });
    await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(deviceScaleFactor);
  };
  const problems: string[] = [];
  const views: string[] = [];
  const check = async (view: string) => {
    await screen(2);
    const design = await texts(page);
    await screen(1);
    const shown = new Map((await texts(page)).map(text => [text.key, text]));
    views.push(view);
    for (const { key, size, weight, text } of design) {
      const normal = shown.get(key);
      if (!normal) continue;
      const small = size <= 13;
      const expected = !small ? weight : weight >= 700 ? 600 : weight >= 500 && weight <= 650 ? 400 : weight;
      if (normal.weight !== expected || normal.size < 11) {
        problems.push(`${view}: ${key.split('>').slice(-2).join('>')} "${text}" ${size}px/${weight} → ${normal.size}px/${normal.weight}`);
      }
    }
  };

  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await check('shell');
  await rail.getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await check('session');
  const tools = page.getByRole('group', { name: '工作区工具' });
  for (const name of ['工单', '团队消息', '文件', '终端']) {
    const panel = page.getByRole('complementary', { name, exact: true });
    // 工单 is open at first; its button would close it.
    if (!(await panel.isVisible())) await tools.getByRole('button', { name, exact: true }).click();
    await expect(panel).toBeVisible();
    await check(`panel ${name}`);
  }
  for (const name of ['工单入口', '记忆', '工作流', 'AIHub']) {
    await rail.getByRole('button', { name, exact: true }).click();
    await check(`page ${name}`);
  }
  // 数据迁移 opens only from a workspace: its 「⋯ → 导入」.
  await rail.locator('.shell-directory-head').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') }).hover();
  await rail.locator('summary[aria-label="work 工作空间菜单"]').click();
  await rail.getByRole('menu', { name: 'work 工作空间菜单' }).getByRole('menuitem', { name: '导入', exact: true }).click();
  await expect(page.getByRole('main', { name: '数据迁移' })).toBeVisible();
  await check('page 数据迁移');
  // 重建环境, from the same menu, with a list of every kind (its route scripted).
  await page.route('**/api/host/rebuild?*', route => route.fulfill({ json: rebuildList('/fixture/work') }));
  await rail.locator('.shell-directory-head').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') }).hover();
  await rail.locator('summary[aria-label="work 工作空间菜单"]').click();
  await rail.getByRole('menu', { name: 'work 工作空间菜单' }).getByRole('menuitem', { name: '重建环境', exact: true }).click();
  await expect(page.getByRole('main', { name: '重建环境' }).getByRole('region', { name: '系统软件包' })).toBeVisible();
  await check('page 重建环境');
  await rail.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings).toBeVisible();
  for (const name of ['外观', '使用偏好', '终端', '此主机', '健康检查', 'GitHub', 'Git 身份', '对外访问', '手机', '开发环境', 'Harness', '子代理',
    '能力档', '连接', '工作空间']) {
    await goToSettings(page, name);
    await check(`设置 ${name}`);
  }
  expect(views).toHaveLength(27);
  expect(problems).toEqual([]);
});

// Fonts as pi-web's (owner 12-04): the system's UI font first for the interface and the conversation, and code in the
// bundled Noto Sans Mono, which the page loads from its own assets (it works offline, in the app and in a browser).
test('the interface and the conversation use the system font first, code the bundled Noto Sans Mono from the page', async ({ page, request }) => {
  const fonts: string[] = [];
  page.on('requestfinished', done => { if (/\.woff2(\?|$)/.test(done.url())) fonts.push(new URL(done.url()).pathname); });
  await openLookSession(page, request);
  await scrollThread(page, 'top');
  const family = (locator: Locator) => locator.evaluate(element => getComputedStyle(element).fontFamily);
  const system = /^-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif$/;
  expect(await family(page.locator('.session-message[data-role="assistant"] .session-message-body').first())).toMatch(system);
  expect(await family(page.getByRole('complementary', { name: '会话导航' }).locator('.shell-session-title').first())).toMatch(system);
  const code = page.locator('.session-message[data-role="assistant"] .session-message-body :not(pre) > code').first();
  await expect(code).toHaveText('V/');
  expect(await family(code)).toMatch(/^"Noto Sans Mono", "JetBrains Mono", "Fira Code", Consolas, ui-monospace, /);
  await expect.poll(() => page.evaluate(() => document.fonts.check('12px "Noto Sans Mono"', 'smoke-local.sh'))).toBe(true);
  expect(fonts.length).toBeGreaterThan(0);
  for (const path of fonts) expect(path).toMatch(/^\/assets\/noto-sans-mono-latin[\w-]*\.woff2$/);
});

// Form controls' fixed heights follow 界面字号 too (style.css): on a 普通屏 at its default 13 px the npm registry select is
// as tall as 「初始化」 beside it, both the design's 30px × 13/12.
test('on a 普通屏 at 13 px the npm registry select and 「初始化」 are one height, 30px scaled', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: {} } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Harness', exact: true }).click();
  const pi = page.locator('[data-harness="pi"]').getByRole('region', { name: '安装状态', exact: true });
  const height = (name: string, role: 'combobox' | 'button') =>
    pi.getByRole(role, { name, exact: true }).evaluate(node => node.getBoundingClientRect().height);
  await expect(pi.getByRole('status')).toHaveText('未安装');
  const [select, button] = [await height('npm 源', 'combobox'), await height('初始化 Pi', 'button')];
  expect(select).toBeCloseTo(30 * 13 / 12, 1);
  expect(button).toBeCloseTo(30 * 13 / 12, 1);
});
