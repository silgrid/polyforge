// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/harness-quota.css, packages/ui/src/kit/RailMenu.tsx, packages/ui/src/settings/settings/ConnectionForm.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { expectApart, expectInUse, expectOneGateway, main, openAccounts, serveAccounts, used, work } from './claude-accounts-fixture.ts';
import { button, expectFinger, iconButton, missed } from './finger-target.ts';
import { expectFits } from './harness-quota-fixture.ts';
import { settingsDialog } from './settings-nav.ts';

// Several Claude Code accounts and a gateway on a phone, whose width the project sets.

const long = '一个名字特别特别长长长长长长长长长长长长长长长的公司订阅账号';
const sideways = (page: Page) => page.evaluate(() => {
  const content = document.querySelector('.pf-settings-content')!;
  return Math.max(document.documentElement.scrollWidth - innerWidth, content.scrollWidth - content.clientWidth);
});
/** The gateway's 「API 网关」: not cut short, and under none of its buttons. */
const expectWhole = async (gateway: Locator) => {
  const kind = gateway.getByText('· API 网关', { exact: true });
  await expect(kind).toBeVisible();
  expect(await kind.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  const { x, width } = (await kind.boundingBox())!;
  for (const name of [/^启用/, '测试连接']) for (const button of await gateway.getByRole('button', { name }).all()) {
    expect((await button.boundingBox())!.x, String(name)).toBeGreaterThanOrEqual(x + width);
  }
};

test('the rows, an open ⋯, a name being changed and a sign-in fit the width, each control under a finger\'s reach', async ({ page }) => {
  await serveAccounts(page, { rows: [main, work, { id: 'long', name: long, state: 'signed-out' }], gateway: { name: long },
    quotas: { default: used(100, 63), work: used(12, 29) } });
  const { auth, row, menu } = await openAccounts(page, true);
  await expect(row('工作账号').getByText('12-28 08:00 重置')).toBeVisible();
  await expect(row(`连接 ${long}`)).toBeVisible();
  for (const name of ['默认账号', '工作账号', long]) await expectFits(row(name));
  await expectApart(auth, ['默认账号', '工作账号', long, `连接 ${long}`]);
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
  // In use, the gateway's whole block is painted; its name wraps, API 网关 beside it is read whole.
  await expectInUse(auth, '默认账号');
  await expectWhole(row(`连接 ${long}`));
  await row(`连接 ${long}`).getByRole('button', { name: `启用 ${long}`, exact: true }).tap();
  await page.getByRole('dialog', { name: `改用「${long}」？` }).getByRole('button', { name: '启用', exact: true }).tap();
  await expectInUse(auth, `连接 ${long}`);
  await expectWhole(row(`连接 ${long}`));
  await expectFits(row(`连接 ${long}`));
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await missed(auth)).toEqual([]);
});

test('beside a name an organization too long for the row is cut short, the name is read whole', async ({ page }) => {
  await serveAccounts(page, { rows: [{ ...main, organization: '示例团队（研发）' }, { ...work, organization: `${long}，它的组织名也很长` },
    { id: 'long', name: long, state: 'signed-in', organization: '研发组' }], quotas: { default: used(42, 63) } });
  const { row } = await openAccounts(page, true);
  await expect(row('工作账号')).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await expectFits(row('默认账号'));
  const cut = (name: string, part: string) => row(name).locator(`.pf-account-name > ${part}`).evaluate(node => node.scrollWidth > node.clientWidth);
  expect([await cut('工作账号', 'strong'), await cut('工作账号', 'small'), await cut(long, 'strong')]).toEqual([false, true, false]);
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

test('with a gateway the page says there is only one', async ({ page }) => {
  await serveAccounts(page, { gateway: { name: '团队网关' } });
  await expectOneGateway((await openAccounts(page, true)).auth);
});
