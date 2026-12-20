// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/execution/run-pane.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx
// 运行态 on a phone, once per phone width: the panel fills the screen, a tap on a card opens the run detail over the
// whole screen with the step settings shown but not changed, and the butler's answers are touch targets.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
const pane = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};

test.describe.configure({ timeout: 60_000 });

test('the panel and the run detail fill the screen; step settings read only; answers are touch-size', async ({ page, request }, info) => {
  expect((await request.post('/__fixture/reset', { data: { butler: true, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('3');
  await tool(page).click();
  const { width, height } = page.viewportSize()!;
  const box = (await pane(page).boundingBox())!;
  expect(box.x).toBeLessThanOrEqual(1);
  expect(box.width).toBeGreaterThanOrEqual(width - 1);
  const ask = pane(page).getByRole('article', { name: /pf ops pull 还是/ });
  await ask.scrollIntoViewIfNeeded();
  for (const button of await ask.getByRole('button').all()) {
    const target = (await button.boundingBox())!;
    expect(target.height).toBeGreaterThanOrEqual(44);
    expect(target.x + target.width).toBeLessThanOrEqual(width);
  }
  if (process.env.RUN_PANE_SHOTS && width === 390) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-pane.png` });

  const cards = pane(page).getByRole('region', { name: '正在运行' });
  const job = cards.getByRole('button', { name: /^polyforge#473/ });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });
  await expect.soft(cards.getByRole('button', { name: /^分析 polyforge#480/ }).locator('.work-status'))
    .toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  const title = job.locator('.run-card-title');
  await expect.soft(title).toHaveCSS('-webkit-line-clamp', '2');
  expect.soft(await title.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const strip = cards.locator('.run-strip');
  expect((await job.boundingBox())!.width).toBeLessThanOrEqual((await strip.boundingBox())!.width);
  const tabs = cards.getByRole('tablist', { name: '项目管家' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  const tabsBox = (await tabs.boundingBox())!;
  expect(tabsBox.x + tabsBox.width).toBeLessThanOrEqual(width);
  expect(tabsBox.y + tabsBox.height).toBeLessThanOrEqual((await strip.boundingBox())!.y);
  await tabs.getByRole('tab', { name: /^sandbox/ }).click();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(job).toHaveCount(0);
  await expect(pane(page).getByRole('tabpanel', { name: 'sandbox 的管家' })).toBeVisible();
  await tabs.getByRole('tab', { name: /^polyforge/ }).click();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toHaveCount(0);
  await expect(pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' }).getByText('#437 已合入，已领取 #473')).toBeVisible();

  await job.click();
  const detail = page.getByRole('dialog', { name: '运行详情 polyforge#473' });
  await expect(detail).toBeVisible();
  const full = (await detail.boundingBox())!;
  // Over the whole panel, under the top bar as the panel is.
  expect(full.x).toBeLessThanOrEqual(0);
  expect(full.width).toBeGreaterThanOrEqual(width - 1);
  expect(Math.abs(full.y - box.y)).toBeLessThanOrEqual(1);
  expect(full.y + full.height).toBeGreaterThanOrEqual(height - 1);
  await expect(detail.getByRole('img', { name: /主路径与返工/ })).toBeVisible();
  const table = detail.getByRole('region', { name: '步骤设置' });
  const review = table.locator('tr[data-step="review"]');
  await expect(review.getByRole('button', { name: '选择模型' })).toBeDisabled();
  const models = review.getByRole('list', { name: '下次派发' }).getByRole('listitem');
  await expect.soft(models).toHaveText(['Opus 5.5 · Claude Code · 思考 高', 'GLM 5.3 · zai · 思考 中'], { timeout: 1500 });
  if (await models.count() === 2) {
    const [first, second] = await Promise.all([models.first().boundingBox(), models.last().boundingBox()]);
    expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height);
  }
  await expect(table.getByRole('checkbox', { name: '跳过 验证' })).toBeDisabled();
  await expect(table.getByRole('button', { name: '＋回退模型' })).toHaveCount(0);
  if (process.env.RUN_PANE_SHOTS && width === 390) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-detail.png` });
  else await page.screenshot({ path: info.outputPath('phone-detail.png') });
  await detail.getByRole('button', { name: '关闭运行详情' }).click();
  await expect(detail).toHaveCount(0);
  await expect(pane(page)).toBeVisible();
});
