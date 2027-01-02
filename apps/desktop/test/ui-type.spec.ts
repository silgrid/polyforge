// carries: apps/desktop/src/renderer/tokens.css, apps/desktop/src/renderer/style.css, packages/ui/src/kit/screen-density.ts, packages/ui/src/kit/shell-preferences.ts, apps/desktop/src/renderer/**/*.css, apps/desktop/src/renderer/fonts/**
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { goToSettings, pickSettings } from './settings-nav.ts';
import { openLookSession, scrollThread } from './session-look-fixture.ts';

type Text = { key: string; size: number; weight: number; text: string };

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

test('on a 普通屏 small interface text takes the regular weight, its titles 500, none is over 500 or under 11px', async ({ page, request }) => {
  test.setTimeout(120_000);
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', clientState: { uiFontSizeStandard: '12' } } })).ok()).toBe(true);
  // Chromium's emulated device scale alone does not re-evaluate media queries: nudge the height and back.
  const cdp = await page.context().newCDPSession(page);
  const screen = async (deviceScaleFactor: number) => {
    for (const height of [979, 980]) await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor, mobile: false });
    await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(deviceScaleFactor);
  };
  const problems: string[] = [];
  const views: string[] = [];
  const check = async (view: string) => {
    await screen(2);
    for (const { key, size, weight, text } of await texts(page)) {
      if (weight > 500) problems.push(`${view}: ${key.split('>').slice(-2).join('>')} "${text}" ${size}px/${weight} on a 高清屏`);
    }
    const titles = (weight: string) => page.evaluate(value => document.documentElement.style.setProperty('--pf-ui-bold', value), weight);
    await titles('700');
    const design = await texts(page);
    await titles('');
    await screen(1);
    const shown = new Map((await texts(page)).map(text => [text.key, text]));
    views.push(view);
    for (const { key, size, weight, text } of design) {
      const normal = shown.get(key);
      if (!normal) continue;
      const small = size <= 13;
      const expected = weight >= 700 ? 500 : !small ? weight : weight >= 500 && weight <= 650 ? 400 : weight;
      if (normal.weight !== expected || normal.size < 11) {
        problems.push(`${view}: ${key.split('>').slice(-2).join('>')} "${text}" ${size}px/${weight} → ${normal.size}px/${normal.weight}`);
      }
    }
  };

  await signIn(page);
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await check('shell');
  await rail.getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await check('session');
  const tools = page.getByRole('group', { name: '工作区工具' });
  for (const [button, panelName] of [['运行中的工作流', '运行中的工作流'], ['团队消息', '团队消息']] as const) {
    const panel = page.getByRole('complementary', { name: panelName, exact: true });
    if (!(await panel.isVisible())) await tools.getByRole('button', { name: button, exact: true }).click();
    await expect(panel).toBeVisible();
    await check(`panel ${button}`);
  }
  await rail.locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '文件', exact: true })).toBeVisible();
  await check('panel 文件');
  await page.keyboard.press('Escape');
  await rail.getByRole('button', { name: '终端', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '终端', exact: true })).toBeVisible();
  await check('panel 终端');
  for (const name of ['工单入口', '记忆', '工作流', '大盘']) {
    await rail.getByRole('button', { name, exact: true }).click();
    if (name === '工作流') await expect(page.locator('.wf-dag h2 small')).toBeVisible();
    await check(`page ${name}`);
  }
  await rail.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings).toBeVisible();
  for (const name of ['外观', '使用偏好', '终端', '此主机', '健康检查', 'Git 与 GitHub', '对外访问', 'Harness',
    '连接', '工作空间']) {
    await goToSettings(page, name);
    await check(`设置 ${name}`);
  }
  expect(views).toHaveLength(20);
  expect(problems).toEqual([]);
});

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

test('on a 普通屏 at 13 px the npm registry select and 「初始化」 are one height, 30px scaled', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: {} } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Pi');
  const pi = page.locator('[data-harness="pi"]').getByRole('region', { name: '安装状态', exact: true });
  const height = (name: string, role: 'combobox' | 'button') =>
    pi.getByRole(role, { name, exact: true }).evaluate(node => node.getBoundingClientRect().height);
  await expect(pi.getByRole('status')).toHaveText('未安装');
  const [select, button] = [await height('npm 源', 'combobox'), await height('初始化 Pi', 'button')];
  expect(select).toBeCloseTo(30 * 13 / 12, 1);
  expect(button).toBeCloseTo(30 * 13 / 12, 1);
});
