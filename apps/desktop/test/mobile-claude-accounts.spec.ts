// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/harness-quota.css, packages/ui/src/kit/RailMenu.tsx, packages/ui/src/settings/settings/ConnectionForm.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { main, openAccounts, serveAccounts, used, work } from './claude-accounts-fixture.ts';
import { button, expectFinger, iconButton, missed } from './finger-target.ts';
import { expectFits } from './harness-quota-fixture.ts';
import { settingsDialog } from './settings-nav.ts';

// Several Claude Code accounts and a gateway on a phone, whose width the project sets.

const long = '一个名字特别特别长长长长长长长长长长长长长长长的公司订阅账号';
const sideways = (page: Page) => page.evaluate(() => {
  const content = document.querySelector('.pf-settings-content')!;
  return Math.max(document.documentElement.scrollWidth - innerWidth, content.scrollWidth - content.clientWidth);
});

test('the rows, an open ⋯, a name being changed and a sign-in fit the width, each control under a finger\'s reach', async ({ page }) => {
  await serveAccounts(page, { rows: [main, work, { id: 'long', name: long, state: 'signed-out' }], gateway: { name: long },
    quotas: { default: used(100, 63), work: used(12, 29) } });
  const { auth, row, menu } = await openAccounts(page, true);
  await expect(row('工作账号').getByText('12-28 08:00 重置')).toBeVisible();
  await expect(row(`连接 ${long}`)).toBeVisible();
  for (const name of ['默认账号', '工作账号', long]) await expectFits(row(name));
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await missed(auth)).toEqual([]);
  await expectFinger(row('工作账号').getByRole('button', { name: '启用 工作账号', exact: true }), { ...button, wide: 44 });
  await expectFinger(row('工作账号').locator('summary'), iconButton);
  await row('工作账号').locator('summary').click();
  for (const item of await row('工作账号').getByRole('menuitem').all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  // The menu lies over the rows after it: its last item takes the tap.
  await row('工作账号').getByRole('menuitem', { name: '移除', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: '移除「工作账号」？' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '取消', exact: true }).tap();
  await menu(long, '改名');
  await expect(row(long).getByRole('textbox', { name: '名字', exact: true })).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await row(long).getByRole('button', { name: '取消', exact: true }).tap();
  await row(long).getByRole('button', { name: '开始登录', exact: true }).tap();
  await expect(row(long).getByLabel('一次性授权输入', { exact: true })).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await missed(auth)).toEqual([]);
});

test('switching to the gateway and adding an account work by touch @phone-390-only', async ({ page }) => {
  const host = await serveAccounts(page, { gateway: { name: '团队网关' } });
  const { auth, row } = await openAccounts(page, true);
  await row('连接 团队网关').getByRole('button', { name: '启用 团队网关', exact: true }).tap();
  await page.getByRole('dialog', { name: '改用「团队网关」？' }).getByRole('button', { name: '启用', exact: true }).tap();
  await expect(row('连接 团队网关').getByText('使用中', { exact: true })).toBeVisible();
  await auth.getByRole('button', { name: '添加账号', exact: true }).tap();
  const name = auth.getByRole('textbox', { name: '名字', exact: true });
  await name.fill('工作账号');
  await name.press('Enter');
  await expect(row('工作账号').getByLabel('一次性授权输入', { exact: true })).toBeVisible();
  expect(host.posts.map(({ action }) => action)).toEqual(['enable', 'add', 'start']);
  await expect(settingsDialog(page)).toBeVisible();
});
