// carries: packages/ui/src/kit/desktop-surfaces.css, apps/desktop/src/renderer/settings-view.css, apps/desktop/src/renderer/apply-window-chrome.ts, packages/ui/src/kit/ui/theme.ts, apps/desktop/src/renderer/main.tsx, apps/desktop/src/renderer/tokens.css, apps/desktop/src/renderer/style.css, apps/desktop/src/renderer/app-shell.css, packages/ui/src/kit/client-state.ts, apps/desktop/src/shared/client-app-bridge.ts, apps/desktop/src/renderer/ThemeMenu.tsx, packages/ui/src/session/SessionRows.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { themeButton } from './theme-mist-fixture.ts';
import { centre, regionAt } from './app-region.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const style = (page: Page, selector: string, property: string) =>
  page.locator(selector).first().evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

test.use({ viewport: { width: 1440, height: 900 } });

async function desktopBridge(page: Page, windowChrome?: Record<string, unknown>) {
  await page.addInitScript(chrome => {
    const state = { version: '0.3.0', available: false, phase: 'idle' };
    const listeners = new Set<(fullScreen: boolean) => void>();
    const themeSources: string[] = [];
    Object.assign(window, {
      themeSources,
      fullScreen: (on: boolean) => { for (const listener of listeners) listener(on); },
      polyforgeClient: {
        ...(chrome === undefined ? {} : { windowChrome: { ...chrome, glassRail: () => {}, onFullScreenChange: (listener: (fullScreen: boolean) => void) => {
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

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('a browser or an app off macOS keeps the plain title area', async ({ page }) => {
  await desktopBridge(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: '设置主机', exact: true })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-titlebar');
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('12px');
  expect(await style(page, '.shell-topbar', '-webkit-app-region')).toBe('none');
});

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
  expect(await weight(workspace, '.shell-workspace-name')).toBe('500');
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
    await expect.poll(() => bg(head), scheme).toBe(clear);
    await toggle.hover();
    await expect.poll(() => bg(head), scheme).toBe(row);
    for (const part of [toggle, menu, plus]) expect(await bg(part), scheme).toBe(clear);
    for (const control of [menu, plus]) {
      await control.hover();
      await expect.poll(() => bg(head), scheme).toBe(row);
      expect(await bg(control), scheme).toBe(layer);
    }
    await away();
    await toggle.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(toggle).toBeFocused();
    await expect.poll(() => bg(head), scheme).toBe(row);

    const heading = rail(page).locator('.shell-projects-heading').first();
    await heading.locator('.shell-section-toggle').hover();
    await expect.poll(() => bg(heading), scheme).toBe(row);
    expect(await bg(heading.locator('.shell-section-toggle')), scheme).toBe(clear);

    const item = rail(page).locator('.shell-session-item').filter({ has: page.locator('summary[aria-label="Pi 历史 会话菜单"]') });
    const session = item.locator('.shell-session-row');
    const sessionMenu = item.locator('summary');
    await session.hover();
    await expect.poll(() => bg(item), scheme).toBe(row);
    expect(await bg(session), scheme).toBe(clear);
    await sessionMenu.hover();
    await expect.poll(() => bg(item), scheme).toBe(row);
    expect(await bg(sessionMenu), scheme).toBe(layer);
    await away();
    await session.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(session).toBeFocused();
    await expect.poll(() => bg(item), scheme).toBe(row);
    await page.keyboard.press('Tab');
    await expect(sessionMenu).toBeFocused();
    await expect.poll(() => bg(item), scheme).toBe(row);
    await page.locator('body').click({ position: { x: 1000, y: 700 } });
  }
});

test('a focus ring in the sidebar\'s list is not clipped at the list\'s edges', async ({ page }) => {
  await signIn(page);
  const list = rail(page).locator('.shell-session-list');
  const toggle = rail(page).locator('.shell-directory-toggle').first();
  await toggle.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(list.locator('button:visible:disabled')).toHaveCount(0);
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
  expect((await page.locator('.shell-brand').boundingBox())!.height).toBe(74);
  const mark = (await page.locator('.shell-brand-mark').boundingBox())!;
  expect(Math.abs(mark.y + mark.height / 2 - 37)).toBeLessThanOrEqual(1);
  expect((await page.locator('.shell-topbar').boundingBox())!.height).toBe(42);
  expect(await style(page, '.shell-topbar', '-webkit-app-region')).toBe('drag');
  expect(await style(page, '.shell-brand', '-webkit-app-region')).toBe('drag');
  for (const selector of ['.shell-topbar button', '.shell-topbar summary']) {
    expect(await style(page, selector, '-webkit-app-region'), selector).toBe('no-drag');
  }
  await page.locator('.shell-station-menu summary').click();
  expect(await style(page, '.shell-station-popover', '-webkit-app-region')).toBe('no-drag');
  await page.keyboard.press('Escape');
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
  await page.setViewportSize({ width: 700, height: 800 });
  expect(await style(page, '.shell-topbar', 'padding-left')).toBe('78px');
  expect((await page.locator('.shell-topbar').boundingBox())!.height).toBe(42);
});

test('the Mac app\'s inset title bar: Settings\' × over the toolbar row of the shortest window still closes it', async ({ page }) => {
  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false });
  await signIn(page);
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await page.setViewportSize({ width: 1920, height: 460 });
  const close = settings.getByRole('button', { name: '关闭设置' });
  const point = await centre(close);
  expect(await regionAt(page, point, { underneath: true }), 'the toolbar row under the ×').toBe('drag');
  expect(await regionAt(page, point)).toBe('no-drag');
  await close.click();
  await expect(settings).toHaveCount(0);
});

test('a window that starts full screen leaves no room', async ({ page }) => {
  await desktopBridge(page, { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: true });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-titlebar', 'inset');
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('12px');
  await page.evaluate(() => (window as unknown as { fullScreen: (on: boolean) => void }).fullScreen(false));
  expect(await style(page, '.shell-brand', 'padding-left')).toBe('78px');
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

test('the rail\'s foot is 收起侧栏 at its left end and 设置, 端口 and 反馈问题 at its right, one line at the narrowest rail, the port count on the icon', async ({ page, request }) => {
  test.setTimeout(60_000);
  expect((await request.post('/__fixture/reset', { data: { previewPorts: [
    { port: 5173, process: 'node vite', cwd: 'work/app', owner: { kind: 'terminal' } },
    { port: 8080, process: null, cwd: null, owner: { kind: 'terminal' } },
  ] } })).ok()).toBe(true);
  await signIn(page);
  const brand = rail(page).locator('.shell-brand');
  expect((await brand.locator('.shell-brand-mark').boundingBox())!.width).toBe(34.5);
  const size = (selector: string) => rail(page).locator(selector).first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
  expect(await size('.shell-brand-text')).toBeCloseTo(16 * await size('.shell-session-title') / 12, 2);
  const foot = rail(page).locator('.shell-rail-footer');
  const buttons = foot.getByRole('button');
  const names = ['收起侧栏', '设置', '端口', '终端', '反馈问题'];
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
    for (const at of [2, 3, 4]) {
      expect(boxes[at].left - boxes[at - 1].right, `${width} ${at}`).toBeGreaterThanOrEqual(0);
      expect(boxes[at].left - boxes[at - 1].right, `${width} ${at}`).toBeLessThanOrEqual(4);
    }
    expect(Math.abs(boxes[4].right - end), width).toBeLessThanOrEqual(1);
    for (const box of boxes) expect(Math.abs(box.top - boxes[0].top), width).toBeLessThanOrEqual(1);
    expect(Math.round((await foot.boundingBox())!.height), width).toBeLessThanOrEqual(Math.round(boxes[0].height) + 8);
  };
  await atEnds('default');
  await page.getByRole('separator', { name: '调整会话导航宽度' }).focus();
  await page.keyboard.press('Home');
  await expect.poll(async () => Math.round((await rail(page).boundingBox())!.width)).toBe(176);
  await atEnds('176');
  await expect(buttons.nth(2)).toHaveAccessibleDescription('2 个在监听');
  await expect(buttons).toHaveText(['', '', '2', '', '']);
  const portsIcon = (await buttons.nth(2).locator('.shell-icon').boundingBox())!;
  const count = (await buttons.nth(2).locator('.shell-preview-count').boundingBox())!;
  expect(count.x + count.width / 2).toBeGreaterThan(portsIcon.x + portsIcon.width / 2);
  expect(count.y + count.height / 2).toBeLessThan(portsIcon.y + portsIcon.height / 2);
  await buttons.nth(1).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('slider', { name: '界面字号' }).fill('18');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect.poll(async () => Math.round((await rail(page).boundingBox())!.width)).toBe(176);
  await atEnds('176, largest font');
});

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
    const foot = ['设置', '端口', '终端', '反馈问题', '展开侧栏'];
    const tops: number[] = [];
    for (const name of ['大盘', '工单入口', '记忆', '能力', '工作空间', '对话', ...foot]) {
      const button = rail(page).getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      if (foot.includes(name)) await expect(button).toHaveAttribute('title', name);
      const box = (await button.boundingBox())!;
      tops.push(box.y);
      expect(box.x + box.width, name).toBeLessThanOrEqual(56);
    }
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(Math.abs(tops.at(-1)! - height)).toBeLessThanOrEqual(1);
    for (const name of ['polyforge', '技能', '工作流', '智能体', 'AIHub']) await expect(rail(page).getByRole('button', { name, exact: true })).toHaveCount(0);
    expect((await page.locator('.shell-topbar').boundingBox())!.x).toBeLessThanOrEqual(62);
  };
  await folded();
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await folded();
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('rail')))).toEqual(['polyforge.rail-collapsed']);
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

test('in a folded rail, clicking an agent inside 工作空间 flyout opens its sessions to the right, keeps the flyout open on hover and menu, and Esc closes layer by layer', async ({ page, request }) => {
  const now = Date.now();
  expect((await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [{ id: 'review', name: '代码审查', builtin: true }],
      sessions: [
        { id: 'r-1', harness: 'claude', name: '审查改动', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' }, running: true },
      ],
      lastMessageAt: { 'r-1': now - 60_000 },
    },
  })).ok()).toBe(true);

  await signIn(page);
  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const strip = rail(page).locator('.shell-fold-strip');
  const expected = ['大盘', '工单入口', '记忆', '能力', '工作空间', '对话'];
  await expect(strip.getByRole('button')).toHaveCount(expected.length);
  for (const [at, name] of expected.entries()) await expect(strip.getByRole('button').nth(at)).toHaveAccessibleName(name);

  const spacesBtn = strip.getByRole('button', { name: '工作空间', exact: true });
  await spacesBtn.hover();
  const flyout = rail(page).getByRole('group', { name: '工作空间', exact: true });
  await expect(flyout).toBeVisible();

  const agentBtn = flyout.locator('[data-rail-agent="review"]');
  await agentBtn.click();
  const pop = page.getByRole('dialog', { name: '代码审查的会话' });
  await expect(pop).toBeVisible();

  const [flyoutBox, popBox] = await Promise.all([flyout.boundingBox(), pop.boundingBox()]);
  expect(popBox!.x).toBeGreaterThanOrEqual(flyoutBox!.x + flyoutBox!.width - 1);

  await page.mouse.move(popBox!.x + 40, popBox!.y + 40);
  await page.waitForTimeout(1000);
  await expect(flyout).toBeVisible();
  await expect(pop).toBeVisible();

  await pop.locator('.shell-session-item').first().hover();
  await pop.locator('summary[aria-label="审查改动 会话菜单"]').click();
  const menu = pop.getByRole('menu', { name: '审查改动 会话菜单' });
  await expect(menu).toBeVisible();
  await expect(flyout).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(pop).toBeVisible();
  await expect(flyout).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
  await expect(flyout).toBeVisible();
  await expect(agentBtn).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(flyout).toHaveCount(0);
  await expect(spacesBtn).toBeFocused();
});
