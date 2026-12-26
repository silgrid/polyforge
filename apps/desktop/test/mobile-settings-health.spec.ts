// carries: packages/ui/src/host/settings/SettingsHealth.tsx, packages/ui/src/host/settings/health-view.ts, packages/ui/src/host/settings/settings-health.css, apps/desktop/src/renderer/settings/nav.tsx (its injections)
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// 设置 › 主机 › 健康检查 on a phone, once per phone width: the page sits in 主机's list after 此主机, opens a level deeper
// under ←, and 开始检查 (in the head) lists 需要处理 and 提醒, each with a page to go to (no blocks, no 原文, no command
// to copy on a phone) — but none to a page a phone does not show (工作空间) — and folds the rest in one line that opens
// their names and sentences; they fit the screen (a scripted /api/host/health).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const healthPage = (page: Page) => settings(page).getByRole('region', { name: '健康检查', exact: true });
/** A page's actions sit in the phone's head, beside its title (ST-B1). */
const headAction = (page: Page, name: string) => settings(page).locator('.pf-settings-head').getByRole('button', { name, exact: true });
const report = { checks: [
  { name: 'host prerequisites', status: 'fail', detail: 'repo ieops: gcc — exited 127 — a long line of doctor words that has to wrap on a narrow screen without overflowing it', cell: 'default',
    items: [{ subject: 'ieops (/workspace/a)', name: 'go', status: 'fail', detail: 'probe `go version` exited 127' },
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
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '设置', exact: true }).click();
}

test('健康检查 follows 此主机 in 主机\'s list; 需要处理 and 提醒 show, with the pages to go to, the rest in one line, and fit the phone', async ({ page }) => {
  const health: Record<string, unknown>[] = [{}];
  await page.route('**/api/host/health', route => route.fulfill({ json: health.length > 1 ? health.shift()! : health[0] }));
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
  // The head's button holds its words.
  expect(await settings(page).locator('.pf-settings-head-actions button').evaluateAll(all => all.every(button => button.scrollWidth <= button.clientWidth))).toBe(true);
  // Nothing wrong yet is no answer while the check runs.
  const run = { id: 'r', state: 'running', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 12_000, disks: [], umask: '0022', doctor: { checks: report.checks.slice(-1) } };
  health.splice(0, 1, { run });
  await headAction(page, '开始检查').click();
  await expect(healthPage(page).getByRole('status').first()).toHaveText('正在检查…（12 秒）· 已查 2 项');
  await expect(healthPage(page).getByRole('button', { name: '正常 2 项', exact: true })).toBeVisible();
  await expect(healthPage(page)).not.toContainText('没有需要处理或提醒的项');
  health.splice(0, 1, { run: { ...run, state: 'cancelled' } });
  await headAction(page, '取消').click();
  await expect(healthPage(page).getByRole('status').first()).toHaveText(/，已取消，已查 2 项。$/);
  await expect(healthPage(page)).not.toContainText('没有需要处理或提醒的项');
  health.splice(0, 1, { run: { ...run, state: 'done', doctor: report,
    skills: [{ skill: 'output-format', place: '~/.pi/agent/skills', outcome: 'kept' }] } });
  await headAction(page, '开始检查').click();
  await expect(healthPage(page).getByRole('status', { name: '检查结果' })).toHaveText('1 项需要处理 · 3 项提醒 · 2 项正常 · 0 项未检查');
  const shown = healthPage(page).getByRole('list', { name: '需要处理和提醒', exact: true });
  await expect(shown.locator(':scope > li')).toHaveText([/临时目录/, /Git 身份/, /内置 skill.*output-format（~\/\.pi\/agent\/skills）/, /项目要求的主机工具/]);
  await expect(healthPage(page).getByRole('group', { name: 'Git 身份', exact: true }).getByRole('button', { name: '去设置' })).toBeVisible();
  // A row's parts that need care; nothing to copy or read raw here.
  await expect(healthPage(page).getByRole('group', { name: 'go（ieops）', exact: true })).toBeVisible();
  await expect(healthPage(page).getByRole('button', { name: /^去开发环境|^打开开发/ })).toHaveCount(0);
  await expect(healthPage(page).getByRole('group', { name: 'golangci-lint（ieops）', exact: true })).toContainText('没装好');
  await expect(healthPage(page).getByRole('group', { name: 'git（ieops）', exact: true })).toHaveCount(0);
  await expect(healthPage(page).getByRole('button', { name: '复制命令', exact: true })).toHaveCount(0);
  await expect(healthPage(page).getByText('原文', { exact: true })).toHaveCount(0);
  await expect(healthPage(page)).not.toContainText('Polyforge 版本');
  // The rest: names and sentences alone.
  const well = healthPage(page).getByRole('button', { name: '正常 2 项', exact: true });
  expect((await well.boundingBox())!.y).toBeGreaterThan((await shown.boundingBox())!.y);
  await healthPage(page).getByText('展开', { exact: true }).click();
  await expect(healthPage(page).getByText('收起', { exact: true })).toBeVisible();
  await expect(healthPage(page)).toContainText('Polyforge 版本0.3.0-dev.31');
  await expect(healthPage(page)).toContainText('新建文件的权限新建的文件是 644、文件夹是 755（umask 0022）。');
  await expect(healthPage(page).getByRole('button', { name: '复制命令', exact: true })).toHaveCount(0);
  await expect(healthPage(page).getByText('原文', { exact: true })).toHaveCount(0);
  await expect(healthPage(page).locator('.pf-settings-health-group')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('the scratch row says what keep takes', async ({ page }) => {
  const scratch = { name: 'workspace scratch', status: 'pass', detail: 'x', items: [{ name: 'scratch/keep bytes', status: 'pass', detail: String(1.2 * 2 ** 30) }] };
  await page.route('**/api/host/health', route => route.fulfill({ json: { run: { id: 'r', state: 'done', startedAt: '2026-12-05T10:00:00.000Z',
    elapsedMs: 12_000, disks: [], doctor: { checks: [scratch] } } } }));
  await openSettings(page);
  await nav(page).getByRole('button', { name: '健康检查', exact: true }).click();
  await healthPage(page).getByRole('button', { name: '正常 1 项', exact: true }).click();
  await expect(healthPage(page)).toContainText('临时目录正常。长期目录 scratch/keep 占 1.2 GB，不会自动清。');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});
