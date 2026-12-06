// carries: apps/client/src/renderer/App.tsx, apps/client/src/renderer/SessionRows.tsx, apps/client/src/renderer/session-activity.ts, apps/client/src/renderer/app-shell.css
// A session's status mark on a phone, once per phone width (playwright.config.ts phone-*): a phone has no tab bar
// (polyforge#318), so the mark of the session shown sits before its name in the top bar — a spinner while the session
// runs, amber while it waits for an answer, said to a screen reader too — inside the bar. One that ends while another
// is shown gets the drawer row's green dot (session-activity.spec.ts checks the rows against a real host), gone once it
// is opened again.
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';

/** A directory for the marks' screenshots (review only). */
const shots = process.env.TAB_ACTIVITY_SHOTS;
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });
const title = (page: Page, name: string) => page.getByRole('banner').getByRole('button', { name: `切换会话：${name}`, exact: true });
const mark = (page: Page, name: string) => title(page, name).locator('[data-activity]');
const rowMark = (page: Page, name: string) => rail(page).locator('.shell-session-item')
  .filter({ has: page.getByRole('button', { name: `${name} Pi`, exact: true }) }).locator('[data-activity]');

async function fixture(request: APIRequestContext, path: string, data: Record<string, unknown>) {
  expect((await request.post(`/__fixture/${path}`, { data })).ok(), path).toBe(true);
}

async function open(page: Page, name: string) {
  if (!await rail(page).isVisible()) await navButton(page).click();
  await rail(page).getByTitle(name, { exact: true }).click();
  await expect(rail(page)).toBeHidden();
  await expect(title(page, name)).toBeVisible();
}

/** The top bar's session `name` shows `activity` (the list is read every 5 s), inside the bar, before the name. */
async function shows(page: Page, info: TestInfo, name: string, activity: 'running' | 'awaiting') {
  await expect(mark(page, name)).toHaveAttribute('data-activity', activity, { timeout: 12_000 });
  await expect(title(page, name)).toHaveAccessibleDescription({ running: '运行中', awaiting: '等待答复' }[activity]);
  const bar = (await page.locator('.shell-topbar').boundingBox())!;
  const dot = (await mark(page, name).boundingBox())!;
  const text = (await title(page, name).locator('span').last().boundingBox())!;
  expect(dot.y).toBeGreaterThanOrEqual(bar.y);
  expect(dot.y + dot.height).toBeLessThanOrEqual(bar.y + bar.height);
  expect(dot.x + dot.width).toBeLessThanOrEqual(text.x);
  const width = page.viewportSize()!.width;
  const clip = { x: 0, y: 0, width, height: 120 };
  await page.screenshot({ path: info.outputPath(`title-${activity}-${width}.png`), clip });
  if (shots) await page.screenshot({ path: `${shots}/phone-${width}-${activity}.png`, clip });
}

test('on a phone the top bar\'s session name shows a spinner while it runs, amber while it waits; the drawer a green dot after it ends out of view', async ({ page, request }, info) => {
  test.setTimeout(90_000);
  await fixture(request, 'reset', {});
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page, 'Pi 历史');
  await expect(mark(page, 'Pi 历史')).toHaveCount(0);

  await fixture(request, 'emit', { id: 'seed-pi', event: { type: 'agent_start' } });
  await shows(page, info, 'Pi 历史', 'running');
  await fixture(request, 'dialog', { id: 'seed-pi', dialog: { id: 'pi-confirm', method: 'confirm', title: '继续吗？', message: '确认后继续。' } });
  await shows(page, info, 'Pi 历史', 'awaiting');

  // Another session is shown when the run ends: the drawer's green dot; opening the session again clears it.
  await open(page, 'Claude 历史');
  await fixture(request, 'release', { id: 'seed-pi' });
  await expect(mark(page, 'Claude 历史')).toHaveCount(0);
  await navButton(page).click();
  await expect(rowMark(page, 'Pi 历史')).toHaveAttribute('data-activity', 'unread', { timeout: 12_000 });
  await open(page, 'Pi 历史');
  await expect(mark(page, 'Pi 历史')).toHaveCount(0);
  await navButton(page).click();
  await expect(rowMark(page, 'Pi 历史')).toHaveCount(0);
});
