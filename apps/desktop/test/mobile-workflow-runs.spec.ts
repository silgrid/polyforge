// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/execution/ButlerAsk.tsx, packages/ui/src/execution/run-pane.css, packages/ui/src/execution/ticket-conversation.css, packages/ui/src/workflow/page/workflow-runs.tsx, packages/ui/src/workflow/page/workflow-detail.tsx, packages/ui/src/workflow/page/WorkflowPage.tsx, packages/ui/src/workflow/page/workflow-view.css, packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/test/butler-fixture.mjs, apps/desktop/test/run-world.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { button, expectFinger } from './finger-target.ts';
import { androidApp } from './phone-fixture.ts';
import { ask, asks, cardOf, composer, conversation, lanes, openPane, openWorkflow, pane, panelTitle, shot, stepCell, stepFlyout, thread, tool, toQueue, withRuns, world, writes } from './run-world.ts';

test.describe.configure({ timeout: 60_000 });

const question = '这份周报按什么排？', options = [{ id: 'by-time', label: '按时间排', recommended: true }, { id: 'by-person', label: '按人排' }];
const started = { kind: 'step.started', session: 'step-write', step: 'write', model: 'claude:claude-opus-5-5' };
const child = { id: 'by-1', name: '查上周的票', harness: 'pi', cwd: '/fixture/work', context: [{ role: 'assistant', content: [{ type: 'text', text: '找到 12 张。' }] }], startedBy: 'step-write', running: true,
  fromStep: { run: 'note · run_7', step: 'write', hub: '@runs', wi: 'run_7' } };
const step = { id: 'step-write', kind: 'step', harness: 'pi', cwd: '/fixture/work', context: [], running: true };
const ticket = { wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复' };
const back = async (page: Page) => expect(await pressBack(page)).toBe(true);
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
const keyboard = (page: Page, height: number) => page.evaluate(value => (window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } })
  .polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'keyboard', height: value }) }), height);

test('手机上写明要有票才能跑，去票队列再返回还是这个工作流', async ({ page }) => {
  await fakeAndroidApp(page);
  await openPane(page, withRuns(world(ticket)), [], undefined, { lanes });
  await back(page);
  const detail = await openWorkflow(page, 'ship');
  const title = detail.getByRole('heading', { name: 'ship' });
  const reason = detail.getByText('要有票才能跑');
  const queue = detail.getByRole('button', { name: '去票队列' });
  await expect(reason).toBeVisible();
  await expect(queue).toBeVisible();
  await expect(detail.getByRole('button', { name: '开一次' })).toHaveCount(0);
  const view = page.locator('.wf-page');
  expect(await view.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  const bounds = (await view.boundingBox())!;
  const boxes = await Promise.all([title, reason, queue].map(async item => (await item.boundingBox())!));
  for (const [index, box] of boxes.entries()) {
    expect(box.x).toBeGreaterThanOrEqual(bounds.x);
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    for (const other of boxes.slice(index + 1)) {
      const separate = box.x + box.width <= other.x || other.x + other.width <= box.x
        || box.y + box.height <= other.y || other.y + other.height <= box.y;
      expect(separate).toBe(true);
    }
  }
  await queue.tap();
  await expect(panelTitle(page, '票队列')).toBeVisible();
  await back(page);
  await expect(pane(page)).toBeHidden();
  await expect(title).toBeVisible();
});

test('看卡片、步骤、子 agent，说话、停住、接着跑、打开会话，返回键一层层退 @phone-390-only', async ({ page }) => {
  await fakeAndroidApp(page);
  const prompts = await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '周报', changes: [started], members: { waits: 1 } }), [], undefined, { sessions: [step, child] });
  await fits(page);
  await shot(page, 'phone-cards');
  await cardOf(page, 'note · run_7').tap();
  await expect(stepCell(page, 'write')).toContainText('等 1 个子 agent');
  await fits(page);
  await shot(page, 'phone-run');
  await stepCell(page, 'write').tap();
  await expect(stepFlyout(page)).toBeVisible();
  await stepFlyout(page).locator('.session-background').tap();
  await expect(page.getByRole('list', { name: '运行中的子 agent 和任务' })).toContainText('查上周的票');
  await shot(page, 'phone-step');
  await back(page);
  await expect(page.getByRole('list', { name: '运行中的子 agent 和任务' })).toHaveCount(0);
  await expect(stepFlyout(page)).toBeVisible();
  await back(page);
  await expect(stepFlyout(page)).toHaveCount(0);
  await expect(conversation(page)).toBeVisible();
  for (const name of ['打开会话', '停住']) await expectFinger(conversation(page).getByRole('button', { name }), button);
  await conversation(page).getByRole('button', { name: '停住' }).tap();
  await expect(composer(page)).toHaveAttribute('placeholder', '说一句就接着跑…');
  await conversation(page).getByRole('button', { name: '接着跑' }).tap();
  await expect(conversation(page).getByRole('button', { name: '停住' })).toBeVisible();
  await conversation(page).getByRole('button', { name: '停住' }).tap();
  await composer(page).fill('按时间排就行');
  await conversation(page).getByRole('button', { name: '发送', exact: true }).tap();
  await expect(thread(page).getByText('收到「按时间排就行」，接着做。')).toBeVisible();
  expect(prompts).toEqual(['按时间排就行']);
  expect((await writes(page)).map(({ action, taken }) => taken ?? action)).toEqual(['stop', 'continue', 'stop', 'continue']);
  await conversation(page).getByRole('button', { name: '打开会话' }).tap();
  const session = page.locator('.conversation-pane[data-selected="true"]');
  await expect(session.getByText('收到「按时间排就行」，接着做。')).toBeVisible();
  await expect(pane(page)).toBeHidden();
  await session.getByRole('button', { name: '看这次运行' }).tap();
  await expect(conversation(page)).toBeVisible();
  await back(page);
  await expect(conversation(page)).toHaveCount(0);
  await expect(cardOf(page, 'note · run_7')).toBeFocused();
  await back(page);
  await expect(pane(page)).toBeHidden();
});

test('打开工单时右侧收起来，返回键回到会话页 @phone-390-only', async ({ page }) => {
  await fakeAndroidApp(page);
  await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '周报' }));
  await cardOf(page, 'polyforge#500').tap();
  await conversation(page).getByRole('button', { name: '打开工单' }).tap();
  await expect(pane(page)).toBeHidden();
  await expect(page.getByRole('region', { name: '工单列表', exact: true })).toBeInViewport();
  while (await page.locator('.shell-conversations[inert]').count()) await back(page);
  await expect(page.locator('.shell-center')).not.toHaveAttribute('inert');
});

test('答问题：键盘弹出时输入框和选项都还看得到，点选项就答了 @phone-390-only', async ({ page }) => {
  await androidApp(page);
  const prompts = await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '周报', state: 'waiting', changes: [asks(question, options)] }));
  await cardOf(page, 'note · run_7').tap();
  const asked = ask(conversation(page), /这份周报按什么排/);
  for (const option of await asked.getByRole('button').all()) await expectFinger(option, button);
  await shot(page, 'phone-asks');
  await composer(page).tap();
  await keyboard(page, 300);
  const above = page.viewportSize()!.height - 300;
  for (const part of [composer(page), ...await asked.getByRole('button').all()]) {
    await expect.poll(async () => { const box = (await part.boundingBox())!; return box.y >= 0 && box.y + box.height <= above; }).toBe(true);
  }
  await asked.getByRole('button', { name: '按人排' }).tap();
  await expect(asked).toHaveCount(0);
  expect(prompts).toEqual(['按人排']);
});

test('从「工作流」页开一次，右侧打开它 @phone-390-only', async ({ page }) => {
  await fakeAndroidApp(page);
  await openPane(page, withRuns(world(ticket)), [], undefined, { lanes });
  await back(page);
  const detail = await openWorkflow(page);
  await detail.getByRole('button', { name: '开一次' }).tap();
  const dialog = page.getByRole('dialog', { name: '开一次「note」' });
  await dialog.getByRole('textbox', { name: '这次要做什么' }).fill('写第 52 周的周报');
  await fits(page);
  await shot(page, 'phone-start');
  await dialog.getByRole('button', { name: '开始' }).tap();
  await expect(conversation(page).getByRole('heading', { name: '写第 52 周的周报' })).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  await back(page);
  await back(page);
  await expect(pane(page)).toBeHidden();
  await expect(detail.getByRole('region', { name: '运行记录' })).toContainText('run_21');
  await shot(page, 'phone-history');
});

test('两个侧边栏都打得开，「主题」在左侧菜单里 @phone-390-only', async ({ page }) => {
  await fakeAndroidApp(page);
  await openPane(page, withRuns(world(ticket)));
  await expect(panelTitle(page, '在跑的工作流')).toBeVisible();
  await toQueue(page);
  await fits(page);
  await tool(page, '票队列').tap();
  await expect(pane(page)).toBeHidden();
  await expect(page.getByRole('banner').getByRole('button', { name: /^主题/ })).toHaveCount(0);
  await page.getByRole('button', { name: '会话导航', exact: true }).tap();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^主题：/ }).tap();
  await expect(page.getByRole('menu', { name: '主题' })).toBeInViewport({ ratio: 1 });
});
