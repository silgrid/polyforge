// carries: apps/client/src/renderer/host-update.ts apps/client/src/renderer/settings/SettingsVersionPopover.tsx apps/client/src/renderer/LocalUpdateStatus.tsx apps/client/src/shared/bundle-update-reasons.ts apps/client/src/renderer/client-workstations.ts
// A page without the desktop bridge (a remote host in the Mac app, a browser) updates its host through the host's route
// /api/host/update (workstation/service/host-update.ts), mocked here step by step: start, progress, the service's
// restart, the outcome, the reload on the new version; the terminals question; a host from before the route.
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Bundle 版本', exact: true });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const strip = (page: Page) => page.locator('.local-update-status');
const toasts = (page: Page) => page.locator('.desktop-toast');

/** A reply of the mocked host route: JSON with a status, or the connection refused (the service restarting). */
type Reply = { status?: number; json?: unknown } | 'down';
const running = (step: 'downloading' | 'switching', id = 'u1', version = '0.3.0-dev.21') =>
  ({ json: { phase: 'running', id, version, startedAt: 1, step, log: [] } });
const done = (result: Record<string, unknown>, id = 'u1', version = '0.3.0-dev.21') =>
  ({ json: { phase: 'done', id, version, startedAt: 1, result, log: [] } });

/** The host: its installed version (settings, components) and its update route; GETs answer `gets` in order, the last one repeating. */
async function host(page: Page, { post, gets }: { post?: (body: Record<string, unknown>) => Reply; gets: Reply[] }) {
  const state = { installed: '0.3.0-dev.20', posts: [] as { body: Record<string, unknown>; origin?: string }[], gets: 0 };
  await page.route('**/api/settings', route => route.fulfill({ json: { version: 'v0.3.0-dev.14', bundleVersion: state.installed } }));
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: state.installed, latest: '0.3.0-dev.21', upgradable: state.installed !== '0.3.0-dev.21' } }));
  const answer = (route: Route, reply: Reply) => reply === 'down' ? route.abort('connectionrefused')
    : route.fulfill({ status: reply.status ?? 200, json: reply.json });
  await page.route('**/api/host/update', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.posts.push({ body, origin: await request.headerValue('origin') ?? undefined });
      return answer(route, post?.(body) ?? { status: 405, json: { error: 'Method not allowed.' } });
    }
    const reply = gets[Math.min(state.gets++, gets.length - 1)];
    // The outcome comes from the restarted service: it runs the new version.
    if (reply !== 'down' && (reply.json as { result?: { status: string } })?.result?.status === 'upgraded') state.installed = '0.3.0-dev.21';
    return answer(route, reply);
  });
  return state;
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openSettingsHost(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
}

test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('the brand\'s 「更新到 X」 asks first, then updates the host: progress through the restart, then the page reloads on the new version @host30', async ({ page }, info) => {
  const f = await host(page, {
    post: () => ({ status: 202, json: running('downloading').json }),
    gets: [{ json: { phase: 'idle' } }, running('downloading'), running('switching'), running('switching'), 'down', 'down',
      { status: 502, json: { error: 'Bad gateway' } }, done({ status: 'upgraded', version: '0.3.0-dev.21' })],
  });
  await signIn(page);
  const trigger = rail(page).locator('.shell-brand-button');
  await expect(trigger).toHaveAccessibleName('Bundle 版本 0.3.0-dev.20');
  await trigger.click();
  const status = panel(page).getByRole('status');
  await expect(status).toHaveText('可更新到 0.3.0-dev.21');
  // Named for its version and asked first (K6): the update restarts the host's service.
  const update = panel(page).getByRole('button', { name: '更新到 0.3.0-dev.21', exact: true });
  await update.click();
  await expect(panel(page).getByRole('alert')).toHaveText('更新会重启主机服务，页面会重新连接。');
  expect(f.posts).toEqual([]);
  await panel(page).getByRole('button', { name: '确认更新', exact: true }).click();
  // Started on the page's own origin; the line and the strip under the toolbar follow each step.
  await expect(status).toHaveText('正在下载并验证 0.3.0-dev.21…');
  expect(f.posts).toEqual([{ body: { version: '0.3.0-dev.21' }, origin: new URL(page.url()).origin }]);
  await expect(update).toBeDisabled();
  await expect(strip(page)).toContainText('正在下载并验证 0.3.0-dev.21…');
  await expect(strip(page).getByRole('progressbar', { name: '主机更新进度' })).toHaveAttribute('aria-valuenow', '2');
  await page.screenshot({ path: info.outputPath('host-update-downloading.png') });
  await expect(status).toHaveText('正在切换到 0.3.0-dev.21，主机服务会短暂中断…', { timeout: 10_000 });
  await expect(strip(page).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3');
  // The service is gone a while (refused, then a proxy's 502): the page waits for it.
  await expect(status).toHaveText('正在等待主机服务重启…', { timeout: 10_000 });
  await page.screenshot({ path: info.outputPath('host-update-restarting.png') });
  // It answers with the outcome: the page reloads, shows the new version and says so once.
  await expect(toasts(page)).toHaveText('主机已更新到 0.3.0-dev.21。', { timeout: 15_000 });
  await expect(rail(page).locator('.shell-brand-button')).toHaveAccessibleName('Bundle 版本 0.3.0-dev.21');
  await expect(strip(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('host-update-done.png') });
  await rail(page).locator('.shell-brand-button').click();
  await expect(panel(page).getByRole('status')).toHaveText('已是最新版本');
  expect(f.posts).toHaveLength(1);
});

test('a development offer requires confirmation and disappears on a public-only check @host30', async ({ page }) => {
  test.setTimeout(45_000);
  const f = await host(page, {
    post: () => ({ status: 202, json: running('downloading', 'u1', '0.3.0-rc.4.dev.1').json }),
    gets: [{ json: { phase: 'idle' } }],
  });
  let eligible = true;
  await page.route('**/api/settings/components', route => route.fulfill({ json: {
    kind: 'bundle', current: f.installed, latest: eligible ? '0.3.0-rc.4.dev.1' : '0.3.0-rc.4', upgradable: true,
    ...(eligible && { channel: 'dev' }),
  } }));
  await signIn(page);
  await rail(page).locator('.shell-brand-button').click();
  const popover = panel(page);
  const dev = popover.getByRole('button', { name: '更新到 0.3.0-rc.4.dev.1', exact: true });
  await expect(popover.getByRole('status')).toHaveText('开发频道：可更新到 0.3.0-rc.4.dev.1');
  await dev.click();
  expect(f.posts).toEqual([]);
  await popover.getByRole('button', { name: '取消', exact: true }).click();
  eligible = false;
  await popover.getByRole('button', { name: '检查更新', exact: true }).click();
  await expect(popover.getByRole('status')).toHaveText('可更新到 0.3.0-rc.4');
  await expect(dev).toHaveCount(0);
  expect(f.posts).toEqual([]);
});

test('the Bundle update asks before it closes running terminals, and shows why the host kept its version @host30', async ({ page }, info) => {
  const f = await host(page, {
    post: body => body.closeTerminals === true ? { status: 202, json: running('downloading').json }
      : { status: 409, json: { error: '有 2 个终端在运行，更新会关闭它们。', terminals: 2 } },
    gets: [{ json: { phase: 'idle' } }, running('downloading'), done({ status: 'unchanged', version: '0.3.0-dev.20', reason: 'daemon-busy' })],
  });
  await signIn(page);
  // The Bundle's update lives on the rail's version only (owner 2026-12-03); Settings → 主机 shows the image.
  const trigger = rail(page).locator('.shell-brand-button');
  await trigger.click();
  await expect(panel(page).getByRole('status')).toHaveText('可更新到 0.3.0-dev.21');
  const update = panel(page).getByRole('button', { name: '更新到 0.3.0-dev.21', exact: true });
  const confirm = panel(page).getByRole('button', { name: '确认更新', exact: true });
  await update.click();
  await confirm.click();
  await expect(panel(page).getByRole('alert')).toHaveText('有 2 个终端在运行，更新会关闭它们。');
  await page.screenshot({ path: info.outputPath('host-update-confirm.png') });
  // 取消 starts nothing.
  await panel(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  expect(f.posts.map(post => post.body)).toEqual([{ version: '0.3.0-dev.21' }]);
  await update.click();
  await confirm.click();
  await panel(page).getByRole('button', { name: '关闭终端并更新', exact: true }).click();
  await expect(panel(page).getByRole('status')).toHaveText('正在下载并验证 0.3.0-dev.21…');
  expect(f.posts.map(post => post.body)).toEqual([{ version: '0.3.0-dev.21' }, { version: '0.3.0-dev.21' },
    { version: '0.3.0-dev.21', closeTerminals: true }]);
  // The host kept its version: one sentence for the bootstrap's reason, and 「更新」 again.
  await expect(panel(page).getByRole('alert')).toHaveText('主机未更新：pf 还有任务在运行。请等任务结束，或先暂停工单（pf pause）并等暂停完成，再重试。', { timeout: 10_000 });
  await expect(update).toBeEnabled();
  await expect(strip(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('host-update-refused.png') });
  // Opened again, the popover shows the same outcome.
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await rail(page).locator('.shell-brand-button').click();
  await expect(panel(page).getByRole('alert')).toHaveText('主机未更新：pf 还有任务在运行。请等任务结束，或先暂停工单（pf pause）并等暂停完成，再重试。');
});

test('a host held off maintenance says what held it: the items its result names', async ({ page }) => {
  await host(page, { post: () => ({ status: 202, json: running('downloading').json }),
    gets: [{ json: { phase: 'idle' } }, running('downloading'), done({ status: 'unchanged', version: '0.3.0-dev.20',
    reason: 'maintenance-busy', detail: 'containers,session:0c9e2d4a-1111-4222-8333-444455556666:runtimeBusy' })] });
  await signIn(page);
  await rail(page).locator('.shell-brand-button').click();
  await panel(page).getByRole('button', { name: '更新到 0.3.0-dev.21', exact: true }).click();
  await panel(page).getByRole('button', { name: '确认更新', exact: true }).click();
  await expect(panel(page).getByRole('alert')).toHaveText('主机未更新：主机正忙：容器引擎的操作在进行、会话 0c9e2d4a（运行时报告忙）。' +
    '请等它们结束后重试；「调试」面板里可以看到它们现在的状态。', { timeout: 10_000 });
});

test('an update another window started shows on opening; a rollback reloads the page and says the version stayed', async ({ page }) => {
  await host(page, { gets: [running('switching', 'other'), running('switching', 'other'), 'down',
    done({ status: 'rolled-back', version: '0.3.0-dev.20', reason: 'component-health-failed' }, 'other')] });
  await signIn(page);
  await rail(page).locator('.shell-brand-button').click();
  await expect(panel(page).getByRole('status')).toHaveText('正在切换到 0.3.0-dev.21，主机服务会短暂中断…');
  await expect(panel(page).getByRole('button', { name: /^更新到/ })).toBeDisabled();
  await expect(toasts(page)).toHaveText('主机更新失败，已恢复更新前的版本。新版本的主机服务未通过健康检查。', { timeout: 15_000 });
  await expect(rail(page).locator('.shell-brand-button')).toHaveAccessibleName('Bundle 版本 0.3.0-dev.20');
});

test('the Mac app menu\'s 「检查主机更新…」 opens the brand\'s version popover, which checks at once and offers 「更新到 X」 @host30', async ({ page }) => {
  // The bridge member of a Mac app with the menu item: the page's listeners, and the item chosen.
  await page.addInitScript(() => {
    const listeners = new Set<() => void>();
    Object.assign(window, {
      polyforgeClient: {
        setThemeSource() {},
        onHostUpdateRequest(listener: () => void) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      },
      hostUpdateListeners: () => listeners.size,
      chooseHostUpdate: () => { for (const listener of listeners) listener(); },
    });
  });
  const f = await host(page, { post: () => ({ status: 202, json: running('downloading').json }), gets: [{ json: { phase: 'idle' } }, running('downloading')] });
  await signIn(page);
  // One listener per page, the brand's popover's (Settings → 主机's Bundle row has another popover, which does not listen).
  await expect.poll(() => page.evaluate(() => (window as unknown as { hostUpdateListeners(): number }).hostUpdateListeners())).toBe(1);
  await openSettingsHost(page);
  expect(await page.evaluate(() => (window as unknown as { hostUpdateListeners(): number }).hostUpdateListeners())).toBe(1);
  await page.keyboard.press('Escape');
  await expect(settings(page)).toBeHidden();
  await page.evaluate(() => (window as unknown as { chooseHostUpdate(): void }).chooseHostUpdate());
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).toBeFocused();
  await expect(panel(page).getByRole('status')).toHaveText('可更新到 0.3.0-dev.21');
  await panel(page).getByRole('button', { name: '更新到 0.3.0-dev.21', exact: true }).click();
  await panel(page).getByRole('button', { name: '确认更新', exact: true }).click();
  await expect(panel(page).getByRole('status')).toHaveText('正在下载并验证 0.3.0-dev.21…');
  expect(f.posts.map(post => post.body)).toEqual([{ version: '0.3.0-dev.21' }]);
  // Chosen again while it is open: it stays as it is.
  await page.evaluate(() => (window as unknown as { chooseHostUpdate(): void }).chooseHostUpdate());
  await expect(panel(page).getByRole('status')).toHaveText('正在下载并验证 0.3.0-dev.21…');
});
