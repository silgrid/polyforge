// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/harness-quota.css, packages/ui/src/session/account-client.ts, packages/contract/src/candidate.ts, packages/contract/src/harness-account.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agyUsed, expectApart, expectInUse, link, main, openAccounts, serveAccounts, work } from './claude-accounts-fixture.ts';
import { expectFits, meter } from './harness-quota-fixture.ts';

// 设置 › Harness › Antigravity › 授权状态 with several accounts: Claude Code's rows (claude-accounts.spec.ts), no gateway.

const switched = '正在跑的这一轮用原来的账号跑完，各会话从下一条消息起用新账号。换的时候，会话开着的开发服务器会停掉。';
const serve = (page: Page, options: Parameters<typeof serveAccounts>[1] = {}) => serveAccounts(page, { harness: 'antigravity', ...options });
const open = (page: Page) => openAccounts(page, false, 'antigravity');

test('one Antigravity account alone can be signed out, with 添加账号 under it and no connection to add', async ({ page }) => {
  const host = await serve(page, { quotas: { default: agyUsed(0, 63) } });
  const { auth, row } = await open(page);
  const account = row('Antigravity 登录');
  await expect(meter(account, 'Gemini Models 每周')).toHaveText('Gemini Models 每周已用 0%12-28 08:00 重置');
  await expect(auth.getByText('使用中', { exact: true })).toHaveCount(0);
  await expectInUse(auth);
  await expect(auth.locator('.pf-add-bar').getByRole('button')).toHaveText(['添加账号']);
  await account.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect(account.getByRole('status').first()).toHaveText('未登录');
  expect(host.posts).toEqual([{ action: 'sign-out' }]);
});

test('an Antigravity account is added, signed in to, renamed, signed out and removed, each with its own quota', async ({ page }) => {
  const host = await serve(page, { quotas: { default: agyUsed(42, 63), 'new-1': agyUsed(12, 0) } });
  const { auth, row, menu } = await open(page);
  await auth.getByRole('button', { name: '添加账号', exact: true }).click();
  const form = auth.getByRole('group', { name: '添加账号', exact: true });
  await form.getByRole('textbox', { name: '名字', exact: true }).fill('工作账号');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  const added = row('工作账号');
  await expect(added.getByRole('link', { name: link, exact: true })).toBeVisible();
  await added.getByLabel('一次性授权输入', { exact: true }).fill('fixture-code');
  await added.getByRole('button', { name: '提交', exact: true }).click();
  await expect(added.getByRole('status').first()).toHaveText('已登录');
  await expect(meter(added, 'Claude and GPT models 每周')).toHaveText('Claude and GPT models 每周已用 0%12:45 重置');
  await expect(meter(row('默认账号'), 'Claude and GPT models 每周')).toHaveText('Claude and GPT models 每周已用 63%12:45 重置');
  for (const name of ['默认账号', '工作账号']) await expectFits(row(name));
  await expectApart(auth, ['默认账号', '工作账号']);
  // The one in use is switched away from first.
  await row('默认账号').locator('summary').click();
  await expect(row('默认账号').getByRole('menuitem')).toHaveText(['改名', '重新登录']);
  await page.keyboard.press('Escape');
  await menu('工作账号', '改名');
  await added.getByRole('textbox', { name: '名字', exact: true }).fill('公司账号');
  await added.getByRole('button', { name: '保存', exact: true }).click();
  const renamed = row('公司账号');
  await expect(renamed.getByRole('button', { name: '启用 公司账号', exact: true })).toBeVisible();
  await menu('公司账号', '退出登录');
  await expect(renamed.getByRole('status').first()).toHaveText('未登录');
  await menu('公司账号', '移除');
  await page.getByRole('dialog', { name: '移除「公司账号」？' }).getByRole('button', { name: '移除', exact: true }).click();
  await expect(row('Antigravity 登录')).toBeVisible();
  expect(host.posts).toEqual([{ action: 'add', name: '工作账号' }, { action: 'start', account: 'new-1' }, { action: 'input', id: 'login-1', input: 'fixture-code' },
    { action: 'rename', account: 'new-1', name: '公司账号' }, { action: 'sign-out', account: 'new-1' }, { action: 'remove', account: 'new-1' }]);
});

test('the first switch between Antigravity accounts says the conversations go along; cancelled it changes nothing, confirmed it is not said again', async ({ page }) => {
  // Said already of a gateway: that is another warning.
  await page.addInitScript(() => localStorage.setItem('polyforge.gateway-warned', '1'));
  const host = await serve(page, { rows: [main, work], quotas: { default: agyUsed(100, 63), work: agyUsed(12, 0) } });
  const { auth, row } = await open(page);
  const enable = (name: string) => row(name).getByRole('button', { name: `启用 ${name}`, exact: true });
  const dialog = page.getByRole('dialog', { name: '改用「工作账号」？' });
  await enable('工作账号').click();
  await expect(dialog).toContainText('已有的对话会发给这个账号。');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row('默认账号').getByText('使用中', { exact: true })).toBeVisible();
  await expectInUse(auth, '默认账号');
  expect(host.posts).toEqual([]);
  await enable('工作账号').click();
  await dialog.getByRole('button', { name: '启用', exact: true }).click();
  await expect(row('工作账号').getByText('使用中', { exact: true })).toBeVisible();
  await expect(row('工作账号').getByText(switched, { exact: true })).toBeVisible();
  await expect(auth.getByText('使用中', { exact: true })).toHaveCount(1);
  await expectInUse(auth, '工作账号');
  await enable('默认账号').click();
  await expect(row('默认账号').getByText(switched, { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: /^改用/ })).toHaveCount(0);
  // Nor after the page is loaded again, on this device.
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: 'Antigravity', exact: true }).click();
  await enable('工作账号').click();
  await expect(row('工作账号').getByText('使用中', { exact: true })).toBeVisible();
  expect(host.posts).toEqual(['work', 'default', 'work'].map(account => ({ action: 'enable', account })));
});
