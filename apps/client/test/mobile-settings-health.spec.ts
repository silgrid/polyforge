// carries: apps/client/src/renderer/settings/SettingsHealth.tsx, apps/client/src/renderer/settings/settings-health.css, apps/client/src/renderer/settings/nav.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// 设置 › 主机 › 健康检查 on a phone, once per phone width: the page sits in 主机's list after 此主机, opens a level deeper
// under ←, and 开始检查's rows fit the screen with their fix buttons (scripted /api/host/health, the other routes 404) —
// but none to a page a phone does not show (开发环境, 工作空间: polyforge#318).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const healthPage = (page: Page) => settings(page).getByRole('region', { name: '健康检查', exact: true });
/** A page's actions sit in the phone's head, beside its title (polyforge#318 ST-B1). */
const headAction = (page: Page, name: string) => settings(page).locator('.pf-settings-head').getByRole('button', { name, exact: true });
const report = { ok: false, checks: [
  { name: 'host prerequisites', status: 'fail', detail: 'repo ieops: gcc — exited 127 — a long line of doctor words that has to wrap on a narrow screen without overflowing it', cell: 'default' },
  { name: 'git identity', status: 'warn', detail: 'no default user.name' },
  { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
] };

test('健康检查 follows 此主机 in 主机\'s list; its rows fit the phone with their fixes', async ({ page }) => {
  const health: Record<string, unknown>[] = [{}];
  await page.route('**/api/host/health', route => route.fulfill({ json: health.length > 1 ? health.shift()! : health[0] }));
  for (const path of ['**/api/host/system-packages', '**/api/host/image/check', '**/api/host/aihub', '**/api/host/containers', '**/api/host/remote']) {
    await page.route(path, route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  }
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '设置', exact: true }).click();
  // The navigation's groups as listed (mobile-settings.spec.ts): each its title, then its pages.
  await expect(nav(page)).toBeVisible();
  const groups = await nav(page).getByRole('group').evaluateAll(found => found.map(group =>
    [group.querySelector('.pf-settings-nav-title')?.textContent ?? '', ...[...group.querySelectorAll('button')].map(row => row.ariaLabel ?? row.textContent ?? '')]));
  const host = groups.find(([title]) => title === '主机') ?? [];
  expect(host.slice(1, 3)).toEqual(['此主机', '健康检查']);
  await nav(page).getByRole('button', { name: '健康检查', exact: true }).click();
  await expect(settings(page).locator('.pf-settings-head h2')).toHaveText('健康检查');
  await expect(settings(page).locator('.pf-settings-head small')).toHaveText('设置 › 主机');
  health.splice(0, 1, { run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 3000, doctor: report } });
  await headAction(page, '开始检查').click();
  await expect(healthPage(page).getByRole('status', { name: '检查结果' })).toHaveText('1 项需要处理 · 1 项提醒 · 1 项正常 · 0 项未检查');
  await healthPage(page).getByRole('group', { name: '项目要求的主机工具', exact: true }).getByText('详情', { exact: true }).click();
  await expect(healthPage(page).getByRole('group', { name: '项目要求的主机工具', exact: true }).getByRole('button', { name: '打开开发环境' })).toHaveCount(0);
  await expect(healthPage(page).getByRole('group', { name: 'Git 身份', exact: true }).getByRole('button', { name: '去设置' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});
