// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/harness-quota.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agyUsed, expectApart, expectInUse, main, openAccounts, serveAccounts, work } from './claude-accounts-fixture.ts';
import { missed } from './finger-target.ts';
import { expectFits, meter } from './harness-quota-fixture.ts';

// Several Antigravity accounts on a phone, whose width the project sets.

const sideways = (page: Page) => page.evaluate(() => {
  const content = document.querySelector('.pf-settings-content')!;
  return Math.max(document.documentElement.scrollWidth - innerWidth, content.scrollWidth - content.clientWidth);
});

test('Antigravity accounts, the first switch, its note and a new account fit the width, each control under a finger\'s reach', async ({ page }) => {
  const host = await serveAccounts(page, { harness: 'antigravity', rows: [main, work], quotas: { default: agyUsed(100, 63), work: agyUsed(12, 0) } });
  const { auth, row } = await openAccounts(page, true, 'antigravity');
  await expect(meter(row('工作账号'), 'Claude and GPT models 每周')).toHaveText('Claude and GPT models 每周已用 0%12:45 重置');
  for (const name of ['默认账号', '工作账号']) await expectFits(row(name));
  await expectApart(auth, ['默认账号', '工作账号']);
  await expectInUse(auth, '默认账号');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await missed(auth)).toEqual([]);
  await row('工作账号').getByRole('button', { name: '启用 工作账号', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: '改用「工作账号」？' });
  await expect(dialog).toContainText('已有的对话会发给这个账号。');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await dialog.getByRole('button', { name: '启用', exact: true }).tap();
  await expect(row('工作账号').getByText(/会话开着的开发服务器会停掉/)).toBeVisible();
  await expectFits(row('工作账号'));
  await expectInUse(auth, '工作账号');
  await auth.getByRole('button', { name: '添加账号', exact: true }).tap();
  const name = auth.getByRole('textbox', { name: '名字', exact: true });
  await expect(name).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await missed(auth)).toEqual([]);
  await name.fill('个人账号');
  await name.press('Enter');
  await expect(row('个人账号').getByLabel('一次性授权输入', { exact: true })).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(host.posts.map(({ action }) => action)).toEqual(['enable', 'add', 'start']);
});
