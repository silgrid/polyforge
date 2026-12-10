// carries: apps/client/src/renderer/settings/SettingsSystemPackages.tsx, apps/client/src/renderer/settings/SettingsEnvironment.tsx, apps/client/src/renderer/settings/health-client.ts, apps/client/src/renderer/settings/InstallJobPanel.tsx
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

// 设置 › 主机 › 开发环境 › 系统软件包 against a scripted GET/POST /api/host/system-packages (the route's shapes,
// workstation/service/system-packages.ts): a root host installs the names typed (checked first), shows the job with its
// log and failure, the switch 主机启动后自动重装, 下载源 and 移出清单; a host not running as root says how to switch and has no form;
// a host without the route shows no section.

type Json = Record<string, unknown>;
const view = (over: Json = {}): Json => ({ support: 'ok', auto: true, mirror: 'china', packages: [], missing: [], ...over });
const job = (over: Json): Json => ({ id: 'j1', action: 'install', names: ['libssl-dev', 'pkg-config'], trigger: 'page', step: 'install',
  state: 'running', elapsedMs: 800, log: ['$ apt-get install -y --no-install-recommends -- libssl-dev pkg-config', 'Setting up pkg-config (1.8.1) ...'],
  ...over });

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const section = (page: Page) => settings(page).getByRole('region', { name: '系统软件包', exact: true });

async function script(page: Page, { views, status = 200 }: { views: Json[]; status?: number }) {
  const posts: Json[] = [];
  await page.route('**/api/host/system-packages', async (route: Route) => {
    if (status !== 200) return route.fulfill({ status, json: { error: 'Not found.' } });
    if (route.request().method() === 'POST') posts.push(route.request().postDataJSON());
    return route.fulfill({ json: views.length > 1 ? views.shift()! : views[0] });
  });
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
  await goToSettings(page, '开发环境');
}

test('a root host installs the names typed, after checking them, and shows the job and the list', async ({ page }) => {
  const views = [view()];
  const posts = await script(page, { views });
  await open(page);
  await expect(section(page)).toBeVisible();
  const names = section(page).getByLabel('软件包名');
  const install = section(page).getByRole('button', { name: '安装', exact: true });
  await names.fill('libssl-dev --force');
  await expect(section(page)).toContainText('--force 不是有效的软件包名');
  await expect(install).toBeDisabled();
  await names.fill('libssl-dev pkg-config libssl-dev');
  await expect(install).toBeEnabled();
  const listed = { packages: [{ name: 'libssl-dev', installed: true, version: '3.0.13' }, { name: 'pkg-config', installed: true, version: '1.8.1' }] };
  views.splice(0, views.length, view({ job: job({}) }), view({ job: job({}) }), view({ ...listed, job: job({ state: 'done', elapsedMs: 9000 }) }));
  await install.click();
  await expect.poll(() => posts).toEqual([{ action: 'install', names: ['libssl-dev', 'pkg-config'] }]);
  const progress = section(page).getByRole('group', { name: '系统软件包进度', exact: true });
  await expect(progress).toContainText('正在安装 libssl-dev、pkg-config（安装）…');
  await expect(progress.getByRole('log', { name: '系统软件包日志' })).toContainText('Setting up pkg-config (1.8.1) ...');
  await expect(progress).toContainText('已安装 libssl-dev、pkg-config。', { timeout: 15_000 });
  const list = section(page).getByRole('list', { name: '系统软件包清单' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(list).toContainText('已装 3.0.13');
  await expect(names).toHaveValue('');
  // A job that went through folds to its line: 「日志 ▸」 opens the log, × closes the panel for every window (owner 12-06).
  await expect(progress.getByRole('log')).toHaveCount(0);
  await progress.getByRole('button', { name: '日志 ▸', exact: true }).click();
  await expect(progress.getByRole('log', { name: '系统软件包日志' })).toContainText('Setting up pkg-config (1.8.1) ...');
  await progress.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(progress).toHaveCount(0);
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.installLogDismissed)
    .toEqual({ systemPackages: 'j1' });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '开发环境');
  await expect(list).toContainText('已装 3.0.13');
  await expect(progress).toHaveCount(0);
});

test('a failed install says why with its detail; 全部重装, the switch and 移出清单 post their actions', async ({ page }) => {
  const missing = { packages: [{ name: 'build-essential', installed: false }, { name: 'jq', installed: true, version: '1.7.1' }], missing: ['build-essential'] };
  const views = [view({ ...missing, job: job({ action: 'reinstall', names: ['build-essential'], trigger: 'start', step: 'update', state: 'failed',
    error: '主机解析不了 mirrors.ustc.edu.cn 的地址（DNS），没能更新 Ubuntu 软件源。请检查主机网络或代理后重试。', detail: '步骤：apt-get update' }) })];
  const posts = await script(page, { views });
  await open(page);
  await expect(section(page).getByRole('alert')).toContainText('主机解析不了 mirrors.ustc.edu.cn 的地址（DNS）');
  await expect(section(page).getByRole('group', { name: '系统软件包进度' })).toContainText('启动后自动重装 build-essential 失败。');
  await expect(section(page).getByRole('list', { name: '系统软件包清单' })).toContainText('缺失');
  // A failure stays open with its log.
  await expect(section(page).getByRole('log', { name: '系统软件包日志' })).toBeVisible();
  await section(page).getByRole('button', { name: '全部重装', exact: true }).click();
  // The script answers the same view each time, so the switch shows the host's position again after its POST.
  await section(page).getByRole('switch', { name: '主机启动后自动重装' }).click();
  await section(page).getByRole('button', { name: '把 jq 移出清单', exact: true }).click();
  await expect.poll(() => posts).toEqual([{ action: 'reinstall' }, { action: 'auto', on: false }, { action: 'forget', name: 'jq' }]);
});

test('清单外的包: what apt installed outside the list, and 加入清单 puts it on the list without running apt', async ({ page }) => {
  const listed = { packages: [{ name: 'net-tools', installed: true, version: '2.10' }, { name: 'sl', installed: true, version: '5.02' }] };
  const views = [view({ unlisted: ['net-tools', 'sl'] }), view(listed)];
  const posts = await script(page, { views });
  await open(page);
  const unlisted = section(page).getByRole('group', { name: '清单外的包', exact: true });
  await expect(unlisted).toContainText('终端里用 apt 装过、清单里没有：net-tools、sl。');
  await unlisted.getByRole('button', { name: '加入清单', exact: true }).click();
  await expect.poll(() => posts).toEqual([{ action: 'adopt', names: ['net-tools', 'sl'] }]);
  await expect(unlisted).toHaveCount(0);
  await expect(section(page).getByRole('list', { name: '系统软件包清单' })).toContainText('已装 5.02');
});

test('下载源 applies on change with {action:mirror}; a refusal puts the choice back and says why', async ({ page }) => {
  const views = [view(), view({ mirror: 'official' })];
  const posts = await script(page, { views });
  await open(page);
  const mirror = section(page).getByRole('group', { name: '下载源' });
  await expect(mirror.getByRole('radio', { name: '国内镜像' })).toBeChecked();
  await expect(section(page)).toContainText('国内镜像：Ubuntu 用中科大（USTC），Node.js 用 npmmirror。');
  await mirror.getByRole('radio', { name: '官方源' }).check();
  await expect.poll(() => posts).toEqual([{ action: 'mirror', mirror: 'official' }]);
  await expect(mirror.getByRole('radio', { name: '官方源' })).toBeChecked();
  await expect(section(page)).toContainText('官方源：archive.ubuntu.com');
  await page.unrouteAll();
  await page.route('**/api/host/system-packages', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 409, json: { error: '主机正在装系统软件包，请等它完成或取消。' } })
    : route.fulfill({ json: view({ mirror: 'official' }) }));
  await mirror.getByRole('radio', { name: '国内镜像' }).check();
  await expect(mirror).toContainText('主机正在装系统软件包，请等它完成或取消。');
  await expect(mirror.getByRole('radio', { name: '官方源' })).toBeChecked();
});

test('a host that does not run as root says how to switch and has no form; a host without the route shows no section', async ({ page }) => {
  await script(page, { views: [view({ support: 'not-root', reason: 'not-root', message: '装系统软件包需要以 root 运行的主机。Linux 主机：…',
    packages: [{ name: 'jq', installed: false }], missing: ['jq'] })] });
  await open(page);
  await expect(section(page).getByRole('note')).toContainText('装系统软件包需要以 root 运行的主机。');
  await expect(section(page).getByLabel('软件包名')).toHaveCount(0);
  await expect(section(page).getByRole('switch', { name: '主机启动后自动重装' })).toHaveCount(0);
  await expect(section(page).getByRole('button', { name: '全部重装' })).toHaveCount(0);
  await expect(section(page).getByRole('button', { name: '把 jq 移出清单' })).toBeEnabled();
  await page.unrouteAll();
  await script(page, { views: [view()], status: 404 });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '开发环境');
  await expect(settings(page).getByRole('region', { name: '开发环境', exact: true })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
});

test('the default list and the repositories\' declarations show their source and cannot be moved off the list; 组件未装好 says no work is claimed', async ({ page }) => {
  await script(page, { views: [view({
    packages: [{ name: 'git', installed: false, source: 'default' }, { name: 'jq', installed: true, version: '1.7', source: 'list', repos: ['w/app'] },
      { name: 'protobuf-compiler', installed: true, version: '3.21', source: 'repo', repos: ['w/app'] }],
    missing: ['git'], components: { missing: ['git'], message: '组件未装好：缺 git（正在后台安装）。' },
    declared: [{ repo: 'w/app', names: ['protobuf-compiler', 'jq'] }, { repo: 'w/bad', error: '.polyforge/environment.json 不是有效的 JSON。' }],
    gh: { ready: false, error: '连不上 github.com。' } })] });
  await open(page);
  await expect(section(page).getByRole('alert').first()).toHaveText('组件未装好：缺 git（正在后台安装）。主机装好之前不领取工单。');
  await expect(section(page)).toContainText('默认列表里的 gh 没有装好：连不上 github.com。');
  await expect(section(page)).toContainText('仓库 w/bad 声明的系统软件包读不出来：.polyforge/environment.json 不是有效的 JSON。');
  const list = section(page).getByRole('list', { name: '系统软件包清单', exact: true });
  await expect(list.locator('li[data-source="default"]')).toContainText('默认');
  await expect(list.locator('li[data-source="list"]')).toContainText('清单；仓库 w/app 声明');
  await expect(list.locator('li[data-source="repo"]')).toContainText('仓库 w/app 声明');
  await expect(list.getByRole('button', { name: /移出清单/ })).toHaveCount(1);
  await expect(list.getByRole('button', { name: '把 jq 移出清单', exact: true })).toBeVisible();
});
