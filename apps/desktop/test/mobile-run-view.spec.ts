// carries: packages/ui/src/execution/**, packages/ui/src/session/SessionPopover.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/test/butler-fixture.mjs
// The shared run view at 390 wide: the flyout fills the screen, the running-step row and close button are touch-size,
// and the step popover stays inside the screen without horizontal overflow.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};
const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
const pane = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
test.describe.configure({ timeout: 90_000 });

test('390 宽的运行视图没有横向溢出，运行行与关闭按钮 44 像素，步骤浮框不出屏 @phone-390-only', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
      cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] },
    settings: { cells: [], harnessCatalogs: catalogs }, butler: true,
  } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(tool(page)).toBeVisible({ timeout: 15_000 });
  await tool(page).click();
  await expect(pane(page)).toBeVisible();
  const { width, height } = page.viewportSize()!;
  const panel = (await pane(page).boundingBox())!;
  expect(panel.x).toBeLessThanOrEqual(1);
  expect(panel.width).toBeGreaterThanOrEqual(width - 1);
  await pane(page).getByRole('button', { name: /^polyforge#473/ }).click();
  const detail = page.getByRole('dialog', { name: '运行详情 polyforge#473' });
  await expect(detail).toBeVisible();
  const full = (await detail.boundingBox())!;
  expect(full.x).toBeLessThanOrEqual(0);
  expect(full.width).toBeGreaterThanOrEqual(width - 1);
  expect(Math.abs(full.y - panel.y)).toBeLessThanOrEqual(1);
  expect(full.y + full.height).toBeGreaterThanOrEqual(height - 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  // The next-model summary shrinks its value cell with an ellipsis; the arrow never leaves the card.
  const summary = detail.locator('.run-step-next > summary').first();
  await expect(summary).toContainText('下次模型');
  const summaryBox = (await summary.boundingBox())!;
  const cardBox = (await detail.locator('.run-step-card').boundingBox())!;
  const arrowRight = await summary.evaluate(el => {
    const after = getComputedStyle(el, '::after');
    const rect = el.getBoundingClientRect();
    return { right: rect.right - parseFloat(getComputedStyle(el).paddingRight), content: after.content, shrink: after.flexShrink };
  });
  expect(arrowRight.content).toContain('›');
  expect(arrowRight.shrink).toBe('0');
  expect(arrowRight.right).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
  expect(summaryBox.x + summaryBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
  const value = summary.locator('.run-step-setting-value');
  expect(await value.evaluate(el => getComputedStyle(el).textOverflow)).toBe('ellipsis');
  expect(await value.evaluate(el => getComputedStyle(el).minWidth)).toBe('0px');
  expect(await value.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);

  const close = detail.getByRole('button', { name: '关闭运行详情' });
  expect((await close.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const ticket = detail.getByRole('region', { name: '票管家', exact: true });
  const openWork = detail.getByRole('button', { name: '打开工单', exact: true });
  const [butlerBox, openBox] = await Promise.all([ticket.boundingBox(), openWork.boundingBox()]);
  expect(openBox!.y).toBeGreaterThanOrEqual(butlerBox!.y + butlerBox!.height - 1);
  expect(openBox!.height).toBeGreaterThanOrEqual(44);
  const running = detail.getByRole('button', { name: /正在运行的步骤/ });
  await running.scrollIntoViewIfNeeded();
  expect((await running.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await running.click();
  const popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  const box = (await popover.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
  expect(await popover.locator('textarea').count()).toBe(0);
  const popClose = popover.getByRole('button', { name: '关闭步骤会话' });
  expect((await popClose.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  if (process.env.RUN_VIEW_SHOTS) await page.screenshot({ path: `${process.env.RUN_VIEW_SHOTS}/phone-run-view-popover.png` });
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(detail).toBeVisible();
  await expect(running).toBeFocused();
  await close.click();
  await expect(detail).toHaveCount(0);
  await expect(pane(page)).toBeVisible();
});
