// carries: apps/desktop/src/renderer/native-host-update-card.css, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test, type Page } from '@playwright/test';

// The host update card never covers the composer: inside the left sidebar when it is open, at the upper right under
// the toolbar when the sidebar is folded away or the window is 760 or narrower.
const shots = process.env.HOST_UPDATE_CARD_SHOTS;
const card = (page: Page) => page.getByRole('region', { name: '主机有新版本' });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const composer = (page: Page) => page.locator('.conversation-pane[data-selected="true"]').getByRole('textbox', { name: '消息', exact: true });
const prepared = { version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' } };

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const boxes = async (page: Page, selector: string): Promise<Box[]> => page.locator(selector).evaluateAll(elements => elements
  .map(element => element.getBoundingClientRect())
  .filter(rect => rect.width > 0 && rect.height > 0)
  .map(rect => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })));

async function openCard(page: Page) {
  await page.addInitScript(({ prepared }) => {
    const noop = () => {};
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      version: '0.3.0-test',
      nativeRemote: {
        available: async () => true,
        action: async () => ({ ok: true }),
        update: async (action: string) => action === 'check' ? { ok: true, prepared } : { ok: true, progress: null },
        onUpdateChange: noop, check: noop,
      },
    }) });
  }, { prepared });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect(composer(page)).toBeVisible();
  await expect(card(page)).toBeVisible();
}

async function expectUsable(page: Page, viewport: { width: number; height: number }) {
  const updateCard = card(page);
  const composerBox = (await composer(page).boundingBox())!;
  const cardBox = (await updateCard.boundingBox())!;
  expect(overlaps(cardBox, composerBox), 'the update card does not cover the composer').toBe(false);
  for (const name of ['稍后', '更新']) {
    const button = updateCard.getByRole('button', { name, exact: true });
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    expect(box.x, `${name} left`).toBeGreaterThanOrEqual(0);
    expect(box.y, `${name} top`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${name} right`).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height, `${name} bottom`).toBeLessThanOrEqual(viewport.height);
  }
  await composer(page).fill('更新时输入框照样能用');
  await expect(composer(page)).toHaveValue('更新时输入框照样能用');
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true);
  return cardBox;
}

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ request }) => { expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true); });

test('the update card stays inside the left sidebar', async ({ page }) => {
  const viewport = page.viewportSize()!;
  await openCard(page);
  const railBox = (await rail(page).boundingBox())!;
  const defaultBox = await expectUsable(page, viewport);
  expect(defaultBox.x).toBeGreaterThanOrEqual(railBox.x);
  expect(defaultBox.x + defaultBox.width).toBeLessThanOrEqual(railBox.x + railBox.width + 1);
  if (shots) await page.screenshot({ path: `${shots}/left-sidebar-default.png` });
  if (shots) {
    await page.locator('.shell-topbar').getByRole('button', { name: /^主题/ }).click();
    await page.getByRole('menuitemradio', { name: '深色', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: `${shots}/dark-theme.png` });
    await page.locator('.shell-topbar').getByRole('button', { name: /^主题/ }).click();
    await page.getByRole('menuitemradio', { name: '浅色', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  }

  // The narrowest sidebar with the largest interface font: the text wraps and both buttons stay visible.
  // The card sits over the rail's foot, so dismiss it while setting the font, then reload to bring it back.
  await page.getByRole('separator', { name: '调整会话导航宽度', exact: true }).press('Home');
  await expect(page.getByRole('separator', { name: '调整会话导航宽度', exact: true })).toHaveAttribute('aria-valuenow', '176');
  await card(page).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const slider = settings.getByRole('slider', { name: '界面字号' });
  await slider.fill('18');
  await expect(slider).toHaveValue('18');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.reload();
  await expect(card(page)).toBeVisible({ timeout: 15_000 });
  await expect(composer(page)).toBeVisible();
  await expect(rail(page)).toBeVisible();
  const narrowRail = (await rail(page).boundingBox())!;
  expect(Math.round(narrowRail.width)).toBe(176);
  const narrowBox = await expectUsable(page, viewport);
  expect(narrowBox.x).toBeGreaterThanOrEqual(narrowRail.x);
  expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(narrowRail.x + narrowRail.width + 1);
  if (shots) await page.screenshot({ path: `${shots}/left-sidebar-176-max-font.png` });
});

test('without an open sidebar the update card leaves the composer and the toolbar free', async ({ page }) => {
  await openCard(page);
  await page.evaluate(() => localStorage.setItem('polyforge.rail-collapsed', '1'));
  await page.reload();
  await expect(card(page)).toBeVisible({ timeout: 15_000 });
  await expect(composer(page)).toBeVisible();
  for (const [label, viewport] of [['folded', page.viewportSize()!], ['narrow-700', { width: 700, height: 800 }]] as const) {
    if (label === 'narrow-700') await page.setViewportSize(viewport);
    await expect(card(page)).toBeVisible();
    if (label === 'narrow-700') {
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-rail-folded')).toBeNull();
      await expect(rail(page)).toBeHidden();
    }
    const box = await expectUsable(page, viewport);
    const toolbar = (await page.locator('.shell-topbar').boundingBox())!;
    expect(box.y, 'the card is below the toolbar').toBeGreaterThanOrEqual(toolbar.y + toolbar.height + 9);
    expect(viewport.width - (box.x + box.width), 'the card is at the right edge').toBeLessThanOrEqual(11);
    for (const button of await boxes(page, '.shell-topbar button, .shell-topbar summary')) {
      expect(overlaps(box, button), `${label}: the card does not cover a toolbar button`).toBe(false);
    }
    if (shots) await page.screenshot({ path: `${shots}/${label}.png` });
  }
});

test('the upper-right update card leaves every toolbar menu item clickable', async ({ page }) => {
  await openCard(page);
  await page.evaluate(() => localStorage.setItem('polyforge.rail-collapsed', '1'));
  await page.reload();
  await expect(card(page)).toBeVisible({ timeout: 15_000 });
  const themeButton = page.locator('.shell-topbar').getByRole('button', { name: /^主题/ });
  for (const [label, viewport] of [['folded', { width: 1440, height: 900 }], ['narrow-700', { width: 700, height: 800 }]] as const) {
    if (label === 'narrow-700') await page.setViewportSize(viewport);
    await expect(card(page)).toBeVisible();
    for (const name of ['跟随系统', '浅色', '雾青', '深色']) {
      await themeButton.click();
      const item = page.getByRole('menuitemradio', { name, exact: true });
      await expect(item).toBeVisible();
      await item.click({ timeout: 2_000 });
      await expect(page.getByRole('menu', { name: '主题' })).toHaveCount(0);
    }
  }
  await page.setViewportSize({ width: 600, height: 700 });
  await expect(card(page)).toBeVisible();
  await page.locator('.shell-station-menu summary').click();
  await expect(page.locator('.shell-station-popover')).toBeVisible();
  const under = await page.evaluate(() => {
    const update = document.querySelector('.native-host-update-card')!;
    const menu = document.querySelector('.shell-station-popover')!;
    const taken: string[] = [];
    for (const item of menu.querySelectorAll('button, a[href], [role^=menuitem]')) {
      const rect = item.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (hit && update.contains(hit)) taken.push((item.textContent ?? '').trim().slice(0, 16));
    }
    const a = menu.getBoundingClientRect(), b = update.getBoundingClientRect();
    const x0 = Math.max(a.left, b.left), x1 = Math.min(a.right, b.right);
    const y0 = Math.max(a.top, b.top), y1 = Math.min(a.bottom, b.bottom);
    const shared = x1 > x0 && y1 > y0;
    const middle = shared ? document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2) : null;
    return { taken, sharedUnderCard: Boolean(middle && update.contains(middle)) };
  });
  expect(under.taken).toEqual([]);
  expect(under.sharedUnderCard).toBe(false);
});
