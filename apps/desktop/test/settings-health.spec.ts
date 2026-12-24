// carries: packages/ui/src/host/settings/SettingsHealth.tsx, packages/ui/src/host/settings/health-view.ts, packages/ui/src/host/settings/health-client.ts, apps/desktop/src/renderer/settings/nav.tsx (its injections), packages/ui/src/host/settings/settings-health.css
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { expectSettingsPage, goToSettings, settingsPage } from './settings-nav.ts';

// 设置 › 主机 › 健康检查 against a scripted GET/POST /api/host/health (the route's shape, station/src/
// host-health.ts): 开始检查 runs the check; one list, what needs care first with its sentence and its fix (a page to
// open, a command to copy); a row's name opens the rest, a row of tools one part each, doctor's words under 原文; a failed check says why, a host without the route says so.

type Json = Record<string, unknown>;
const repo = 'ieops (/workspace/a)';
const gb = 2 ** 30;
const report = {
  ok: false,
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/config.toml', cell: 'default' },
    { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
    { name: 'host prerequisites', status: 'fail', detail: 'repo ieops (/workspace/a): go — `go version` failed', cell: 'default', items: [
      { subject: repo, name: 'go', status: 'fail', detail: 'probe `go version` exited 127', hint: 'Go 1.24+' },
      { subject: repo, name: 'gcc', status: 'fail', detail: 'probe `gcc --version` exited 127' },
      { subject: repo, name: 'golangci-lint', status: 'fail', detail: 'probe `golangci-lint version` exited 127', hint: 'run `make golangci-lint`' },
      { subject: repo, name: 'git', status: 'pass', detail: 'git version 2.43.0' },
    ] },
    { name: 'git identity', status: 'warn', detail: 'no default user.name' },
    { name: 'workspace scratch', status: 'warn', detail: '2 stale batches (12 MB) under the Cell default' },
    { name: 'aihub projects', status: 'skip', detail: 'not run: aihub unreachable', cell: 'default' },
  ],
  harnesses: { pi: { found: true, version: '0.70.0' }, claude: { found: true, version: '2.1.0' } },
};
const done = (id: string, over: Json = {}): Json => ({ run: { id, state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 4200,
  doctor: report, origins: [{ id: 'npm', host: 'registry.npmmirror.com', ok: true }, { id: 'github', host: 'github.com', ok: false,
    message: '连接 github.com 失败：连接超时（ETIMEDOUT）。请检查主机网络或代理后重试。' }],
  disk: { totalBytes: 100 * gb, usedBytes: 75 * gb, availableBytes: 25 * gb }, umask: '0022', ...over } });
const running = (id: string, over: Json = {}): Json => ({ run: { id, state: 'running', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 10, ...over } });

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const healthPage = settingsPage;
/** A row (its title), and a row's part (a tool), are each a group named by its title. */
const row = (page: Page, title: string) => healthPage(page).getByRole('group', { name: title, exact: true });
const part = row;
/** A row's name: it opens the rest under the row. */
const open1 = (page: Page, title: string) => row(page, title).getByRole('button').first().click();

/** The route as a script. */
async function script(page: Page, { health, healthStatus = 200 }: { health: Json[]; healthStatus?: number }) {
  const posts: string[] = [];
  const next = (views: Json[]) => views.length > 1 ? views.shift()! : views[0];
  await page.route('**/api/host/health', async (route: Route) => {
    if (healthStatus !== 200) return route.fulfill({ status: healthStatus, json: { error: 'Not found.' } });
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body) posts.push(`health:${body.action}`);
    return route.fulfill({ json: next(health) });
  });
  return posts;
}

async function open(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: { settings: { cells: [], canAddCells: false } } })).ok()).toBe(true);
  await page.context().clearCookies();
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '健康检查');
}

test('开始检查 runs the check; one list, what needs care first with its sentence and fix; a row\'s name opens the rest', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const health: Json[] = [{}];
  const posts = await script(page, { health });
  await open(page);
  await expect(healthPage(page)).toContainText('还没有检查过。');
  health.splice(0, health.length, running('r1'), running('r1'),
    done('r1', { skills: [{ skill: 'polyforge', place: '~/.claude/skills', outcome: 'kept' }] }));
  await healthPage(page).getByRole('button', { name: '开始检查', exact: true }).click();
  await expect(healthPage(page).locator('.pf-settings-page-head h2')).toHaveText('健康检查6 项要处理', { timeout: 15_000 });
  expect(posts).toEqual(['health:run']);
  await expect(healthPage(page).getByRole('button', { name: '重新检查', exact: true })).toBeEnabled();
  const listed = healthPage(page).locator('.pf-fold');
  expect(await listed.evaluateAll(rows => rows.map(item => item.getAttribute('data-status')).filter((status, index, all) => status !== all[index - 1])))
    .toEqual(['fail', 'warn', 'pass', 'skip']);
  await expect(listed.first()).toHaveAttribute('aria-label', '项目要求的主机工具');
  // The page itself does not scroll: the list does, in its card.
  await page.setViewportSize({ width: 1280, height: 800 });
  expect(await settings(page).locator('.pf-settings-content').evaluate(content => content.scrollHeight - content.clientHeight)).toBeLessThanOrEqual(0);
  // A well row says 正常 alone until it is opened; one is open at a time.
  await expect(row(page, 'Polyforge 版本')).toHaveText('Polyforge 版本正常');
  await open1(page, 'Polyforge 版本');
  await expect(row(page, 'Polyforge 版本')).toContainText('0.3.0-dev.31');
  await open1(page, '新建文件的权限');
  await expect(row(page, '新建文件的权限')).toContainText('新建的文件是 644、文件夹是 755（umask 0022）。');
  await expect(row(page, 'Polyforge 版本')).toHaveText('Polyforge 版本正常');
  await open1(page, 'npm 源');
  await expect(row(page, 'npm 源')).toContainText('连得上 registry.npmmirror.com。');
  await expect(row(page, '主机配置文件')).toBeVisible();
  // The tools a project requires, one part each with its own fix, under their row.
  const tools = row(page, '项目要求的主机工具');
  await expect(tools).toContainText('有 3 个工具没装好，逐项见下。');
  await expect(part(page, 'go（ieops）')).toHaveCount(0);
  await open1(page, '项目要求的主机工具');
  await expect(part(page, 'go（ieops）')).toContainText('ieops 要求的 go 没装好。提示：Go 1.24+');
  await expect(part(page, 'gcc（ieops）').getByRole('button')).toHaveCount(0);
  await part(page, 'golangci-lint（ieops）').getByRole('button', { name: '复制命令', exact: true }).click();
  await expect(part(page, 'golangci-lint（ieops）')).toContainText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('make golangci-lint');
  await expect(part(page, 'git（ieops）')).toContainText('已装好：git version 2.43.0');
  await tools.locator('details > summary', { hasText: '原文' }).click();
  await expect(tools).toContainText('`go version` failed');
  // doctor's words never say Cell on the page.
  await open1(page, '临时目录');
  await row(page, '临时目录').getByText('原文', { exact: true }).click();
  await expect(row(page, '临时目录')).toContainText('2 stale batches (12 MB) under the 连接 default');
  await expect(row(page, '临时目录').getByRole('button', { name: '清理' })).toHaveCount(0);
  await expect(healthPage(page)).not.toContainText('Cell');
  await expect(row(page, '状态目录磁盘')).toContainText('已用 75%（75 GB，剩 25 GB）。请检查剩余空间。');
  await expect(row(page, 'GitHub')).toContainText('连接 github.com 失败');
  await expect(row(page, '内置 skill')).toContainText('提醒');
  await expect(row(page, '内置 skill')).toContainText('polyforge（~/.claude/skills）。移走后重启主机，就会用内置的。');
  await open1(page, '映射的项目');
  await expect(row(page, '映射的项目')).toContainText('未检查：前置条件不满足');
  // 去设置 opens the page that fixes it: Git 身份 is a section of Git 与 GitHub, in view.
  await row(page, 'Git 身份').getByRole('button', { name: '去设置', exact: true }).click();
  await expectSettingsPage(page, 'Git 与 GitHub');
  await expect(settings(page).locator('[data-settings-section="identity"]')).toBeInViewport();
});

test('a check that fails says why with its detail; a host without the route says so', async ({ page }) => {
  await script(page, { health: [{ run: { id: 'r3', state: 'failed', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 180_000,
    error: '检查超过 3 分钟没有完成，已中止。', detail: '命令：pf --json doctor' } }] });
  await open(page);
  await expect(healthPage(page).getByRole('alert')).toContainText('检查超过 3 分钟没有完成，已中止。');
  await expect(healthPage(page).getByRole('button', { name: '重新检查', exact: true })).toBeEnabled();
  await page.unrouteAll();
  await script(page, { health: [{}], healthStatus: 404 });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '健康检查');
  await expect(healthPage(page)).toContainText('此主机的版本还没有健康检查，请先更新主机。');
  await expect(healthPage(page).getByRole('button', { name: '开始检查', exact: true })).toHaveCount(0);
});
