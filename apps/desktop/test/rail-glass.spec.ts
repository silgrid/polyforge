// carries: apps/desktop/src/renderer/rail-glass.css, apps/desktop/src/renderer/main.tsx, packages/ui/src/kit/ui/window-chrome.ts, packages/ui/src/kit/page-bridge.ts, apps/desktop/src/renderer/native-host-update-card.css
// The Mac app's glass sidebar: with a windowChrome.glassRail the page is see-through behind its sidebar and nowhere else.
// A screenshot without the browser's white (omitBackground) has the page's own alpha, as the app's transparent view does.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { contrasts } from './contrast.ts';
import { candidate, fakeHostUpdate, offer, openHostPage } from './host-update-fixture.ts';
import { chooseTheme, themeButton } from './theme-mist-fixture.ts';

const slow = { timeout: 20_000 };
const html = (page: Page) => page.locator('html');

test.use({ viewport: { width: 1440, height: 900 } });

/** The Mac app's bridge; `glass`: whether this app has glassRail. `window.glassCalls` counts its calls. */
async function macBridge(page: Page, glass = true) {
  await page.addInitScript(glass => {
    const calls = { glassCalls: 0 };
    Object.assign(window, calls, { polyforgeClient: {
      windowChrome: { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false, onFullScreenChange: () => () => undefined,
        ...(glass && { glassRail: () => { (window as unknown as typeof calls).glassCalls++; } }) },
      setThemeSource: () => undefined,
    } });
  }, glass);
}
const glassCalls = (page: Page) => page.evaluate(() => (window as unknown as { glassCalls: number }).glassCalls);

/** The least opaque pixel (0–255) of each named area, from one screenshot. */
async function alphas<Name extends string>(page: Page, areas: Record<Name, { x: number; y: number; width: number; height: number }>) {
  const png = (await page.screenshot({ omitBackground: true, animations: 'disabled', scale: 'css' })).toString('base64');
  return page.evaluate(async ({ png, areas }) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), char => char.charCodeAt(0))]));
    const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
    canvas.drawImage(image, 0, 0);
    return Object.fromEntries(Object.entries(areas).map(([name, { x, y, width, height }]) => {
      let least = 255;
      const { data } = canvas.getImageData(x, y, width, height);
      for (let at = 3; at < data.length; at += 4) least = Math.min(least, data[at]!);
      return [name, least];
    }));
  }, { png, areas: areas as Record<string, { x: number; y: number; width: number; height: number }> }) as Promise<Record<Name, number>>;
}
/** Adds a style sheet the page's own rules (CSP) let a script add; returns its removal. */
async function sheet(page: Page, css: string) {
  const added = await page.evaluateHandle(css => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets.push(sheet);
    return sheet;
  }, css);
  return () => added.evaluate(sheet => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(other => other !== sheet); });
}
const everything = (page: Page) => ({ x: 0, y: 0, ...page.viewportSize()! });
/** The sidebar and all that is right of it: the gap, the toolbar and the page. */
async function sides(page: Page) {
  const { width, height } = page.viewportSize()!;
  const rail = Math.round((await page.locator('.shell-rail').boundingBox())!.width);
  return { rail: { x: 0, y: 0, width: rail, height }, rest: { x: rail, y: 0, width: width - rail, height } };
}
/** The sidebar is see-through, and nothing beside it: not the 5px gap, the toolbar or the page. */
const expectGlass = (page: Page) => expect(async () => {
  const { rail, rest } = await alphas(page, await sides(page));
  expect([rail, rest]).toEqual([0, 255]);
}).toPass(slow);

/** What is behind the window: a colourful wallpaper, blurred, or a large black or white window. */
const desktops = {
  colourful: `radial-gradient(90% 34% at 0% 4%, #6ea2ff, transparent),
    radial-gradient(50% 24% at 24% 30%, #8fd0ff, transparent), radial-gradient(60% 26% at 0% 52%, #ffb59c, transparent),
    radial-gradient(70% 34% at 20% 74%, #d79bf0, transparent), radial-gradient(80% 34% at 0% 100%, #8f86f2, transparent), #c9cdf0`,
  black: '#000',
  white: '#fff',
};
/** That desktop, for the eye to judge contrast on, under the colour the window's under-window material has in each scheme; the sidebar adds no colour of its own. */
const desktop = (page: Page, behind: keyof typeof desktops) => sheet(page, `
  html { --material: rgb(246 246 248 / .66); background: linear-gradient(var(--material), var(--material)), ${desktops[behind]} !important; }
  html[data-theme='dark'] { --material: rgb(30 30 33 / .68); }`);

test('a page whose app has glassRail asks once and is see-through behind its sidebar only, folded or not', async ({ page }) => {
  await macBridge(page);
  await openHostPage(page);
  await expect(html(page)).toHaveAttribute('data-glass', '');
  await expectGlass(page);
  expect(await page.locator('.shell-rail').evaluate(element => getComputedStyle(element).backgroundImage)).not.toBe('none');
  const gap = page.locator('.shell-resize-left');
  expect((await gap.boundingBox())!.width).toBe(5);
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await expect(page.getByRole('button', { name: /^展开侧栏/ })).toBeVisible();
  await expect(gap).toHaveCount(0);
  await expectGlass(page);
  expect(await glassCalls(page)).toBe(1);
});

test('an older app without glassRail, and a browser, are opaque everywhere', async ({ page, browser }) => {
  await macBridge(page, false);
  await openHostPage(page);
  await expect(html(page)).toHaveAttribute('data-titlebar', 'inset');
  await expect(html(page)).not.toHaveAttribute('data-glass');
  expect(await alphas(page, { page: everything(page) })).toEqual({ page: 255 });
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const plain = await context.newPage();
  await openHostPage(plain);
  await expect(html(plain)).not.toHaveAttribute('data-glass');
  expect(await alphas(plain, { page: everything(plain) })).toEqual({ page: 255 });
  await context.close();
});

test('the sidebar is glass as a column, from 761px, and opaque as the drawer', async ({ page }) => {
  await macBridge(page);
  await openHostPage(page);
  await page.setViewportSize({ width: 761, height: 800 });
  await expectGlass(page);
  for (const width of [760, 740]) {
    await page.setViewportSize({ width, height: 800 });
    const nav = page.getByRole('button', { name: /^会话导航/ });
    await expect(nav).toBeVisible();
    await expect.poll(() => alphas(page, { page: everything(page) }), slow).toEqual({ page: 255 });
    await nav.click();
    await expect(page.locator('.shell-rail')).toBeVisible();
    // Opaque by itself, not over the page's text.
    const probe = await page.locator('.shell-rail').evaluate(element => {
      const { backgroundColor, backgroundImage } = getComputedStyle(element);
      element.style.background = 'var(--sub)';
      const sub = getComputedStyle(element).backgroundColor;
      element.style.background = '';
      return { backgroundColor, backgroundImage, sub };
    });
    expect([probe.backgroundColor, probe.backgroundImage]).toEqual([probe.sub, 'none']);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 800, height: 800 });
  }
});

test('until the saved state is there, and on a page without the shell, the window is opaque', async ({ page }) => {
  await macBridge(page);
  let release = () => {};
  const held = new Promise<void>(done => { release = done; });
  await page.route('**/api/client-state', async route => { await held; await route.continue(); });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.locator('.app-shell[data-state-pending]')).toHaveCount(1, slow);
  await expect(html(page)).toHaveAttribute('data-glass', '');
  expect(await alphas(page, { page: everything(page) })).toEqual({ page: 255 });
  release();
  await expect(page.locator('.app-shell:not([data-state-pending])')).toHaveCount(1, slow);
  await expectGlass(page);

  // The host answers /app/pair with the page itself; the fixture serves it at /pair.
  const body = await (await page.request.get('/')).text();
  await page.route(url => url.pathname === '/pair', route => route.fulfill({ contentType: 'text/html', body }));
  await page.goto('/pair#v1');
  await expect(page.getByRole('heading', { name: '登录 Polyforge' })).toBeVisible(slow);
  await expect(html(page)).toHaveAttribute('data-glass', '');
  expect(await alphas(page, { page: everything(page) })).toEqual({ page: 255 });
});

test('over a colourful, a black and a white desktop every text of the sidebar, and of the opaque update card in it, reads in the three themes', async ({ page }) => {
  test.setTimeout(90_000);
  await macBridge(page);
  await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await expect(offer(page)).toBeVisible(slow);
  await page.locator('.shell-session-row').first().click();
  await expect(page.locator('.shell-session-item[data-current]')).toHaveCount(1);
  for (const [label, theme] of [['浅色', 'light'], ['深色', 'dark'], ['雾青', 'mist']] as const) {
    await chooseTheme(page, label);
    await expect(html(page)).toHaveAttribute('data-theme', theme);
    await expect(themeButton(page)).toHaveAccessibleName(`主题：${label}`);
    await page.mouse.move(900, 500);
    await expectGlass(page);
    for (const behind of ['colourful', 'black', 'white'] as const) {
      const remove = await desktop(page, behind);
      const rail = await contrasts(page.locator('.shell-rail'));
      expect(rail.length, 'the texts of the sidebar').toBeGreaterThan(10);
      expect(rail.filter(({ ratio }) => ratio < 4.5), `${theme} over ${behind}`).toEqual([]);
      await remove();
    }
    const card = await page.locator('.native-host-update-card').evaluate(element => {
      const { backgroundColor } = getComputedStyle(element);
      element.style.background = 'var(--surface)';
      const surface = getComputedStyle(element).backgroundColor;
      element.style.background = '';
      return { backgroundColor, surface };
    });
    expect(card.backgroundColor).toBe(card.surface);
    const texts = await contrasts(page.locator('.native-host-update-card'));
    expect(texts.length, 'the texts of the card').toBeGreaterThanOrEqual(4);
    expect(texts.filter(({ ratio }) => ratio < 4.5), theme).toEqual([]);
  }
});
