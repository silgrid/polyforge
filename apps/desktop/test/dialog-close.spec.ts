// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/ui/Dialog.tsx, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts
// Owner 12-03: a dialog's ×, Esc and 取消 close it at any time, also while it works. A sign-in only reads, so closing
// 主机设置 mid-way aborts it; nothing of it stays, and the next sign-in starts clean.
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

const signInDialog = (page: Page) => page.getByRole('dialog', { name: '主机设置' });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const isLogin = (request: Request) => new URL(request.url()).pathname === '/api/web-auth' && request.method() === 'POST';

/** Holds the page's next password sign-in at the browser until the test lets it go; `aborted` resolves when the page drops it. */
async function holdLogin(page: Page) {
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
  return { seen: seen.promise, aborted, release: () => gate.resolve() };
}

async function startSignIn(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await signInDialog(page).getByLabel('主机密码').fill('fixture-secret');
  await signInDialog(page).getByRole('button', { name: '连接', exact: true }).click();
  await expect(signInDialog(page).getByRole('button', { name: '连接中…' })).toBeDisabled();
}

test.use({ viewport: { width: 1280, height: 860 } });
test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('主机设置 closes on × or Esc while it signs in: the sign-in is aborted, Settings closes as always, and the next sign-in works', async ({ page }, info) => {
  await page.goto('/');
  for (const [way, close] of [
    ['×', () => signInDialog(page).getByRole('button', { name: '关闭', exact: true }).click()],
    ['Esc', () => page.keyboard.press('Escape')],
  ] as const) {
    const login = await holdLogin(page);
    await startSignIn(page);
    await login.seen;
    if (way === '×') await page.screenshot({ path: info.outputPath('sign-in-pending.png') });
    await close();
    await expect(signInDialog(page), way).toHaveCount(0);
    await login.aborted;
    login.release();
    // Nothing of the dropped sign-in stays: the page is still signed out and says nothing went wrong.
    await expect(page.getByRole('button', { name: '设置主机', exact: true }), way).toBeVisible();
    await expect(page.getByRole('heading', { name: '选择会话' })).toHaveCount(0);
  }
  await page.screenshot({ path: info.outputPath('sign-in-closed.png') });

  // Settings closes at once whatever the sign-in did.
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);

  // A new sign-in is not refused as one 「正在连接」, and nothing late from the dropped ones lands in it.
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await expect(signInDialog(page).getByLabel('主机密码')).toHaveValue('');
  await signInDialog(page).getByLabel('主机密码').fill('fixture-secret');
  await signInDialog(page).getByRole('button', { name: '连接', exact: true }).click();
  await expect(signInDialog(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
});

test('a sign-in dropped after the host accepted it, settling late, leaves the password typed into a new 主机设置 alone', async ({ page }) => {
  await page.goto('/');
  // The login goes through; the page's UI state read after it is held until the test lets it go.
  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  let held = false;
  await page.route(url => url.pathname === '/api/client-state', async route => {
    if (held || route.request().method() !== 'GET') return route.fallback();
    held = true;
    seen.resolve();
    await gate.promise;
    await route.fallback();
  });
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await signInDialog(page).getByLabel('主机密码').fill('fixture-secret');
  await signInDialog(page).getByRole('button', { name: '连接', exact: true }).click();
  await seen.promise;
  await page.keyboard.press('Escape');
  await expect(signInDialog(page)).toHaveCount(0);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await signInDialog(page).getByLabel('主机密码').fill('typed-meanwhile');
  const settled = page.waitForResponse(response => new URL(response.url()).pathname === '/api/client-state');
  gate.resolve();
  await settled;
  // The dropped attempt settles right after its read: then the field still holds what was typed.
  await page.waitForTimeout(300);
  await expect(page.getByRole('heading', { name: '选择会话' })).toHaveCount(0);
  await expect(signInDialog(page).getByLabel('主机密码')).toHaveValue('typed-meanwhile');
  await expect(signInDialog(page).getByRole('button', { name: '连接', exact: true })).toBeEnabled();
});
