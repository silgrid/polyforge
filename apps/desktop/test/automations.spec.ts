// carries: packages/ui/src/automation/*, packages/ui/src/session/agents/page/AgentListeners.tsx, packages/ui/src/session/agents/page/AgentListenerDialog.tsx, packages/ui/src/kit/library/VersionHistory.tsx, packages/ui/src/messaging/SystemNotices.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/pages/AutomationCenterPage.tsx, apps/desktop/src/renderer/pages/AppNotices.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AutomationChange, SystemNotice } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { shot } from './run-world.ts';
import { ago, bell, routeNotices, row as noticeRow } from './system-notices-fixture.ts';
import { diffCells, expectTwoColumnDiff } from './text-diff-assertions.ts';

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
  await rail(page).getByRole('button', { name: /^自动化/ }).click();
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
  await expect(planCard).toContainText('脚本无法读取自定义环境变量；gh、git 使用此主机已登录的账号。');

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
  await flyout.getByRole('button', { name: /^自动化/ }).click();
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
  await expect(pendingDialog).toContainText('当前已有 2 条未送出的事件，是否处理？');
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
  await expect(untriedDialog).toContainText('尚未试跑');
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
  await expect(main(page)).toContainText('暂无自动化任务');
  await expect(main(page).getByRole('button', { name: '新建自动化', exact: true })).toBeVisible();
  await expect(list(page)).toHaveCount(0);
});

test('clicking an automation failure notice opens that item, or says 此任务已删除 when deleted', async ({ page }) => {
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
  await expect(detail(page)).toContainText('此任务已删除');
  await expect(detail(page)).toContainText('deleted-watch');
  await expect(list(page).locator('[aria-pressed="true"]')).toHaveCount(0);

  await bell(page).click();
  await noticeRow(page, '自动化「CI 失败监控」运行失败').click();
  await expect(detail(page).getByRole('heading', { level: 1, name: 'CI 失败监控' })).toBeVisible();
  await expect(detail(page)).toContainText('连续失败');

  expect((await page.request.post('/api/automations', { data: { action: 'delete', id: 'ci-failure-watch' } })).ok()).toBe(true);
  await bell(page).click();
  await noticeRow(page, '自动化「CI 失败监控」运行失败').click();
  await expect(detail(page)).toContainText('此任务已删除');
  await expect(detail(page)).toContainText('ci-failure-watch');
  await expect(list(page).locator('[aria-pressed="true"]')).toHaveCount(0);
});

test('edits automation with shared draft editor, runs trial once, and verifies skip vs send on enabled save', async ({ page }) => {
  const sent = trackChanges(page);
  await openAutomations(page);

  await main(page).getByRole('button', { name: '新建自动化', exact: true }).click();
  const editor = main(page).getByRole('region', { name: '自动化编辑页' });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('complementary', { name: '编辑自动化的会话' })).toBeVisible();
  await expect(editor.getByRole('button', { name: '试跑', exact: true })).toHaveCount(1);
  await expect(editor.getByRole('button', { name: '删除草稿', exact: true })).toBeVisible();
  await expect(editor).toContainText('脚本无法读取自定义环境变量；gh、git 使用此主机已登录的账号。');

  const scriptFont = await editor.getByRole('textbox', { name: '脚本' }).evaluate(el => getComputedStyle(el).fontFamily);
  expect(scriptFont.toLowerCase()).toMatch(/mono|consolas|menlo|courier/);

  await editor.getByRole('textbox', { name: '名称' }).fill('每日构建巡检');
  await editor.getByRole('textbox', { name: '调用名' }).fill('daily-build-check');
  await editor.getByRole('textbox', { name: '说明' }).fill('每天检查昨日构建日志');
  await editor.getByRole('group', { name: '计划类型' }).getByRole('button', { name: '重复', exact: true }).click();
  await editor.getByRole('textbox', { name: '添加 topic' }).fill('build.daily');
  await editor.getByRole('button', { name: '添加', exact: true }).click();
  await expect(editor.locator('.automation-topic', { hasText: 'build.daily' })).toBeVisible();
  await editor.getByRole('textbox', { name: '脚本' }).fill('console.log("check build");');
  await editor.getByRole('textbox', { name: '脚本' }).blur();

  const trialCard = editor.getByRole('region', { name: '试跑结果' });
  await expect(trialCard).toContainText('脚本会实际执行');
  await editor.getByRole('button', { name: '试跑', exact: true }).click();
  await expect(trialCard).toContainText('试跑发现新条目');
  await expect(trialCard).toContainText('未送过');

  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { level: 1, name: '每日构建巡检' })).toBeVisible();

  await itemRow(page, '检查待审 PR').click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(editor).toContainText('未修改');
  await expect(editor.getByRole('button', { name: '放弃修改', exact: true })).toBeVisible();

  await editor.getByRole('textbox', { name: '说明' }).fill('每 5 分钟检查待评审 PR（更新）');
  await editor.getByRole('textbox', { name: '说明' }).blur();
  await editor.getByRole('button', { name: '试跑', exact: true }).click();
  await expect(trialCard).toContainText('trial-item-pr-review-watch');
  await expect(trialCard).toContainText('未送过');
  await editor.getByRole('button', { name: '试跑', exact: true }).click();
  await expect(trialCard).toContainText('trial-item-pr-review-watch');
  await expect(trialCard).toContainText('未送过');

  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menuitem', { name: /^新版本/ }).click();
  const saveDialog = page.getByRole('dialog', { name: '保存「检查待审 PR」' });
  await expect(saveDialog).toContainText('当前已有 1 条未送出的事件，是否处理？');
  await expect(saveDialog.getByRole('radio', { name: /只处理之后的/ })).toBeChecked();
  await saveDialog.getByRole('button', { name: '确认保存', exact: true }).click();
  await expect(saveDialog).toHaveCount(0);
  await expect(editor).toHaveCount(0);
  expect(sent.some(item => item.action === 'draft-save' && item.id === 'pr-review-watch' && item.existing === 'skip')).toBe(true);
  await expect(detail(page)).toContainText('每 5 分钟检查待评审 PR（更新）');
  await expect(detail(page).getByRole('region', { name: '事件', exact: true })).not.toContainText('trial-item-pr-review-watch');

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByRole('button', { name: '试跑', exact: true }).click();
  await expect(trialCard).toContainText('trial-item-pr-review-watch');
  await expect(trialCard).not.toContainText('未送过');
  await editor.getByRole('button', { name: '放弃修改', exact: true }).click();
  const dropDialog1 = page.getByRole('dialog', { name: '放弃修改「检查待审 PR」？' });
  await dropDialog1.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(editor).toHaveCount(0);

  await itemRow(page, 'CI 失败监控').click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByRole('textbox', { name: '说明' }).fill('检测主分支失败的构建（发送现有事件）');
  await editor.getByRole('textbox', { name: '说明' }).blur();
  await editor.getByRole('button', { name: '试跑', exact: true }).click();
  await expect(trialCard).toContainText('trial-item-ci-failure-watch');
  await expect(trialCard).toContainText('未送过');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menuitem', { name: /^新版本/ }).click();
  const sendDialog = page.getByRole('dialog', { name: '保存「CI 失败监控」' });
  await sendDialog.getByRole('radio', { name: /也处理这些/ }).check();
  await sendDialog.getByRole('button', { name: '确认保存', exact: true }).click();
  await expect(sendDialog).toHaveCount(0);
  expect(sent.some(item => item.action === 'draft-save' && item.id === 'ci-failure-watch' && item.existing === 'send')).toBe(true);
  const ciEvents = detail(page).getByRole('region', { name: '事件', exact: true });
  const ciTrialRows = ciEvents.locator('.automation-event-item', { hasText: 'trial-item-ci-failure-watch' });
  await expect(ciTrialRows).toHaveCount(1);

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByRole('button', { name: '试跑', exact: true }).click();
  await expect(trialCard).toContainText('trial-item-ci-failure-watch');
  await expect(trialCard).not.toContainText('未送过');
  await editor.getByRole('button', { name: '放弃修改', exact: true }).click();
  const dropDialog2 = page.getByRole('dialog', { name: '放弃修改「CI 失败监控」？' });
  await dropDialog2.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(ciTrialRows).toHaveCount(1);
});

test('detail stabilizes /versions requests, blocks detail trial when draft differs, and disables enable while trial runs', async ({ page }) => {
  let versionsCalls = 0;
  await page.route('**/api/automations/release-audit/versions', async route => {
    versionsCalls += 1;
    return route.fallback();
  });
  await openAutomations(page, { automations: { holdTrials: ['release-audit'] } });

  await itemRow(page, '发版前检查').click();
  await expect(detail(page).getByRole('region', { name: '试跑结果' })).toContainText('脚本会实际执行');
  await page.waitForTimeout(400);
  expect(versionsCalls).toBeLessThanOrEqual(2);

  await detail(page).getByRole('button', { name: '试跑', exact: true }).click();
  const enableSwitch = detail(page).getByRole('switch', { name: '启用 发版前检查' });
  await expect(enableSwitch).toBeDisabled();
  await expect(detail(page)).toContainText('试跑进行中，结束后再启用');
  await detail(page).getByRole('button', { name: '停止试跑', exact: true }).click();
  await expect(enableSwitch).toBeEnabled();

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = main(page).getByRole('region', { name: '自动化编辑页' });
  await editor.getByRole('textbox', { name: '脚本' }).fill('console.log("modified draft script");');
  await editor.getByRole('textbox', { name: '脚本' }).blur();
  await expect(editor).toContainText('未保存');
  await editor.getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(detail(page)).toContainText('有未保存的修改，到编辑页试跑');
  await expect(detail(page).getByRole('button', { name: '试跑', exact: true })).toBeDisabled();
  await detail(page).getByRole('button', { name: '去编辑页', exact: true }).click();
  await expect(editor).toBeVisible();

  await editor.getByRole('button', { name: '试跑', exact: true }).click();
  await expect(editor.getByRole('button', { name: '停止试跑', exact: true })).toBeVisible();
  await editor.getByRole('button', { name: '放弃修改', exact: true }).click();
  await page.getByRole('dialog', { name: '放弃修改「发版前检查」？' })
    .getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '停止试跑', exact: true })).toHaveCount(0);
  await expect(enableSwitch).toBeEnabled();

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByRole('textbox', { name: '脚本' }).fill('console.log("v2 release script");');
  await editor.getByRole('textbox', { name: '脚本' }).blur();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(editor).toHaveCount(0);
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByRole('button', { name: '返回列表', exact: true }).click();
  await detail(page).getByRole('region', { name: '历史版本' }).getByRole('button', { name: '用这个版本', exact: true }).first().click();
  await expect(detail(page)).toContainText('有未保存的修改，到编辑页试跑');
  await expect(detail(page).getByRole('button', { name: '试跑', exact: true })).toBeDisabled();
});

test('a list read from before leaving the page does not wipe what is typed in a draft made after coming back', async ({ page }) => {
  await openAutomations(page);
  await expect(itemRow(page, '检查待审 PR')).toBeVisible();
  await rail(page).getByRole('button', { name: '技能', exact: true }).click();
  await expect(main(page)).toHaveCount(0);

  let release: (() => void) | undefined;
  await page.route('**/api/automations', async route => {
    if (route.request().method() !== 'GET' || release) return route.fallback();
    const held = new Promise<void>(resolve => { release = resolve; });
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await rail(page).getByRole('button', { name: /^自动化/ }).click();
  await expect.poll(() => Boolean(release)).toBe(true);
  await rail(page).getByRole('button', { name: '技能', exact: true }).click();
  await expect(main(page)).toHaveCount(0);
  await rail(page).getByRole('button', { name: /^自动化/ }).click();

  await itemRow(page, '检查待审 PR').click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const name = main(page).getByRole('region', { name: '自动化编辑页' }).getByRole('textbox', { name: '名称', exact: true });
  await name.fill('回来后新写的名字');
  const late = page.waitForResponse(response => response.request().method() === 'GET'
    && new URL(response.url()).pathname === '/api/automations');
  release!();
  await late;
  await expect(name).toHaveValue('回来后新写的名字');
});

test('editor merges rapid schedule edits, keeps repeat mode, retains failed writes, and validates timeout', async ({ page }) => {
  await openAutomations(page);
  await itemRow(page, '检查待审 PR').click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = main(page).getByRole('region', { name: '自动化编辑页' });

  await editor.getByRole('group', { name: '重复方式' }).getByRole('button', { name: '每周几', exact: true }).click();
  let holdFirst = true;
  let releaseFirst: (() => void) | undefined;
  let failNext = false;
  let failDrop = false;
  await page.route('**/api/automations', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as AutomationChange;
    if (body.action === 'draft-drop' && failDrop) {
      failDrop = false;
      return route.fulfill({ status: 500, json: { error: '网络断开，放弃修改失败' } });
    }
    if (body.action !== 'draft-change') return route.fallback();
    if (holdFirst) {
      holdFirst = false;
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      return route.fallback();
    }
    if (failNext) {
      failNext = false;
      return route.fulfill({ status: 500, json: { error: '网络断开，保存草稿失败' } });
    }
    return route.fallback();
  });

  const weekdays = editor.getByRole('group', { name: '选星期几' });
  await weekdays.getByRole('button', { name: '六', exact: true }).click();
  await weekdays.getByRole('button', { name: '日', exact: true }).click();
  releaseFirst?.();
  await expect(weekdays.getByRole('button', { name: '一', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(weekdays.getByRole('button', { name: '六', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(weekdays.getByRole('button', { name: '日', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await editor.getByRole('group', { name: '计划类型' }).getByRole('button', { name: '重复', exact: true }).click();
  await expect(weekdays).toBeVisible();

  const timeoutBox = editor.getByRole('textbox', { name: '单次超时（分钟）' });
  await timeoutBox.fill('9999');
  await expect(editor).toContainText('单次超时须为 1 到 1440 分钟的整数。');
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(editor.getByRole('button', { name: '试跑', exact: true })).toBeDisabled();

  await editor.getByRole('group', { name: '计划类型' }).getByRole('button', { name: '持续运行', exact: true }).click();
  await expect(editor).not.toContainText('单次超时须为 1 到 1440 分钟的整数。');
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
  await expect(editor.getByRole('button', { name: '试跑', exact: true })).toBeEnabled();

  await editor.getByRole('group', { name: '计划类型' }).getByRole('button', { name: '重复', exact: true }).click();
  await timeoutBox.fill('20');
  await timeoutBox.blur();
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeEnabled();

  failNext = true;
  await editor.getByRole('textbox', { name: '添加 topic' }).fill('retry.topic');
  await editor.getByRole('button', { name: '添加', exact: true }).click();
  await expect(editor).toContainText('网络断开，保存草稿失败');
  await expect(editor.locator('.automation-topic', { hasText: 'retry.topic' })).toBeVisible();
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(editor.getByRole('button', { name: '试跑', exact: true })).toBeDisabled();

  failDrop = true;
  await editor.getByRole('button', { name: '放弃修改', exact: true }).click();
  const dropDialog = page.getByRole('dialog', { name: '放弃修改「检查待审 PR」？' });
  await dropDialog.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(dropDialog).toContainText('网络断开，放弃修改失败');
  await dropDialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(editor.locator('.automation-topic', { hasText: 'retry.topic' })).toBeVisible();

  await editor.getByRole('button', { name: '重试', exact: true }).click();
  await expect(editor).not.toContainText('网络断开，保存草稿失败');
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
});

const sampleAgents = [
  { id: 'coder', name: '写代码', note: '按要求改代码', prompt: '按要求改代码', access: 'allow-all' },
  { id: 'review', name: '代码审查', note: '只看不改，把问题列出来', prompt: '只看不改', access: 'look' },
  { id: 'approver', name: '审批助手', note: '每步确认', prompt: '每步确认', access: 'ask' },
];

const sampleAgentListeners = {
  review: {
    on: true,
    listeners: [
      { id: 'lst-pr-review', topic: 'github.review', prompt: '审查 PR', dispatch: false },
    ],
  },
  coder: {
    on: true,
    listeners: [
      { id: 'lst-pr-coder', topic: 'github.review', prompt: '修复 PR 问题', dispatch: false },
      { id: 'lst-ci-coder', topic: 'ci.failed', prompt: '修复 CI', dispatch: false },
    ],
  },
};

test('event list shows per-listener delivery statuses, marks deleted listeners, and retries exhausted deliveries', async ({ page }) => {
  await openAutomations(page, { agents: sampleAgents, agentListeners: sampleAgentListeners });

  await itemRow(page, '检查待审 PR').click();
  const eventsCard = detail(page).getByRole('region', { name: '事件', exact: true });
  await expect(eventsCard).toContainText('代码审查');
  await expect(eventsCard).toContainText('已消费');
  await expect(eventsCard).toContainText('写代码');
  await expect(eventsCard).toContainText('未消费');
  await expect(eventsCard).toContainText('失败原因：尚未登录 Claude Code');
  await expect(eventsCard).toContainText('下次重试');

  await itemRow(page, 'CI 失败监控').click();
  await expect(eventsCard).toContainText('失败原因：账号额度已用完，请稍后重试');
  const retryButton = eventsCard.getByRole('button', { name: '再送一次', exact: true });
  await expect(retryButton).toBeVisible();
  const retryRequest = page.waitForRequest(
    req => req.method() === 'POST' && req.url().includes('/api/events/evt-ci-1/deliveries/lst-ci-coder/retry'),
  );
  await retryButton.click();
  await retryRequest;
  await expect(page.locator('.desktop-toast')).toContainText('已重新排队送出');
  await expect(retryButton).toHaveCount(0);

  await openAutomations(page, { agents: sampleAgents, agentListeners: {} });
  await itemRow(page, 'CI 失败监控').click();
  await expect(eventsCard).toContainText('监听已删除');
  await expect(eventsCard).not.toContainText('下次重试');
  await expect(eventsCard.getByRole('button', { name: '再送一次', exact: true })).toHaveCount(0);
});

test('AIHub sharing shows Chinese notice for old AIHub, installs disabled, publishes version, and adopts via AdoptAutomationDialog', async ({ page }) => {
  const newCiScript = 'console.log("updated ci watcher v2");';
  await openAutomations(page, {
    shares: {
      hubs: [
        { hub: 'old-hub', error: '这个 AIHub 还不支持自动化，先升级它' },
        { hub: 'team' },
      ],
      rows: [
        {
          hub: 'team',
          kind: 'automation',
          user_id: 'usr_zhou',
          user_name: '周遥',
          item: 'ci-failure-watch',
          name: 'CI 失败监控',
          note: '检测主分支失败的构建并通知（v2）',
          version: '2027-01-01',
          hash: 'sha-ci-2',
          shared_at: '2027-01-01T08:00:00Z',
          mine: false,
          removable: false,
          content: {
            name: 'CI 失败监控',
            note: '检测主分支失败的构建并通知（v2）',
            script: newCiScript,
            schedule: { kind: 'repeat', everyMinutes: 10 },
            topics: ['ci.failed'],
            timeoutMinutes: 10,
          },
        },
        {
          hub: 'team',
          kind: 'automation',
          user_id: 'usr_chen',
          user_name: '陈嘉',
          item: 'weekly-summary',
          name: '每周巡检汇总',
          note: '汇总本周待处理项',
          version: '2027-01-01',
          hash: 'sha-wk-1',
          shared_at: '2027-01-01T07:00:00Z',
          mine: false,
          removable: false,
          content: {
            name: '每周巡检汇总',
            note: '汇总本周待处理项',
            script: 'console.log("weekly summary");',
            schedule: { kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai', days: [5] },
            topics: ['weekly.summary'],
          },
        },
      ],
    },
  });

  await main(page).getByRole('tab', { name: /AIHub 公开/ }).click();
  await expect(main(page)).toContainText('这个 AIHub 还不支持自动化，先升级它');
  await expect(main(page)).not.toContainText('CORE-400');

  await main(page).getByRole('button', { name: /^每周巡检汇总/ }).click();
  await main(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect(page.locator('.desktop-toast')).toContainText('已安装「每周巡检汇总」');
  await main(page).getByRole('button', { name: '去此主机查看', exact: true }).click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '每周巡检汇总' })).toBeVisible();
  await expect(detail(page).getByRole('switch', { name: '启用 每周巡检汇总' })).not.toBeChecked();

  await itemRow(page, 'CI 失败监控').click();
  const updateBanner = detail(page).getByRole('region', { name: 'AIHub 有新版本' });
  await expect(updateBanner).toBeVisible();
  await updateBanner.getByRole('button', { name: '改用新的', exact: true }).click();
  const adoptDialog = page.getByRole('dialog', { name: '确认改用「CI 失败监控」的新脚本？' });
  await expect(adoptDialog).toContainText(newCiScript);
  await adoptDialog.getByRole('button', { name: '确认改用', exact: true }).click();
  await expect(adoptDialog).toHaveCount(0);
  await expect(detail(page).getByRole('region', { name: '脚本', exact: true })).toContainText(newCiScript);

  await itemRow(page, '检查待审 PR').click();
  const historyCard = detail(page).getByRole('region', { name: '历史版本' });
  await historyCard.getByRole('button', { name: '公开', exact: true }).click();
  const publishDialog = page.getByRole('dialog', { name: '公开「检查待审 PR」？' });
  await expect(publishDialog).toContainText('执行计划');
  await publishDialog.getByRole('button', { name: '公开', exact: true }).click();
  await expect(publishDialog).toHaveCount(0);
  await expect(historyCard).toContainText('已公开');
});

test('agent page configures listeners with topic picker/custom input, permission warning, and hides listeners on liaison', async ({ page }) => {
  await openAutomations(page, { agents: sampleAgents });
  await rail(page).getByRole('button', { name: '智能体', exact: true }).click();
  const agentsMain = page.getByRole('main', { name: '智能体', exact: true });
  await expect(agentsMain).toBeVisible();
  const agentList = agentsMain.getByRole('navigation', { name: '智能体列表' });
  const agentDetail = agentsMain.getByRole('region', { name: '智能体详情' });

  await agentList.getByRole('button', { name: /^写代码/ }).click();
  const listenSwitch = agentDetail.getByRole('switch', { name: /^监听/ });
  await listenSwitch.click();
  await expect(agentDetail).toContainText('收到事件后它可以修改文件、执行命令');

  await agentDetail.getByRole('button', { name: '＋ 添加监听', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新增事件监听 · 写代码' });
  await expect(dialog).toContainText('收到事件后它可以修改文件、执行命令；下方开关仅控制能否派发给其他智能体和工作流。');
  await expect(dialog.getByRole('switch', { name: /允许直接派发/ })).not.toBeChecked();
  await dialog.getByRole('group', { name: '可选 topic' }).getByRole('button', { name: 'github.review', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: '监听的 topic' })).toHaveValue('github.review');
  await dialog.getByRole('textbox', { name: '收到后做什么' }).fill('收到 PR 事件后拉取分支并检查改动');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const listenerList = agentDetail.getByRole('list', { name: '监听列表' });
  await expect(listenerList).toContainText('github.review');
  await expect(listenerList).toContainText('收到 PR 事件后拉取分支并检查改动');
  await expect(listenerList.getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(listenerList.getByRole('button', { name: '删除', exact: true })).toBeVisible();

  const listenerPayloads: Array<{ on?: boolean; listeners?: Array<{ topic: string; paused?: boolean }> }> = [];
  let holdPause = true;
  let releasePause: (() => void) | undefined;
  await page.route('**/api/settings/agents', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { action?: string; on?: boolean; listeners?: Array<{ topic: string; paused?: boolean }> };
    if (body.action !== 'listeners') return route.fallback();
    listenerPayloads.push(body);
    if (holdPause) {
      holdPause = false;
      await new Promise<void>(resolve => { releasePause = resolve; });
    }
    return route.fallback();
  });

  await listenerList.getByRole('button', { name: '暂停', exact: true }).click();
  await listenSwitch.click();
  releasePause?.();
  await expect.poll(() => listenerPayloads.length).toBe(2);
  expect(listenerPayloads[0]?.listeners?.[0]?.paused).toBe(true);
  expect(listenerPayloads[1]?.on).toBe(false);
  expect(listenerPayloads[1]?.listeners?.[0]?.paused).toBe(true);
  await page.unroute('**/api/settings/agents');
  await listenSwitch.click();

  const resumePayloads: Array<{ listeners?: Array<{ topic: string; paused?: boolean }> }> = [];
  let holdResume = true;
  let releaseResume: (() => void) | undefined;
  await page.route('**/api/settings/agents', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { action?: string; listeners?: Array<{ topic: string; paused?: boolean }> };
    if (body.action !== 'listeners') return route.fallback();
    resumePayloads.push(body);
    if (holdResume) {
      holdResume = false;
      await new Promise<void>(resolve => { releaseResume = resolve; });
    }
    return route.fallback();
  });
  await listenerList.getByRole('button', { name: '恢复', exact: true }).click();
  await listenerList.getByRole('button', { name: '编辑', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: '编辑事件监听 · 写代码' });
  await editDialog.getByRole('button', { name: '保存', exact: true }).click();
  releaseResume?.();
  await expect.poll(() => resumePayloads.length).toBe(2);
  expect(resumePayloads[0]?.listeners?.[0]?.paused).toBeUndefined();
  expect(resumePayloads[1]?.listeners?.[0]?.paused).toBeUndefined();
  await expect(editDialog).toHaveCount(0);
  await page.unroute('**/api/settings/agents');

  await agentDetail.getByRole('button', { name: '＋ 添加监听', exact: true }).click();
  await dialog.getByRole('textbox', { name: '监听的 topic' }).fill('github.review');
  await expect(dialog).toContainText('同一 topic 只能有一条监听');
  await dialog.getByRole('textbox', { name: '监听的 topic' }).fill('custom.deploy');
  await dialog.getByRole('textbox', { name: '收到后做什么' }).fill('记录发布事件并派发验证');
  await dialog.getByRole('switch', { name: /允许直接派发/ }).click();
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(listenerList).toContainText('custom.deploy');
  await expect(listenerList).toContainText('允许直接派发');

  await agentList.getByRole('button', { name: /^代码审查/ }).click();
  await agentDetail.getByRole('switch', { name: /^监听/ }).click();
  await expect(agentDetail).not.toContainText('收到事件后它可以修改文件、执行命令');

  await agentList.getByRole('button', { name: /^审批助手/ }).click();
  await agentDetail.getByRole('switch', { name: /^监听/ }).click();
  await expect(agentDetail).toContainText('权限为「按需确认」');

  await agentList.getByRole('button', { name: /^联络员/ }).click();
  await expect(agentDetail.getByRole('switch', { name: /^监听/ })).toHaveCount(0);
});

test('updates unsaved list and AI editing tags from library/automation events with polling paused and preserves state', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await openAutomations(page);
  await expect.poll(async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.includes('library/automation')));
  }, { timeout: 5_000 }).toBe(true);

  const initial = (await (await page.request.get('/api/automations')).json()).automations as { id: string; note: string }[];
  const originalNote = initial.find(item => item.id === 'pr-review-watch')!.note;

  const search = list(page).getByRole('searchbox', { name: '搜索自动化' });
  await search.fill('检查');
  expect(await list(page).locator('.pf-list-row').count()).toBeGreaterThanOrEqual(2);
  await expect(list(page).locator('.pf-list-row').first()).not.toContainText('检查待审 PR');
  await itemRow(page, '检查待审 PR').click();
  await expect(itemRow(page, '检查待审 PR')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { level: 1, name: '检查待审 PR' })).toBeVisible();
  const beforeScroll = await main(page).evaluate(el => {
    el.scrollTop = 120;
    return el.scrollTop;
  });
  expect(beforeScroll).toBeGreaterThan(0);

  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  let listReads = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/automations') listReads += 1;
  });

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', create: true, editing: 'running' },
  })).ok()).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(listReads).toBe(0);
  await expect(list(page).locator('.library-editing-tag')).toHaveCount(0);

  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect.poll(() => listReads).toBe(1);
  await expect(group(page, '未保存')).toHaveCount(0);

  const savedWrap = list(page).locator('.library-row-wrap', { has: page.getByRole('button', { name: /^检查待审 PR/ }) });
  const runningTag = savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true });
  await expect(runningTag).toBeVisible();
  await expect(runningTag).toHaveAttribute('data-tone', 'blue');
  await expect(itemRow(page, '检查待审 PR').locator('.library-editing-tag')).toHaveCount(0);
  await expect(search).toHaveValue('检查');
  await expect(itemRow(page, '检查待审 PR')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { level: 1, name: '检查待审 PR' })).toBeVisible();
  const afterScroll = await main(page).evaluate(el => el.scrollTop);
  expect(Math.abs(afterScroll - beforeScroll)).toBeLessThanOrEqual(1);
  const [nameBox, rowBox, tagBox, listBox] = await Promise.all([
    itemRow(page, '检查待审 PR').locator('strong').boundingBox(),
    itemRow(page, '检查待审 PR').boundingBox(),
    runningTag.boundingBox(),
    list(page).boundingBox(),
  ]);
  expect(nameBox!.width).toBeGreaterThanOrEqual(48);
  expect(tagBox!.x >= rowBox!.x + rowBox!.width - 1 || tagBox!.y >= rowBox!.y + rowBox!.height - 1).toBe(true);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(listBox!.x + listBox!.width + 1);
  await expect.poll(() => savedWrap.evaluate(el => {
    const probe = document.createElement('div');
    probe.style.backgroundColor = 'var(--nav-active)';
    document.body.append(probe);
    const expected = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      matchesWrap: getComputedStyle(el).backgroundColor === expected,
      rowBg: getComputedStyle(el.querySelector('.pf-list-row')!).backgroundColor,
    };
  })).toEqual({ matchesWrap: true, rowBg: 'rgba(0, 0, 0, 0)' });

  await search.fill('');
  await expect(itemRow(page, '检查待审 PR')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { level: 1, name: '检查待审 PR' })).toBeVisible();

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', editing: 'awaiting' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const awaitingTag = savedWrap.getByRole('button', { name: '等你回答', exact: true });
  await expect(awaitingTag).toBeVisible();
  await expect(awaitingTag).toHaveAttribute('data-tone', 'amber');
  await shot(page, '电脑-自动化-等你回答');

  await awaitingTag.click();
  const editor = main(page).getByRole('region', { name: '自动化编辑页' });
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(editor).toHaveCount(0);

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', note: '每 5 分钟检查待审 PR（AI 已改）', editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const draftGroup = group(page, '未保存').getByRole('group', { name: '检查待审 PR' });
  await expect(draftGroup).toBeVisible();
  await expect(draftGroup.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', note: originalNote, editing: null },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect(group(page, '未保存')).toHaveCount(0);
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: '放弃修改', exact: true }).click();
  await page.getByRole('dialog', { name: '放弃修改「检查待审 PR」？' })
    .getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(editor).toHaveCount(0);

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', create: true, editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect(savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(editor).toHaveCount(0);
});

test('shows automation version history comparison in a two-column red-green diff dialog', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openAutomations(page);
  await itemRow(page, '检查待审 PR').click();
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = main(page).getByRole('region', { name: '自动化编辑页' });
  await editor.getByRole('textbox', { name: '说明' }).fill('每 5 分钟检查 GitHub 待我评审的 PR（新版）');
  const scriptBox = editor.getByRole('textbox', { name: '脚本' });
  const currentScript = await scriptBox.inputValue();
  await scriptBox.fill(currentScript.replace("'github.review'", "'github.review.v2'"));
  await scriptBox.blur();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(editor).toHaveCount(0);

  const historyCard = detail(page).getByRole('region', { name: '历史版本', exact: true });
  await historyCard.getByRole('listitem', { name: '2026-12-31 10:00', exact: true })
    .getByRole('button', { name: '与当前对比', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(diffCells(dialog, 'remove').filter({ hasText: 'github.review' })).toHaveCount(1);
  await expect(diffCells(dialog, 'add').filter({ hasText: 'github.review.v2' })).toHaveCount(1);
  await expect(dialog.locator('.agents-diff-fold').first()).toContainText('其余');
  await expectTwoColumnDiff(page, dialog);
  await shot(page, '电脑-自动化-历史对照');
});

function sampleRow(
  id: string,
  name: string,
  overrides: Record<string, unknown> = {},
  runs: Record<string, unknown>[] = [],
) {
  return {
    automation: {
      id,
      name,
      note: `${name}说明`,
      script: 'console.log("ok");',
      schedule: { kind: 'repeat', everyMinutes: 5 },
      topics: ['demo.topic'],
      enabled: true,
      running: false,
      ...overrides,
    },
    runs,
    events: [],
    pendingEvents: [],
  };
}

async function waitAutomationStream(page: Page) {
  await expect.poll(async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.includes('automations')));
  }, { timeout: 5_000 }).toBe(true);
}

async function readClientState(page: Page) {
  const response = await page.request.get('/api/client-state');
  expect(response.ok()).toBe(true);
  return (await response.json() as { state: Record<string, unknown> }).state;
}

test('shows failure dot from automation events across expanded rail, folded abilities header, and folded strip, opens directly and persists seen', async ({ page }) => {
  const installed = sampleRow('inst-watch', '已安装巡检', {
    origin: {
      hub: 'team',
      user: 'usr_zhou',
      by: '周遥',
      item: 'inst-watch',
      version: '2026-12-30',
      hash: 'sha-inst-1',
      at: '2026-12-30 10:00',
    },
  });
  expect((await page.request.post('/__fixture/reset', {
    data: {
      automations: { rows: [installed] },
      clientState: { automationsInstalledFolded: true },
    },
  })).ok()).toBe(true);
  await signIn(page);
  await waitAutomationStream(page);

  const autoButton = rail(page).getByRole('button', { name: /^自动化/ });
  await expect(autoButton).toHaveAccessibleName('自动化');
  await expect(autoButton.locator('.shell-rail-dot')).toHaveCount(0);
  await expect(autoButton.locator('.shell-rail-count')).toHaveCount(0);

  const failedAt = Date.now();
  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'inst-watch', runId: 'run-inst-1', create: true, status: 'failed', startedAt: failedAt, reason: '退出码 1', fullOutput: 'failed output' },
  })).ok()).toBe(true);

  await expect(autoButton).toHaveAccessibleName('自动化，1 个失败');
  await expect(autoButton.locator('.shell-rail-dot')).toBeVisible();
  await expect(autoButton.locator('.shell-rail-count')).toHaveCount(0);

  const abilitiesToggle = rail(page).getByRole('button', { name: '能力', exact: true });
  await abilitiesToggle.click();
  await expect(abilitiesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(abilitiesToggle.locator('.shell-rail-dot')).toBeVisible();
  await abilitiesToggle.click();
  await expect(abilitiesToggle.locator('.shell-rail-dot')).toHaveCount(0);

  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const stripAbilities = rail(page).locator('.shell-fold-strip').getByRole('button', { name: '能力', exact: true });
  await expect(stripAbilities).toHaveAttribute('aria-description', '自动化，1 个失败');
  await expect(stripAbilities.locator('.shell-rail-dot')).toBeVisible();

  await stripAbilities.hover();
  const flyout = rail(page).getByRole('group', { name: '能力', exact: true });
  const flyoutAuto = flyout.getByRole('button', { name: /^自动化/ });
  await expect(flyoutAuto).toHaveAccessibleName('自动化，1 个失败');
  await expect(flyoutAuto.locator('.shell-rail-dot')).toBeVisible();
  await flyoutAuto.click();

  await expect(main(page)).toBeVisible({ timeout: 20_000 });
  await expect(detail(page).getByRole('heading', { level: 1, name: '已安装巡检' })).toBeVisible();
  await expect(group(page, '已安装').locator('.library-fold')).toHaveAttribute('aria-expanded', 'true');
  await expect(stripAbilities.locator('.shell-rail-dot')).toHaveCount(0);
  await expect(stripAbilities).not.toHaveAttribute('aria-description');
  await expect.poll(async () => (await readClientState(page)).automationFailedSeen).toEqual({ 'inst-watch': failedAt });

  await rail(page).getByRole('button', { name: '展开侧栏', exact: true }).click();
  await page.reload();
  await expect(rail(page).getByRole('button', { name: '自动化', exact: true })).toBeVisible();
  await expect(rail(page).locator('.shell-rail-dot')).toHaveCount(0);
});

test('marks a repeated failure seen only after the open detail actually displays the new run', async ({ page }) => {
  const firstAt = Date.now() - 60_000;
  const secondAt = Date.now();
  const failing = sampleRow('repeat-fail', '重复失败任务', {}, [
    { id: 'run-1', startedAt: firstAt, endedAt: firstAt + 1_000, durationMs: 1_000, status: 'failed', reason: '退出码 1', outputTail: 'err 1', fullOutput: 'err 1' },
  ]);
  expect((await page.request.post('/__fixture/reset', { data: { automations: { rows: [failing] } } })).ok()).toBe(true);
  await signIn(page);
  await waitAutomationStream(page);

  const autoButton = rail(page).getByRole('button', { name: /^自动化/ });
  await expect(autoButton).toHaveAccessibleName('自动化，1 个失败');
  await autoButton.click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '重复失败任务' })).toBeVisible();
  await expect(autoButton).toHaveAccessibleName('自动化');
  await expect.poll(async () => (await readClientState(page)).automationFailedSeen).toEqual({ 'repeat-fail': firstAt });

  let held = false;
  let releaseDetail: (() => void) | undefined;
  await page.route('**/api/automations/repeat-fail', async route => {
    if (!held) {
      held = true;
      await new Promise<void>(resolve => { releaseDetail = resolve; });
    }
    return route.fallback();
  });

  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'repeat-fail', runId: 'run-2', create: true, status: 'failed', startedAt: secondAt, reason: '退出码 2', fullOutput: 'err 2' },
  })).ok()).toBe(true);

  await expect(autoButton).toHaveAccessibleName('自动化，1 个失败');
  await expect(autoButton.locator('.shell-rail-dot')).toBeVisible();
  await expect.poll(() => Boolean(releaseDetail)).toBe(true);
  await expect.poll(async () => (await readClientState(page)).automationFailedSeen).toEqual({ 'repeat-fail': firstAt });
  await expect(autoButton.locator('.shell-rail-dot')).toBeVisible();

  releaseDetail!();
  const runsCard = detail(page).getByRole('region', { name: '运行记录', exact: true });
  await expect(runsCard.locator('summary').first()).toContainText('退出码 2');
  await expect(autoButton).toHaveAccessibleName('自动化');
  await expect(autoButton.locator('.shell-rail-dot')).toHaveCount(0);
  await expect.poll(async () => (await readClientState(page)).automationFailedSeen).toEqual({ 'repeat-fail': secondAt });
});

test('merges seen failures across two open windows without disconnecting', async ({ page, context }) => {
  const installedOk = sampleRow('win-inst-ok', '安装正常任务', {
    origin: {
      hub: 'team',
      user: 'usr_chen',
      by: '陈嘉',
      item: 'win-inst-ok',
      version: '2026-12-30',
      hash: 'sha-wok-1',
      at: '2026-12-30 09:00',
    },
  });
  const failA = sampleRow('win-fail-a', '双窗失败甲');
  const failB = sampleRow('win-fail-b', '双窗失败乙');
  await openAutomations(page, { automations: { rows: [installedOk, failA, failB] } });
  await waitAutomationStream(page);
  await expect(detail(page).getByRole('heading', { level: 1, name: '安装正常任务' })).toBeVisible();

  const second = await context.newPage();
  try {
    await second.goto('/');
    await expect(rail(second).getByRole('button', { name: '自动化', exact: true })).toBeVisible();
    await rail(second).getByRole('button', { name: /^自动化/ }).click();
    await expect(detail(second).getByRole('heading', { level: 1, name: '安装正常任务' })).toBeVisible();

    const tA = Date.now();
    const tB = tA + 20;
    expect((await page.request.post('/__fixture/automation-run', {
      data: { id: 'win-fail-a', runId: 'run-wa-1', create: true, status: 'failed', startedAt: tA },
    })).ok()).toBe(true);
    expect((await page.request.post('/__fixture/automation-run', {
      data: { id: 'win-fail-b', runId: 'run-wb-1', create: true, status: 'failed', startedAt: tB },
    })).ok()).toBe(true);

    await expect(rail(page).getByRole('button', { name: '自动化，2 个失败', exact: true })).toBeVisible();
    await expect(rail(second).getByRole('button', { name: '自动化，2 个失败', exact: true })).toBeVisible();

    await itemRow(page, '双窗失败甲').click();
    await expect(detail(page).getByRole('heading', { level: 1, name: '双窗失败甲' })).toBeVisible();
    await expect.poll(async () => (await readClientState(page)).automationFailedSeen).toEqual({ 'win-fail-a': tA });

    await itemRow(second, '双窗失败乙').click();
    await expect(detail(second).getByRole('heading', { level: 1, name: '双窗失败乙' })).toBeVisible();
    await expect(rail(second).getByRole('button', { name: '自动化', exact: true })).toBeVisible();
    await expect(rail(second).locator('.shell-rail-dot')).toHaveCount(0);
    await expect.poll(async () => (await readClientState(page)).automationFailedSeen).toEqual({
      'win-fail-a': tA,
      'win-fail-b': tB,
    });
  } finally {
    await second.close();
  }
});

test('unfolds installed group again on a second direct jump and when the target loads later', async ({ page }) => {
  const firstAt = Date.now() - 30_000;
  const reopenNotice: SystemNotice = {
    id: 'automation-failed:reopen-inst:1735689600000',
    at: ago(0.2),
    read: false,
    title: '自动化「二次直达任务」运行失败',
    reason: '自动化任务「二次直达任务」连续失败 3 次',
    place: { automation: 'reopen-inst' },
  };
  const installed = sampleRow('reopen-inst', '二次直达任务', {
    origin: {
      hub: 'team',
      user: 'usr_zhou',
      by: '周遥',
      item: 'reopen-inst',
      version: '2026-12-30',
      hash: 'sha-reopen-1',
      at: '2026-12-30 10:00',
    },
  }, [{ id: 'run-re-1', startedAt: firstAt, endedAt: firstAt + 500, durationMs: 500, status: 'failed', reason: '退出码 1' }]);

  await routeNotices(page, [reopenNotice]);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      automations: { rows: [installed] },
      clientState: { automationsInstalledFolded: true },
    },
  })).ok()).toBe(true);
  await signIn(page);
  await waitAutomationStream(page);

  const autoButton = rail(page).getByRole('button', { name: /^自动化/ });
  await expect(autoButton).toHaveAccessibleName('自动化，1 个失败');
  await autoButton.click();
  const foldButton = group(page, '已安装').locator('.library-fold');
  await expect(detail(page).getByRole('heading', { level: 1, name: '二次直达任务' })).toBeVisible();
  await expect(foldButton).toHaveAttribute('aria-expanded', 'true');

  await foldButton.click();
  await expect(foldButton).toHaveAttribute('aria-expanded', 'false');

  await bell(page).click();
  await noticeRow(page, '自动化「二次直达任务」运行失败').click();
  await expect(foldButton).toHaveAttribute('aria-expanded', 'true');

  const lateNotice: SystemNotice = {
    id: 'automation-failed:late-inst:1735689600000',
    at: ago(0.1),
    read: false,
    title: '自动化「延迟加载任务」运行失败',
    reason: '自动化任务「延迟加载任务」连续失败 3 次',
    place: { automation: 'late-inst' },
  };
  const lateInstalled = sampleRow('late-inst', '延迟加载任务', {
    origin: {
      hub: 'team',
      user: 'usr_zhou',
      by: '周遥',
      item: 'late-inst',
      version: '2026-12-30',
      hash: 'sha-late-1',
      at: '2026-12-30 10:00',
    },
  });
  await routeNotices(page, [lateNotice]);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      automations: { rows: [lateInstalled] },
      clientState: { automationsInstalledFolded: true },
    },
  })).ok()).toBe(true);

  let holdList = true;
  let releaseList: (() => void) | undefined;
  await page.route('**/api/automations', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (holdList) {
      return route.fulfill({ json: { automations: [], drafts: [] } });
    }
    if (!releaseList) {
      await new Promise<void>(resolve => { releaseList = resolve; });
    }
    return route.fallback();
  });

  await signIn(page);
  holdList = false;
  await bell(page).click();
  await noticeRow(page, '自动化「延迟加载任务」运行失败').click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => Boolean(releaseList)).toBe(true);
  releaseList!();
  await expect(detail(page).getByRole('heading', { level: 1, name: '延迟加载任务' })).toBeVisible();
  await expect(group(page, '已安装').locator('.library-fold')).toHaveAttribute('aria-expanded', 'true');
});

test('clears search, puts failed items first in each group, and lands on the first unseen failure without jumping on wide screens', async ({ page }) => {
  const installedOk = sampleRow('inst-ok', '安装正常任务', {
    origin: {
      hub: 'team',
      user: 'usr_chen',
      by: '陈嘉',
      item: 'inst-ok',
      version: '2026-12-30',
      hash: 'sha-ok-1',
      at: '2026-12-30 09:00',
    },
  });
  const customOk = sampleRow('custom-ok', '普通自定义任务');
  const failA = sampleRow('fail-a', '失败任务甲');
  const failB = sampleRow('fail-b', '失败任务乙');
  await openAutomations(page, { automations: { rows: [installedOk, customOk, failA, failB] } });
  await waitAutomationStream(page);

  const search = list(page).getByRole('searchbox', { name: '搜索自动化' });
  await search.fill('安装正常任务');
  await expect(itemRow(page, '安装正常任务')).toBeVisible();
  await expect(itemRow(page, '普通自定义任务')).toHaveCount(0);

  const at = Date.now();
  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'fail-a', runId: 'run-fa-1', create: true, status: 'failed', startedAt: at, reason: '退出码 1' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'fail-b', runId: 'run-fb-1', create: true, status: 'timeout', startedAt: at + 10, reason: '运行超时' },
  })).ok()).toBe(true);

  const autoButton = rail(page).getByRole('button', { name: /^自动化/ });
  await expect(autoButton).toHaveAccessibleName('自动化，2 个失败');
  await autoButton.click();

  await expect(search).toHaveValue('');
  const customTitles = await group(page, '自定义').locator('.pf-list-row strong').allTextContents();
  expect(customTitles.slice(0, 2)).toEqual(['失败任务甲', '失败任务乙']);
  expect(customTitles[2]).toBe('普通自定义任务');

  await expect(detail(page).getByRole('heading', { level: 1, name: '失败任务甲' })).toBeVisible();
  await expect(autoButton).toHaveAccessibleName('自动化，1 个失败');
  await expect(autoButton.locator('.shell-rail-dot')).toBeVisible();
  await expect(detail(page).getByRole('heading', { level: 1, name: '失败任务甲' })).toBeVisible();

  await itemRow(page, '失败任务乙').click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '失败任务乙' })).toBeVisible();
  await expect(autoButton).toHaveAccessibleName('自动化');
  await expect(autoButton.locator('.shell-rail-dot')).toHaveCount(0);
});

test('syncs seen failures from another client on reconnect while keeping unsaved local client state', async ({ page }) => {
  const failedAt = Date.now() - 30_000;
  const failing = sampleRow('sync-fail', '跨端同步任务', {}, [
    { id: 'run-sync-1', startedAt: failedAt, endedAt: failedAt + 500, durationMs: 500, status: 'failed', reason: '退出码 1' },
  ]);
  expect((await page.request.post('/__fixture/reset', { data: { automations: { rows: [failing] } } })).ok()).toBe(true);
  await signIn(page);
  await waitAutomationStream(page);

  const autoButton = rail(page).getByRole('button', { name: /^自动化/ });
  await expect(autoButton).toHaveAccessibleName('自动化，1 个失败');

  let releasePatch: (() => void) | undefined;
  await page.route('**/api/client-state', async route => {
    if (route.request().method() === 'PATCH' && !releasePatch) {
      await new Promise<void>(resolve => { releasePatch = resolve; });
    }
    return route.fallback();
  });

  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: /^主题/ }).click();
  await page.getByRole('menu', { name: '主题' }).getByRole('menuitemradio', { name: '深色' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => Boolean(releasePatch)).toBe(true);

  expect((await page.request.patch('/api/client-state', {
    data: { automationFailedSeen: { 'sync-fail': failedAt } },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/drop', { data: { failures: 1 } })).ok()).toBe(true);

  await expect(autoButton).toHaveAccessibleName('自动化', { timeout: 10_000 });
  await expect(autoButton.locator('.shell-rail-dot')).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  releasePatch!();
  await expect.poll(async () => (await readClientState(page)).theme).toBe('dark');
  await expect.poll(async () => (await readClientState(page)).automationFailedSeen).toEqual({ 'sync-fail': failedAt });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('shows running count across rail states, clears on disable, ignores trials and disabled failures, and does not poll while idle', async ({ page }) => {
  await page.clock.install();
  const runningRow = sampleRow('live-runner', '持续运行任务', {
    schedule: { kind: 'continuous' },
    enabled: true,
    running: true,
  }, [{ id: 'run-live-1', startedAt: Date.now() - 5_000, status: 'running' }]);
  const disabledFailed = sampleRow('disabled-failed', '停用失败任务', {
    enabled: false,
    running: false,
  }, [{ id: 'run-dis-1', startedAt: Date.now() - 10_000, endedAt: Date.now() - 9_000, durationMs: 1_000, status: 'failed' }]);
  const trialFail = sampleRow('trial-fail-auto', '试跑失败任务');
  const trialRun = sampleRow('trial-run-auto', '试跑运行任务');

  expect((await page.request.post('/__fixture/reset', {
    data: {
      automations: {
        rows: [runningRow, disabledFailed, trialFail, trialRun],
        failTrials: ['trial-fail-auto'],
        holdTrials: ['trial-run-auto'],
      },
    },
  })).ok()).toBe(true);
  await signIn(page);
  await waitAutomationStream(page);

  const autoButton = rail(page).getByRole('button', { name: /^自动化/ });
  await expect(autoButton).toHaveAccessibleName('自动化，1 个运行中');
  await expect(autoButton.locator('.shell-rail-count')).toHaveText('1');
  await expect(autoButton.locator('.shell-rail-dot')).toHaveCount(0);

  const abilitiesToggle = rail(page).getByRole('button', { name: '能力', exact: true });
  await abilitiesToggle.click();
  await expect(abilitiesToggle.locator('.shell-rail-count')).toHaveText('1');
  await abilitiesToggle.click();
  await expect(abilitiesToggle.locator('.shell-rail-count')).toHaveCount(0);

  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const stripAbilities = rail(page).locator('.shell-fold-strip').getByRole('button', { name: '能力', exact: true });
  await expect(stripAbilities).toHaveAttribute('aria-description', '自动化，1 个运行中');
  await expect(stripAbilities.locator('.shell-rail-count')).toHaveText('1');
  await rail(page).getByRole('button', { name: '展开侧栏', exact: true }).click();

  let idleReads = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/automations') idleReads += 1;
  });
  for (let step = 0; step < 6; step += 1) {
    await page.clock.runFor(5_000);
    expect((await page.request.post('/__fixture/heartbeat')).ok()).toBe(true);
  }
  expect(idleReads).toBe(0);

  expect((await page.request.post('/api/automations', { data: { action: 'trial', id: 'trial-fail-auto' } })).ok()).toBe(true);
  expect((await page.request.post('/api/automations', { data: { action: 'trial', id: 'trial-run-auto' } })).ok()).toBe(true);
  await expect.poll(() => idleReads).toBeGreaterThanOrEqual(1);
  await expect(autoButton).toHaveAccessibleName('自动化，1 个运行中');
  await expect(autoButton.locator('.shell-rail-count')).toHaveText('1');
  await expect(autoButton.locator('.shell-rail-dot')).toHaveCount(0);

  expect((await page.request.post('/api/automations', { data: { action: 'disable', id: 'live-runner' } })).ok()).toBe(true);
  await expect(autoButton).toHaveAccessibleName('自动化');
  await expect(autoButton.locator('.shell-rail-count')).toHaveCount(0);
  await expect(autoButton.locator('.shell-rail-dot')).toHaveCount(0);
});

async function captureThemes(page: Page, prefix: string) {
  if (process.env.CLIENT_SHOTS !== '1') return;
  for (const theme of ['light', 'dark', 'mist'] as const) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await page.screenshot({ path: test.info().outputPath(`${prefix}-${theme}.png`), animations: 'disabled' });
  }
}

test('captures rail badge screenshots across 1440 expanded and folded layouts and all three themes', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const failedAt = Date.now() - 5_000;
  const dotRow = sampleRow('shot-fail', '构建失败告警', {}, [
    { id: 'run-shot-1', startedAt: failedAt, endedAt: failedAt + 1_000, durationMs: 1_000, status: 'failed' },
  ]);
  expect((await page.request.post('/__fixture/reset', { data: { automations: { rows: [dotRow] } } })).ok()).toBe(true);
  await signIn(page);
  await expect(rail(page).getByRole('button', { name: '自动化，1 个失败', exact: true }).locator('.shell-rail-dot')).toBeVisible();
  await captureThemes(page, 'automation-rail-1440-dot');

  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const stripAbilities = rail(page).locator('.shell-fold-strip').getByRole('button', { name: '能力', exact: true });
  await expect(stripAbilities.locator('.shell-rail-dot')).toBeVisible();
  await captureThemes(page, 'automation-rail-folded-dot');

  const countRows = Array.from({ length: 3 }, (_, index) => sampleRow(`shot-run-${index}`, `运行任务 ${index + 1}`, {
    schedule: { kind: 'continuous' },
    enabled: true,
    running: true,
  }, [{ id: `run-live-${index}`, startedAt: failedAt, status: 'running' }]));
  expect((await page.request.post('/__fixture/reset', { data: { automations: { rows: countRows } } })).ok()).toBe(true);
  await page.reload();
  await expect(stripAbilities.locator('.shell-rail-count')).toHaveText('3');
  await captureThemes(page, 'automation-rail-folded-count');

  await rail(page).getByRole('button', { name: '展开侧栏', exact: true }).click();
  await expect(rail(page).getByRole('button', { name: '自动化，3 个运行中', exact: true }).locator('.shell-rail-count')).toHaveText('3');
  await captureThemes(page, 'automation-rail-1440-count');
});
