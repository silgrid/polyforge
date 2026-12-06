// carries: apps/client/src/renderer/settings/SettingsHealth.tsx, apps/client/src/renderer/settings/health-rows.ts, apps/client/src/renderer/settings/settings-health.css, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/InstallJobPanel.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// 设置 › 主机 › 健康检查 on a phone, once per phone width: the page sits in 主机's list after 此主机, opens a level deeper
// under ←, and 开始检查 lists only 需要处理 and 提醒, each with a page to go to (owner 12-06: no classes, no 正常 rows,
// no 原文, no command to copy, no 清理 on a phone); they fit the screen (scripted /api/host/health, the other routes 404).
// 开发环境's install panels show only their result line on a phone.

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const healthPage = (page: Page) => settings(page).getByRole('region', { name: '健康检查', exact: true });
const report = { ok: false, checks: [
  { name: 'host prerequisites', status: 'fail', detail: 'repo ieops: gcc — exited 127 — a long line of doctor words that has to wrap on a narrow screen without overflowing it', cell: 'default',
    items: [{ subject: 'ieops (/workspace/a)', name: 'go', status: 'fail', detail: 'No version is set for shim: go' },
      { subject: 'ieops (/workspace/a)', name: 'golangci-lint', status: 'fail', detail: 'exited 127', hint: 'run `make golangci-lint`' },
      { subject: 'ieops (/workspace/a)', name: 'git', status: 'pass', detail: 'git version 2.43.0' }] },
  { name: 'workspace scratch', status: 'warn', detail: '2 stale batches' },
  { name: 'git identity', status: 'warn', detail: 'no default user.name' },
  { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
] };

async function openSettings(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '设置', exact: true }).click();
}

test('健康检查 follows 此主机 in 主机\'s list; only 需要处理 and 提醒 show, with the pages to go to, and fit the phone', async ({ page }) => {
  const health: Record<string, unknown>[] = [{}];
  await page.route('**/api/host/health', route => route.fulfill({ json: health.length > 1 ? health.shift()! : health[0] }));
  for (const path of ['**/api/host/system-packages', '**/api/host/image/check', '**/api/host/aihub', '**/api/host/containers', '**/api/host/remote']) {
    await page.route(path, route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  }
  await openSettings(page);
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
  await healthPage(page).getByRole('button', { name: '开始检查', exact: true }).click();
  await expect(healthPage(page).getByRole('status', { name: '检查结果' })).toHaveText('1 项需要处理 · 2 项提醒 · 1 项正常 · 0 项未检查');
  const shown = healthPage(page).getByRole('list', { name: '需要处理和提醒', exact: true });
  await expect(shown.locator(':scope > li')).toHaveText([/项目要求的主机工具/, /Git 身份/, /临时目录/]);
  await expect(healthPage(page).getByRole('group', { name: 'Git 身份', exact: true }).getByRole('button', { name: '去设置' })).toBeVisible();
  // A row's parts that need care, each with its page; nothing to copy, prune or read raw here.
  await expect(healthPage(page).getByRole('group', { name: 'go（ieops）', exact: true }).getByRole('button', { name: '去开发环境设默认 Go' })).toBeVisible();
  await expect(healthPage(page).getByRole('group', { name: 'golangci-lint（ieops）', exact: true })).toContainText('没装好');
  await expect(healthPage(page).getByRole('group', { name: 'git（ieops）', exact: true })).toHaveCount(0);
  for (const name of ['复制命令', '清理']) await expect(healthPage(page).getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(healthPage(page).getByText('原文', { exact: true })).toHaveCount(0);
  await expect(healthPage(page)).not.toContainText('Polyforge 版本');
  await expect(healthPage(page).locator('.pf-settings-health-group')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('an install panel shows only its result line on a phone', async ({ page }) => {
  await page.route('**/api/host/system-packages', route => route.fulfill({ json: { support: 'ok', auto: true, mirror: 'china',
    packages: [{ name: 'jq', installed: false }], missing: ['jq'], job: { id: 'j1', action: 'install', names: ['jq'], trigger: 'page',
      step: 'update', state: 'failed', elapsedMs: 900, error: '没能更新 Ubuntu 软件源。', detail: '步骤：apt-get update', log: ['$ apt-get update', 'Err:1'] } } }));
  for (const path of ['**/api/host/env', '**/api/host/containers']) {
    await page.route(path, route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  }
  await openSettings(page);
  await nav(page).getByRole('button', { name: '开发环境', exact: true }).click();
  const progress = settings(page).getByRole('group', { name: '系统软件包进度', exact: true });
  await expect(progress.getByRole('status')).toContainText('安装 jq 失败。');
  await expect(progress.getByRole('log')).toHaveCount(0);
  await expect(progress.getByRole('alert')).toHaveCount(0);
  await expect(progress.getByRole('button', { name: '关闭', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});
