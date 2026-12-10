// carries: apps/client/src/renderer/settings/SettingsHealth.tsx, apps/client/src/renderer/settings/health-rows.ts, apps/client/src/renderer/settings/health-client.ts, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/settings-health.css, apps/client/src/renderer/settings/SettingsEnvironment.tsx
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';

// 设置 › 主机 › 健康检查 against a scripted GET/POST /api/host/health and /api/host/system-packages (the routes' shapes,
// workstation/service/host-health.ts and system-packages.ts): 开始检查 runs the check; the rows come in 2 blocks, 主机
// and 工作空间, a block with something to do open, its 正常 rows folded; each row says one sentence with its fix (a page
// to open, a command to copy, 清理 after a confirmation, 全部重装, 加入清单, 加入主机清单), a row of tools or package
// sources one part each, doctor's words under 原文; a failed check says why, a host without the route says so.

type Json = Record<string, unknown>;
const repo = 'ieops (/workspace/a)';
const gb = 2 ** 30;
const report = {
  ok: false,
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/cli.toml', cell: 'default' },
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
const network = { status: 'fail', summary: '容器的 bridge 网络和端口映射（-p）用不了：内核没有载入 nft_masq。',
  command: 'modprobe nft_masq nft_nat', detail: 'network: No such file or directory (os error 2)' };
const done = (id: string, over: Json = {}): Json => ({ run: { id, state: 'done', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 4200,
  doctor: report, origins: [{ id: 'ubuntu', host: 'mirrors.ustc.edu.cn', ok: true }, { id: 'github', host: 'github.com', ok: false,
    message: '连接 github.com 失败：连接超时（ETIMEDOUT）。请检查主机网络或代理后重试。' }],
  disk: { path: '/var/lib/polyforge/station', totalBytes: 100 * gb, usedBytes: 75 * gb, availableBytes: 25 * gb }, containerNetwork: network, umask: '0022', ...over } });
const running = (id: string, over: Json = {}): Json => ({ run: { id, state: 'running', startedAt: '2026-12-05T10:00:00.000Z', elapsedMs: 10, ...over } });
const packages = (missing: boolean, job?: Json, unlisted?: string[], declared?: { installed: boolean }): Json => ({ support: 'ok', auto: true,
  mirror: 'china', packages: [{ name: 'build-essential', installed: !missing, ...(missing ? {} : { version: '12.10ubuntu1' }), source: 'default' },
    ...(declared ? [{ name: 'protobuf-compiler', installed: declared.installed, source: declared.installed ? 'list' : 'repo', repos: ['a/ieops'] }] : [])],
  missing: [...missing ? ['build-essential'] : [], ...declared && !declared.installed ? ['protobuf-compiler'] : []],
  ...(declared ? { declared: [{ repo: 'a/ieops', names: ['protobuf-compiler'] }] } : {}), ...(job ? { job } : {}), ...(unlisted ? { unlisted } : {}) });
const tools = ['node', 'python', 'go', 'java', 'rust'].map(id => ({ id, label: { node: 'Node.js', python: 'Python', go: 'Go', java: 'Java', rust: 'Rust' }[id],
  choices: [{ version: '1', label: '1', recommended: true }], installed: [] }));

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const healthPage = (page: Page) => settings(page).getByRole('region', { name: '健康检查', exact: true });
const group = (page: Page, title: string) => healthPage(page).getByRole('group', { name: title, exact: true });
/** A block (主机, 工作空间), a row (its title) and a row's part (a tool, a source) are each a group named by its title. */
const row = group;
const part = group;

/** The two routes as scripts, 开发环境's with five tools, the other pages' routes answering 404 (their rows then do not show). */
async function script(page: Page, { health, packageViews, healthStatus = 200 }:
  { health: Json[]; packageViews: Json[]; healthStatus?: number }) {
  const posts: string[] = [];
  const next = (views: Json[]) => views.length > 1 ? views.shift()! : views[0];
  await page.route('**/api/host/health', async (route: Route) => {
    if (healthStatus !== 200) return route.fulfill({ status: healthStatus, json: { error: 'Not found.' } });
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body) posts.push(`health:${body.action}${body.target ? `:${body.target}` : ''}`);
    return route.fulfill({ json: next(health) });
  });
  await page.route('**/api/host/system-packages', async (route: Route) => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body) posts.push(`packages:${body.action}${body.names ? `:${body.names.join(',')}` : ''}`);
    return route.fulfill({ json: next(packageViews) });
  });
  await page.route('**/api/host/env', route => route.fulfill({ json: { available: true, mirror: 'china', config: '~/.config/mise/config.toml',
    shims: '~/.local/share/mise/shims', tools } }));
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

test('开始检查 runs the check; 2 blocks, 主机 and 工作空间, those with something to do open, 正常 folded; each row its sentence and fix', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const health: Json[] = [{}];
  const posts = await script(page, { health, packageViews: [packages(true, undefined, ['sl'])] });
  await open(page);
  await expect(healthPage(page)).toContainText('还没有检查过。');
  health.splice(0, health.length, running('r1'), running('r1'), done('r1'));
  await healthPage(page).getByRole('button', { name: '开始检查', exact: true }).click();
  await expect(healthPage(page).getByRole('status', { name: '检查结果' })).toHaveText('3 项需要处理 · 5 项提醒 · 6 项正常 · 1 项未检查',
    { timeout: 15_000 });
  expect(posts).toEqual(['health:run']);
  await expect(healthPage(page).locator('.pf-settings-health-group > summary')).toHaveText([
    /^主机.*2 项需要处理 · 4 项提醒 · 6 项正常$/, /^工作空间.*1 项需要处理 · 1 项提醒 · 1 项未检查$/]);
  // 主机: 需要处理 first, then 提醒; its 正常 rows folded to one line.
  await expect(group(page, '主机').getByRole('list', { name: '主机', exact: true }).locator(':scope > li'))
    .toHaveText([/系统软件包/, /容器网络/, /Git 身份/, /清单外的包/, /状态卷磁盘/, /GitHub/]);
  await expect(row(page, 'Polyforge 版本')).toBeHidden();
  await group(page, '主机').getByText('6 项正常', { exact: true }).click();
  await expect(row(page, 'Polyforge 版本')).toContainText('0.3.0-dev.31');
  await expect(row(page, '新建文件的权限')).toContainText('新建的文件是 644、文件夹是 755，别的用户和容器读得到（umask 0022）。');
  await expect(row(page, 'Ubuntu 软件源')).toContainText('连得上 mirrors.ustc.edu.cn。');
  await expect(row(page, '主机配置文件')).toBeVisible();
  // 系统软件包: the default list as a part, with what the container lacks and 全部重装.
  await expect(row(page, '系统软件包')).toContainText('容器里缺少 1 个，逐项见下。');
  await expect(part(page, '默认列表')).toContainText('缺少：build-essential。');
  await expect(part(page, '默认列表').getByRole('button', { name: '全部重装', exact: true })).toBeVisible();
  // 工作空间: the tools a project requires, one part each with its own fix.
  await expect(group(page, '工作空间').getByRole('list', { name: '工作空间', exact: true }).locator(':scope > li'))
    .toHaveText([/项目要求的主机工具/, /临时目录/]);
  const tools = row(page, '项目要求的主机工具');
  await expect(tools).toContainText('有 3 个工具没装好，逐项见下。');
  await expect(part(page, 'go（ieops）')).toContainText('ieops 要求的 go 没装好。提示：Go 1.24+');
  await expect(healthPage(page)).not.toContainText('mise');
  await expect(part(page, 'gcc（ieops）').getByRole('button', { name: '去装系统软件包', exact: true })).toBeVisible();
  await part(page, 'golangci-lint（ieops）').getByRole('button', { name: '复制命令', exact: true }).click();
  await expect(part(page, 'golangci-lint（ieops）')).toContainText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('make golangci-lint');
  await expect(part(page, 'git（ieops）')).toContainText('已装好：git version 2.43.0');
  await tools.locator(':scope > details > summary', { hasText: '原文' }).click();
  await expect(tools).toContainText('`go version` failed');
  // doctor's words never say Cell on the page.
  await row(page, '临时目录').getByText('原文', { exact: true }).click();
  await expect(row(page, '临时目录')).toContainText('2 stale batches (12 MB) under the 连接 default');
  await expect(healthPage(page)).not.toContainText('Cell');
  await expect(row(page, '状态卷磁盘')).toContainText('已用 75%（75 GB，剩 25 GB），在 /var/lib/polyforge/station。');
  await expect(row(page, '清单外的包')).toContainText('终端里用 apt 装过、清单里没有：sl。');
  // The container network with the command to copy.
  await row(page, '容器网络').getByRole('button', { name: '复制命令', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('modprobe nft_masq nft_nat');
  await expect(row(page, 'GitHub')).toContainText('连接 github.com 失败');
  // 未检查 is folded inside its block.
  await expect(row(page, '映射的项目')).toBeHidden();
  await group(page, '工作空间').getByText('1 项未检查', { exact: true }).click();
  await expect(row(page, '映射的项目')).toContainText('未检查：前置条件不满足');
  // 去设置 opens the page that fixes it: Git 身份 is a section of Git 与 GitHub, in view.
  await row(page, 'Git 身份').getByRole('button', { name: '去设置', exact: true }).click();
  await expectSettingsPage(page, 'Git 与 GitHub');
  await expect(settings(page).locator('[data-settings-section="identity"]')).toBeInViewport();
  // A language toolchain: 打开开发工具 opens 开发环境.
  await goToSettings(page, '健康检查');
  await part(page, 'go（ieops）').getByRole('button', { name: '打开开发工具', exact: true }).click();
  await expectSettingsPage(page, '开发环境');
});

test('清理 asks first and says it cannot be undone; confirmed, the host prunes as a new check and the row shows what went', async ({ page }) => {
  const health: Json[] = [done('r2')];
  const posts = await script(page, { health, packageViews: [packages(false)] });
  await open(page);
  await row(page, '临时目录').getByRole('button', { name: '清理', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '清理临时目录？', exact: true });
  await expect(confirm).toContainText('删除后不能恢复。');
  await expect(confirm).toContainText('2 stale batches (12 MB) under the 连接 default');
  await expect(confirm.getByRole('button', { name: '清理', exact: true })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(posts).toEqual([]);
  const pruned = { ...report, checks: report.checks.map(check => check.name === 'workspace scratch'
    ? { ...check, status: 'pass', detail: 'pruned 2 batch(es) past retention: /w/scratch/raw/a; /w/scratch/raw/b' } : check) };
  health.splice(0, health.length, running('r3', { prune: 'scratch' }), done('r3', { prune: 'scratch', doctor: pruned }));
  await row(page, '临时目录').getByRole('button', { name: '清理', exact: true }).click();
  await confirm.getByRole('button', { name: '清理', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(posts).toEqual(['health:prune:scratch']);
  await expect(healthPage(page)).toContainText('这次检查清理了「临时目录」，删掉的路径见它的原文。', { timeout: 15_000 });
  await expect(row(page, '临时目录')).toBeVisible();
  await row(page, '临时目录').getByText('原文', { exact: true }).click();
  await expect(row(page, '临时目录')).toContainText('/w/scratch/raw/a; /w/scratch/raw/b');
});

test('清理 on one connection\'s row says it prunes every connection\'s, and lists each with doctor\'s words', async ({ page }) => {
  const two = { ...report, checks: [...report.checks,
    { name: 'capsule retention', status: 'warn', detail: '3 reclaimable (1.2 GiB)', cell: 'default' },
    { name: 'capsule retention', status: 'warn', detail: '2 reclaimable (300 MiB)', cell: 'team' }] };
  const posts = await script(page, { health: [done('r5', { doctor: two })], packageViews: [packages(false)] });
  await open(page);
  await row(page, '胶囊保留').first().getByRole('button', { name: '清理', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '清理胶囊保留？', exact: true });
  await expect(confirm).toContainText('此主机所有连接');
  await expect(confirm.getByRole('listitem')).toHaveText([/3 reclaimable \(1\.2 GiB\)/, /^连接 team：2 reclaimable \(300 MiB\)/]);
  await expect(confirm).toContainText('删除后不能恢复。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  expect(posts).toEqual([]);
});

test('全部重装 reinstalls what the container lacks; 加入清单 puts what apt installed on the list', async ({ page }) => {
  const packageViews = [packages(true, undefined, ['sl'])];
  const posts = await script(page, { health: [done('r4')], packageViews });
  await open(page);
  await expect(part(page, '默认列表')).toContainText('缺少：build-essential。');
  packageViews.splice(0, packageViews.length, packages(true));
  await row(page, '清单外的包').getByRole('button', { name: '加入清单', exact: true }).click();
  await expect(row(page, '清单外的包')).toHaveCount(0);
  const job = { id: 'j1', action: 'reinstall', names: ['build-essential'], trigger: 'page', step: 'install', state: 'running', elapsedMs: 100, log: [] };
  packageViews.splice(0, packageViews.length, packages(true, job), packages(true, job), packages(false, { ...job, state: 'done' }));
  await part(page, '默认列表').getByRole('button', { name: '全部重装', exact: true }).click();
  // Done, the row is 正常 and folds with the block's other 正常 rows.
  await group(page, '主机').getByText('7 项正常', { exact: true }).click({ timeout: 15_000 });
  await expect(row(page, '系统软件包')).toContainText('默认列表和主机清单的 1 个都已装好。');
  await expect(part(page, '默认列表')).toContainText('1 个都已装好。');
  expect(posts).toEqual(['packages:adopt:sl', 'packages:reinstall']);
});

test('工作空间: a package a repository declares and the host lacks goes on the host list in one click (加入主机清单)', async ({ page }) => {
  const packageViews = [packages(false, undefined, undefined, { installed: false })];
  const posts = await script(page, { health: [done('r6')], packageViews });
  await open(page);
  const declared = group(page, '工作空间').getByRole('group', { name: '仓库声明的系统软件包', exact: true });
  await expect(declared).toContainText('有 1 个仓库缺系统软件包，逐项见下。');
  await expect(part(page, 'a/ieops')).toContainText('缺少：protobuf-compiler。');
  // 主机's 系统软件包 counts only the default list and the host's list: complete.
  await group(page, '主机').getByText('7 项正常', { exact: true }).click();
  await expect(row(page, '系统软件包')).toContainText('默认列表和主机清单的 1 个都已装好。');
  const job = { id: 'j2', action: 'install', names: ['protobuf-compiler'], trigger: 'page', step: 'install', state: 'running', elapsedMs: 100, log: [] };
  packageViews.splice(0, packageViews.length, packages(false, job, undefined, { installed: false }),
    packages(false, { ...job, state: 'done' }, undefined, { installed: true }));
  await part(page, 'a/ieops').getByRole('button', { name: '加入主机清单', exact: true }).click();
  expect(posts).toEqual(['packages:install:protobuf-compiler']);
  // Installed, the repository's part is 正常 and the row folds with 工作空间's 正常 rows.
  await group(page, '工作空间').getByText('1 项正常', { exact: true }).click({ timeout: 15_000 });
  await expect(part(page, 'a/ieops')).toContainText('声明的 1 个都已装好。');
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
