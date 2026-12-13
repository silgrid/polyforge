// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/session-activity.ts, packages/ui/src/session/session-panes.css, apps/desktop/src/renderer/app-shell.css
// A session tab's status mark on a phone, once per phone width (playwright.config.ts phone-*): the sidebar row's mark
// (session-activity.spec.ts checks both against a real host) before the title in the phone's tab bar — a spinner while
// the session runs, amber while it waits for an answer, a green dot once it ended while another tab was shown, gone
// when its tab is opened again. The mark stays inside the bar and the tab keeps its 140 px.
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';

/** A directory for the marks' screenshots (review only). */
const shots = process.env.TAB_ACTIVITY_SHOTS;
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const mark = (page: Page, name: string) => page.locator('.pane-tab').filter({ has: tab(page, name) }).locator('[data-activity]');

async function fixture(request: APIRequestContext, path: string, data: Record<string, unknown>) {
  expect((await request.post(`/__fixture/${path}`, { data })).ok(), path).toBe(true);
}

async function open(page: Page, title: string) {
  await navButton(page).click();
  await rail(page).getByTitle(title, { exact: true }).click();
  await expect(rail(page)).toBeHidden();
  await expect(tab(page, title)).toHaveAttribute('aria-selected', 'true');
}

/** Session `name`'s tab shows `activity` (the sidebar reads the host's list every 5 s), inside the bar, before the title. */
async function shows(page: Page, info: TestInfo, name: string, activity: 'running' | 'awaiting' | 'unread') {
  await expect(mark(page, name)).toHaveAttribute('data-activity', activity, { timeout: 12_000 });
  await expect(tab(page, name)).toHaveAccessibleDescription({ running: '运行中', awaiting: '等待答复', unread: '有新消息' }[activity]);
  const bar = (await page.locator('.pane-tabbar').boundingBox())!;
  const dot = (await mark(page, name).boundingBox())!;
  const title = (await tab(page, name).locator('.pane-tab-title').boundingBox())!;
  expect(dot.y).toBeGreaterThanOrEqual(bar.y);
  expect(dot.y + dot.height).toBeLessThanOrEqual(bar.y + bar.height);
  expect(dot.x + dot.width).toBeLessThanOrEqual(title.x);
  expect((await page.locator('.pane-tab').filter({ has: tab(page, name) }).boundingBox())!.width).toBeLessThanOrEqual(140);
  const width = page.viewportSize()!.width;
  const clip = { x: 0, y: 0, width, height: 120 };
  await page.screenshot({ path: info.outputPath(`tab-${activity}-${width}.png`), clip });
  if (shots) await page.screenshot({ path: `${shots}/phone-${width}-${activity}.png`, clip });
}

test('on a phone a session tab shows a spinner while it runs, amber while it waits, a green dot after it ends out of view', async ({ page, request }, info) => {
  test.setTimeout(90_000);
  await page.clock.install();
  await fixture(request, 'reset', {});
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page, 'Pi 历史');
  await expect(mark(page, 'Pi 历史')).toHaveCount(0);

  await fixture(request, 'emit', { id: 'seed-pi', event: { type: 'agent_start' } });
  await page.clock.runFor(5_000);
  await shows(page, info, 'Pi 历史', 'running');
  await fixture(request, 'dialog', { id: 'seed-pi', dialog: { id: 'pi-confirm', method: 'confirm', title: '继续吗？', message: '确认后继续。' } });
  await page.clock.runFor(5_000);
  await shows(page, info, 'Pi 历史', 'awaiting');

  // Another tab is shown when the run ends: the green dot; opening the tab again clears it.
  await open(page, 'Claude 历史');
  await fixture(request, 'release', { id: 'seed-pi' });
  await page.clock.runFor(5_000);
  await shows(page, info, 'Pi 历史', 'unread');
  await expect(mark(page, 'Claude 历史')).toHaveCount(0);
  await tab(page, 'Pi 历史').click();
  await expect(mark(page, 'Pi 历史')).toHaveCount(0);
  await expect(mark(page, 'Claude 历史')).toHaveCount(0);
});
