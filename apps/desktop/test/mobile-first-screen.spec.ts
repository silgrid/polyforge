// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/WorkItemsView.tsx, packages/ui/src/workitem/WorkDetails.tsx, apps/desktop/src/renderer/work-items-view.css, apps/desktop/src/renderer/WorkflowsView.tsx, apps/desktop/src/renderer/workflow-view.css, apps/desktop/src/renderer/dashboard/*, apps/desktop/src/renderer/RunPane.tsx, apps/desktop/src/renderer/RunFlyout.tsx, apps/desktop/src/renderer/WorkStepPreview.tsx, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/memory/MemoryView.tsx, apps/desktop/test/phone-fixture.ts, apps/desktop/src/renderer/WorkItemParts.tsx
// A phone's first screen (polyforge#318, UI audit R5): on each page the Android app shows, its first content starts
// within the screen's first 35% and at most two rows of controls stand above it (a title row and one of controls), at
// each phone width at that phone's real height (phone-fixture.ts phoneHeights). The audit measured dev.31 at 34–70% on
// 工单, 工作流 and AIHub; 会话 and 记忆 were already there.
import { expect, test } from '@playwright/test';
import { expectFirstScreen, fromDrawer, openPhoneApp, realHeight, tool } from './phone-fixture.ts';

test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ page }, info) => {
  await realHeight(page, info);
  await openPhoneApp(page);
});

test('工单: the list, then a work item\'s detail under its title row', async ({ page }) => {
  await fromDrawer(page, '工单入口');
  await expectFirstScreen(page, '.work-row', '工单列表');
  await page.locator('.work-row').first().click();
  await expectFirstScreen(page, '.work-detail .work-fields', '工单详情');
  await expect(page.getByRole('navigation', { name: '工作分类' })).toBeHidden();
});

test('工作流: the list, then a workflow\'s step graph under its title row', async ({ page }) => {
  await fromDrawer(page, '工作流');
  await expectFirstScreen(page, '.wf-list section button', '工作流列表');
  await page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^develop/ }).first().click();
  await expectFirstScreen(page, '.wf-dag, [aria-label$="步骤图"]', '工作流详情');
});

test('AIHub: 运行态势, 我的工单, then a work item\'s detail', async ({ page }) => {
  await fromDrawer(page, 'AIHub');
  const dash = page.getByRole('main', { name: 'AIHub', exact: true });
  await expectFirstScreen(page, '.dash-metric', 'AIHub 运行态势');
  await dash.getByRole('navigation', { name: 'AIHub 子页' }).getByRole('button', { name: '我的工单', exact: true }).click();
  await expectFirstScreen(page, '.dash-phone-card', 'AIHub 我的工单');
  await dash.locator('.dash-phone-card button').first().click();
  await expectFirstScreen(page, '.dash-detail .dash-fields', 'AIHub 工单详情');
});

test('a running work item: its status and steps right under its title', async ({ page }) => {
  await tool(page, '运行态').click();
  await page.locator('#workstation-panels').getByRole('button', { name: /polyforge#999/ }).click();
  await expectFirstScreen(page, '.run-flyout .run-kv', '工单详情');
});

test('会话 and 记忆 keep their first screen', async ({ page }) => {
  await fromDrawer(page, 'Pi 历史', true);
  await expect(page.getByRole('textbox', { name: '消息', exact: true }).first()).toBeVisible({ timeout: 10_000 });
  await expectFirstScreen(page, '.conversation-pane[data-selected="true"] .session-message', '会话');
  await fromDrawer(page, '记忆');
  await expectFirstScreen(page, '.memory-row', '记忆');
});
