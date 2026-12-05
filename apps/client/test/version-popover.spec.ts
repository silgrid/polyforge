// carries: apps/client/src/renderer/settings/SettingsVersionPopover.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Bundle 版本', exact: true });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** Whether focus is inside the version popover. */
const focusInside = (page: Page) => page.evaluate(() => Boolean(document.activeElement?.closest('.pf-version')));

test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.route('**/api/settings', route => route.fulfill({ json: { version: 'v0.3.0-dev.14', bundleVersion: '0.3.0-dev.19' } }));
  await page.route('**/api/settings/components', route =>
    route.fulfill({ json: { kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.20', upgradable: true } }));
});

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function open(page: Page, trigger: Locator) {
  await trigger.click();
  await expect(panel(page).getByRole('status')).toHaveText('可更新到 0.3.0-dev.20');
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
  await panel(page).getByRole('button', { name: '检查更新', exact: true }).focus();
  await page.keyboard.press('Escape');
  await closed(page, trigger);
  await expect(trigger).toBeFocused();
  // The window loses focus (another app, an iframe).
  await open(page, trigger);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await closed(page, trigger);
  // A click on its own text keeps it open.
  await open(page, trigger);
  await panel(page).locator('.pf-version-number').click();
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

test('Settings → 主机\'s version popover closes on a click outside, its button, Tab, Esc and the window losing focus @host30', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '此主机', exact: true }).click();
  const trigger = settings(page).locator('button[aria-haspopup="dialog"]', { hasText: '检查 Bundle 更新' });
  await open(page, trigger);
  await settings(page).getByRole('heading', { name: '设置', exact: true }).click();
  await closed(page, trigger);
  await open(page, trigger);
  await trigger.click();
  await closed(page, trigger);
  // The popover is this page's last control (设置 has no footer since dev.30): Tab past it leaves the page, the popover
  // closes, and focus goes back to its button (no other control took it).
  await open(page, trigger);
  await page.keyboard.press('Tab');
  expect(await focusInside(page)).toBe(true);
  for (let i = 0; i < 12 && await focusInside(page); i++) await page.keyboard.press('Tab');
  await closed(page, trigger);
  expect(await focusInside(page)).toBe(false);
  // Esc closes the popover alone: Settings stays open and its button takes focus.
  await open(page, trigger);
  await page.keyboard.press('Escape');
  await closed(page, trigger);
  await expect(trigger).toBeFocused();
  await expect(settings(page)).toBeVisible();
  await open(page, trigger);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await closed(page, trigger);
  await expect(settings(page)).toBeVisible();
});

test('a newer release that needs a newer host image (blocked: base-required) offers no 更新: 「需要先更新镜像」 and the way to the image row @host30', async ({ page }) => {
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.27', upgradable: false, blocked: 'base-required', requiredBase: 2,
    blockedMessage: '0.3.0-dev.27 需要 base level 2 的主机镜像，请先在 设置 → 常规 → 主机 →「镜像版本」更新镜像。',
  } }));
  await signIn(page);
  const trigger = rail(page).locator('.shell-brand-button');
  await trigger.click();
  await expect(panel(page).getByRole('status')).toHaveText('有新版本 0.3.0-dev.27，需要先更新镜像');
  await expect(panel(page).getByRole('note')).toHaveText('需 base level 2 的镜像：先在「镜像版本」更新。');
  await expect(panel(page).getByRole('button', { name: '前往镜像设置', exact: true })).toBeVisible();
  await expect(panel(page).getByRole('button', { name: /^更新/ })).toHaveCount(0);
  // Another code: the host's own sentence, still no in-app update.
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.27', upgradable: false, blocked: 'held-by-owner',
    blockedMessage: '0.3.0-dev.27 暂时不能在应用内更新（held-by-owner）。',
  } }));
  await panel(page).getByRole('button', { name: '检查更新', exact: true }).click();
  await expect(panel(page).getByRole('status')).toHaveText('有新版本 0.3.0-dev.27，暂时不能在应用内更新');
  await expect(panel(page).getByRole('note')).toHaveText('0.3.0-dev.27 暂时不能在应用内更新（held-by-owner）。');
  await expect(panel(page).getByRole('button', { name: /^更新/ })).toHaveCount(0);
});

/** The lines a text takes (its own text nodes only, an icon beside it is no line) and whether it is cut. */
const textLines = (locator: Locator) => locator.evaluate(el => {
  const tops = new Set<number>();
  for (const node of el.childNodes) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
  }
  return { lines: tops.size, cut: el.scrollWidth > el.clientWidth };
});

test('the popover is 10% narrower than its former 272 px, and its texts keep one line each (owner 2026-12-03) @host30', async ({ page }) => {
  await page.route('**/api/settings', route => route.fulfill({ json: { version: 'v0.3.0-dev.28', bundleVersion: '0.3.0-dev.28',
    bundlePreviousVersion: '0.3.0-dev.27' } }));
  let latest = '0.3.0-dev.28';
  await page.route('**/api/settings/components', route => route.fulfill({ json: { kind: 'bundle', current: '0.3.0-dev.28', latest,
    upgradable: latest !== '0.3.0-dev.28' } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const trigger = rail(page).locator('.shell-brand-button');
  await trigger.click();
  await expect(panel(page).getByRole('status')).toHaveText('已是最新版本');
  await panel(page).locator('.pf-version-rollback summary').click();
  await expect(panel(page).getByText('通过主机安装渠道执行回退。', { exact: true })).toBeVisible();
  const width = (await panel(page).boundingBox())!.width;
  expect(Math.abs(width - 272 * 0.9), `width ${width}`).toBeLessThanOrEqual(1);
  const texts = ['.pf-version-head h2', '.pf-version-number strong', '.pf-version-line', '.pf-version-releases',
    '.pf-version-rollback summary span', '.pf-version-rollback > p:nth-of-type(1)', '.pf-version-rollback > p:nth-of-type(2)'];
  for (const selector of texts) expect(await textLines(panel(page).locator(selector)), selector).toEqual({ lines: 1, cut: false });
  await expect(panel(page).locator('.pf-version-rollback > p')).toHaveText(['上一版本 0.3.0-dev.27。', '通过主机安装渠道执行回退。']);
  expect(await panel(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // An update on offer: 「可更新到 X」 and 更新 fit as well.
  latest = '0.3.0-dev.29';
  await panel(page).getByRole('button', { name: '检查更新', exact: true }).click();
  await expect(panel(page).getByRole('status')).toHaveText('可更新到 0.3.0-dev.29');
  for (const selector of ['.pf-version-number strong', '.pf-version-line'])
    expect(await textLines(panel(page).locator(selector)), selector).toEqual({ lines: 1, cut: false });
  await expect(panel(page).getByRole('button', { name: '更新到 0.3.0-dev.29', exact: true })).toBeVisible();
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
