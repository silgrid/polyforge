// carries: packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/model/session-groups.ts, packages/ui/src/session/list/index.ts, packages/ui/src/session/session-view.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { parent, review, spawnWorld } from './agent-spawn-fixture.ts';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const row = (page: Page, name: string) => rail(page).getByRole('button', { name, exact: true });
const items = (page: Page) => rail(page).locator('.shell-session-title');
const fold = (page: Page) => rail(page).getByRole('button', { name: /^派出 / });
const pane = (page: Page) => page.getByRole('main', { name: '当前会话' });
const button = (page: Page) => page.locator('.session-meta').getByRole('button', { name: /^派出 / });
const started = (page: Page) => page.getByRole('list', { name: '派出去的会话' });
const from = (page: Page) => page.locator('.session-started-by');

async function open(page: Page, options: Parameters<typeof spawnWorld>[0] = {}) {
  expect((await page.request.post('/__fixture/reset', { data: spawnWorld(options) })).ok()).toBe(true);
  const told = page.waitForResponse(response => new URL(response.url()).pathname === '/api/stream');
  await signIn(page);
  await told;
}

async function menu(page: Page, title: string, choice: string) {
  const summary = page.locator(`summary[aria-label="${title} 会话菜单"]`);
  await rail(page).locator('.shell-session-item').filter({ has: summary }).hover();
  await summary.click();
  await rail(page).getByRole('menuitem', { name: choice, exact: true }).click();
}

test.use({ viewport: { width: 1280, height: 860 } });

test('started sessions are one line below the one that started them, and open to say what each runs on', async ({ page }) => {
  await open(page);
  await expect(fold(page)).toHaveText('派出 2 个 · 1 个在跑');
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
  await expect(rail(page).getByRole('button', { name: /智能体的会话都在这里/ })).toContainText('0');
  await fold(page).click();
  await expect(items(page)).toHaveText(['修登录超时', '手机宽度跑测试', '看登录超时的改动', '价格表支持多币种']);
  await expect(row(page, '看登录超时的改动 Pi').locator('.shell-session-meta')).toHaveText('代码审查 · Pi');
  await expect(row(page, '手机宽度跑测试 Codex').locator('.shell-session-meta')).toHaveText('Codex');
  await fold(page).click();
  await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
});

test('an open started session keeps its line and its workspace unfolded, over a reload too', async ({ page }) => {
  await open(page);
  await fold(page).click();
  const kept = page.waitForResponse(response => response.url().endsWith('/api/client-state') && response.request().method() === 'PATCH'
    && Boolean(response.request().postData()?.includes(review)));
  await row(page, '看登录超时的改动 Pi').click();
  await kept;
  for (const again of [false, true]) {
    if (again) await page.reload();
    await expect(row(page, '看登录超时的改动 Pi')).toHaveAttribute('aria-current', 'true');
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(rail(page).locator('.shell-directory-toggle[data-current="true"]')).toContainText('web-app');
  }
});

test('a search lists started sessions by themselves', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await rail(page).getByRole('button', { name: '筛选会话' }).click();
  await rail(page).getByRole('textbox', { name: '筛选会话' }).fill('登录超时');
  await expect(items(page)).toHaveText(['看登录超时的改动', '修登录超时']);
  await expect(row(page, '看登录超时的改动 Pi').locator('.shell-session-meta')).toHaveText('代码审查 · web-app');
  await expect(fold(page)).toHaveCount(0);
  await expect(button(page)).toHaveText('派出 2 个 · 1 个在跑');
});

test('without the session that started them they are listed at their own place, and say it is archived', async ({ page }) => {
  await open(page, { archived: [parent], testing: 'done' });
  await expect(fold(page)).toHaveCount(0);
  await expect(items(page)).toHaveText(['手机宽度跑测试', '价格表支持多币种']);
  await rail(page).getByRole('button', { name: /智能体的会话都在这里/ }).click();
  await row(page, '看登录超时的改动 Pi').click();
  await expect(row(page, '看登录超时的改动 Pi').locator('.shell-session-meta')).toHaveText('代码审查 · web-app');
  await expect(from(page)).toHaveText('由「修登录超时」（已归档）派出回到那个会话');
});

test('the list above the message box says what each does, and leads there; the line on top leads back', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await expect(from(page)).toHaveCount(0);
  await button(page).click();
  await expect(started(page).getByRole('listitem')).toHaveText(['手机宽度跑测试Codex在跑', '看登录超时的改动代码审查 · Pi已交回']);
  await started(page).getByRole('button', { name: /^看登录超时的改动/ }).click();
  await expect(from(page)).toHaveText('由「修登录超时」派出，做完把结论交回去回到那个会话');
  expect((await from(page).boundingBox())!.height).toBeLessThanOrEqual(44);
  await expect(button(page)).toHaveCount(0);
  await from(page).getByRole('button', { name: '回到那个会话' }).click();
  await expect(from(page)).toHaveCount(0);
  await expect(row(page, '修登录超时 Claude Code')).toHaveAttribute('aria-current', 'true');
  await expect(pane(page).getByText('代码审查回来了，我现在改这一处。')).toBeVisible();
});

test('one that waits for an answer is said before one that runs', async ({ page }) => {
  await open(page, { testing: 'awaiting' });
  await row(page, '修登录超时 Claude Code').click();
  for (const place of [fold(page), button(page)]) await expect(place).toHaveText('派出 2 个 · 1 个待确认');
  await button(page).click();
  await expect(started(page).getByRole('listitem').first()).toHaveText('手机宽度跑测试Codex待确认');
  await expect(started(page).locator('[data-activity="awaiting"]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await fold(page).click();
  await expect(row(page, '手机宽度跑测试 Codex').locator('[data-activity="awaiting"]')).toBeVisible();

});

test('when all are done only their number is said', async ({ page }) => {
  await open(page, { testing: 'done' });
  await expect(fold(page)).toHaveText('派出 2 个');
});

test('archiving asks when a started session runs, says that all go along, and one is restored by itself', async ({ page }) => {
  await open(page);
  await menu(page, '修登录超时', '归档');
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await expect(confirm.locator('p')).toHaveText(['归档「修登录超时」，它派出去的 2 个会话也会归档，在跑的会停下。']);
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  expect((await page.request.post('/__fixture/background', { data: { id: parent, task: { taskId: 'job', kind: 'bash', label: 'npm test', status: 'running' } } })).ok()).toBe(true);
  await expect(row(page, '修登录超时 Claude Code').locator('[data-activity="background"]')).toBeVisible();
  await menu(page, '修登录超时', '归档');
  await expect(confirm.locator('p')).toHaveText(['归档「修登录超时」会停掉：1 个后台任务。', '它派出去的 2 个会话也会归档，在跑的会停下。']);
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(items(page)).toHaveText(['价格表支持多币种']);
  await rail(page).getByRole('button', { name: '已归档 3', exact: true }).click();
  await rail(page).getByRole('button', { name: '恢复会话 修登录超时', exact: true }).click();
  await expect(rail(page).getByRole('heading', { name: '已归档 2', exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: '返回', exact: true }).click();
  await expect(row(page, '修登录超时 Claude Code')).toBeVisible();
  await expect(fold(page)).toHaveCount(0);
});

test('a started session that does not stop is named, stays in the list, and is archived by itself later', async ({ page }) => {
  await open(page, { stuck: true });
  await menu(page, '修登录超时', '归档');
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(page.locator('.desktop-toast')).toHaveText('「修登录超时」已归档，它派出去的「手机宽度跑测试」没能一起归档：会话没能在 10 秒内停止，未归档。可以在列表里再单独归档。');
  await expect(confirm).toHaveCount(0);
  await expect(items(page)).toHaveText(['手机宽度跑测试', '价格表支持多币种']);
  await expect(rail(page).getByRole('button', { name: '已归档 2', exact: true })).toBeVisible();
});

test('archiving asks nothing when no started session runs', async ({ page }) => {
  await open(page, { testing: 'done' });
  await menu(page, '修登录超时', '归档');
  await expect(rail(page).getByRole('button', { name: '已归档 3', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '归档会话？' })).toHaveCount(0);
});
