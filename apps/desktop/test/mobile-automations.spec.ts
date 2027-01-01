// carries: packages/ui/src/automation/*, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const main = (page: Page) => page.getByRole('main', { name: '自动化', exact: true });
const list = (page: Page) => main(page).getByRole('navigation', { name: '自动化列表' });
const detail = (page: Page) => main(page).getByRole('region', { name: '自动化详情' });

async function openMobileAutomations(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '自动化', exact: true }).click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
}

test('automation list and detail fit narrow phone screens without horizontal overflow', async ({ page }) => {
  await openMobileAutomations(page);
  await expect(list(page)).toBeVisible();
  await expect(detail(page)).toBeHidden();
  const listOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(listOverflow).toBeLessThanOrEqual(1);

  await list(page).getByRole('button', { name: /^检查待审 PR/ }).click();
  await expect(detail(page)).toBeVisible();
  await expect(list(page)).toBeHidden();
  const detailOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(detailOverflow).toBeLessThanOrEqual(1);
});

test('phone switches between list and detail and handles the enable confirmation dialog @phone-390-only', async ({ page }) => {
  await openMobileAutomations(page);
  await list(page).getByRole('button', { name: /^每日问题归类/ }).click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '每日问题归类' })).toBeVisible();

  await detail(page).getByRole('switch', { name: '启用 每日问题归类' }).click();
  const dialog = page.getByRole('dialog', { name: '启用「每日问题归类」' });
  await expect(dialog).toContainText('现在就有 2 条未送出的事件，要处理吗？');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await detail(page).getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(list(page)).toBeVisible();
  await expect(detail(page)).toBeHidden();
});
