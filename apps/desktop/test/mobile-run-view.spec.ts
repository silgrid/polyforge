// carries: packages/ui/src/execution/**, packages/ui/src/session/SessionPopover.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/test/butler-fixture.mjs
// The work page's run view at 390 wide: its step settings are read only, the running-step row is touch-size,
// and the step popover stays inside the screen without horizontal overflow.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};
const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
test.describe.configure({ timeout: 90_000 });

test('390 宽的运行视图没有横向溢出，运行行 44 像素、步骤设置只读，步骤浮框不出屏 @phone-390-only', async ({ page }) => {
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
  const row = { id: 'wi_run473', slug: 'polyforge#473', project: 'polyforge', profile: 'default', status: 'running', goal: '车道改到本地', bundle_name: 'develop', updatedAt: new Date().toISOString() };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 工单' } } }));
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#473/ }).click();
  const { width, height } = page.viewportSize()!;
  const detail = page.getByRole('region', { name: '执行步骤', exact: true });
  await expect(detail.getByRole('tablist', { name: '步骤', exact: true })).toBeVisible();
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

  // Shown without changing them.
  const review = detail.locator('[data-step="review"]');
  await summary.click();
  await expect(review.getByRole('button', { name: /选择|删除|添加/ })).toHaveCount(0);
  await expect(review).toContainText('思考 高');
  await expect(review).toContainText('另有 1 个备用');
  await expect(review.getByLabel('备用模型')).toContainText('GLM 5.3 · zai · 思考 中');
  await expect(review).toContainText('Opus 5.5 · Claude Code · 思考 高');
  const skip = review.getByRole('checkbox', { name: '跳过 审查' });
  await expect(skip).toBeDisabled();
  await expect(skip).toHaveAttribute('title', '此步骤不可跳过');
  const ticket = detail.getByRole('region', { name: '票管家', exact: true });
  const hostToggle = ticket.getByRole('button', { name: '系统通知', exact: true });
  await hostToggle.scrollIntoViewIfNeeded();
  expect((await hostToggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await hostToggle.click();
  const copy = ticket.locator('.session-host-input-body').getByRole('button', { name: '复制', exact: true });
  await expect(copy).toBeVisible();
  await expect(copy).toHaveCSS('opacity', '1');
  expect((await copy.boundingBox())!.height).toBeGreaterThanOrEqual(44);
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
});
