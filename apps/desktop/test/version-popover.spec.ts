// carries: apps/desktop/src/renderer/settings/SettingsVersionPopover.tsx, apps/desktop/src/renderer/BrandVersion.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Polyforge', exact: true });
const row = (page: Page, label: string) => panel(page).locator('.pf-version-row').filter({ hasText: label });
/** Whether focus is inside the version popover. */
const focusInside = (page: Page) => page.evaluate(() => Boolean(document.activeElement?.closest('.pf-version')));

test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.route('**/api/version', route => route.fulfill({ json: { version: '0.3.0-dev.19', minClient: '0.3.0-dev.1' } }));
});

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function open(page: Page, trigger: Locator) {
  await trigger.click();
  await expect(panel(page).getByText('客户端版本', { exact: true })).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
}

async function closed(page: Page, trigger: Locator) {
  await expect(panel(page)).toBeHidden();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
}

/** Tab through the popover and out of it: focus moves on to the next control, and the popover closes. */
async function tabOut(page: Page, trigger: Locator) {
  await page.keyboard.press('Tab');
  expect(await focusInside(page)).toBe(true);
  for (let i = 0; i < 12 && await focusInside(page); i++) await page.keyboard.press('Tab');
  await closed(page, trigger);
  expect(await focusInside(page)).toBe(false);
  await expect(trigger).not.toBeFocused();
}

test('the brand\'s version popover closes on a click outside, its button, Tab, Esc, the terminal and the window losing focus', async ({ page }) => {
  await signIn(page);
  const trigger = rail(page).locator('.shell-brand-button');
  // A click on the session area, on the toolbar, and on another panel's button.
  await open(page, trigger);
  await expect(row(page, '客户端版本').locator('code')).toHaveText('0.3.0-dev.19');
  await expect(row(page, '当前主机版本').locator('code')).toHaveText('0.3.0-dev.19');
  await page.getByRole('heading', { name: '选择会话' }).click();
  await closed(page, trigger);
  await open(page, trigger);
  await page.locator('.shell-topbar').click({ position: { x: 200, y: 10 } });
  await closed(page, trigger);
  await open(page, trigger);
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '终端', exact: true }).click();
  await closed(page, trigger);
  // A click into the terminal, which takes focus into its own textarea.
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByRole('status')).toHaveText('已连接');
  await open(page, trigger);
  await shell.locator('.xterm-screen').click();
  await closed(page, trigger);
  // Its button again.
  await open(page, trigger);
  await trigger.click();
  await closed(page, trigger);
  // Tab moves focus out of it.
  await open(page, trigger);
  await tabOut(page, trigger);
  // Esc hands focus back to its button.
  await open(page, trigger);
  await panel(page).getByRole('button', { name: '复制客户端版本', exact: true }).focus();
  await page.keyboard.press('Escape');
  await closed(page, trigger);
  await expect(trigger).toBeFocused();
  // The window loses focus (another app, an iframe).
  await open(page, trigger);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await closed(page, trigger);
  // A click on its own text keeps it open.
  await open(page, trigger);
  await panel(page).locator('.pf-version-head h2').click();
  await expect(panel(page)).toBeVisible();
});

test('in the Mac app the toolbar and brand rows stop moving the window while the popover is open, so a click there reaches the page', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { polyforgeClient: {
    windowChrome: { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false, onFullScreenChange: () => () => undefined },
    setThemeSource: () => undefined, state: async () => ({}), check: async () => ({}), install: async () => ({}), onChange: () => () => undefined,
  } }));
  await signIn(page);
  const region = (selector: string) => page.locator(selector).evaluate(node => getComputedStyle(node).getPropertyValue('-webkit-app-region'));
  const trigger = rail(page).locator('.shell-brand-button');
  expect([await region('.shell-topbar'), await region('.shell-brand')]).toEqual(['drag', 'drag']);
  await open(page, trigger);
  expect([await region('.shell-topbar'), await region('.shell-brand')]).toEqual(['no-drag', 'no-drag']);
  await page.locator('.shell-topbar').click({ position: { x: 200, y: 10 } });
  await closed(page, trigger);
  expect([await region('.shell-topbar'), await region('.shell-brand')]).toEqual(['drag', 'drag']);
});

test('under the brand it starts at the brand\'s left edge and keeps 8 px inside the window, by the width the stylesheet gives it, desktop and 390 px @host30', async ({ page }) => {
  await signIn(page);
  const trigger = rail(page).locator('.shell-brand-button');
  for (const viewport of [{ width: 1100, height: 740 }, { width: 390, height: 800 }]) {
    await page.setViewportSize(viewport);
    // At 390 px the rail is a drawer behind 「会话导航」.
    const drawer = page.getByRole('button', { name: '会话导航', exact: true });
    if (await drawer.isVisible()) await drawer.click();
    for (const left of [40, viewport.width - 60]) {
      // The brand moved to where it stands: near the left edge, then near the right one, where the window clamps it.
      await trigger.evaluate((node, at) => { Object.assign((node as HTMLElement).style, { position: 'fixed', left: `${at}px`, top: '60px', zIndex: '1000' }); }, left);
      await open(page, trigger);
      const button = (await trigger.boundingBox())!;
      const box = (await panel(page).boundingBox())!;
      const where = `${viewport.width} px, brand at ${button.x}`;
      expect(Math.abs(box.width - Math.min(245, viewport.width - 16)), `${where}: width ${box.width}`).toBeLessThanOrEqual(1);
      if (button.x + box.width <= viewport.width - 8) expect(Math.abs(box.x - button.x), `${where}: under the brand`).toBeLessThanOrEqual(1);
      else expect(Math.abs(box.x + box.width - (viewport.width - 8)), `${where}: 8 px inside the window`).toBeLessThanOrEqual(1);
      await trigger.click();
      await closed(page, trigger);
    }
  }
});

test('in the Mac app the popover shows the app\'s version and the host\'s, each with 复制, and no update row, release link or brand mark', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { copied, polyforgeClient: {
      version: '1.4.0',
      setThemeSource: () => undefined,
      appUpdate: { state: async () => '0.3.0-beta.2', onChange: () => () => undefined, check: async () => { throw new Error('check must not be called'); } },
    } });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  });
  await signIn(page);
  const version = rail(page).locator('.shell-brand small');
  await expect(version).toHaveText('0.3.0-dev.19');
  await expect(rail(page).locator('.shell-brand-news')).toHaveCount(0);
  const trigger = rail(page).locator('.shell-brand-button');
  await expect(trigger).not.toHaveAttribute('aria-description', /.+/);
  await trigger.click();
  await expect(panel(page).getByRole('link', { name: '查看发布' })).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: '安装…', exact: true })).toHaveCount(0);
  await expect(panel(page).getByText('Polyforge 应用 0.3.0-beta.2 可以安装了', { exact: true })).toHaveCount(0);
  await expect(row(page, '客户端版本').locator('code')).toHaveText('1.4.0');
  await expect(row(page, '当前主机版本').locator('code')).toHaveText('0.3.0-dev.19');
  await row(page, '客户端版本').getByRole('button', { name: '复制客户端版本', exact: true }).click();
  await expect(row(page, '客户端版本').getByRole('status')).toHaveText('已复制');
  await row(page, '当前主机版本').getByRole('button', { name: '复制当前主机版本', exact: true }).click();
  await expect(row(page, '当前主机版本').getByRole('status')).toHaveText('已复制');
  expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual(['1.4.0', '0.3.0-dev.19']);
});

test('a refused copy says 复制失败 and keeps the popover open', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
    document.execCommand = () => false;
  });
  await signIn(page);
  const trigger = rail(page).locator('.shell-brand-button');
  await trigger.click();
  const clientRow = row(page, '客户端版本');
  await clientRow.getByRole('button', { name: '复制客户端版本', exact: true }).click();
  await expect(clientRow.getByRole('status')).toHaveText('复制失败');
  await expect(panel(page)).toBeVisible();
});
