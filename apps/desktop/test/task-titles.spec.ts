// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/workitem/src/work-items.ts, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';

const tasks = [
  { id: 'task_0000000000000042', goal: '分析 polyforge#42：修复登录超时' },
  { id: 'task_0000000000000043', goal: '车道分析 develop' },
  { id: 'task_0000000000000044', goal: '分析 wi_old' },
  { id: 'task_0000000000000045', goal: '任务 task_0000000000000045' },
].map(({ id, goal }) => ({ id, key: `task:default:${id}`, taskId: id, goal, project: 'polyforge', workspace: '/fixture/work',
  status: 'running', group: 'running', profile: 'default' }));

test.use({ viewport: { width: 1440, height: 800 } });
test.describe.configure({ timeout: 60_000 });
test('the running task cards and flyout use the titles projected by the host', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { butler: { rows: [], cards: [], analyses: [] } } })).ok()).toBe(true);
  await page.route(url => url.pathname === '/api/polyforge/cards', route => route.fulfill({ json: { cards: tasks, failures: [] } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const toggle = page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
  await expect(toggle).toBeEnabled();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const pane = page.getByRole('complementary', { name: '运行态', exact: true });
  for (const { id, goal } of tasks) {
    await expect(pane.getByRole('button', { name: new RegExp(`^任务 ${id}`) })).toContainText(goal);
  }
  await expect(pane).not.toContainText('# Prohibited actions');
  await pane.getByRole('button', { name: /^任务 task_0000000000000042/ }).click();
  const detail = page.getByRole('dialog', { name: '运行详情 task_0000000000000042' });
  await expect(detail.getByRole('heading', { name: tasks[0]!.goal, exact: true })).toBeVisible();
  // Where the panel leaves too little beside it, the detail covers a part of the panel and stays inside the window.
  await page.setViewportSize({ width: 800, height: 800 });
  // The narrower page puts the panel away a moment after the resize.
  await expect(pane).toBeHidden();
  await toggle.click();
  const box = (await detail.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(12);
  expect(box.width).toBeGreaterThanOrEqual(300);
  expect(box.x + box.width).toBeLessThanOrEqual(800 - 12);
});
