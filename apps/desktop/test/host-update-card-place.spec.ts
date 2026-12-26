// carries: apps/desktop/src/renderer/native-host-update-card.css, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/pages/SessionNavigation.tsx
import { expect, test, type Page } from '@playwright/test';
import { at, candidate, expectAtRailFoot, expectMark, fakeHostUpdate, interrupted, navButton, offer, openHostPage, progress, summary, unfold } from './host-update-fixture.ts';

// The host update card belongs to the left sidebar: it floats at its foot over the list, never outside it; while the
// sidebar is folded, or a narrow window's is closed, the button that opens it has a dot.
const shots = process.env.HOST_UPDATE_CARD_SHOTS;
const slow = { timeout: 20_000 };
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const width = (page: Page) => page.getByRole('separator', { name: '调整会话导航宽度', exact: true });
const card = (page: Page) => page.locator('.native-host-update-card');
const crowded = { archived: ['more-0'], sessions: Array.from({ length: 24 }, (_, n) => ({ id: `more-${n}`, name: `会话 ${n}`, cwd: '/fixture/work' })) };

test.use({ viewport: { width: 1440, height: 900 } });

test('the update card floats at the foot of a full list and leaves its last row and the icons free', async ({ page }) => {
  await fakeHostUpdate(page, { candidate });
  await openHostPage(page, crowded);
  await expect(offer(page)).toBeVisible(slow);
  await expect(rail(page).getByRole('button', { name: '已归档 1', exact: true })).toBeVisible();
  expect((await expectAtRailFoot(page)).length, 'the list runs on under the card').toBeGreaterThan(0);
  const listed = (await page.locator('.shell-session-list').boundingBox())!;
  if (shots) await page.screenshot({ path: `${shots}/full-list-1440.png`, animations: 'disabled' });

  // The narrowest sidebar with the largest interface font: the text wraps, and both buttons stay in it.
  await width(page).press('Home');
  await expect(width(page)).toHaveAttribute('aria-valuenow', '176');
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('slider', { name: '界面字号' }).fill('18');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expectAtRailFoot(page);
  const box = (await card(page).boundingBox())!;
  for (const name of ['稍后', '更新']) {
    const button = (await offer(page).getByRole('button', { name, exact: true }).boundingBox())!;
    expect(button.x, `${name} left`).toBeGreaterThanOrEqual(box.x);
    expect(button.x + button.width, `${name} right`).toBeLessThanOrEqual(box.x + box.width);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (shots) await page.screenshot({ path: `${shots}/left-sidebar-176-max-font.png`, animations: 'disabled' });
  await offer(page).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  expect((await page.locator('.shell-session-list').boundingBox())!.height, 'the card took nothing of the list').toBeGreaterThan(listed.height - 60);
});

test('with a short list the card is still at the sidebar\'s foot', async ({ page }) => {
  await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await expect(offer(page)).toBeVisible(slow);
  expect(await expectAtRailFoot(page)).toEqual([]);
});

for (const [label, size] of [['the folded sidebar', { width: 1440, height: 900 }], ['a narrow window', { width: 700, height: 800 }]] as const) {
  test(`${label} shows no card but a dot on the button that opens it, until 「稍后」`, async ({ page }) => {
    const host = await fakeHostUpdate(page, { candidate });
    await page.setViewportSize(size);
    await openHostPage(page);
    const folds = size.width === 1440, button = folds ? unfold(page) : navButton(page);
    if (folds) await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await expectMark(button, '主机可更新');
    await expect(card(page)).toBeHidden();
    if (shots) await page.screenshot({ path: `${shots}/closed-${size.width}.png`, animations: 'disabled' });
    await button.click();
    await expect(offer(page)).toBeVisible();
    await expect(page.locator('.host-update-dot:visible')).toHaveCount(0);
    await expectAtRailFoot(page);
    await offer(page).getByRole('button', { name: '稍后', exact: true }).click();
    await expect(card(page)).toHaveCount(0);
    if (folds) await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    else await page.getByRole('button', { name: '关闭会话导航', exact: true }).click({ position: { x: 690, y: 300 } });
    await expectMark(button);
    // Back with the next load, and an interrupted update in red.
    await page.reload();
    await expectMark(button, '主机可更新');
    host.progress = interrupted();
    await page.reload();
    await expectMark(button, '主机更新中断', true);
    await button.click();
    await expect(summary(page)).toHaveText('更新中断，请用电脑到主机管理续跑。');
    // Done, but a draft holds the refresh: the closed sidebar still asks for it.
    host.progress = at('verify');
    await page.reload();
    if (!folds) await button.click();
    await rail(page).getByTitle('Pi 历史', { exact: true }).first().click();
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('还没发的草稿');
    if (folds) await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await expectMark(button, '主机更新中');
    host.progress = progress('committed');
    await expectMark(button, '主机已更新，请手动刷新');
    await button.click();
    await expect(rail(page).getByRole('button', { name: '手动刷新', exact: true })).toBeVisible();
  });
}
