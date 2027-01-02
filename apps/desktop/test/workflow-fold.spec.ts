// carries: packages/ui/src/workflow/page/WorkflowPage.tsx, packages/ui/src/workflow/page/workflow-view.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { lanes, openPane, openWorkflow, tool, withRuns, world } from './run-world.ts';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const countFolds = (page: Page) => page.evaluate(() => {
  const layout = document.querySelector<HTMLElement>('.wf-layout')!;
  const root = document.documentElement;
  root.dataset.folds = '0';
  new MutationObserver(() => {
    root.dataset.folds = String(Number(root.dataset.folds) + 1);
  }).observe(layout, { attributes: true, attributeFilter: ['data-folded'] });
});

test('有滚动条占宽度时，两栏还是一栏只定一次，「返回列表」留得住', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openPane(page, withRuns(world({ wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复' })), [], undefined, { lanes });
  const detail = await openWorkflow(page, 'ship');
  const list = page.getByRole('navigation', { name: '工作流列表' });
  await tool(page, '工单队列').click();
  await expect(list).toBeVisible();
  expect(await page.locator('.shell-center-scroll').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await tool(page, '工单队列').click();

  await page.getByRole('separator', { name: '调整会话导航宽度', exact: true }).press('End');
  await page.setViewportSize({ width: 1020, height: 900 });
  await expect(list).toBeHidden();
  await detail.getByRole('button', { name: '返回列表' }).click();
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();

  await countFolds(page);
  await page.setViewportSize({ width: 1060, height: 1300 });
  await expect(detail).toBeVisible();
  await expect(list).toBeVisible();
  await page.waitForTimeout(500);
  expect(await page.locator('html').getAttribute('data-folds')).toBe('1');
});
