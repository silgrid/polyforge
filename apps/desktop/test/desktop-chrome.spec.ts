// carries: packages/ui/src/kit/desktop-surfaces.css, apps/desktop/src/renderer/settings-view.css, packages/ui/src/kit/ui/window-chrome.ts, packages/ui/src/kit/ui/theme.ts, apps/desktop/src/renderer/main.tsx, apps/desktop/src/renderer/style.css, apps/desktop/src/renderer/app-shell.css, packages/ui/src/kit/client-state.ts, apps/desktop/src/shared/client-app-bridge.ts, packages/ui/src/kit/ThemeMenu.tsx, packages/ui/src/session/SessionRows.tsx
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
  await page.getByLabel('主机密钥').fill('fixture-secret');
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

// A desktop's session list (after pi-web): a session row 44 px with 2 px between rows, a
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
  // This window is a 普通屏 (device scale 1): bold shows as 500 there, the regular weight as 400 (ui-type.spec.ts).
  expect(await weight(workspace, '.shell-workspace-name')).toBe('500');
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
// theme tokens, the row's short of the current row's --nav-active, in the light and the dark theme alike.
test('a sidebar row lights up whole under the pointer or keyboard focus, short of the current row, its 「⋯」 and 「+」 a layer above', async ({ page }) => {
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
    const [row, layer, active, sub] = await Promise.all(['--nav-hover', '--nav-hover-layer', '--nav-active', '--sub'].map(token));
    expect(distance(row, sub), scheme).toBeGreaterThan(0);
    expect(distance(row, sub), scheme).toBeLessThan(distance(active, sub));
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

// A keyboard focus ring in the sidebar's scrolling list is drawn whole: the list clips what lies outside it, so a ring
// there may not reach past the list's edges.
test('a focus ring in the sidebar\'s list is not clipped at the list\'s edges', async ({ page }) => {
  await signIn(page);
  const list = rail(page).locator('.shell-session-list');
  const toggle = rail(page).locator('.shell-directory-toggle').first();
  await toggle.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  const targets = list.locator('button:visible, summary:visible');
  const count = await targets.count();
  expect(count).toBeGreaterThan(3);
  for (let index = 0; index < count; index++) {
    const ring = await targets.nth(index).evaluate(element => {
      (element as HTMLElement).focus();
      const style = getComputedStyle(element);
      const reach = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
      const box = element.getBoundingClientRect();
      const scroller = element.closest('.shell-session-list')!;
      const frame = scroller.getBoundingClientRect();
      return { name: element.getAttribute('aria-label') ?? element.textContent, visible: element.matches(':focus-visible'),
        drawn: style.outlineStyle !== 'none', left: box.left - reach - (frame.left + scroller.clientLeft),
        right: frame.left + scroller.clientLeft + scroller.clientWidth - (box.right + reach) };
    });
    expect(ring.visible, ring.name!).toBe(true);
    if (!ring.drawn) continue;
    expect(ring.left, `${ring.name} left`).toBeGreaterThanOrEqual(0);
    expect(ring.right, `${ring.name} right`).toBeGreaterThanOrEqual(0);
  }
});

test('the Mac app\'s inset title bar moves the window by the toolbar and leaves the traffic lights their width', async ({ page }) => {
  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false });
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-titlebar', 'inset');
  expect(await style(page, 'html', '--titlebar-inset')).toBe('78px');
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('78px');
  expect((await page.locator('.shell-brand-mark').boundingBox())!.x).toBeGreaterThanOrEqual(78);
  // The traffic lights centre in the brand block's top 48px (main/window-chrome.ts y 16); the mark and name centre in the
  // whole block beside them, which reaches the session tab bar's bottom line (42 + 32); the toolbar beside it is 42px.
  expect((await page.locator('.shell-brand').boundingBox())!.height).toBe(74);
  const mark = (await page.locator('.shell-brand-mark').boundingBox())!;
  expect(Math.abs(mark.y + mark.height / 2 - 37)).toBeLessThanOrEqual(1);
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
  // Full screen hides the traffic lights, and their room goes with them: the mark and name move to the block's left edge,
  // still centred in it, as in a browser; out of full screen they go back beside the lights.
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
  expect(Math.abs(windowed.y + windowed.height / 2 - 37)).toBeLessThanOrEqual(1);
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
  // never reached the page.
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
  for (const chrome of ['工作空间', '对话', '会话导航', '刷新会话']) expect(selected, chrome).not.toContain(chrome);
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
  await settings.getByRole('radio', { name: '深色', exact: true }).check();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(settings).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.theme).toBe('dark');
  expect(await themeSources(page)).toEqual(['system', 'dark']);

  await settings.getByRole('radio', { name: '跟随系统', exact: true }).check();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(settings).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.theme).toBe('system');
  expect(await themeSources(page)).toEqual(['system', 'dark', 'system']);
});

// The rail's foot on a desktop is four icons on one line at any width and font size — 收起侧栏 alone at its left end; 设置,
// 端口 with its count on the icon's top right, and 反馈问题 together at its right end —, each named and titled; the brand's
// icon is 34.5 px beside the name at its old size.
test('the rail\'s foot is 收起侧栏 at its left end and 设置, 端口 and 反馈问题 at its right, one line at the narrowest rail, the port count on the icon', async ({ page, request }) => {
  test.setTimeout(60_000);
  expect((await request.post('/__fixture/reset', { data: { previewPorts: [
    { port: 5173, process: 'node vite', cwd: 'work/app', owner: { kind: 'terminal' } },
    { port: 8080, process: null, cwd: null, owner: { kind: 'terminal' } },
  ] } })).ok()).toBe(true);
  await signIn(page);
  const brand = rail(page).locator('.shell-brand');
  expect((await brand.locator('.shell-brand-mark').boundingBox())!.width).toBe(34.5);
  // The name stays at its 16 on the design's 12 for a session title (the 界面字号 scales both alike).
  const size = (selector: string) => rail(page).locator(selector).first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
  expect(await size('.shell-brand-text')).toBeCloseTo(16 * await size('.shell-session-title') / 12, 2);
  const foot = rail(page).locator('.shell-rail-footer');
  const buttons = foot.getByRole('button');
  const names = ['收起侧栏', '设置', '端口', '反馈问题'];
  // 收起侧栏 at the foot's left end, the others side by side at its right, all on one line.
  const atEnds = async (width: string) => {
    await expect(buttons).toHaveCount(names.length);
    for (const [i, name] of names.entries()) {
      await expect(buttons.nth(i)).toHaveAccessibleName(name);
      await expect(buttons.nth(i)).toHaveAttribute('title', name);
    }
    const [start, end] = await foot.evaluate(element => {
      const box = element.getBoundingClientRect(), style = getComputedStyle(element);
      return [box.left + parseFloat(style.paddingLeft), box.right - parseFloat(style.paddingRight)];
    });
    const boxes = await buttons.evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON() as DOMRect));
    expect(Math.abs(boxes[0].left - start), width).toBeLessThanOrEqual(1);
    expect(boxes[1].left - boxes[0].right, width).toBeGreaterThan(4);
    for (const at of [2, 3]) {
      expect(boxes[at].left - boxes[at - 1].right, `${width} ${at}`).toBeGreaterThanOrEqual(0);
      expect(boxes[at].left - boxes[at - 1].right, `${width} ${at}`).toBeLessThanOrEqual(4);
    }
    expect(Math.abs(boxes[3].right - end), width).toBeLessThanOrEqual(1);
    for (const box of boxes) expect(Math.abs(box.top - boxes[0].top), width).toBeLessThanOrEqual(1);
    expect(Math.round((await foot.boundingBox())!.height), width).toBeLessThanOrEqual(Math.round(boxes[0].height) + 8);
  };
  await atEnds('default');
  await page.getByRole('separator', { name: '调整会话导航宽度' }).focus();
  await page.keyboard.press('Home');
  await expect.poll(async () => Math.round((await rail(page).boundingBox())!.width)).toBe(176);
  await atEnds('176');
  await expect(buttons.nth(2)).toHaveAccessibleDescription('2 个在监听');
  await expect(buttons).toHaveText(['', '', '2', '']);
  const portsIcon = (await buttons.nth(2).locator('.shell-icon').boundingBox())!;
  const count = (await buttons.nth(2).locator('.shell-preview-count').boundingBox())!;
  expect(count.x + count.width / 2).toBeGreaterThan(portsIcon.x + portsIcon.width / 2);
  expect(count.y + count.height / 2).toBeLessThan(portsIcon.y + portsIcon.height / 2);
  // The largest interface font at the narrowest rail.
  await buttons.nth(1).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('slider', { name: '界面字号' }).fill('18');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect.poll(async () => Math.round((await rail(page).boundingBox())!.width)).toBe(176);
  await atEnds('176, largest font');
});

// 收起侧栏 folds the rail to a strip of icons — the brand's, the three cards' (polyforge, 工作空间, 对话; each opens a
// flyout, rail-cards.spec.ts), 设置, 端口, 反馈问题 and 展开侧栏 —, the pages' links, workspaces and sessions out of it; the fold is
// this device's (its storage), kept over a reload, and 展开侧栏 or the keyboard brings the rail back at its width.
test('收起侧栏 folds the rail to a strip of icons, kept over a reload; 展开侧栏 brings it back', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const width = Math.round((await rail(page).boundingBox())!.width);
  const collapse = rail(page).getByRole('button', { name: '收起侧栏', exact: true });
  const height = (await collapse.boundingBox())!.y;
  await collapse.click();
  const expand = rail(page).getByRole('button', { name: '展开侧栏', exact: true });
  await expect(expand).toBeFocused();
  const folded = async () => {
    expect(Math.round((await rail(page).boundingBox())!.width)).toBeLessThanOrEqual(56);
    await expect(rail(page).locator('.shell-session-list')).toBeHidden();
    await expect(rail(page).locator('.shell-projects-heading:visible')).toHaveCount(0);
    await expect(rail(page).locator('.shell-brand-mark')).toBeVisible();
    await expect(rail(page).locator('.shell-brand-text')).toBeHidden();
    await expect(page.getByRole('separator', { name: '调整会话导航宽度' })).toHaveCount(0);
    const foot = ['设置', '端口', '反馈问题', '展开侧栏'];
    const tops: number[] = [];
    for (const name of ['polyforge', '工作空间', '对话', ...foot]) {
      const button = rail(page).getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      if (foot.includes(name)) await expect(button).toHaveAttribute('title', name);
      const box = (await button.boundingBox())!;
      tops.push(box.y);
      expect(box.x + box.width, name).toBeLessThanOrEqual(56);
    }
    // Top to bottom in that order, 展开侧栏 where 收起侧栏 was.
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(Math.abs(tops.at(-1)! - height)).toBeLessThanOrEqual(1);
    for (const name of ['工单入口', '记忆', '工作流', 'AIHub']) await expect(rail(page).getByRole('button', { name, exact: true })).toHaveCount(0);
    expect((await page.locator('.shell-topbar').boundingBox())!.x).toBeLessThanOrEqual(62);
  };
  await folded();
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await folded();
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('rail')))).toEqual(['polyforge.rail-collapsed']);
  // From the keyboard: Tab reaches 展开侧栏 after the cards (Esc closes the flyout the focus opened), and Enter unfolds
  // it, the focus staying on the same button.
  await rail(page).getByRole('button', { name: '对话', exact: true }).focus();
  await expect(rail(page).locator('.shell-flyout')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(rail(page).locator('.shell-flyout')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(expand).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(collapse).toBeFocused();
  expect(Math.round((await rail(page).boundingBox())!.width)).toBe(width);
  await expect(rail(page).locator('.shell-session-list')).toBeVisible();
  await expect(rail(page).locator('.shell-rail-links').getByRole('button', { name: '记忆', exact: true })).not.toHaveAttribute('title');
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await expect(rail(page).locator('.shell-session-list')).toBeVisible();
});

// The Mac app's inset title bar with the rail folded: the traffic lights keep the window's top left, the brand's icon
// below their row, the toolbar starting where they end.
test('the Mac app\'s inset title bar with the rail folded keeps the traffic lights clear of the icon and the toolbar', async ({ page }) => {
  test.setTimeout(60_000);
  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false });
  await signIn(page);
  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const mark = (await page.locator('.shell-brand-mark').boundingBox())!;
  expect(mark.y).toBeGreaterThanOrEqual(48);
  const toolbar = page.locator('.shell-topbar');
  const controls = await toolbar.locator('button:visible, summary:visible').evaluateAll(items => items.map(item => item.getBoundingClientRect().left));
  for (const left of controls) expect(left).toBeGreaterThanOrEqual(78);
  expect((await toolbar.boundingBox())!.height).toBe(42);
});
