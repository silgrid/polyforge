// carries: apps/client/src/renderer/settings/SettingsVersionPopover.tsx, apps/client/src/renderer/settings/SettingsHostUpdateChannel.tsx, apps/client/src/renderer/update-watch.ts, apps/client/src/renderer/BrandVersion.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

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
  await goToSettings(page, '此主机');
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

test('the Bundle popover reads the host channel but never edits it; this host owns the independent selector @host30', async ({ page }) => {
  let view = { dev: true, channel: 'rc', choices: ['release', 'rc', 'dev'] };
  const writes: unknown[] = [];
  await page.route('**/api/settings/host-info', async route => {
    if (route.request().method() === 'POST') {
      const change = route.request().postDataJSON() as { channel: string };
      writes.push(change);
      view = { ...view, ...change };
    }
    await route.fulfill({ json: view });
  });
  await signIn(page);
  await rail(page).locator('.shell-brand-button').click();
  await expect(panel(page).getByText('更新频道：预览版')).toBeVisible();
  await expect(panel(page).getByRole('combobox')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  const selector = settings(page).getByRole('combobox', { name: '更新频道' });
  await expect(selector).toHaveValue('rc');
  await expect(settings(page).getByRole('switch', { name: '开发版' })).toBeChecked();
  await selector.selectOption('dev');
  await expect(selector).toHaveValue('dev');
  expect(writes).toEqual([{ channel: 'dev' }]);
  await settings(page).getByRole('button', { name: '检查 Bundle 更新' }).click();
  await expect(panel(page).getByText('更新频道：开发版')).toBeVisible();
  await expect(panel(page).getByRole('combobox')).toHaveCount(0);
});

test('a 开发版 host lists three channels, any other two; turning 开发版 off is the host\'s answer @host30', async ({ page }) => {
  let view = { dev: true, channel: 'dev', choices: ['release', 'rc', 'dev'] };
  await page.route('**/api/settings/host-info', async route => {
    if (route.request().method() === 'POST' && (route.request().postDataJSON() as { dev?: boolean }).dev === false) {
      view = { dev: false, channel: 'rc', choices: ['release', 'rc'] };
    }
    await route.fulfill({ json: view });
  });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  const selector = settings(page).getByRole('combobox', { name: '更新频道' });
  await expect(selector.locator('option')).toHaveText(['正式版', '预览版', '开发版']);
  // The switch shows what the host saved: it turns off once the host answered.
  await settings(page).getByRole('switch', { name: '开发版' }).click();
  await expect(selector).toHaveValue('rc');
  await expect(selector.locator('option')).toHaveText(['正式版', '预览版']);
  await expect(settings(page).getByRole('switch', { name: '开发版' })).not.toBeChecked();
});

test('saving the host channel clears the old background answer and the next check reads the new channel @host30', async ({ page }) => {
  let channel = 'rc';
  const checks: string[] = [];
  await page.route('**/api/settings/host-info', async route => {
    if (route.request().method() === 'POST') channel = (route.request().postDataJSON() as { channel: string }).channel;
    await route.fulfill({ json: { dev: false, channel, choices: ['release', 'rc'] } });
  });
  await page.route('**/api/settings/components', async route => {
    checks.push(channel);
    await route.fulfill({ json: { kind: 'bundle', current: '0.3.0-dev.19', latest: channel === 'rc' ? '0.3.0-dev.20' : '0.3.0-dev.19',
      upgradable: channel === 'rc' } });
  });
  await signIn(page);
  await expect(rail(page).locator('.shell-brand-news')).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  await settings(page).getByRole('combobox', { name: '更新频道' }).selectOption('release');
  await expect(rail(page).locator('.shell-brand-news')).toHaveCount(0);
  await settings(page).getByRole('button', { name: '检查 Bundle 更新' }).click();
  await expect(panel(page).getByText('更新频道：正式版')).toBeVisible();
  await expect(panel(page).getByRole('status')).toHaveText('已是最新版本');
  expect(checks).toContain('release');
});

test('host channel refuses a failed save and keeps what the host holds @host30', async ({ page }) => {
  let view = { dev: false, channel: 'rc', choices: ['release', 'rc'] };
  let fail = true;
  await page.route('**/api/settings/host-info', async route => {
    if (route.request().method() === 'POST') {
      if (fail) return route.fulfill({ status: 409, json: { message: '频道保存失败' } });
      view = { ...view, channel: (route.request().postDataJSON() as { channel: string }).channel };
    }
    return route.fulfill({ json: view });
  });
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  const selector = settings(page).getByRole('combobox', { name: '更新频道' });
  await expect(selector).toHaveValue('rc');
  await selector.selectOption('release');
  await expect(settings(page).getByRole('alert').filter({ hasText: /HTTP 409/ })).toBeVisible();
  await expect(selector).toHaveValue('rc');
  fail = false;
  await selector.selectOption('release');
  await expect(selector).toHaveValue('release');
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  await expect(settings(page).getByRole('combobox', { name: '更新频道' })).toHaveValue('release');
});

test('the host\'s download reads 「正在下载 X」, then 「X 已下载，可更新」; no room reads why @host30', async ({ page }) => {
  let staged = 'downloading';
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.20', upgradable: true, channel: 'rc',
    ...(staged === 'none' ? { space: { needBytes: 900_000_000, availableBytes: 100_000_000 } } : { staged }) } }));
  await signIn(page);
  await rail(page).locator('.shell-brand-button').click();
  await expect(panel(page).getByRole('status')).toHaveText('正在下载 0.3.0-dev.20');
  // 「更新到 X」 stays: pressed now, the host switches once its download is done.
  await expect(panel(page).getByRole('button', { name: '更新到 0.3.0-dev.20' })).toBeVisible();
  staged = 'ready';
  await panel(page).getByRole('button', { name: '检查更新' }).click();
  await expect(panel(page).getByRole('status')).toHaveText('0.3.0-dev.20 已下载，可更新');
  await expect(panel(page).getByRole('button', { name: '更新到 0.3.0-dev.20' })).toBeVisible();
  // No room on the state volume: the host did not download it, and says so.
  staged = 'none';
  await panel(page).getByRole('button', { name: '检查更新' }).click();
  await expect(panel(page).getByRole('status')).toHaveText('0.3.0-dev.20 没有下载：状态卷剩余空间不够');
});

test('a host without an update image has no channel selector or popover channel @host30', async ({ page }) => {
  await page.route('**/api/settings/host-info', route => route.fulfill({ json: { dev: null, channel: null, choices: [] } }));
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  await expect(settings(page).getByRole('combobox', { name: '更新频道' })).toHaveCount(0);
  await expect(settings(page).getByRole('switch', { name: '开发版' })).toHaveCount(0);
  await settings(page).getByRole('button', { name: '检查 Bundle 更新' }).click();
  await expect(panel(page).getByText(/更新频道/)).toHaveCount(0);
});

test('a newer release that needs a newer host image (blocked: base-required) offers no 更新: 「需要先更新镜像」 and the way to the image row @host30', async ({ page }) => {
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.27', upgradable: false, blocked: 'base-required', requiredBase: 2,
    blockedMessage: '0.3.0-dev.27 需要 base level 2 的主机镜像，请先在 设置 › 主机 › 此主机 ›「镜像版本」更新镜像。',
  } }));
  // A rail of 224 px has room for these two long versions beside the desktop's 34.5 px icon; a narrower one keeps 「A ↑」.
  await page.setViewportSize({ width: 1440, height: 800 });
  await signIn(page);
  // Marked as any newer Bundle (polyforge#313): the popover says what comes first.
  await expect(rail(page).locator('.shell-brand small')).toHaveText('0.3.0-dev.19 · dev.27 ↑');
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

// The newer-version mark: in the background, without the popover, the page reads the host's
// last Bundle check once it is connected, then every 10 minutes while it shows (a failed read again after 10 minutes); the
// host checks its channels by itself (launcher/prefetch.mjs). The answer is shared
// by the host's other tabs (localStorage). A newer Bundle marks the brand's version line 「A · B ↑」 in amber (B without
// the base version they share), only 「A ↑」 where the rail is too narrow; a failed check, offline or a channel out of
// reach, marks nothing and says nothing.
const mark = (page: Page) => rail(page).locator('.shell-brand-news');
const watchKey = 'pf.updateWatch.bundle';

test('a newer Bundle marks the brand without opening it: 「A · B ↑」 in amber, only 「A ↑」 on a narrow rail', async ({ page }) => {
  const checks: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/settings/components') checks.push(request.method()); });
  await signIn(page);
  await expect(mark(page)).toBeVisible();
  // A rail wide enough for the whole line (the user's width; 184–224 px by default, 176–340 by hand).
  const railWidth = (width: number) => page.locator('.app-shell').evaluate((element, value) => {
    (element as HTMLElement).style.setProperty('--shell-rail-width', `${value}px`);
  }, width);
  await railWidth(260);
  const version = rail(page).locator('.shell-brand small');
  await expect(version).toHaveText('0.3.0-dev.19 · dev.20 ↑');
  expect(checks).toEqual(['GET']);
  const trigger = rail(page).locator('.shell-brand-button');
  // Its name stays the installed version; the news is its description.
  await expect(trigger).toHaveAccessibleName('Bundle 版本 0.3.0-dev.19');
  await expect(trigger).toHaveAccessibleDescription('可更新到 0.3.0-dev.20');
  const amber = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--amber)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });
  expect(await mark(page).evaluate(element => getComputedStyle(element).color)).toBe(amber);
  // The narrowest rail (176 px): the new version leaves the line, the arrow stays, nothing is cut.
  await railWidth(176);
  await expect(rail(page).locator('.shell-brand-news-version')).toBeHidden();
  await expect(mark(page)).toBeVisible();
  await expect(version).toHaveText('0.3.0-dev.19 ↑');
  expect(await version.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await railWidth(340);
  await expect(version).toHaveText('0.3.0-dev.19 · dev.20 ↑');
  // The popover's own check refreshes the mark: up to date, no mark.
  await page.route('**/api/settings/components', route =>
    route.fulfill({ json: { kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.19', upgradable: false } }));
  await trigger.click();
  await expect(panel(page).getByRole('status')).toHaveText('已是最新版本');
  await expect(mark(page)).toHaveCount(0);
  await expect(version).toHaveText('0.3.0-dev.19');
});

test('the background read comes again after 10 minutes, a second tab takes the first one\'s answer, and a failed read marks nothing', async ({ page, context }) => {
  await page.unrouteAll();
  await context.clock.install();
  const checks: string[] = [];
  context.on('request', request => { if (new URL(request.url()).pathname === '/api/settings/components') checks.push(request.method()); });
  let answer: 'newer' | 'latest' | 'down' = 'latest';
  await context.route('**/api/settings', route => route.fulfill({ json: { version: 'v0.3.0-dev.14', bundleVersion: '0.3.0-dev.19' } }));
  await context.route('**/api/settings/components', route => answer === 'down'
    ? route.fulfill({ status: 502, json: { error: 'Bad gateway' } })
    : route.fulfill({ json: { kind: 'bundle', current: '0.3.0-dev.19', latest: answer === 'newer' ? '0.3.0-dev.20' : '0.3.0-dev.19',
      upgradable: answer === 'newer' } }));
  await signIn(page);
  await expect.poll(() => checks.length).toBe(1);
  await expect(mark(page)).toHaveCount(0);
  // Nine minutes on: not yet.
  answer = 'newer';
  await context.clock.fastForward('00:09:00');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(200);
  expect(checks).toHaveLength(1);
  // Ten: once more, and the mark shows.
  await context.clock.fastForward('00:01:01');
  await expect(mark(page)).toBeVisible();
  expect(checks).toHaveLength(2);
  const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), watchKey);
  expect(stored.report).toMatchObject({ current: '0.3.0-dev.19', latest: '0.3.0-dev.20' });
  // Another tab of this host shows the mark from that answer, without a check of its own.
  const other = await context.newPage();
  await other.goto('/');
  await expect(mark(other)).toBeVisible();
  expect(checks).toHaveLength(2);
  await other.close();
  // The host without an answer ten minutes later: no mark and no message.
  answer = 'down';
  await context.clock.fastForward('00:10:01');
  await expect.poll(() => checks.length).toBe(3);
  await expect(mark(page)).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('.pf-toast, [role="status"].toast')).toHaveCount(0);
  // A failed read comes again after 10 minutes.
  answer = 'newer';
  await context.clock.fastForward('00:10:01');
  await expect(mark(page)).toBeVisible();
  expect(checks).toHaveLength(4);
});

test('an answer for another installed version (the host was just updated) waits 10 minutes, it never reads in a loop', async ({ page, context }) => {
  await context.clock.install();
  const checks: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/settings/components') checks.push(request.method()); });
  await page.addInitScript(key => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(key, JSON.stringify({ checkedAt: Date.now(),
      report: { kind: 'bundle', current: '0.3.0-dev.18', latest: '0.3.0-dev.20', upgradable: true } }));
  }, watchKey);
  await signIn(page);
  await context.clock.fastForward('00:00:05');
  await page.waitForTimeout(300);
  await context.clock.fastForward('00:00:05');
  await page.waitForTimeout(300);
  expect(checks).toEqual([]);
  await expect(mark(page)).toHaveCount(0);
  await context.clock.fastForward('00:30:01');
  await expect(mark(page)).toBeVisible();
  expect(checks).toEqual(['GET']);
});

/** The Mac app's bridge: its own newer version (`appUpdate`), and what the page asked of it. */
async function macApp(page: Page, version: string | null) {
  await page.addInitScript(initial => {
    const listeners = new Set<(version: string | null) => void>();
    const calls: string[] = [];
    Object.assign(window, {
      appCalls: calls,
      appNews: (next: string | null) => { for (const listener of listeners) listener(next); },
      polyforgeClient: {
        setThemeSource: () => undefined,
        appUpdate: {
          state: async () => initial,
          onChange: (listener: (version: string | null) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
          check: async () => { calls.push('check'); },
        },
      },
    });
  }, version);
}

test('in the Mac app a newer app marks the brand too, and the popover offers 「安装…」, the menu\'s own 「检查更新…」', async ({ page }) => {
  await page.route('**/api/settings/components', route =>
    route.fulfill({ json: { kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.19', upgradable: false } }));
  await macApp(page, '0.3.0-beta.2');
  await signIn(page);
  const version = rail(page).locator('.shell-brand small');
  await expect(version).toHaveText('0.3.0-dev.19 ↑');
  const trigger = rail(page).locator('.shell-brand-button');
  await expect(trigger).toHaveAccessibleDescription('Polyforge 应用 0.3.0-beta.2 可以安装了');
  await trigger.click();
  await expect(panel(page).getByRole('status')).toHaveText('已是最新版本');
  const app = panel(page).locator('.pf-version-app');
  await expect(app).toContainText('Polyforge 应用 0.3.0-beta.2 可以安装了');
  await app.getByRole('button', { name: '安装…', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { appCalls: string[] }).appCalls)).toEqual(['check']);
  await page.keyboard.press('Escape');
  // The app learns it is up to date (installed, or the menu's check said so): the mark goes.
  await page.evaluate(() => (window as unknown as { appNews: (version: string | null) => void }).appNews(null));
  await expect(rail(page).locator('.shell-brand-news')).toHaveCount(0);
  await expect(version).toHaveText('0.3.0-dev.19');
  await trigger.click();
  await expect(panel(page).locator('.pf-version-app')).toHaveCount(0);
});
