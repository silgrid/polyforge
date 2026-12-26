// carries: apps/desktop/src/renderer/native-host-update-card.css, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/host-update-http.ts
// On a phone the host page offers its host's new version and updates it: the card stays on the screen, off the composer.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { candidate, fakeHostUpdate, followUpdate, interrupted, offer, openHostPage, summary, updating } from './host-update-fixture.ts';
import { fromDrawer, realHeight } from './phone-fixture.ts';

const slow = { timeout: 20_000 };
const shots = process.env.HOST_UPDATE_CARD_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}-${page.viewportSize()!.width}.png` });
};

async function expectPlaced(page: Page) {
  const card = (await page.locator('.native-host-update-card').boundingBox())!;
  const { width, height } = page.viewportSize()!;
  expect(card.x).toBeGreaterThanOrEqual(0);
  expect(card.y).toBeGreaterThanOrEqual(0);
  expect(card.x + card.width).toBeLessThanOrEqual(width);
  expect(card.y + card.height).toBeLessThanOrEqual(height);
  const composer = (await page.getByRole('textbox', { name: '消息', exact: true }).boundingBox())!;
  expect(card.y + card.height, 'the card ends above the composer').toBeLessThanOrEqual(composer.y);
  const bar = (await page.locator('.shell-topbar').boundingBox())!;
  expect(card.y, 'the card starts under the top bar').toBeGreaterThanOrEqual(bar.y + bar.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test.beforeEach(async ({ page }, info) => { await realHeight(page, info); });

test('a phone updates the host: download, steps, the host\'s restart, one refresh', async ({ page }) => {
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await followUpdate(page, host);
});

test('the card stays on the phone\'s screen and off the composer', async ({ page }) => {
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await expect(offer(page)).toBeVisible(slow);
  await fromDrawer(page, 'Pi 历史', true);
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeVisible(slow);
  await expectPlaced(page);
  await shot(page, 'offer');
  await offer(page).getByRole('button', { name: '更新', exact: true }).tap();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  await expectPlaced(page);
  await shot(page, 'downloading');
  host.progress = interrupted();
  await expect(summary(page)).toHaveText('更新中断，请用电脑到主机管理续跑。', slow);
  await expectPlaced(page);
  await shot(page, 'interrupted');
  await page.reload();
  await expect(summary(page)).toHaveText('更新中断，请用电脑到主机管理续跑。', slow);
  await updating(page).getByRole('button', { name: '关闭', exact: true }).tap();
  await expect(updating(page)).toHaveCount(0);
});
