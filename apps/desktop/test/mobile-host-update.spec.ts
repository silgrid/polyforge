// carries: apps/desktop/src/renderer/native-host-update-card.css, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/host-update-http.ts, apps/desktop/src/renderer/host-version.ts, apps/desktop/src/renderer/refresh-ask.tsx, apps/desktop/src/renderer/refresh-check.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { candidate, expectAtRailFoot, expectCenteredCardHeading, expectMark, fakeHostUpdate, followUpdate, interrupted, navButton, offer, openHostPage, progress, replaceableHost, restartHost, summary, updating } from './host-update-fixture.ts';
import { advanceClock, installFakeClock } from './page-requests.ts';
import { fromDrawer, phoneReset, realHeight } from './phone-fixture.ts';

const slow = { timeout: 20_000 };
const shots = process.env.HOST_UPDATE_CARD_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}-${page.viewportSize()!.width}.png`, animations: 'disabled' });
};

const closeDrawer = (page: Page) => page.getByRole('button', { name: '关闭会话导航', exact: true }).click({ position: { x: page.viewportSize()!.width - 10, y: 300 } });
const card = (page: Page) => page.locator('.native-host-update-card');

test.beforeEach(async ({ page }, info) => { await realHeight(page, info); });

test('a phone updates the host from the drawer: download, steps, the host\'s restart with the drawer closed, one refresh', async ({ page }) => {
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await expectMark(navButton(page), '主机可更新');
  await navButton(page).tap();
  await followUpdate(page, host, navButton(page), () => closeDrawer(page));
});

test('the card is in the drawer only, over its foot, and a dot on the closed drawer\'s button tells of it', async ({ page }) => {
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page, { ...phoneReset, sessions: Array.from({ length: 16 }, (_, n) => ({ id: `more-${n}`, name: `会话 ${n}`, cwd: '/fixture/work' })) });
  await expectMark(navButton(page), '主机可更新');
  await expect(offer(page)).toBeHidden();
  await shot(page, 'dot');
  await navButton(page).tap();
  await expect(offer(page)).toBeVisible(slow);
  await expect(navButton(page).locator('.host-update-dot')).toHaveCount(0);
  await expectAtRailFoot(page);
  await expectCenteredCardHeading(card(page), 'offer', { requireWarning: true });
  await shot(page, 'offer');
  await offer(page).getByRole('button', { name: '更新', exact: true }).tap();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  await expectAtRailFoot(page);
  await expectCenteredCardHeading(card(page), 'downloading');
  await shot(page, 'downloading');
  host.progress = interrupted();
  await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('更新中断，请在电脑上续跑。', slow);
  await expectAtRailFoot(page);
  await expectCenteredCardHeading(card(page), 'interrupted');
  await shot(page, 'interrupted');
  await page.reload();
  await expectMark(navButton(page), '主机更新中断', true);
  await navButton(page).tap();
  await updating(page).getByRole('button', { name: '关闭', exact: true }).tap();
  await expect(updating(page)).toHaveCount(0);
  await fromDrawer(page, 'Pi 历史', true);
  await expectMark(navButton(page));
});

test('newer host: the phone keeps an unsent message, and the closed drawer\'s button says to refresh, 仍要刷新 lets it go', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  await fakeHostUpdate(page);
  const host = await replaceableHost(page);
  await openHostPage(page);
  const saved = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await fromDrawer(page, 'Pi 历史', true);
  await advanceClock(page, 600);
  await saved;
  const box = page.getByRole('textbox', { name: '消息', exact: true });
  await box.fill('没发出的一句');
  const { loads } = host;
  await restartHost(page, () => { host.version = '0.3.0-rc.6'; });
  await expectMark(navButton(page), '主机已更新，请手动刷新');
  await expect(box).toHaveValue('没发出的一句');
  expect(host.loads).toBe(loads);
  await box.fill('');
  await navButton(page).tap();
  await updating(page).getByRole('button', { name: '手动刷新', exact: true }).tap();
  await expect.poll(() => host.loads, slow).toBe(loads + 1);

  await box.fill('又写了一句');
  await restartHost(page, () => { host.version = '0.3.0-rc.7'; });
  await expectMark(navButton(page), '主机已更新，请手动刷新');
  await navButton(page).tap();
  await updating(page).getByRole('button', { name: '手动刷新', exact: true }).tap();
  const ask = page.getByRole('dialog', { name: '刷新页面？', exact: true });
  await expect(ask).toContainText('还没发出或保存，刷新后会丢：会话输入。');
  await shot(page, 'refresh-ask');
  expect(host.loads).toBe(loads + 1);
  await ask.getByRole('button', { name: '仍要刷新', exact: true }).tap();
  await expect.poll(() => host.loads, slow).toBe(loads + 2);
  await expect(box).toHaveValue('', slow);
});

test('the update card centers its heading across the drawer while keeping copy left-aligned @phone-390-only', async ({ page }) => {
  expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page, phoneReset);
  await navButton(page).tap();
  await expect(offer(page)).toBeVisible(slow);
  await expect(offer(page).locator('h2')).toHaveText('主机可更新');
  await expectCenteredCardHeading(offer(page), 'phone-390 offer', { requireWarning: true });

  const longTitle = '主机可更新并且有一个非常长需要自动换行并且跨满整张卡片宽度的标题文本';
  await offer(page).locator('h2').evaluate((node, text) => { node.textContent = text; }, longTitle);
  const wrapped = await expectCenteredCardHeading(offer(page), 'phone-390 long-title', { requireWarning: true });
  expect(wrapped.heading.lines.length, 'phone-390 long title wraps').toBeGreaterThanOrEqual(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await offer(page).getByRole('button', { name: '更新', exact: true }).tap();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  await expect(updating(page).locator('h2')).toHaveText('更新中');
  await expectCenteredCardHeading(updating(page), 'phone-390 progress');

  await fromDrawer(page, 'Pi 历史', true);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('还没发的草稿');
  host.progress = progress('committed');
  await advanceClock(page, 2_100);
  await expectMark(navButton(page), '主机已更新，请手动刷新');
  await navButton(page).tap();
  await expect(updating(page).locator('h2')).toHaveText('主机更新');
  await expect(updating(page)).toContainText('主机已更新。');
  await expect(updating(page)).toContainText('手动刷新');
  await expect(updating(page).getByRole('button')).toHaveText(['手动刷新', '关闭']);
  await expectCenteredCardHeading(updating(page), 'phone-390 committed', { requireStatus: true });

  host.progress = interrupted();
  await page.reload();
  await expectMark(navButton(page), '主机更新中断', true);
  await navButton(page).tap();
  await expect(updating(page).locator('h2')).toHaveText('主机更新');
  await expect(summary(page)).toHaveText('更新中断，请在电脑上续跑。', slow);
  await expect(updating(page).getByRole('button')).toHaveText(['关闭']);
  await expectCenteredCardHeading(updating(page), 'phone-390 interrupted');
});
