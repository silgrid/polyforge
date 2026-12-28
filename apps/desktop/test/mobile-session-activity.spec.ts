// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/session-activity.ts, packages/ui/src/session/session-panes.css, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';
import { signIn } from './page-fixture.ts';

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

test('on a phone a session tab shows a spinner while it runs, amber while it waits, a green dot after it ends out of view @phone-390-only', async ({ page, request }, info) => {
  test.setTimeout(90_000);
  await page.clock.install();
  await fixture(request, 'reset', {});
  await signIn(page);
  await open(page, 'Pi 历史');
  await expect(mark(page, 'Pi 历史')).toHaveCount(0);

  await fixture(request, 'emit', { id: 'seed-pi', event: { type: 'agent_start' } });
  await page.clock.runFor(5_000);
  await shows(page, info, 'Pi 历史', 'running');
  await fixture(request, 'dialog', { id: 'seed-pi', dialog: { id: 'pi-confirm', method: 'confirm', title: '继续吗？', message: '确认后继续。' } });
  await page.clock.runFor(5_000);
  await shows(page, info, 'Pi 历史', 'awaiting');

  await open(page, 'Claude 历史');
  await fixture(request, 'release', { id: 'seed-pi' });
  await page.clock.runFor(5_000);
  await shows(page, info, 'Pi 历史', 'unread');
  await expect(mark(page, 'Claude 历史')).toHaveCount(0);
  await tab(page, 'Pi 历史').click();
  await expect(mark(page, 'Pi 历史')).toHaveCount(0);
  await expect(mark(page, 'Claude 历史')).toHaveCount(0);
});

test('on a phone a sub-agent\'s box and its amber mark stay after the turn ends, and go once it is answered @phone-390-only', async ({ page, request }, info) => {
  test.setTimeout(90_000);
  await page.clock.install();
  await fixture(request, 'reset', {});
  await signIn(page);
  await open(page, 'Claude 历史');
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('跑一下检查');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await shows(page, info, 'Claude 历史', 'running');
  await fixture(request, 'dialog', { id: 'seed-claude', dialog: { id: 'agent-asks', method: 'select', title: 'claude 请求使用 Bash\nnpm test',
    options: ['允许一次', '拒绝'], agent: '跑页面测试' } });
  await page.clock.runFor(5_000);
  await shows(page, info, 'Claude 历史', 'awaiting');
  const card = page.locator('fieldset.session-dialog');
  await expect(card.locator('.session-dialog-source')).toHaveText('会话「Claude 历史」 · 子 Agent「跑页面测试」');

  await fixture(request, 'release', { id: 'seed-claude' });
  await expect(page.getByText('流式回答完成', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await expect(card).toBeVisible();
  await page.clock.runFor(5_000);
  await shows(page, info, 'Claude 历史', 'awaiting');
  await page.screenshot({ path: info.outputPath('phone-agent-box.png') });
  await card.getByRole('button', { name: '允许一次', exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.clock.runFor(5_000);
  await expect(mark(page, 'Claude 历史')).toHaveCount(0);
});
