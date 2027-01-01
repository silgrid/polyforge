// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/harness-quota.css, packages/ui/src/kit/RailMenu.tsx, packages/ui/src/settings/settings/ConnectionForm.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { expectApart, expectInUse, main, openAccounts, serveAccounts, used, work } from './claude-accounts-fixture.ts';
import { button, expectFinger, iconButton, missed } from './finger-target.ts';
import { expectFits } from './harness-quota-fixture.ts';

const long = '一个名字特别特别长长长长长长长长长长长长长长长的公司订阅账号';
const sideways = (page: Page) => page.evaluate(() => {
  const content = document.querySelector('.pf-settings-content')!;
  return Math.max(document.documentElement.scrollWidth - innerWidth, content.scrollWidth - content.clientWidth);
});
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
  await row('工作账号').getByRole('menuitem', { name: '移除', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: '移除「工作账号」？' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '取消', exact: true }).tap();
  await menu(long, '改名');
  await expect(row(long).getByRole('textbox', { name: '名称', exact: true })).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await row(long).getByRole('button', { name: '取消', exact: true }).tap();
  await row(long).getByRole('button', { name: '开始登录', exact: true }).tap();
  await expect(row(long).getByLabel('一次性授权输入', { exact: true })).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await missed(auth)).toEqual([]);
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

test('a long name has its line to itself; its tag and buttons sit below, apart @phone-390-only', async ({ page }) => {
  await serveAccounts(page, { rows: [main, { id: 'long', name: long, state: 'signed-in' }], quotas: { default: used(100, 63), long: used(12, 29) } });
  const { row } = await openAccounts(page, true);
  await expect(row(long).getByRole('button', { name: `启用 ${long}`, exact: true })).toBeVisible();
  const box = async (target: Locator) => (await target.boundingBox())!;
  const name = await box(row(long).locator('.pf-account-name'));
  const line = await box(row(long).locator('.pf-settings-harness-line'));
  expect(name.width).toBeGreaterThan(line.width - 40);
  const rest = await Promise.all((await row(long).locator('.pf-settings-harness-line :is(.pf-settings-tag, button, summary):visible').all()).map(box));
  expect(rest.length).toBeGreaterThanOrEqual(2);
  for (const part of rest) expect(part.y).toBeGreaterThanOrEqual(name.y + name.height);
  rest.sort((one, next) => one.x - next.x);
  for (const [at, part] of rest.entries()) if (at) expect(part.x).toBeGreaterThanOrEqual(rest[at - 1]!.x + rest[at - 1]!.width);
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
