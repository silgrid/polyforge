// carries: apps/desktop/src/renderer/lazy-view.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/SettingsView.tsx, packages/ui/src/files/WorkspaceShell.tsx, apps/desktop/src/renderer/app-shell.css
// On a phone, a view whose chunk the host no longer has (lazy-view.tsx; lazy-views.spec.ts loads every one of them on a
// desktop) shows 「无法加载…」 and 「重新加载」 where the view would be, on the whole screen as the view is.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const assetScript = (url: string) => /\/assets\/[^/]+\.js$/.test(new URL(url).pathname);

/** Signed in at the seeded Pi session; returns the scripts the first screen loaded. */
async function signedIn(page: Page) {
  const first = new Set<string>();
  page.on('request', request => { if (assetScript(request.url())) first.add(request.url()); });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  page.removeAllListeners('request');
  return first;
}

async function openSettings(page: Page) {
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
}

test('a chunk the host no longer has: 「无法加载…」 and 「重新加载」 in 设置, the files page and the terminal @phone-390-only', async ({ page }) => {
  test.setTimeout(90_000);
  const first = await signedIn(page);
  await page.route(url => assetScript(url.href) && !first.has(url.href), route => route.fulfill({ status: 404, body: 'Not found.' }));
  await openSettings(page);
  const standIn = page.getByRole('dialog', { name: '设置（无法加载）', exact: true });
  await expect(standIn.getByText('无法加载设置')).toBeVisible();
  await expect(standIn.getByRole('button', { name: '重新加载', exact: true })).toBeVisible();
  await standIn.getByRole('button', { name: '关闭' }).click();
  await tool(page, '文件').click();
  const files = page.getByRole('complementary', { name: '文件（无法加载）', exact: true });
  await expect(files.getByText('无法加载文件')).toBeVisible();
  // A finger's reach over the × ends at the edge: nothing to scroll to sideways.
  expect(await files.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
  await expect(files.getByRole('button', { name: '重新加载', exact: true })).toBeInViewport();
  await tool(page, '终端').click();
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByText('无法加载终端', { exact: false })).toBeVisible();
  await expect(shell.getByRole('button', { name: '重新加载', exact: true })).toBeInViewport();
  await expect(page.locator('html')).not.toHaveAttribute('data-pf-fatal');
});
