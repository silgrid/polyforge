// carries: packages/ui/src/execution/**, packages/ui/src/session/SessionPopover.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/test/butler-fixture.mjs
// The work page's run view at 390 wide: its step settings are read only, the running-step row is touch-size,
// and the step popover stays inside the screen without horizontal overflow.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { routeHistory, wake } from './run-world.ts';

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
  await routeHistory(page, 'ticket-butler-473', [{ role: 'user', text: wake('step.stalled', { step: 'review' }) }, { role: 'assistant', text: '票管家正在推进。' }]);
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

  // The step's 「下一轮」 button and its panel stay inside the card's width; on a phone they only say what is set.
  const review = detail.locator('[data-step="review"]');
  const next = review.getByRole('button', { name: /^下一轮/ });
  await expect(next).toHaveText('下一轮 Opus 5.5 · 思考 高 备用 1');
  expect((await next.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await next.tap();
  const panel = review.getByRole('dialog', { name: '下一轮怎么跑' });
  const cardBox = (await detail.locator('.run-step-card').boundingBox())!, panelBox = (await panel.boundingBox())!;
  expect(panelBox.x).toBeGreaterThanOrEqual(cardBox.x);
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
  await expect(panel.locator('.pf-settings-candidates > li')).toHaveCount(2);
  await expect(panel).toContainText('Opus 5.5');
  await expect(panel).toContainText('GLM 5.3');
  await expect(panel).toContainText('手机上的工单页只能看');
  await expect(panel.getByRole('button')).toHaveCount(0);
  await expect(panel.getByRole('switch', { name: '跳过 审查' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(next).toBeFocused();
  const ticket = detail.getByRole('region', { name: '票管家', exact: true });
  const input = ticket.locator('.session-message[data-from="system"]').first();
  await expect(input).toContainText('审查太久没有动静。');
  const more = input.getByRole('button', { name: '看原文' });
  await more.scrollIntoViewIfNeeded();
  expect((await more.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await more.click();
  const copy = input.getByRole('button', { name: '复制', exact: true });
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
