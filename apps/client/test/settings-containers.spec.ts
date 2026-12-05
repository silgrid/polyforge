// carries: apps/client/src/renderer/settings/SettingsContainers.tsx, apps/client/src/renderer/settings/SettingsEnvironment.tsx
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

// 设置 › 主机 › 开发环境 › 容器引擎 against a scripted GET/POST /api/host/containers (the route's shapes,
// workstation/service/host-containers.ts): the switch, the install's progress and 取消, running, a host that cannot run
// it, an error with its detail, and a host without the route (its section is not shown).

type View = Record<string, unknown>;
const off: View = { state: 'off', enabled: false, socket: '/var/run/docker.sock', pinned: '0.3.0' };
const running: View = { state: 'running', enabled: true, socket: '/var/run/docker.sock', pinned: '0.3.0', installed: '0.3.0',
  version: '0.3.0', cli: '~/.local/bin/docker', buildx: '~/.docker/cli-plugins/docker-buildx' };

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const section = (page: Page) => settings(page).getByRole('region', { name: '容器引擎', exact: true });
const power = (page: Page) => section(page).getByRole('switch', { name: '开启容器引擎', exact: true });

/** The route as a script: GET answers `views[0]` (the next one after each read when `advance`), POST records and answers `onPost`. */
async function script(page: Page, { views, onPost, status = 200 }: { views: View[]; onPost?: (action: string) => View; status?: number }) {
  const posts: string[] = [];
  await page.route('**/api/host/containers', async (route: Route) => {
    if (route.request().method() === 'POST') {
      const action = String(route.request().postDataJSON()?.action);
      posts.push(action);
      const next = onPost?.(action) ?? views[0];
      return route.fulfill({ json: next });
    }
    if (status !== 200) return route.fulfill({ status, json: { error: 'Not found.' } });
    const view = views.length > 1 ? views.shift()! : views[0];
    return route.fulfill({ json: view });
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
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '开发环境', exact: true }).click();
}

test('the switch installs Kiri with its progress, then shows the engine running with docker and its socket', async ({ page }) => {
  const installing = (received: number): View => ({ ...off, state: 'installing', enabled: false,
    job: { step: 'download', version: '0.3.0', download: { received, total: 58_099_116 }, elapsedMs: 1000 } });
  const views = [off];
  const posts = await script(page, { views, onPost: () => {
    views.splice(0, views.length, installing(12_582_912), { ...off, state: 'installing', job: { step: 'verify', version: '0.3.0', elapsedMs: 3000 } },
      { ...off, state: 'starting', enabled: true, installed: '0.3.0', job: { step: 'start', elapsedMs: 4000 } }, running);
    return installing(0);
  } });
  await open(page);
  await expect(section(page)).toBeVisible();
  await expect(section(page).getByRole('status').first()).toHaveText('未开启');
  await expect(power(page)).not.toBeChecked();
  await power(page).check();
  await expect(section(page).getByRole('group', { name: '容器引擎进度' })).toBeVisible();
  await expect(section(page).getByRole('button', { name: '取消', exact: true })).toBeVisible();
  await expect(section(page).getByRole('progressbar', { name: '下载进度' })).toBeVisible();
  await expect(section(page).getByText('正在下载 Kiri 0.3.0', { exact: false })).toBeVisible();
  await expect(section(page).getByRole('status').first()).toHaveText('运行中 0.3.0', { timeout: 15_000 });
  await expect(power(page)).toBeChecked();
  await expect(section(page)).toContainText('~/.local/bin/docker');
  await expect(section(page)).toContainText('/var/run/docker.sock');
  expect(posts).toEqual(['enable']);
});

test('turning it off stops the engine; 取消 stops an install', async ({ page }) => {
  const views = [running];
  const posts = await script(page, { views, onPost: action => {
    const next = action === 'enable' ? { ...off, state: 'installing', job: { step: 'download', version: '0.3.0', elapsedMs: 10 } } : off;
    views.splice(0, views.length, next);
    return next;
  } });
  await open(page);
  await expect(power(page)).toBeChecked();
  await power(page).uncheck();
  await expect(section(page).getByRole('status').first()).toHaveText('未开启');
  await power(page).check();
  await section(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(section(page).getByRole('status').first()).toHaveText('未开启');
  expect(posts).toEqual(['disable', 'enable', 'cancel']);
});

test('a host that cannot run the engine says why and its switch stays off; an error shows its reason and detail', async ({ page }) => {
  const views: View[] = [{ ...off, state: 'unsupported', reason: 'not-privileged',
    message: '主机容器没有以特权方式启动，不能运行容器引擎。Linux 主机需要重新运行安装器，Mac 需要更新应用后重启本机主机。' }];
  const posts = await script(page, { views, onPost: () => running });
  await open(page);
  await expect(section(page).getByRole('note')).toHaveText(/^主机容器没有以特权方式启动/);
  await expect(power(page)).toBeDisabled();
  await expect(section(page).getByRole('status').first()).toHaveText('不可用');
  views.splice(0, 1, { ...off, state: 'error', enabled: true, reason: 'engine-not-ready', message: '容器引擎启动后没有就绪。',
    detail: 'launcher: kiri 0.3.0 starting' });
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '对外访问', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '开发环境', exact: true }).click();
  await expect(section(page).getByText('容器引擎启动后没有就绪。', { exact: true })).toBeVisible();
  await expect(section(page).getByRole('status').first()).toHaveText('出错');
  await expect(power(page)).toBeEnabled();
  await section(page).getByRole('button', { name: '重试', exact: true }).click();
  await expect(section(page).getByRole('status').first()).toHaveText('运行中 0.3.0');
  expect(posts).toEqual(['enable']);
});

test('a host without the route shows no container engine section', async ({ page }) => {
  await script(page, { views: [off], status: 404 });
  await open(page);
  await expect(settings(page).getByRole('heading', { name: '开发环境', exact: true })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
});
