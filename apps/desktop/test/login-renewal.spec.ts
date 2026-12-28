// carries: packages/ui/src/kit/host-login.ts, apps/desktop/src/renderer/LoginRenewal.tsx, apps/desktop/src/renderer/browser-transport.ts, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts, apps/desktop/src/renderer/useHostConnection.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { fakeAndroidApp, fakeMacApp } from './fake-bridges.ts';
import { signIn } from './page-fixture.ts';

const prompt = (page: Page) => page.getByRole('dialog', { name: '登录已过期，请重新输入主机密钥' });
const jobsPane = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
const refreshJobs = (page: Page) => jobsPane(page).getByRole('button', { name: /刷新运行态/ });
const row = (page: Page) => jobsPane(page).getByRole('button', { name: /polyforge#999/ });

async function trace(request: APIRequestContext) {
  return await (await request.get('/__fixture/trace')).json() as { method: string; pathname: string; answer?: unknown }[];
}

async function signInByForm(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openJobs(page: Page) {
  if (!await jobsPane(page).isVisible()) await page.getByRole('button', { name: '运行态', exact: true }).click();
  await expect(row(page)).toBeVisible();
}

async function macApp(page: Page, refusal?: Record<string, unknown>) {
  await fakeMacApp(page, undefined, (_app, refused) => {
    const calls: unknown[] = [];
    Object.assign(window, { __signIns: calls });
    return { workstations: { signInAgain: async options => {
      calls.push(options ?? null);
      if (refused) return refused;
      await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture-secret"}' });
      if (options?.reload !== false) setTimeout(() => location.reload(), 100);
      return { ok: true };
    } } };
  }, refusal ?? null);
  await signIn(page);
  await page.evaluate(() => { (window as unknown as { __loaded: boolean }).__loaded = true; });
}
const signIns = (page: Page) => page.evaluate(() => (window as unknown as { __signIns: unknown[] }).__signIns);

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
});

test('a browser asks once for the key when the work items read meets an expired login, then shows the list', async ({ page }, info) => {
  await signInByForm(page);
  await openJobs(page);
  await page.context().clearCookies();
  await refreshJobs(page).dispatchEvent('click');
  await expect(prompt(page)).toBeVisible();
  await expect(prompt(page)).toContainText('登录已过期（会话到期，或主机密钥已更换）');
  await expect(prompt(page)).toContainText('或在主机「对外访问 → 手机」里点「添加手机」重新生成配对码');
  await expect(prompt(page).getByLabel('主机密钥')).toBeFocused();
  await page.screenshot({ path: info.outputPath('login-renewal-prompt.png') });
  await prompt(page).getByLabel('主机密钥').fill('wrong-key');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(prompt(page).getByRole('alert')).toHaveText('主机密钥不正确，请重新输入。');
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(prompt(page)).toHaveCount(0);
  await expect(row(page)).toBeVisible();
  await expect(jobsPane(page).getByRole('alert')).toHaveCount(0);
  await expect(jobsPane(page).getByRole('tabpanel')).not.toContainText(/登录|认证/);
  const logins = (await trace(page.request)).filter(entry => entry.pathname === '/api/web-auth' && entry.method === 'POST');
  expect(logins).toHaveLength(3);
});

test('the prompt closes on ×, Esc or 稍后 while it signs in: the sign-in is aborted and the waiting read fails as cancelled', async ({ page }, info) => {
  await signInByForm(page);
  await openJobs(page);
  await page.context().clearCookies();
  const notice = page.getByRole('alert').filter({ hasText: '登录已过期' }).filter({ has: page.getByRole('button', { name: '重新登录' }) });
  const isLogin = (request: { url(): string; method(): string }) => new URL(request.url()).pathname === '/api/web-auth' && request.method() === 'POST';
  const ways = [
    ['×', () => prompt(page).getByRole('button', { name: '关闭', exact: true }).click()],
    ['Esc', () => page.keyboard.press('Escape')],
    ['稍后', () => prompt(page).getByRole('button', { name: '稍后', exact: true }).click()],
  ] as const;
  for (const [index, [way, close]] of ways.entries()) {
    if (index === 0) await refreshJobs(page).dispatchEvent('click');
    else await notice.getByRole('button', { name: '重新登录' }).click();
    await expect(prompt(page), way).toBeVisible();
    const gate = Promise.withResolvers<void>();
    const seen = Promise.withResolvers<void>();
    let used = false;
    await page.route(url => url.pathname === '/api/web-auth', async route => {
      if (used || route.request().method() !== 'POST') return route.fallback();
      used = true;
      seen.resolve();
      await gate.promise;
      if (!route.request().failure()) await route.fallback();
    });
    const aborted = page.waitForEvent('requestfailed', request => isLogin(request) && request.failure()?.errorText === 'net::ERR_ABORTED');
    await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
    await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
    await seen.promise;
    await expect(prompt(page).getByRole('button', { name: '登录中…' }), way).toBeDisabled();
    await expect(prompt(page).getByRole('button', { name: '稍后', exact: true }), way).toBeEnabled();
    if (index === 0) await page.screenshot({ path: info.outputPath('login-renewal-pending.png') });
    await close();
    await expect(prompt(page), way).toHaveCount(0);
    await aborted;
    gate.resolve();
    await expect(notice, way).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath('login-renewal-closed.png') });
  const alone = (await notice.boundingBox())!;
  await page.locator('.app-shell').evaluate(shell => shell.insertAdjacentHTML('beforeend', '<div class="connection-bar" role="status">网络断开，正在重连…</div>'));
  const bar = (await page.locator('.connection-bar').boundingBox())!, under = (await notice.boundingBox())!;
  const tabs = (await page.locator('.shell-sidepanel > header').first().boundingBox())!;
  for (const { y } of [alone, bar]) expect(y, 'under the tab strip').toBeGreaterThanOrEqual(tabs.y + tabs.height);
  expect(under.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await page.locator('.connection-bar').evaluate(node => node.remove());
  await expect(jobsPane(page).getByRole('alert').filter({ hasText: '登录已过期，请重新输入主机密钥。' })).toBeVisible();
  await notice.getByRole('button', { name: '重新登录' }).click();
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(prompt(page)).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  await refreshJobs(page).click();
  await expect(row(page)).toBeVisible();
});

test('the event stream that drops with the login opens again after the key, without a second prompt', async ({ page, request }) => {
  await signInByForm(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  const session = page.getByRole('main');
  await session.getByRole('textbox', { name: '消息', exact: true }).fill('继续');
  await session.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await expect(page.getByText(/实时事件已连接/)).toHaveCount(1);
  await page.context().clearCookies();
  expect((await request.post('/__fixture/drop', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(prompt(page)).toBeVisible();
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByText(/实时事件已连接/)).toHaveCount(1);
  await expect(prompt(page)).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.getByText('流式回答完成', { exact: true })).toHaveCount(1);
  expect((await trace(request)).filter(entry => entry.pathname === '/api/web-auth' && entry.method === 'POST')).toHaveLength(2);
});

test('the Mac app signs in again with its saved key by itself: no prompt, no reload, the list reads again', async ({ page }) => {
  await macApp(page);
  await openJobs(page);
  await page.context().clearCookies();
  await refreshJobs(page).click();
  await expect(row(page)).toBeVisible();
  await expect(jobsPane(page).getByRole('alert')).toHaveCount(0);
  await expect.poll(() => signIns(page)).toEqual([{ reload: false }]);
  await expect(prompt(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __loaded?: boolean }).__loaded)).toBe(true);
});

async function androidApp(page: Page, refuse = false) {
  await fakeAndroidApp(page, (_app, refused) => {
    const calls: unknown[] = [];
    Object.assign(window, { __reauths: calls });
    return { setThemeSource() {}, reauth: async () => {
      calls.push(true);
      if (refused) return false;
      const reply = await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture-secret"}' });
      return reply.ok;
    } };
  }, refuse);
  await signIn(page);
  await page.evaluate(() => { (window as unknown as { __loaded: boolean }).__loaded = true; });
}
const reauths = (page: Page) => page.evaluate(() => (window as unknown as { __reauths: unknown[] }).__reauths);

test('the Android app signs in again through its shell (the device credential): no key prompt, no reload', async ({ page }) => {
  await androidApp(page);
  await openJobs(page);
  await page.context().clearCookies();
  await refreshJobs(page).click();
  await expect(row(page)).toBeVisible();
  await expect(jobsPane(page).getByRole('alert')).toHaveCount(0);
  await expect.poll(() => reauths(page)).toEqual([true]);
  await expect(prompt(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __loaded?: boolean }).__loaded)).toBe(true);
});

test('a device the host no longer accepts: the pane says the app could not sign in, and no key prompt', async ({ page }) => {
  await androidApp(page, true);
  await openJobs(page);
  await page.context().clearCookies();
  await refreshJobs(page).click();
  await expect(jobsPane(page).getByRole('alert')).toContainText('登录已过期，App 未能重新登录主机。');
  await expect(prompt(page)).toHaveCount(0);
  expect(await reauths(page)).toEqual([true]);
});

test('a rotated host key: the Mac app\'s sign-in is refused, the pane says so clearly and the app is not asked again at once', async ({ page }) => {
  await macApp(page, { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' });
  await openJobs(page);
  await page.context().clearCookies();
  await refreshJobs(page).click();
  await expect(jobsPane(page).getByRole('alert')).toContainText('登录已过期，自动重新登录未成功：办公室 Linux 拒绝了密钥，请更新密钥。');
  await refreshJobs(page).click();
  await expect(jobsPane(page).getByRole('alert')).toContainText('拒绝了密钥');
  expect(await signIns(page)).toEqual([{ reload: false }]);
  await expect(prompt(page)).toHaveCount(0);
  await expect(page.getByLabel('主机密钥')).toHaveCount(0);
});

test('a running session refused for the lost login has its live output back soon after the later sign-in', async ({ page, request }) => {
  await signInByForm(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  const session = page.getByRole('main');
  await session.getByRole('textbox', { name: '消息', exact: true }).fill('继续');
  await session.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await page.context().clearCookies();
  expect((await request.post('/__fixture/drop', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(prompt(page)).toBeVisible();
  await prompt(page).getByRole('button', { name: '稍后', exact: true }).click();
  const refusal = page.locator('.session-notice').filter({ hasText: '登录已过期' });
  await expect(refusal).toBeVisible();
  await expect(page.locator('.connection-bar')).toBeVisible();
  await page.getByRole('button', { name: '重新登录' }).click({ timeout: 5_000 });
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(prompt(page)).toHaveCount(0);
  await expect(page.getByText(/实时事件已连接/)).toHaveCount(1, { timeout: 5_000 });
  await expect(refusal).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.getByText('流式回答完成', { exact: true })).toHaveCount(1);
});
