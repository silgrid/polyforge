// carries: apps/client/src/renderer/desktop-surfaces.css, apps/client/src/renderer/settings-view.css, apps/client/src/renderer/ui/window-chrome.ts, apps/client/src/renderer/ui/theme.ts, apps/client/src/renderer/main.tsx, apps/client/src/renderer/style.css, apps/client/src/renderer/app-shell.css, apps/client/src/renderer/client-state.ts, apps/client/src/shared/client-app-bridge.ts, apps/client/src/renderer/ThemeMenu.tsx, apps/client/src/renderer/SessionRows.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { themeButton } from './theme-mist-fixture.ts';
import { centre, regionAt } from './app-region.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const style = (page: Page, selector: string, property: string) =>
  page.locator(selector).first().evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

test.use({ viewport: { width: 1440, height: 900 } });

/**
 * The Electron bridge as the Mac app's preload exposes it; `windowChrome` only in an app with an inset title bar.
 * `window.fullScreen(on)` plays the window entering or leaving full screen; `window.themeSources` records
 * setThemeSource calls.
 */
async function desktopBridge(page: Page, windowChrome?: Record<string, unknown>) {
  await page.addInitScript(chrome => {
    const state = { version: '0.3.0', available: false, phase: 'idle' };
    const listeners = new Set<(fullScreen: boolean) => void>();
    const themeSources: string[] = [];
    Object.assign(window, {
      themeSources,
      fullScreen: (on: boolean) => { for (const listener of listeners) listener(on); },
      polyforgeClient: {
        ...(chrome === undefined ? {} : { windowChrome: { ...chrome, onFullScreenChange: (listener: (fullScreen: boolean) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        } } }),
        setThemeSource: (theme: string) => { themeSources.push(theme); },
        state: async () => state, check: async () => state, install: async () => state, onChange: () => () => undefined,
      },
    });
  }, windowChrome);
}
const themeSources = (page: Page) => page.evaluate(() => (window as unknown as { themeSources: string[] }).themeSources);

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('a browser or an older app keeps the plain title area', async ({ page }) => {
  await desktopBridge(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: '设置主机', exact: true })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-titlebar');
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('12px');
  expect(await style(page, '.shell-topbar', '-webkit-app-region')).toBe('none');
});

// A desktop's session list (owner 12-06, polyforge#313, after pi-web): a session row 44 px with 2 px between rows, a
// workspace row 36 px; the workspace's name bold and always in the text colour, a session's title in the regular weight
// and the text colour (600 when it is the current one), its time line 11 px. The phone's drawer has its own (touch)
// sizes (mobile-chrome-height.spec.ts).
test('a desktop\'s session rows are 44 px, 2 px apart, its workspace rows 36 px, a workspace\'s name bolder than a session\'s title', async ({ page }) => {
  await signIn(page);
  const rows = rail(page).locator('.shell-session-item');
  await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(2);
  const [first, second] = await rows.evaluateAll(items => items.slice(0, 2).map(item => item.getBoundingClientRect()));
  expect(Math.round(second.top - first.bottom)).toBe(2);
  expect(Math.round(first.height)).toBe(44);
  const workspace = rail(page).locator('.shell-workspace .shell-directory-toggle').first();
  expect(Math.round((await workspace.boundingBox())!.height)).toBe(36);
  const weight = (locator: typeof workspace, selector: string) =>
    locator.evaluate((element, inner) => getComputedStyle(element.querySelector(inner) ?? element).fontWeight, selector);
  const css = (locator: typeof workspace, selector: string, name: string) =>
    locator.evaluate((element, [inner, property]) => getComputedStyle(element.querySelector(inner!) ?? element).getPropertyValue(property!), [selector, name]);
  // This window is a 普通屏 (device scale 1): bold shows as 600 there, the regular weight as 400 (ui-type.spec.ts).
  expect(await weight(workspace, '.shell-workspace-name')).toBe('600');
  // Sizes at the design's 12 for a title: the name 13, the time line 11 (the 界面字号 scales all three alike).
  const session = rail(page).locator('.shell-session-row').first();
  const size = async (locator: typeof workspace, selector: string) => parseFloat(await css(locator, selector, 'font-size'));
  const unit = await size(session, '.shell-session-title') / 12;
  expect(await size(workspace, '.shell-workspace-name')).toBeCloseTo(13 * unit, 2);
  expect(await size(session, '.shell-session-meta')).toBeCloseTo(11 * unit, 2);
  expect(await weight(session, '.shell-session-title')).toBe('400');
  const text = await page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--text'));
  const colour = (locator: typeof workspace, selector: string) => locator.evaluate((element, [inner, token]) => {
    const probe = document.createElement('span');
    probe.style.color = token!;
    document.body.append(probe);
    const wanted = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(element.querySelector(inner!) ?? element).color === wanted;
  }, [selector, text]);
  expect(await colour(session, '.shell-session-title')).toBe(true);
  expect(await colour(workspace, '.shell-workspace-name')).toBe(true);
});

// A sidebar row lights up as one: under the pointer or with keyboard focus anywhere in it, the whole row — its count, 「⋯」
// and 「+」 too — takes --nav-hover, and the 「⋯」 or 「+」 under the pointer adds --nav-hover-layer of its own. Both are
// theme tokens, the row's further from the rail than a control's --hover, in the light and the dark theme alike.
test('a sidebar row lights up whole under the pointer or keyboard focus, its 「⋯」 and 「+」 a layer above, deeper than a control\'s hover', async ({ page }) => {
  test.setTimeout(60_000);
  const clear = 'rgba(0, 0, 0, 0)';
  const bg = (locator: ReturnType<Page['locator']>) => locator.evaluate(element => getComputedStyle(element).backgroundColor);
  const token = (name: string) => page.evaluate(variable => {
    const probe = document.createElement('span');
    probe.style.background = `var(${variable})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  }, name);
  const channels = (value: string) => value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
  const distance = (a: string, b: string) => channels(a).reduce((sum, channel, i) => sum + Math.abs(channel - channels(b)[i]), 0);
  const away = () => page.mouse.move(1000, 700);
  await signIn(page);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    const [row, layer, hover, sub] = await Promise.all(['--nav-hover', '--nav-hover-layer', '--hover', '--sub'].map(token));
    expect(distance(row, sub), scheme).toBeGreaterThan(distance(hover, sub));
    expect(layer, scheme).not.toBe(clear);

    const head = rail(page).locator('.shell-directory-head').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') });
    const toggle = head.locator('.shell-directory-toggle');
    const menu = head.locator('summary');
    const plus = head.getByRole('button', { name: '在 work 新建会话', exact: true });
    await away();
    expect(await bg(head), scheme).toBe(clear);
    await toggle.hover();
    expect(await bg(head), scheme).toBe(row);
    for (const part of [toggle, menu, plus]) expect(await bg(part), scheme).toBe(clear);
    for (const control of [menu, plus]) {
      await control.hover();
      expect(await bg(head), scheme).toBe(row);
      expect(await bg(control), scheme).toBe(layer);
    }
    await away();
    await toggle.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(toggle).toBeFocused();
    expect(await bg(head), scheme).toBe(row);

    const heading = rail(page).locator('.shell-projects-heading').first();
    await heading.locator('.shell-section-toggle').hover();
    expect(await bg(heading), scheme).toBe(row);
    expect(await bg(heading.locator('.shell-section-toggle')), scheme).toBe(clear);

    const item = rail(page).locator('.shell-session-item').filter({ has: page.locator('summary[aria-label="Pi 历史 会话菜单"]') });
    const session = item.locator('.shell-session-row');
    const sessionMenu = item.locator('summary');
    await session.hover();
    expect(await bg(item), scheme).toBe(row);
    expect(await bg(session), scheme).toBe(clear);
    await sessionMenu.hover();
    expect(await bg(item), scheme).toBe(row);
    expect(await bg(sessionMenu), scheme).toBe(layer);
    await away();
    await session.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(session).toBeFocused();
    expect(await bg(item), scheme).toBe(row);
    await page.keyboard.press('Tab');
    await expect(sessionMenu).toBeFocused();
    expect(await bg(item), scheme).toBe(row);
    await page.locator('body').click({ position: { x: 1000, y: 700 } });
  }
});

test('the Mac app\'s inset title bar moves the window by the toolbar and leaves the traffic lights their width', async ({ page }) => {
  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false });
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-titlebar', 'inset');
  expect(await style(page, 'html', '--titlebar-inset')).toBe('78px');
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('78px');
  expect((await page.locator('.shell-brand-mark').boundingBox())!.x).toBeGreaterThanOrEqual(78);
  // The traffic lights centre in the brand block's top 48px (main/window-chrome.ts y 16), and so do its mark and name; the
  // block itself reaches the session tab bar's bottom line (42 + 32); the toolbar beside it is 42px.
  expect((await page.locator('.shell-brand').boundingBox())!.height).toBe(74);
  const mark = (await page.locator('.shell-brand-mark').boundingBox())!;
  expect(Math.abs(mark.y + mark.height / 2 - 24)).toBeLessThanOrEqual(1);
  expect((await page.locator('.shell-topbar').boundingBox())!.height).toBe(42);
  expect(await style(page, '.shell-topbar', '-webkit-app-region')).toBe('drag');
  // The brand row is only the mark, so it moves the window too; every control in the toolbar stays clickable.
  expect(await style(page, '.shell-brand', '-webkit-app-region')).toBe('drag');
  for (const selector of ['.shell-topbar button', '.shell-topbar summary']) {
    expect(await style(page, selector, '-webkit-app-region'), selector).toBe('no-drag');
  }
  await page.locator('.shell-station-menu summary').click();
  expect(await style(page, '.shell-station-popover', '-webkit-app-region')).toBe('no-drag');
  await page.keyboard.press('Escape');
  // Full screen hides the traffic lights, and their room goes with them: the mark and name centre in the whole 74px
  // block then (owner 12-06, polyforge#313), as in a browser; out of full screen they go back to the lights' row.
  await page.evaluate(() => (window as unknown as { fullScreen: (on: boolean) => void }).fullScreen(true));
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('12px');
  await expect(page.locator('html')).toHaveAttribute('data-fullscreen', '');
  const full = (await page.locator('.shell-brand-mark').boundingBox())!;
  expect(Math.abs(full.y + full.height / 2 - 37)).toBeLessThanOrEqual(1);
  expect((await page.locator('.shell-brand').boundingBox())!.height).toBe(74);
  await page.evaluate(() => (window as unknown as { fullScreen: (on: boolean) => void }).fullScreen(false));
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('78px');
  await expect(page.locator('html')).not.toHaveAttribute('data-fullscreen');
  const windowed = (await page.locator('.shell-brand-mark').boundingBox())!;
  expect(Math.abs(windowed.y + windowed.height / 2 - 24)).toBeLessThanOrEqual(1);
  // With the sidebar folded away the toolbar is the window's top left (the lights sit 3px below its 42px centre).
  await page.setViewportSize({ width: 700, height: 800 });
  expect(await style(page, '.shell-topbar', 'padding-left')).toBe('78px');
  expect((await page.locator('.shell-topbar').boundingBox())!.height).toBe(42);
});

test('the Mac app\'s inset title bar: Settings\' × over the toolbar row of the shortest window still closes it', async ({ page }) => {
  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false });
  await signIn(page);
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  // The app's minimum window height (main/index.ts minHeight 460): Settings is 436px high, its head 12px from the top,
  // over the 42px toolbar row that moves the window; wide, the × is clear of the toolbar's own buttons. A press there
  // never reached the page (owner 12-03).
  await page.setViewportSize({ width: 1920, height: 460 });
  const close = settings.getByRole('button', { name: '关闭设置' });
  const point = await centre(close);
  expect(await regionAt(page, point, { underneath: true }), 'the toolbar row under the ×').toBe('drag');
  expect(await regionAt(page, point)).toBe('no-drag');
  await close.click();
  await expect(settings).toHaveCount(0);
});

test('a window that starts full screen leaves no room; a bad width changes nothing', async ({ page }) => {
  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: true });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-titlebar', 'inset');
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('12px');
  await page.evaluate(() => (window as unknown as { fullScreen: (on: boolean) => void }).fullScreen(false));
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('78px');

  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: '78px' } });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '设置主机', exact: true })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-titlebar');
});

test('chrome stays out of a selection: Ctrl/⌘+A selects the conversation, not the sidebar, toolbar, tabs or buttons', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const answer = page.getByText('Pi 历史回答', { exact: true });
  await expect(answer).toBeVisible();
  for (const selector of ['.shell-rail', '.shell-topbar', '.pane-tabbar', '.shell-rail button']) {
    expect(await style(page, selector, 'user-select'), selector).toBe('none');
  }
  expect(await answer.evaluate(element => getComputedStyle(element).userSelect)).not.toBe('none');
  await answer.click();
  await page.keyboard.press('ControlOrMeta+A');
  const selected = await page.evaluate(() => getSelection()?.toString() ?? '');
  expect(selected).toContain('历史提问');
  expect(selected).toContain('Pi 历史回答');
  for (const chrome of ['工作空间', '普通对话', '会话导航', '刷新会话']) expect(selected, chrome).not.toContain(chrome);
  // The composer stays an ordinary text field.
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.fill('可选中的草稿');
  await composer.press('ControlOrMeta+A');
  expect(await composer.evaluate(element => {
    const field = element as HTMLTextAreaElement;
    return field.value.slice(field.selectionStart, field.selectionEnd);
  })).toBe('可选中的草稿');
});

test('controls keep the arrow cursor; only a real link shows the hand', async ({ page }) => {
  await signIn(page);
  for (const selector of ['.shell-rail button', '.shell-topbar button', '.shell-station-menu summary', '.shell-brand']) {
    expect(await style(page, selector, 'cursor'), selector).toBe('default');
  }
  const link = await page.evaluate(() => {
    const anchor = Object.assign(document.createElement('a'), { href: '#', textContent: '链接' });
    document.body.append(anchor);
    const cursor = getComputedStyle(anchor).cursor;
    anchor.remove();
    return cursor;
  });
  expect(link).toBe('pointer');
});

test('the theme follows the system until Settings picks light or dark, and follows it again on 跟随系统', async ({ page }) => {
  await desktopBridge(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await signIn(page);
  // The client app learns the saved choice once it is known, and every change after that.
  await expect.poll(() => themeSources(page)).toEqual(['system']);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(themeButton(page)).toHaveAccessibleName('主题：跟随系统');

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings.getByRole('radio', { name: '跟随系统' })).toBeChecked();
  await settings.getByText('深色', { exact: true }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(settings).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.theme).toBe('dark');
  expect(await themeSources(page)).toEqual(['system', 'dark']);

  await settings.getByText('跟随系统', { exact: true }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(settings).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.theme).toBe('system');
  expect(await themeSources(page)).toEqual(['system', 'dark', 'system']);
});
