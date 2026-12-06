// carries: apps/client/src/renderer/settings/SettingsHealth.tsx, apps/client/src/renderer/settings/health-rows.ts, apps/client/src/renderer/settings/health-client.ts, apps/client/src/renderer/settings/nav.tsx
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';

// 设置 › 主机 › 健康检查 against a scripted GET/POST /api/host/health and /api/host/system-packages (the routes' shapes,
// workstation/service/host-health.ts and system-packages.ts): 开始检查 runs the check, the rows come 需要处理 first with
// their fixes (a page to open, a command to copy, 全部重装), doctor's words under 详情, a failed check says why, a host
// without the route says so.

type Json = Record<string, unknown>;
const report = {
  ok: false,
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/cli.toml', cell: 'default' },
    { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
    { name: 'host prerequisites', status: 'fail', detail: 'repo ieops (/workspace/a): gcc — `gcc --version` exited 127', cell: 'default' },
    { name: 'git identity', status: 'warn', detail: 'no default user.name' },
    { name: 'workspace scratch', status: 'warn', detail: '2 stale batches under the Cell default' },
    { name: 'aihub projects', status: 'skip', detail: 'not run: aihub unreachable', cell: 'default' },
  ],
  harnesses: { pi: { found: true, version: '0.70.0' }, claude: { found: true, version: '2.1.0' } },
};
const done = (id: string): Json => ({ run: { id, state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 4200, doctor: report,
  origins: [{ id: 'ubuntu', host: 'mirrors.ustc.edu.cn', ok: true }, { id: 'github', host: 'github.com', ok: false,
    message: '连接 github.com 失败：连接超时（ETIMEDOUT）。请检查主机网络或代理后重试。' }] } });
const running = (id: string): Json => ({ run: { id, state: 'running', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 10 } });
const packages = (missing: boolean, job?: Json): Json => ({ support: 'ok', auto: true, mirror: 'china',
  packages: [{ name: 'build-essential', installed: !missing, ...(missing ? {} : { version: '12.10ubuntu1' }) }],
  missing: missing ? ['build-essential'] : [], ...(job ? { job } : {}) });

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const healthPage = (page: Page) => settings(page).getByRole('region', { name: '健康检查', exact: true });
const row = (page: Page, title: string) => healthPage(page).getByRole('group', { name: title, exact: true });

/** The two routes as scripts, the other pages' routes answering 404 (their rows then do not show). */
async function script(page: Page, { health, packageViews, healthStatus = 200 }:
  { health: Json[]; packageViews: Json[]; healthStatus?: number }) {
  const posts: string[] = [];
  const next = (views: Json[]) => views.length > 1 ? views.shift()! : views[0];
  await page.route('**/api/host/health', async (route: Route) => {
    if (healthStatus !== 200) return route.fulfill({ status: healthStatus, json: { error: 'Not found.' } });
    if (route.request().method() === 'POST') posts.push(`health:${route.request().postDataJSON()?.action}`);
    return route.fulfill({ json: next(health) });
  });
  await page.route('**/api/host/system-packages', async (route: Route) => {
    if (route.request().method() === 'POST') posts.push(`packages:${route.request().postDataJSON()?.action}`);
    return route.fulfill({ json: next(packageViews) });
  });
  for (const path of ['**/api/host/image/check', '**/api/host/aihub', '**/api/host/containers', '**/api/host/remote']) {
    await page.route(path, route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  }
  return posts;
}

async function open(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: { settings: { cells: [], canAddCells: false } } })).ok()).toBe(true);
  await page.context().clearCookies();
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '健康检查');
}

test('开始检查 runs the check; 需要处理 comes first, each row with its fix and doctor\'s words under 详情', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const health: Json[] = [{}];
  const posts = await script(page, { health, packageViews: [packages(true)] });
  await open(page);
  await expect(healthPage(page)).toContainText('还没有检查过。');
  health.splice(0, health.length, running('r1'), running('r1'), done('r1'));
  await healthPage(page).getByRole('button', { name: '开始检查', exact: true }).click();
  await expect(healthPage(page).getByRole('status', { name: '检查结果' })).toHaveText('2 项需要处理 · 3 项提醒 · 5 项正常 · 1 项未检查',
    { timeout: 15_000 });
  expect(posts).toEqual(['health:run']);
  // 需要处理 first: the project's missing tool (with the way to 系统软件包) and the packages a rebuilt container lacks.
  const failing = healthPage(page).getByRole('list', { name: '需要处理', exact: true });
  await expect(failing.locator(':scope > li')).toHaveText([/项目要求的主机工具/, /系统软件包/]);
  await expect(row(page, '系统软件包')).toContainText('容器里缺少：build-essential。');
  await expect(row(page, '项目要求的主机工具')).toContainText('有项目要求的工具在此主机上没装好');
  await row(page, '项目要求的主机工具').getByText('详情', { exact: true }).click();
  await expect(row(page, '项目要求的主机工具')).toContainText('`gcc --version` exited 127');
  // doctor's words never say Cell on the page.
  await row(page, '临时目录').getByText('详情', { exact: true }).click();
  await expect(row(page, '临时目录')).toContainText('2 stale batches under the 连接 default');
  await expect(healthPage(page)).not.toContainText('Cell');
  // 复制清理命令 copies the command.
  await row(page, '临时目录').getByRole('button', { name: '复制清理命令', exact: true }).click();
  await expect(row(page, '临时目录')).toContainText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('pf doctor --prune-scratch');
  await expect(row(page, 'GitHub')).toContainText('连接 github.com 失败');
  await expect(row(page, 'Polyforge 版本')).toContainText('0.3.0-dev.31');
  // 未检查 is folded.
  await expect(row(page, '映射的项目')).toBeHidden();
  await healthPage(page).getByText('未检查（1 项）', { exact: true }).click();
  await expect(row(page, '映射的项目')).toContainText('未检查：前置条件不满足');
  // 去设置 opens the page that fixes it.
  await row(page, 'Git 身份').getByRole('button', { name: '去设置', exact: true }).click();
  // Git 身份 is a section of Git 与 GitHub (polyforge#314): 去设置 lands on it, in view.
  await expectSettingsPage(page, 'Git 与 GitHub');
  await expect(settings(page).locator('[data-settings-section="identity"]')).toBeInViewport();
});

test('全部重装 reinstalls what the container lacks and the row follows the job', async ({ page }) => {
  const packageViews = [packages(true)];
  const posts = await script(page, { health: [done('r2')], packageViews });
  await open(page);
  await expect(row(page, '系统软件包')).toContainText('容器里缺少：build-essential。');
  const job = { id: 'j1', action: 'reinstall', names: ['build-essential'], trigger: 'page', step: 'install', state: 'running', elapsedMs: 100, log: [] };
  packageViews.splice(0, packageViews.length, packages(true, job), packages(true, job), packages(false, { ...job, state: 'done' }));
  await row(page, '系统软件包').getByRole('button', { name: '全部重装', exact: true }).click();
  await expect(row(page, '系统软件包')).toContainText('清单里的 1 个都已装好。', { timeout: 15_000 });
  expect(posts).toEqual(['packages:reinstall']);
});

test('a check that fails says why with its detail; a host without the route says so', async ({ page }) => {
  await script(page, { health: [{ run: { id: 'r3', state: 'failed', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 180_000,
    error: '检查超过 3 分钟没有完成，已中止。', detail: '命令：pf --json doctor' } }], packageViews: [packages(false)] });
  await open(page);
  await expect(healthPage(page).getByRole('alert')).toContainText('检查超过 3 分钟没有完成，已中止。');
  await expect(healthPage(page).getByRole('button', { name: '开始检查', exact: true })).toBeEnabled();
  await page.unrouteAll();
  await script(page, { health: [{}], packageViews: [packages(false)], healthStatus: 404 });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '健康检查');
  await expect(healthPage(page)).toContainText('此主机的版本还没有健康检查，请先更新主机。');
  await expect(healthPage(page).getByRole('button', { name: '开始检查', exact: true })).toHaveCount(0);
});
