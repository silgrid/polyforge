// carries: packages/ui/src/automation/*, packages/ui/src/messaging/SystemNotices.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx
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

async function openAutomations(page: Page, options: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  await signIn(page);
  await rail(page).getByRole('button', { name: '自动化', exact: true }).click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
}

test('lists installed and custom automations with search, folding, detail, script, runs output and events', async ({ page }) => {
  await openAutomations(page);

  await expect(group(page, '已安装').locator('.pf-list-row')).toHaveCount(2);
  await expect(group(page, '自定义').locator('.pf-list-row')).toHaveCount(4);

  const foldButton = group(page, '已安装').getByRole('button', { name: /^已安装/ });
  await foldButton.click();
  await expect(foldButton).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.automationsInstalledFolded).toBe(true);
  await foldButton.click();
  await expect(foldButton).toHaveAttribute('aria-expanded', 'true');

  await itemRow(page, '检查待审 PR').click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '检查待审 PR' })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: '计划与主题' })).toContainText('每 5 分钟');
  await expect(detail(page).getByRole('region', { name: '计划与主题' })).toContainText('github.review');
  await expect(detail(page).getByRole('region', { name: '计划与主题' })).toContainText('白名单环境变量');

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

test('enabling asks about pending trial events, warns when never tried, and disables or deletes cleanly', async ({ page }) => {
  const sent: AutomationChange[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/automations') {
      sent.push(request.postDataJSON() as AutomationChange);
    }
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
  expect(sent.at(-1)).toEqual({ action: 'enable', id: 'nightly-triage', existing: 'skip' });

  await detail(page).getByRole('switch', { name: '启用 每日问题归类' }).click();
  await expect(detail(page).getByRole('switch', { name: '启用 每日问题归类' })).not.toBeChecked();
  expect(sent.at(-1)).toEqual({ action: 'disable', id: 'nightly-triage' });

  await itemRow(page, '发版前检查').click();
  await detail(page).getByRole('switch', { name: '启用 发版前检查' }).click();
  const untriedDialog = page.getByRole('dialog', { name: '启用「发版前检查」' });
  await expect(untriedDialog).toContainText('还没试跑过');
  await expect(untriedDialog).toContainText('来自 AIHub（陈嘉）');
  await expect(untriedDialog).toContainText('git');
  await untriedDialog.getByRole('button', { name: '仍然启用', exact: true }).click();
  await expect(untriedDialog).toHaveCount(0);
  await expect(detail(page).getByRole('switch', { name: '启用 发版前检查' })).toBeChecked();
  expect(sent.at(-1)).toEqual({ action: 'enable', id: 'release-audit' });

  await detail(page).getByRole('button', { name: '删除', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: '删除「发版前检查」？' });
  await deleteDialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(itemRow(page, '发版前检查')).toHaveCount(0);
});

test('choosing 也处理这些 sends pending trial events into the event list', async ({ page }) => {
  await openAutomations(page);
  await itemRow(page, '每日问题归类').click();
  await detail(page).getByRole('switch', { name: '启用 每日问题归类' }).click();
  const pendingDialog = page.getByRole('dialog', { name: '启用「每日问题归类」' });
  await pendingDialog.getByRole('radio', { name: /也处理这些/ }).check();
  await pendingDialog.getByRole('button', { name: '确认启用', exact: true }).click();
  await expect(pendingDialog).toHaveCount(0);
  const eventsCard = detail(page).getByRole('region', { name: '事件', exact: true });
  await expect(eventsCard).toContainText('登录页二维码超时');
  await expect(eventsCard).toContainText('导出表格偶发 502');
});

test('empty automation page explains how to create an automation', async ({ page }) => {
  await openAutomations(page, { automations: { rows: [] } });
  await expect(main(page)).toContainText('还没有自动化任务');
  await expect(main(page)).toContainText('自动化 › 新建');
  await expect(list(page)).toHaveCount(0);
});

test('clicking an automation failure notice opens the automation page at that item', async ({ page }) => {
  const notice: SystemNotice = {
    id: 'automation-failed:ci-failure-watch:1735689600000',
    at: ago(0.2),
    read: false,
    title: '自动化「CI 失败监控」运行失败',
    reason: '自动化任务「CI 失败监控」连续失败 3 次：退出码 1',
    place: { automation: 'ci-failure-watch' },
  };
  await routeNotices(page, [notice]);
  expect((await page.request.post('/__fixture/reset', {
    data: { clientState: { automationsInstalledFolded: true } },
  })).ok()).toBe(true);
  await signIn(page);

  await bell(page).click();
  await noticeRow(page, '自动化「CI 失败监控」运行失败').click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
  await expect(detail(page).getByRole('heading', { level: 1, name: 'CI 失败监控' })).toBeVisible();
  await expect(detail(page)).toContainText('连续失败');
});
