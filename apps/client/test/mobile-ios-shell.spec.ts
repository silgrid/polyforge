// carries: apps/client/src/renderer/mobile-shell.ts, apps/client/src/renderer/host-login.ts, apps/client/src/renderer/App.tsx, apps/client/src/renderer/app-shell.css, apps/client/src/renderer/memory-view.css, apps/client/src/shared/client-app-bridge.ts, apps/ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift
// The host page in the iPhone app (plan-ios §3; IOS1's shell, V/ios), at the iPhone widths 390 (iPhone 15/16) and 430
// (Pro Max). The bridge is the app's own document-start shim, read from V/ios Bridge.swift, over a fake
// `webkit.messageHandlers.polyforgeIOS` (the WKScriptMessageHandlerWithReply); `swipe` is the app's left-edge swipe
// calling `__polyforgeIOSBack` as WebHost.swift does. The status bar and the home indicator come from Chromium's safe
// area override (59 / 34 px, an iPhone with a Dynamic Island in portrait).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { CDPSession, Page, TestInfo } from '@playwright/test';

// Playwright runs from V/client (playwright.config.ts).
const bridgeSwift = resolve('../ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift');
const version = '0.3.0 (12)';
const webkit = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
/** WKWebView's user agent with the app's applicationNameForUserAgent (WebHost.swift). */
const appAgent = `${webkit} Mobile/15E148 PolyforgeIOS/${version}`;
const safeArea = { top: 59, bottom: 34, left: 0, right: 0 };
const keyboard = 336;

/** Bridge.shim(version:origin:) of Bridge.swift for `origin`: its Swift string template with the interpolations filled. */
function shim(origin: string) {
  const swift = readFileSync(bridgeSwift, 'utf8');
  const body = /public static func shim\(version: String, origin: String\) -> String \{\n\s*"""\n([\s\S]*?)\n\s*"""/.exec(swift)?.[1];
  if (!body) throw new Error('Bridge.swift: shim template not found');
  const values: Record<string, string> = {
    'jsString(origin)': JSON.stringify(origin), 'jsString(version)': JSON.stringify(version), handlerName: 'polyforgeIOS',
    'jsString(backFunction)': JSON.stringify('__polyforgeIOSBack'), chunkBytes: '196608', maxText: '262144',
  };
  return body.replace(/\\\(([^)]*\)?)\)/g, (_, name: string) => {
    if (!(name in values)) throw new Error(`Bridge.swift: unknown interpolation ${name}`);
    return values[name];
  });
}

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const jobsPane = (page: Page) => page.getByRole('complementary', { name: '工单', exact: true });
const prompt = (page: Page) => page.getByRole('dialog', { name: '登录已过期，请重新输入主机密钥' });

/**
 * The app's message handler: records each message; `reauth` logs the device in again (here: with the host key, as the
 * device login sets the same cookie) unless `refuse`, and answers true or false only, as AppModel.reauth does.
 */
async function iosApp(page: Page, { refuse = false, bridge = true } = {}) {
  await page.addInitScript(refused => {
    const win = window as unknown as Record<string, unknown>;
    const messages: unknown[] = [];
    win.__iosMessages = messages;
    win.webkit = { messageHandlers: { polyforgeIOS: { postMessage: async (message: { t: string }) => {
      messages.push(message);
      if (message.t !== 'reauth') return null;
      if (refused) return false;
      const reply = await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture-secret"}' });
      return reply.ok;
    } } } };
  }, refuse);
  if (bridge) await page.addInitScript(shim(new URL(test.info().project.use.baseURL!).origin));
}

const messages = (page: Page) => page.evaluate(() => (window as unknown as { __iosMessages: unknown[] }).__iosMessages);
/** The app's left-edge swipe (WebHost.swift Bridge.backScript): true when the page handled it. */
const swipe = (page: Page) => page.evaluate(() => {
  const back = (window as unknown as { __polyforgeIOSBack?: () => boolean }).__polyforgeIOSBack;
  return typeof back === 'function' ? back() : false;
});

async function insets(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: safeArea });
  return cdp;
}

async function signIn(page: Page) {
  // The app opens a host it has logged in (the device login before the page, plan-ios §2.6).
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // A reload would drop this mark.
  await page.evaluate(() => { (window as unknown as { __loaded: boolean }).__loaded = true; });
}

async function shot(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(`ios-${name}-${page.viewportSize()!.width}.png`), animations: 'disabled' });
}

async function fitsWidth(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

/** `selector`'s box lies between the status bar and the home indicator. */
async function insideSafeArea(page: Page, selector: string) {
  const box = await page.locator(selector).first().boundingBox();
  expect(box, selector).not.toBeNull();
  expect(box!.y, selector).toBeGreaterThanOrEqual(safeArea.top - 0.5);
  expect(box!.y + box!.height, selector).toBeLessThanOrEqual(page.viewportSize()!.height - safeArea.bottom + 0.5);
}

// The phone-* projects run each mobile spec once per Android width; this one sets its own iPhone sizes, so once is enough.
test.beforeEach(async ({ request }, info) => {
  test.skip(info.project.name !== 'phone-390', 'iPhone sizes are set by this spec itself');
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['polyforge'] }] }],
    cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
  } } })).ok()).toBe(true);
});

for (const { width, height } of [{ width: 390, height: 844 }, { width: 430, height: 932 }]) {
  test.describe(`iPhone ${width}×${height}`, () => {
    test.use({ viewport: { width, height }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: appAgent });

    test('the page knows the iPhone app as a phone app: data-shell ios, its host switcher, inside the safe area', async ({ page }, info) => {
      await insets(page);
      await iosApp(page);
      await signIn(page);
      await expect(page.locator('html')).toHaveAttribute('data-shell', 'ios');
      expect(await page.evaluate(() => {
        const app = (window as unknown as { polyforgeClient: Record<string, unknown> }).polyforgeClient;
        return { platform: app.platform, version: app.version, workstations: 'workstations' in app };
      })).toEqual({ platform: 'ios', version, workstations: false });
      // The page registered onBack (the app's 5 s 「主机页面版本较旧」 check) right after the shim's hello, then set the
      // app's theme to its own.
      expect(await messages(page)).toEqual([{ t: 'hello' }, { t: 'onBack' }, { t: 'theme', value: 'system' }]);
      // The phone apps offer the files panel and the terminal too (dev.30 M-NAV), the same on the iPhone.
      await expect(tool(page, '文件')).toBeVisible();
      await expect(tool(page, 'Shell')).toBeVisible();
      await expect(tool(page, '工单')).toBeVisible();
      // The app's saved hosts switch from the top bar's host menu (owner 12-05 「乙」, the shim's listHosts …).
      await expect(page.getByRole('banner').locator('.shell-station-menu')).toHaveCount(1);
      // The status bar and the home indicator stay clear: the page pads itself (the app lays the WKWebView under both).
      expect(await page.locator('.app-shell').evaluate(element => [getComputedStyle(element).paddingTop, getComputedStyle(element).paddingBottom]))
        .toEqual(['59px', '34px']);
      await insideSafeArea(page, '.shell-topbar');
      await fitsWidth(page);
      await shot(page, info, '01-home');
      expect(await swipe(page)).toBe(false);
      // Through the app's own shim: opening the menu asks for the saved hosts, 「添加主机…」 opens the app's list.
      const hostMenu = page.getByRole('banner').locator('.shell-station-menu');
      await hostMenu.locator('summary').click();
      await hostMenu.getByRole('button', { name: '添加主机…', exact: true }).click();
      await expect.poll(() => messages(page)).toEqual(expect.arrayContaining([{ t: 'hosts' }, { t: 'hostList' }]));
      await expect(hostMenu.getByRole('group', { name: '主机' })).toBeHidden();

      await navButton(page).click();
      await expect(rail(page)).toBeVisible();
      await expect(rail(page).getByRole('button', { name: '设置', exact: true })).toBeVisible();
      await expect(rail(page).getByRole('button', { name: 'AIHub', exact: true })).toBeVisible();
      // The drawer lies over the whole window: its content starts below the status bar.
      expect(await rail(page).evaluate(element => getComputedStyle(element).paddingTop)).toBe('59px');
      await shot(page, info, '02-session-list');
      expect(await swipe(page)).toBe(true);
      await expect(rail(page)).toBeHidden();

      await navButton(page).click();
      await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
      await expect(page.getByText('Pi 历史回答')).toBeVisible();
      await insideSafeArea(page, '.session-composer');
      await fitsWidth(page);
      await shot(page, info, '03-session');
      // From a conversation the swipe shows the session list; the next one leaves for the app's host list.
      expect(await swipe(page)).toBe(true);
      await expect(rail(page)).toBeVisible();
      expect(await swipe(page)).toBe(false);
    });

    test('the left-edge swipe closes the overlays top first: menu, dialog, drawer, panel, work item detail, data page', async ({ page }) => {
      await iosApp(page);
      await signIn(page);
      await navButton(page).click();
      await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
      await navButton(page).click();
      const more = rail(page).locator('summary[aria-label="Pi 历史 会话菜单"]');
      const menu = rail(page).getByRole('menu', { name: 'Pi 历史 会话菜单' });
      await more.click();
      await expect(menu).toBeVisible();
      expect(await swipe(page)).toBe(true);
      await expect(menu).toBeHidden();
      await more.click();
      await menu.getByRole('menuitem', { name: '删除', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: '删除会话' });
      await expect(confirm).toBeVisible();
      expect(await swipe(page)).toBe(true);
      await expect(confirm).toHaveCount(0);
      expect(await swipe(page)).toBe(true);
      await expect(rail(page)).toBeHidden();

      await tool(page, '工单').click();
      await expect(jobsPane(page)).toBeVisible();
      expect(await swipe(page)).toBe(true);
      await expect(jobsPane(page)).toBeHidden();

      // 工单 page → a work item's detail: 返回列表, then back to the conversations.
      await page.route(/\/api\/polyforge\/work-items(\/[^?]+)?\?/, route => {
        const item = { id: 'wi_fixture1', slug: 'polyforge#999', project: 'polyforge', profile: 'public', status: 'needs_input',
          goal: '验证 iPhone 上的工单详情', createdAt: '2026-11-29T11:00:00Z' };
        return route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items') ? { pairs: [], items: [item] }
          : { item: { ...item, content: '在 390–430 px 宽度下打开这张工单。' } } });
      });
      await navButton(page).click();
      await rail(page).getByRole('button', { name: '工单入口' }).click();
      const list = page.getByRole('region', { name: '工单列表', exact: true });
      const detail = page.getByRole('region', { name: '工单详情', exact: true });
      await list.getByRole('button', { name: /验证 iPhone 上的工单详情/ }).click();
      await expect(detail).toBeVisible();
      await expect(list).toBeHidden();
      expect(await swipe(page)).toBe(true);
      await expect(list).toBeVisible();
      expect(await swipe(page)).toBe(true);
      await expect(page.getByRole('main', { name: '工作' })).toHaveCount(0);
      await expect(page.getByText('Pi 历史回答')).toBeVisible();
    });

    test('a lost login: the iPhone app logs the device in again through reauth, no key prompt, no reload', async ({ page }) => {
      await iosApp(page);
      await signIn(page);
      await tool(page, '工单').click();
      const row = jobsPane(page).getByRole('button', { name: /polyforge#999/ });
      await expect(row).toBeVisible();
      await page.context().clearCookies();
      await jobsPane(page).getByRole('button', { name: /刷新.*工单/ }).click();
      await expect(row).toBeVisible();
      await expect(jobsPane(page).getByRole('alert')).toHaveCount(0);
      await expect.poll(async () => (await messages(page)).filter(message => (message as { t: string }).t === 'reauth')).toEqual([{ t: 'reauth' }]);
      await expect(prompt(page)).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { __loaded?: boolean }).__loaded)).toBe(true);
    });

    test('a device the host removed: the page says the app could not sign in, no key prompt', async ({ page }) => {
      await iosApp(page, { refuse: true });
      await signIn(page);
      await tool(page, '工单').click();
      await expect(jobsPane(page).getByRole('button', { name: /polyforge#999/ })).toBeVisible();
      await page.context().clearCookies();
      await jobsPane(page).getByRole('button', { name: /刷新.*工单/ }).click();
      await expect(jobsPane(page).getByRole('alert')).toContainText('登录已过期，App 未能重新登录主机。');
      await expect(prompt(page)).toHaveCount(0);
    });

    test('the keyboard covers the WKWebView: the page lifts the composer above it and pans WebKit\'s scroll back', async ({ page }, info) => {
      await insets(page);
      await iosApp(page);
      await signIn(page);
      await navButton(page).click();
      await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
      await composer(page).focus();
      // WebKit keeps the layout viewport, shrinks the visual one by the keyboard and pans it up to the field.
      await page.evaluate(cover => {
        const visual = window.visualViewport!;
        let pan = 120;
        const win = window as unknown as { __scrolledTop: number };
        win.__scrolledTop = 0;
        Object.defineProperty(visual, 'height', { configurable: true, get: () => window.innerHeight - cover });
        Object.defineProperty(visual, 'offsetTop', { configurable: true, get: () => pan });
        window.scrollTo = ((x: number, y: number) => {
          if (x === 0 && y === 0) { win.__scrolledTop++; pan = 0; queueMicrotask(() => visual.dispatchEvent(new Event('scroll'))); }
        }) as typeof window.scrollTo;
        visual.dispatchEvent(new Event('resize'));
      }, keyboard);
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--pf-keyboard-inset'))).toBe(`${keyboard}px`);
      expect(await page.evaluate(() => (window as unknown as { __scrolledTop: number }).__scrolledTop)).toBeGreaterThanOrEqual(1);
      // The keyboard lies over the home indicator: the larger of the two pads the page.
      expect(await page.locator('.app-shell').evaluate(element => getComputedStyle(element).paddingBottom)).toBe(`${keyboard}px`);
      const box = await page.locator('.session-composer').boundingBox();
      expect(box!.y + box!.height).toBeLessThanOrEqual(height - keyboard + 1);
      await insideSafeArea(page, '.shell-topbar');
      await shot(page, info, '04-keyboard');
      // The keyboard goes: the home indicator's inset again.
      await page.evaluate(() => {
        const visual = window.visualViewport!;
        Object.defineProperty(visual, 'height', { configurable: true, get: () => window.innerHeight });
        visual.dispatchEvent(new Event('resize'));
      });
      await expect.poll(() => page.locator('.app-shell').evaluate(element => getComputedStyle(element).paddingBottom)).toBe('34px');
    });

    test('without the bridge the user agent token still marks the iPhone app; Safari on an iPhone is a browser', async ({ page, browser }) => {
      await iosApp(page, { bridge: false });
      await signIn(page);
      await expect(page.locator('html')).toHaveAttribute('data-shell', 'ios');
      await expect(page.getByRole('banner').locator('.shell-station-menu')).toHaveCount(0);

      const safari = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width, height }, isMobile: true,
        hasTouch: true, userAgent: `${webkit} Version/18.2 Mobile/15E148 Safari/604.1` });
      const plain = await safari.newPage();
      await signIn(plain);
      await expect(plain.locator('html')).not.toHaveAttribute('data-shell');
      await expect(tool(plain, '文件')).toBeVisible();
      await expect(plain.getByRole('banner').locator('.shell-station-menu')).toHaveCount(1);
      await safari.close();
    });
  });
}
