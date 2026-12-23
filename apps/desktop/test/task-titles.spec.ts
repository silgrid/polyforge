// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/workitem/src/work-items.ts, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';

const tasks = [
  { id: 'task_0000000000000042', goal: '分析 polyforge#42：修复登录超时' },
  { id: 'task_0000000000000043', goal: '车道分析 develop' },
  { id: 'task_0000000000000044', goal: '分析 wi_old' },
  { id: 'task_0000000000000045', goal: '任务 task_0000000000000045' },
].map(({ id, goal }) => ({ id, key: `task:default:${id}`, taskId: id, goal, project: 'polyforge', workspace: '/fixture/work',
  status: 'running', group: 'running', profile: 'default' }));

for (const width of [1440, 390]) test.describe(`task titles at ${width}px`, () => {
  test.use({ viewport: { width, height: 800 }, isMobile: width === 390, hasTouch: width === 390 });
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
  });
});
