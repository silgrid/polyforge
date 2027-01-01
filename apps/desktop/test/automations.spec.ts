// carries: packages/ui/src/automation/*, packages/ui/src/messaging/SystemNotices.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/pages/AutomationCenterPage.tsx, apps/desktop/src/renderer/pages/AppNotices.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AutomationChange, SystemNotice } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { ago, bell, routeNotices, row as noticeRow } from './system-notices-fixture.ts';

test.use({ viewport: { width: 1280, height: 840 } });

const main = (page: Page) => page.getByRole('main', { name: '自动化', exact: true });
const list = (page: Page) => main(page).getByRole('navigation', { name: '自动化列表' });
const group = (page: Page, name: string) => list(page).getByRole('region', { name, exact: true });
const itemRow = (page: Page, name: string) => list(page).getByRole('button', { name: new RegExp(`^${name}`) });
const detail = (page: Page) => main(page).getByRole('region', { name: '自动化详情' });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });

const longTopic = 'github.pull-request.review-requested.long-topic-segment-01234567';

async function openAutomations(page: Page, options: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  await signIn(page);
  await rail(page).getByRole('button', { name: '自动化', exact: true }).click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
}

function trackChanges(page: Page) {
  const sent: AutomationChange[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/automations') {
      sent.push(request.postDataJSON() as AutomationChange);
    }
  });
  return sent;
}

test('lists installed and custom automations with search, folding, detail, script, runs output and events', async ({ page }) => {
  await openAutomations(page);

  await expect(group(page, '已安装').locator('.pf-list-row')).toHaveCount(2);
  await expect(group(page, '自定义').locator('.pf-list-row')).toHaveCount(4);
  await expect(itemRow(page, '发版前检查')).not.toContainText('陈嘉公开');
  await expect(itemRow(page, 'CI 失败监控')).not.toContainText('周遥公开');

  const foldButton = group(page, '已安装').getByRole('button', { name: /^已安装/ });
  await foldButton.click();
  await expect(foldButton).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.automationsInstalledFolded).toBe(true);
  await foldButton.click();
  await expect(foldButton).toHaveAttribute('aria-expanded', 'true');

  await itemRow(page, '检查待审 PR').click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '检查待审 PR' })).toBeVisible();
  const planCard = detail(page).getByRole('region', { name: '计划和 topic', exact: true });
  await expect(planCard).toContainText('每 5 分钟');
  await expect(planCard).toContainText('github.review');
  await expect(planCard).toContainText('白名单环境变量');

  const scriptCard = detail(page).getByRole('region', { name: '脚本', exact: true });
  await expect(scriptCard).toContainText('main.ts');
  await expect(scriptCard).toContainText('只读');
  const expandScript = scriptCard.getByRole('button', { name: '展开全部脚本', exact: true });
  await expect(expandScript).toBeVisible();
  await expandScript.click();
  await expect(scriptCard.getByRole('button', { name: '收起脚本', exact: true })).toBeVisible();

  const runsCard = detail(page).getByRole('region', { name: '运行记录', exact: true });
  await runsCard.locator('summary').first().click();
  await expect(runsCard).toContainText('scanning review-requested PRs...');
  await expect(runsCard).toContainText('done in 3.4s');

  const eventsCard = detail(page).getByRole('region', { name: '事件', exact: true });
  await expect(eventsCard).toContainText('PR #412 修登录页重试逻辑');
  await expect(eventsCard).toContainText('无监听');
  await eventsCard.locator('summary', { hasText: '事件内容' }).first().click();
  await expect(eventsCard).toContainText('"author": "lin"');

  await list(page).getByRole('searchbox', { name: '搜索自动化' }).fill('ops.alert');
  await expect(itemRow(page, '实时监听工单队列')).toBeVisible();
  await expect(itemRow(page, '检查待审 PR')).toHaveCount(0);
});

test('collapsed rail flyout opens the automation page', async ({ page }) => {
  await openAutomations(page);
  await rail(page).getByRole('button', { name: '技能', exact: true }).click();
  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const strip = rail(page).locator('.shell-fold-strip');
  await strip.getByRole('button', { name: '能力', exact: true }).hover();
  const flyout = rail(page).getByRole('group', { name: '能力', exact: true });
  await flyout.getByRole('button', { name: '自动化', exact: true }).click();
  await expect(main(page)).toBeVisible();
});

test('enabling asks from the first 409 response rather than detail pendingEvents and records skip order', async ({ page }) => {
  const sent = trackChanges(page);
  await page.route('**/api/automations/nightly-triage', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, pendingEvents: [] } });
  });
  await openAutomations(page);

  await itemRow(page, '每日问题归类').click();
  await detail(page).getByRole('switch', { name: '启用 每日问题归类' }).click();
  const pendingDialog = page.getByRole('dialog', { name: '启用「每日问题归类」' });
  await expect(pendingDialog).toContainText('现在就有 2 条未送出的事件，要处理吗？');
  await expect(pendingDialog).toContainText('登录页二维码超时');
  await expect(pendingDialog.getByRole('radio', { name: /只处理之后的/ })).toBeChecked();
  await pendingDialog.getByRole('button', { name: '确认启用', exact: true }).click();
  await expect(pendingDialog).toHaveCount(0);
  await expect(detail(page).getByRole('switch', { name: '启用 每日问题归类' })).toBeChecked();
  expect(sent).toEqual([
    { action: 'enable', id: 'nightly-triage' },
    { action: 'enable', id: 'nightly-triage', existing: 'skip' },
  ]);
});

test('choosing 也处理这些 sends exact 409-then-send order and marks events with 无监听', async ({ page }) => {
  const sent = trackChanges(page);
  await openAutomations(page);

  await itemRow(page, '每日问题归类').click();
  await detail(page).getByRole('switch', { name: '启用 每日问题归类' }).click();
  const pendingDialog = page.getByRole('dialog', { name: '启用「每日问题归类」' });
  await pendingDialog.getByRole('radio', { name: /也处理这些/ }).check();
  await pendingDialog.getByRole('button', { name: '确认启用', exact: true }).click();
  await expect(pendingDialog).toHaveCount(0);
  expect(sent).toEqual([
    { action: 'enable', id: 'nightly-triage' },
    { action: 'enable', id: 'nightly-triage', existing: 'send' },
  ]);
  const eventsCard = detail(page).getByRole('region', { name: '事件', exact: true });
  await expect(eventsCard).toContainText('登录页二维码超时');
  await expect(eventsCard).toContainText('导出表格偶发 502');
  await expect(eventsCard.getByText('无监听')).toHaveCount(2);
});

test('enabling untried AIHub automation previews script, and delete removes the item', async ({ page }) => {
  const sent = trackChanges(page);
  await openAutomations(page);

  await itemRow(page, '发版前检查').click();
  await detail(page).getByRole('switch', { name: '启用 发版前检查' }).click();
  const untriedDialog = page.getByRole('dialog', { name: '启用「发版前检查」' });
  await expect(untriedDialog).toContainText('还没试跑过');
  await expect(untriedDialog).toContainText('来自 AIHub（陈嘉）');
  await expect(untriedDialog).toContainText('git');
  await untriedDialog.getByRole('button', { name: '仍然启用', exact: true }).click();
  await expect(untriedDialog).toHaveCount(0);
  await expect(detail(page).getByRole('switch', { name: '启用 发版前检查' })).toBeChecked();
  expect(sent).toEqual([{ action: 'enable', id: 'release-audit' }]);

  await detail(page).getByRole('button', { name: '删除', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: '删除「发版前检查」？' });
  await deleteDialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(itemRow(page, '发版前检查')).toHaveCount(0);
});

test('toggle resists rapid double-click, keeps new state while detail refreshes, retries after failure, and handles switching mid-flight', async ({ page }) => {
  await openAutomations(page);
  await itemRow(page, '检查待审 PR').click();
  const toggle = detail(page).getByRole('switch', { name: '启用 检查待审 PR' });
  await expect(toggle).toBeChecked();

  let postCount = 0;
  let releasePost: (() => void) | undefined;
  let holdDetail = false;
  let releaseDetail: (() => void) | undefined;
  let failOnce = false;

  await page.route('**/api/automations', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    postCount += 1;
    if (failOnce) {
      failOnce = false;
      return route.fulfill({ status: 500, json: { error: '主机暂时忙，请重试' } });
    }
    if (releasePost === undefined) {
      await new Promise<void>(resolve => { releasePost = resolve; });
    }
    return route.fallback();
  });

  await page.route('**/api/automations/pr-review-watch', async route => {
    if (holdDetail) {
      holdDetail = false;
      await new Promise<void>(resolve => { releaseDetail = resolve; });
    }
    return route.fallback();
  });

  holdDetail = true;
  await toggle.click();
  await expect(toggle).toBeDisabled();
  await expect.poll(() => postCount).toBe(1);
  await toggle.click({ force: true });
  expect(postCount).toBe(1);

  releasePost!();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeDisabled();
  await expect(detail(page)).toContainText('已停用');
  releaseDetail!();
  await expect(toggle).toBeEnabled();

  failOnce = true;
  releasePost = () => {};
  await toggle.click();
  await expect(detail(page)).toContainText('主机暂时忙，请重试');
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();

  releasePost = undefined;
  await toggle.click();
  await expect(toggle).toBeDisabled();
  await itemRow(page, '实时监听工单队列').click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '实时监听工单队列' })).toBeVisible();
  await itemRow(page, '检查待审 PR').click();
  const returnedToggle = detail(page).getByRole('switch', { name: '启用 检查待审 PR' });
  await expect(returnedToggle).toBeDisabled();
  holdDetail = true;
  releasePost!();
  await expect(returnedToggle).not.toBeChecked();
  await expect(returnedToggle).toBeDisabled();
  await expect(detail(page)).toContainText('已停用');
  releaseDetail!();
  await expect(returnedToggle).toBeEnabled();
});

test('expanded running output refreshes while running and reads final output when the run finishes', async ({ page }) => {
  await openAutomations(page);
  await itemRow(page, '实时监听工单队列').click();
  const runsCard = detail(page).getByRole('region', { name: '运行记录', exact: true });
  await runsCard.locator('summary').first().click();
  await expect(runsCard).toContainText('已连接到工单队列事件流');

  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'issue-stream', runId: 'run-stream-2', appendOutput: '\ntick 2: synced 4 items' },
  })).ok()).toBe(true);
  await expect(runsCard).toContainText('tick 2: synced 4 items', { timeout: 10_000 });

  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'issue-stream', runId: 'run-stream-2', status: 'failed', reason: '持续运行脚本意外退出', appendOutput: '\nexited unexpectedly' },
  })).ok()).toBe(true);
  await expect(runsCard).toContainText('exited unexpectedly', { timeout: 10_000 });
  await expect(runsCard.locator('summary').first()).toContainText('失败');
  await expect(runsCard.locator('summary').first()).toContainText('持续运行脚本意外退出');
});

test('64-character topics wrap cleanly inside the 320px side column and event card without clipping', async ({ page }) => {
  await openAutomations(page, {
    automations: {
      rows: [{
        automation: {
          id: 'long-topic-auto',
          name: '长主题检查',
          note: '验证 64 位 topic 完整可见',
          script: 'console.log("ok");',
          schedule: { kind: 'repeat', everyMinutes: 5 },
          topics: [longTopic],
          enabled: true,
          running: false,
        },
        runs: [],
        events: [{
          eventId: 'evt-long-1',
          topic: longTopic,
          id: 'item-1',
          title: '超长 topic 事件',
          at: Date.now(),
          source: 'automation',
          automationId: 'long-topic-auto',
          noListener: true,
          deliveries: [],
        }],
        pendingEvents: [],
      }],
    },
  });

  const planCard = detail(page).getByRole('region', { name: '计划和 topic', exact: true });
  const eventsCard = detail(page).getByRole('region', { name: '事件', exact: true });
  await expect(planCard.locator('.automation-topic')).toHaveText(longTopic);
  await expect(eventsCard.locator('.automation-topic')).toHaveText(longTopic);

  for (const card of [planCard, eventsCard]) {
    const metrics = await card.evaluate(node => {
      const tag = node.querySelector<HTMLElement>('.automation-topic')!;
      const cardRect = node.getBoundingClientRect();
      const tagRect = tag.getBoundingClientRect();
      return {
        fitsCard: tagRect.right <= cardRect.right + 1,
        noOverflow: tag.scrollWidth <= tag.clientWidth + 1,
      };
    });
    expect(metrics).toEqual({ fitsCard: true, noOverflow: true });
  }
});

test('empty automation page explains how to create an automation', async ({ page }) => {
  await openAutomations(page, { automations: { rows: [] } });
  await expect(main(page)).toContainText('还没有自动化任务');
  await expect(main(page)).toContainText('自动化 › 新建');
  await expect(list(page)).toHaveCount(0);
});

test('clicking an automation failure notice opens that item, or says 这个任务已经删掉 when deleted', async ({ page }) => {
  const existingNotice: SystemNotice = {
    id: 'automation-failed:ci-failure-watch:1735689600000',
    at: ago(0.2),
    read: false,
    title: '自动化「CI 失败监控」运行失败',
    reason: '自动化任务「CI 失败监控」连续失败 3 次：退出码 1',
    place: { automation: 'ci-failure-watch' },
  };
  const deletedNotice: SystemNotice = {
    id: 'automation-failed:deleted-watch:1735689500000',
    at: ago(0.3),
    read: false,
    title: '自动化「已删监控」运行失败',
    reason: '自动化任务「已删监控」连续失败 3 次',
    place: { automation: 'deleted-watch' },
  };
  await routeNotices(page, [existingNotice, deletedNotice]);
  expect((await page.request.post('/__fixture/reset', {
    data: { clientState: { automationsInstalledFolded: true } },
  })).ok()).toBe(true);
  await signIn(page);

  await bell(page).click();
  await noticeRow(page, '自动化「已删监控」运行失败').click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
  await expect(detail(page)).toContainText('这个任务已经删掉');
  await expect(detail(page)).toContainText('deleted-watch');
  await expect(list(page).locator('[aria-pressed="true"]')).toHaveCount(0);

  await bell(page).click();
  await noticeRow(page, '自动化「CI 失败监控」运行失败').click();
  await expect(detail(page).getByRole('heading', { level: 1, name: 'CI 失败监控' })).toBeVisible();
  await expect(detail(page)).toContainText('连续失败');

  expect((await page.request.post('/api/automations', { data: { action: 'delete', id: 'ci-failure-watch' } })).ok()).toBe(true);
  await bell(page).click();
  await noticeRow(page, '自动化「CI 失败监控」运行失败').click();
  await expect(detail(page)).toContainText('这个任务已经删掉');
  await expect(detail(page)).toContainText('ci-failure-watch');
  await expect(list(page).locator('[aria-pressed="true"]')).toHaveCount(0);
});
