// carries: apps/desktop/src/renderer/rail-glass.css, apps/desktop/src/renderer/main.tsx, packages/ui/src/kit/ui/window-chrome.ts, packages/ui/src/kit/page-bridge.ts, apps/desktop/src/renderer/native-host-update-card.css
// The Mac app's glass sidebar: with a windowChrome.glassRail the page is see-through behind its sidebar and nowhere else.
// A screenshot without the browser's white (omitBackground) has the page's own alpha, as the app's transparent view does.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { candidate, fakeHostUpdate, offer, openHostPage } from './host-update-fixture.ts';
import { chooseTheme, themeButton } from './theme-mist-fixture.ts';

// RAIL_GLASS_SHOTS=<directory>: pictures of the sidebar over the stand-in desktop.
const shots = process.env.RAIL_GLASS_SHOTS;
const slow = { timeout: 20_000 };
const html = (page: Page) => page.locator('html');

test.use({ viewport: { width: 1440, height: 900 }, ...(shots ? { deviceScaleFactor: 2 } : {}) });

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
  expect([rail < 200, rest]).toEqual([true, 255]);
}).toPass(slow);

/**
 * The desktop behind the window for the eye to judge contrast on: a colourful wallpaper, blurred, under the colour the
 * system's sidebar material has in each scheme.
 */
const desktop = (page: Page) => sheet(page, `
  html { --material: rgb(246 246 248 / .66); background:
    linear-gradient(var(--material), var(--material)), radial-gradient(90% 34% at 0% 4%, #6ea2ff, transparent),
    radial-gradient(50% 24% at 24% 30%, #8fd0ff, transparent), radial-gradient(60% 26% at 0% 52%, #ffb59c, transparent),
    radial-gradient(70% 34% at 20% 74%, #d79bf0, transparent), radial-gradient(80% 34% at 0% 100%, #8f86f2, transparent), #c9cdf0 !important; }
  html[data-theme='dark'] { --material: rgb(30 30 33 / .68); }`);

/** The contrast of every text in `selector` with the painted pixels behind it, the lowest first. */
async function contrasts(page: Page, selector: string): Promise<[string, number][]> {
  const texts = await page.evaluate(selector => {
    const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
    return [...document.querySelectorAll(`${selector} *`)].flatMap(element => {
      const node = [...element.childNodes].find(child => child.nodeType === Node.TEXT_NODE && child.textContent!.trim());
      if (!node || !element.checkVisibility({ opacityProperty: true })) return [];
      const range = document.createRange();
      range.selectNodeContents(node);
      const { x, y, width, height } = range.getBoundingClientRect();
      // Out of sight (a label for screen readers, a row below the list's fold) paints nothing to read.
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      if (width < 2 || !hit || !(hit.contains(element) || element.contains(hit))) return [];
      pixel.clearRect(0, 0, 1, 1);
      pixel.fillStyle = getComputedStyle(element).color;
      pixel.fillRect(0, 0, 1, 1);
      return [{ text: element.textContent!.trim(), color: [...pixel.getImageData(0, 0, 1, 1).data].slice(0, 3), x, y, width, height }];
    });
  }, selector);
  const show = await sheet(page, `${selector} * { color: transparent !important; }`);
  const png = (await page.screenshot({ animations: 'disabled', scale: 'css' })).toString('base64');
  await show();
  return page.evaluate(async ({ png, texts }) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), char => char.charCodeAt(0))]));
    const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
    canvas.drawImage(image, 0, 0);
    const light = (color: number[]) => {
      const [r, g, b] = color.map(value => value / 255 <= .04045 ? value / 255 / 12.92 : ((value / 255 + .055) / 1.055) ** 2.4);
      return .2126 * r! + .7152 * g! + .0722 * b!;
    };
    return texts.map(({ text, color, x, y, width, height }): [string, number] => {
      const own = light(color);
      const { data } = canvas.getImageData(Math.round(x), Math.round(y), Math.round(width), Math.round(height));
      let least = 21;
      for (let at = 0; at < data.length; at += 4) {
        const behind = light([data[at]!, data[at + 1]!, data[at + 2]!]);
        least = Math.min(least, (Math.max(own, behind) + .05) / (Math.min(own, behind) + .05));
      }
      return [text, Number(least.toFixed(2))];
    }).sort((a, b) => a[1] - b[1]);
  }, { png, texts });
}

test('a page whose app has glassRail asks once and is see-through behind its sidebar only, folded or not', async ({ page }) => {
  await macBridge(page);
  await openHostPage(page);
  await expect(html(page)).toHaveAttribute('data-glass', '');
  await expectGlass(page);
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

test('over a colourful desktop every text of the sidebar, and of the opaque update card in it, reads in the three themes', async ({ page }) => {
  test.setTimeout(90_000);
  await macBridge(page);
  await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await expect(offer(page)).toBeVisible(slow);
  await page.locator('.shell-session-row').first().click();
  await expect(page.locator('.shell-session-item[data-current]')).toHaveCount(1);
  await expectGlass(page);
  await desktop(page);
  for (const [label, theme] of [['浅色', 'light'], ['深色', 'dark'], ['雾青', 'mist']] as const) {
    await chooseTheme(page, label);
    await expect(html(page)).toHaveAttribute('data-theme', theme);
    await expect(themeButton(page)).toHaveAccessibleName(`主题：${label}`);
    await page.mouse.move(900, 500);
    const rail = await contrasts(page, '.shell-rail');
    expect(rail.length, 'the texts of the sidebar').toBeGreaterThan(10);
    expect(rail.filter(([, contrast]) => contrast < 4.5), theme).toEqual([]);
    const card = await page.locator('.native-host-update-card').evaluate(element => {
      const { backgroundColor } = getComputedStyle(element);
      element.style.background = 'var(--surface)';
      const surface = getComputedStyle(element).backgroundColor;
      element.style.background = '';
      return { backgroundColor, surface };
    });
    expect(card.backgroundColor).toBe(card.surface);
    const texts = await contrasts(page, '.native-host-update-card');
    expect(texts.length, 'the texts of the card').toBeGreaterThanOrEqual(4);
    expect(texts.filter(([, contrast]) => contrast < 4.5), theme).toEqual([]);
    if (shots) await page.screenshot({ path: `${shots}/${theme}-card.png`, animations: 'disabled' });
  }
});
