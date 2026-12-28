// carries: packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/harness-quota.css, packages/ui/src/session/HarnessAccount.tsx
import { expect, test } from '@playwright/test';
import { button, expectFinger, iconButton } from './finger-target.ts';
import type { HarnessQuota, QuotaMeter } from '@polyforge/contract';
import { at, expectFits, long, meter, ok, serveQuota } from './harness-quota-fixture.ts';
import { signIn } from './page-fixture.ts';
import { settingsDialog, settingsNav } from './settings-nav.ts';

// The account and its quota on a phone, whose width the project sets.

const balance: QuotaMeter = { type: 'balance', label: '余额', total: '123456789.00', unit: 'CNY',
  parts: [{ label: '充值', total: '123456000.00' }, { label: '赠送', total: '789.00' }] };
const quota: HarnessQuota = { supported: true, interval: 30, nextAt: at(26, 10, 27), note: '官方没有说明能不能定时查，默认关闭',
  accounts: { default: ok([...long, balance]) } };

test('the longest labels, a balance and the interval fit a phone\'s width, each control under a finger\'s reach', async ({ page }) => {
  const host = await serveQuota(page, 'claude', quota);
  await signIn(page);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '设置', exact: true }).click();
  await settingsNav(page).getByRole('button', { name: 'Harness', exact: true }).click();
  await settingsDialog(page).getByRole('navigation', { name: 'Harness 列表', exact: true }).getByRole('button', { name: 'Claude Code', exact: true }).click();
  const account = settingsDialog(page).getByRole('region', { name: 'Claude Code 登录', exact: true });
  await expect(meter(account, 'Claude and GPT models 每周')).toHaveText('Claude and GPT models 每周已用 100%12-28 23:59 重置');
  await expect(meter(account, '余额')).toContainText('123456789.00 CNY');
  await expectFits(account);
  host.quota = { ...quota, accounts: { default: { ...ok(long), status: 'failed', dataAt: at(24, 21, 5) } } };
  const refresh = account.getByRole('button', { name: '刷新 Claude Code 额度', exact: true });
  await refresh.click();
  await expect(account.getByText('查询失败 · 12-24 21:05 更新', { exact: true })).toBeVisible();
  await expectFits(account);
  await expectFinger(refresh, iconButton);
  for (const control of [account.getByRole('button', { name: '重新登录', exact: true }), account.locator('.pf-inline-segments label').first()]) {
    await expectFinger(control, { ...button, wide: 44 });
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});
