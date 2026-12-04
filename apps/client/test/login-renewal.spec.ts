// carries: apps/client/src/renderer/host-login.ts, apps/client/src/renderer/LoginRenewal.tsx, apps/client/src/renderer/browser-transport.ts, apps/client/src/shared/pi-web.ts, apps/client/src/shared/workstation.ts, apps/client/src/renderer/JobsPane.tsx, apps/client/src/renderer/JobAnswer.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

// A lost login while the page works (the session cookie expired, or the host key was rotated and every login dropped):
// the page signs in again — by itself in the Mac app, which holds the key; in a browser by asking for the key once —
// and the request that met the 401 goes on. A write is sent again only when the host refused it at its login check.

const prompt = (page: Page) => page.getByRole('dialog', { name: '登录已过期，请重新输入主机密钥' });
const jobsPane = (page: Page) => page.getByRole('complementary', { name: '工单', exact: true });
const refreshJobs = (page: Page) => jobsPane(page).getByRole('button', { name: /刷新.*工单/ });
const row = (page: Page) => jobsPane(page).getByRole('button', { name: /polyforge#999/ });

async function trace(request: APIRequestContext) {
  return await (await request.get('/__fixture/trace')).json() as { method: string; pathname: string; answer?: unknown }[];
}
const answerPosts = async (request: APIRequestContext) =>
  (await trace(request)).filter(entry => entry.method === 'POST' && entry.pathname === '/api/polyforge/answer').map(entry => entry.answer);

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openJobs(page: Page) {
  if (!await jobsPane(page).isVisible()) await page.getByRole('button', { name: '工单', exact: true }).click();
  await expect(row(page)).toBeVisible();
}

/** The Mac app's host bridge, faked: signInAgain signs the page's host in with the saved key, reloading unless asked not to. */
async function macApp(page: Page, refusal?: Record<string, unknown>) {
  await page.addInitScript(refused => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[] = [];
    win.__signIns = calls;
    const row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: location.origin, current: true, status: 'online' };
    win.polyforgeClient = { setThemeSource() {}, workstations: {
      list: async () => [row], refresh: async () => [row], onChange: () => () => undefined, generateKey: async () => 'k',
      test: async () => ({ ok: true }), add: async () => ({ ok: true, id: row.id }), open: async () => ({ ok: true }),
      update: async () => ({ ok: true }), remove: async () => ({ ok: true }), installerSource: async () => null,
      signInAgain: async (options?: { reload?: boolean }) => {
        calls.push(options ?? null);
        if (refused) return refused;
        await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture-secret"}' });
        if (options?.reload !== false) setTimeout(() => location.reload(), 100);
        return { ok: true };
      },
    } };
  }, refusal ?? null);
  // The app shows a host it has signed in.
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // A reload would drop this mark.
  await page.evaluate(() => { (window as unknown as { __loaded: boolean }).__loaded = true; });
}
const signIns = (page: Page) => page.evaluate(() => (window as unknown as { __signIns: unknown[] }).__signIns);

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
});

test('a browser asks once for the key when the work items read meets an expired login, then shows the list', async ({ page }, info) => {
  await signIn(page);
  await openJobs(page);
  await page.context().clearCookies();
  await refreshJobs(page).click();
  await expect(prompt(page)).toBeVisible();
  await expect(prompt(page)).toContainText('主机登录已过期');
  // A phone browser or Home Screen app signed in with a pairing code has no key: the prompt names the other way back.
  await expect(prompt(page)).toContainText('或在主机「对外访问 → 手机」里点「添加手机」重新生成配对码');
  await expect(prompt(page).getByLabel('主机密钥')).toBeFocused();
  await page.screenshot({ path: info.outputPath('login-renewal-prompt.png') });
  // A wrong key says so and asks again; the request still waits.
  await prompt(page).getByLabel('主机密钥').fill('wrong-key');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(prompt(page).getByRole('alert')).toHaveText('主机密钥不正确，请重新输入。');
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(prompt(page)).toHaveCount(0);
  await expect(row(page)).toBeVisible();
  await expect(jobsPane(page).getByRole('alert')).toHaveCount(0);
  // The 进行中的任务 tab read behind the same prompt: whatever it shows, it is not the lost login.
  await jobsPane(page).getByRole('tab', { name: /进行中的任务/ }).click();
  await expect(jobsPane(page).getByRole('tabpanel')).not.toContainText(/登录|认证/);
  // One prompt: every read that met the 401 meanwhile waited for it.
  const logins = (await trace(page.request)).filter(entry => entry.pathname === '/api/web-auth' && entry.method === 'POST');
  expect(logins).toHaveLength(3);
});

test('an answer the host refused at its login check is sent again once after the key, and recorded once', async ({ page, request }) => {
  await signIn(page);
  await openJobs(page);
  await row(page).click();
  await expect(jobsPane(page).getByText('请确认下一步。', { exact: true })).toBeVisible();
  // The login expires between the preflight reads and the answer: the station's 401 for a write it did not run.
  let refused = 0;
  await page.route('**/api/polyforge/answer', async route => {
    if (refused++) return route.continue();
    await page.context().clearCookies();
    return route.fulfill({ status: 401, json: { error: '主机登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'refused' } });
  });
  await jobsPane(page).getByRole('textbox').fill('只发一遍');
  await jobsPane(page).getByRole('button', { name: /提交答复/ }).click();
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(jobsPane(page).getByText(/已记录答复/)).toBeVisible();
  expect(refused).toBe(2);
  expect(await answerPosts(request)).toEqual([{ wi: 'wi_fixture1', profile: 'public', text: '只发一遍' }]);
});

test('a cancelled prompt refuses the answer with the reason and keeps the text; 「重新登录」 asks again', async ({ page, request }) => {
  await signIn(page);
  await openJobs(page);
  await row(page).click();
  await jobsPane(page).getByRole('textbox').fill('稍后再发');
  await page.context().clearCookies();
  await jobsPane(page).getByRole('button', { name: /提交答复/ }).click();
  await prompt(page).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(prompt(page)).toHaveCount(0);
  await expect(jobsPane(page).getByText('已拒绝：登录已过期，请重新输入主机密钥。原文已保留。')).toBeVisible();
  await expect(jobsPane(page).getByRole('textbox')).toHaveValue('稍后再发');
  expect(await answerPosts(request)).toEqual([]);
  // No prompt comes back by itself; the notice signs in again, after which the work items read again.
  const notice = page.getByRole('alert').filter({ hasText: '登录已过期' }).filter({ has: page.getByRole('button', { name: '重新登录' }) });
  await expect(notice).toBeVisible();
  await notice.getByRole('button', { name: '重新登录' }).click();
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await refreshJobs(page).click();
  await expect(jobsPane(page).getByText('请确认下一步。', { exact: true })).toBeVisible();
});

test('the prompt closes on ×, Esc or 稍后 while it signs in: the sign-in is aborted and the waiting read fails as cancelled', async ({ page }, info) => {
  await signIn(page);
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
    if (index === 0) await refreshJobs(page).click();
    else await notice.getByRole('button', { name: '重新登录' }).click();
    await expect(prompt(page), way).toBeVisible();
    // The sign-in is held at the browser until the page drops it.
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
  // The read that waited failed as cancelled, and signing in from the notice still works.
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
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  // A running turn keeps the session watched on the page's event stream.
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('继续');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await expect(page.getByText(/实时事件已连接/)).toHaveCount(1);
  await page.context().clearCookies();
  expect((await request.post('/__fixture/drop', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(prompt(page)).toBeVisible();
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByText(/实时事件已连接/)).toHaveCount(1);
  await expect(prompt(page)).toHaveCount(0);
  // The turn's end arrives on the new stream.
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

/** The Android app's shell bridge, faked: reauth logs the device in again (here: the host key) without reloading. */
async function androidApp(page: Page, refuse = false) {
  await page.addInitScript(refused => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[] = [];
    win.__reauths = calls;
    win.polyforgeClient = { platform: 'android', version: '0.1.0', onBack: () => () => undefined, setThemeSource() {},
      reauth: async () => {
        calls.push(true);
        if (refused) return false;
        const reply = await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture-secret"}' });
        return reply.ok;
      } };
  }, refuse);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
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
  await expect(page.getByLabel('主机密码')).toHaveCount(0);
});
