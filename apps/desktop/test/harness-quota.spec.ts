// carries: packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/harness-quota.css, packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/account-client.ts, packages/contract/src/harness-quota.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { HarnessQuota } from '@polyforge/contract';
import { at, expectFits, label, long, meter, now, ok, serveQuota } from './harness-quota-fixture.ts';
import { signIn } from './page-fixture.ts';
import { goToSettings, settingsDialog, settingsPage } from './settings-nav.ts';

// 设置 › Harness › 安装与登录: what a signed-in account has used, under its line, and how often the host asks.

async function open(page: Page, harness: 'claude' | 'antigravity', quota: HarnessQuota) {
  const host = await serveQuota(page, harness, quota);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Harness');
  const harnesses = settingsDialog(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true });
  await harnesses.getByRole('button', { name: label[harness], exact: true }).click();
  const account = settingsPage(page).getByRole('region', { name: `${label[harness]} 登录`, exact: true });
  await expect(account.getByRole('status').first()).toHaveText('已登录');
  return { host, account, harnesses, refresh: account.getByRole('button', { name: `刷新 ${label[harness]} 额度`, exact: true }),
    every: account.getByRole('group', { name: '自动刷新额度', exact: true }) };
}
const week = (usedPercent?: number, resetsAt?: string) =>
  ({ type: 'limit' as const, id: 'week', label: '每周', ...(usedPercent !== undefined && { usedPercent }), ...(resetsAt && { resetsAt }) });

test('each window says what is used and when it resets, 80% and more in the warning colour; what is not said is unknown, not 0', async ({ page }) => {
  const { account, every } = await open(page, 'claude', { supported: true, interval: 60, nextAt: at(25, 10, 57), accounts: { default: ok([
    { type: 'limit', id: 'session', label: '5 小时', usedPercent: 79.4, resetsAt: at(25, 12, 45) }, week(79.6, at(28, 8)),
    { type: 'limit', id: 'opus', label: '每周 Opus', usedPercent: 0, resetsAt: at(25, 9, 30) },
    { type: 'limit', id: 'new', label: 'monthly_new' }]) } });
  await expect(account.getByText('09:57 更新', { exact: true })).toBeVisible();
  await expect(meter(account, '5 小时')).toHaveText('5 小时已用 79%12:45 重置');
  await expect(meter(account, '每周')).toHaveText('每周已用 80%12-28 08:00 重置');
  await expect(meter(account, '每周 Opus')).toHaveText('每周 Opus已用 0%已过重置时间');
  await expect(meter(account, 'monthly_new')).toHaveText('monthly_new未知重置时间未知');
  await expect(account.getByRole('meter', { name: '每周', exact: true })).toHaveAttribute('aria-valuenow', '80');
  await expect(account.getByRole('meter', { name: '每周', exact: true })).toHaveAttribute('aria-valuetext', '已用 80%');
  /** What a bar's filled part measures against the whole, and its colour. */
  const filled = (name: string) => account.getByRole('meter', { name, exact: true }).evaluate(node => {
    const { width, backgroundColor } = getComputedStyle(node, '::after');
    return { percent: Math.round(100 * parseFloat(width) / node.getBoundingClientRect().width), colour: backgroundColor };
  });
  await expect.poll(async () => (await filled('每周')).percent).toBe(80);
  await expect.poll(async () => (await filled('5 小时')).percent).toBe(79);
  await expect.poll(async () => (await filled('每周 Opus')).percent).toBe(0);
  expect((await filled('每周')).colour).not.toBe((await filled('5 小时')).colour);
  await expect(meter(account, 'monthly_new').getByRole('meter')).toHaveCount(0);
  const colour = (name: string) => meter(account, name).getByText(/%$/).evaluate(node => getComputedStyle(node).color);
  expect(await colour('每周')).not.toBe(await colour('5 小时'));
  await expect(every.getByRole('radio', { name: '1 小时', exact: true })).toBeChecked();
  await expect(account.getByText('下次 10:57', { exact: true })).toBeVisible();
  await expectFits(account);
});

test('a balance is an amount with its parts, without a bar', async ({ page }) => {
  const { account } = await open(page, 'claude', { supported: true, interval: 0, accounts: { default: ok([
    { type: 'balance', label: '余额', total: '110.00', unit: 'CNY', parts: [{ label: '充值', total: '100.00' }, { label: '赠送', total: '10.00' }] },
    { type: 'balance', label: '点数', total: '0E-16' }]) } });
  await expect(meter(account, '余额')).toHaveText('余额110.00 CNY充值 100.00 · 赠送 10.00');
  await expect(meter(account, '点数')).toHaveText('点数0E-16');
  await expect(account.getByRole('meter')).toHaveCount(0);
  await expectFits(account);
});

test('an account never queried, one that failed, one without figures and a harness that cannot be asked each say so', async ({ page }) => {
  const { host, account, every, refresh } = await open(page, 'claude', { supported: true, interval: 0, accounts: {} });
  await expect(account.getByText('额度未知', { exact: true })).toBeVisible();
  await expect(account.getByText('仅手动刷新', { exact: true })).toBeVisible();
  const reread = async (quota: HarnessQuota) => {
    host.quota = quota;
    await settingsPage(page).locator('.pf-settings-page-head').getByRole('button', { name: '刷新', exact: true }).click();
  };
  const stale = { status: 'failed' as const, checkedAt: at(25, 9, 57), dataAt: at(24, 21, 5), meters: [week(63, at(28, 8))] };
  await reread({ supported: true, interval: 0, accounts: { default: stale } });
  const old = account.getByText('查询失败 · 12-24 21:05 更新', { exact: true });
  await expect(old).toBeVisible();
  await expect(meter(account, '每周')).toHaveText('每周已用 63%12-28 08:00 重置');
  const colour = await old.evaluate(node => getComputedStyle(node).color);
  await reread({ supported: true, interval: 0, accounts: { default: { status: 'failed', checkedAt: at(25, 9, 57), meters: [] } } });
  await expect(account.getByText('查询失败 · 额度未知', { exact: true })).toBeVisible();
  // How it is signed in stands in the name's tooltip, and in sight where that may be why there are no figures.
  const login = account.getByText('官方 Claude Code CLI · claude.ai', { exact: true });
  await expect(login).toHaveCount(0);
  await expect(account.getByTitle('官方 Claude Code CLI · claude.ai', { exact: true })).toHaveText('Claude Code 登录');
  await reread({ supported: true, interval: 0, accounts: { default: { status: 'unavailable', checkedAt: at(25, 9, 57), meters: [] } } });
  await expect(account.getByText('查不到额度 · 09:57 查询', { exact: true })).toBeVisible();
  await expect(login).toBeVisible();
  await expect(account.getByRole('meter')).toHaveCount(0);
  await reread({ supported: true, interval: 0, accounts: { default: ok([]) } });
  await expect(login).toHaveCount(0);
  await expect(account.getByText('09:57 更新', { exact: true })).toBeVisible();
  await expect(account.getByText('没有额度限制的窗口', { exact: true })).toBeVisible();
  expect(await account.getByText('09:57 更新', { exact: true }).evaluate(node => getComputedStyle(node).color), 'out of date stands out').not.toBe(colour);
  await reread({ supported: false, interval: 0, accounts: {} });
  await expect(account.getByText('不支持查询额度', { exact: true })).toBeVisible();
  await expect(login).toBeVisible();
  await expect(refresh).toHaveCount(0);
  await expect(every).toHaveCount(0);
  expect(host.posts, 'the page\'s own 刷新 asks the harness nothing').toEqual([]);
});

test('刷新 asks the harness once and shows its answer; a refusal says why, until the next one, and leaves the figures', async ({ page }) => {
  await page.clock.install({ time: now });
  const { host, account, refresh } = await open(page, 'claude', { supported: true, interval: 0, accounts: { default: ok([week(10)]) } });
  await expect(meter(account, '每周')).toContainText('已用 10%');
  const answer = Promise.withResolvers<void>();
  host.post = async () => { await answer.promise; return { supported: true, interval: 0, accounts: { default: ok([week(11)], at(25, 10)) } }; };
  await refresh.click();
  await expect(refresh).toHaveAttribute('aria-busy', 'true');
  await expect(meter(account, '每周')).toContainText('已用 10%');
  answer.resolve();
  await expect(meter(account, '每周')).toContainText('已用 11%');
  await expect(account.getByText('10:00 更新', { exact: true })).toBeVisible();
  expect(host.posts).toEqual([{ action: 'refresh' }]);
  host.post = async () => { throw new Error('主机正在关闭。'); };
  await refresh.click();
  await expect(account.getByRole('alert')).toHaveText('主机正在关闭。');
  await expect(meter(account, '每周')).toContainText('已用 11%');
  await expect(refresh).toBeEnabled();
  // Reading what the host keeps goes on, and does not take the refusal away.
  const { reads } = host;
  host.quota = { supported: true, interval: 0, accounts: { default: ok([week(12)], at(25, 10)) } };
  await page.clock.runFor(16_000);
  await expect(meter(account, '每周')).toContainText('已用 12%');
  expect(host.reads).toBeGreaterThan(reads);
  await expect(account.getByRole('alert')).toHaveText('主机正在关闭。');
  host.post = undefined;
  await refresh.click();
  await expect(account.getByRole('alert')).toHaveCount(0);
});

test('the quota is read while its harness is the one shown, and not behind another', async ({ page }) => {
  await page.clock.install({ time: now });
  const { host, account, harnesses } = await open(page, 'claude', { supported: true, interval: 0, accounts: { default: ok([week(10)]) } });
  await expect(meter(account, '每周')).toBeVisible();
  let { reads } = host;
  await page.clock.runFor(16_000);
  await expect.poll(() => host.reads).toBeGreaterThan(reads);
  await harnesses.getByRole('button', { name: 'Pi', exact: true }).click();
  await expect(account).toHaveCount(0);
  ({ reads } = host);
  await page.clock.runFor(46_000);
  // A read asked for by now has reached the host before the page's next one.
  await page.evaluate(() => fetch('/api/settings/accounts/claude/quota'));
  expect(host.reads).toBe(reads + 1);
  await harnesses.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await expect.poll(() => host.reads).toBeGreaterThan(reads + 1);
});

test('the interval is the host\'s to keep, beside what the harness says to know first; a refused one goes back', async ({ page }) => {
  const note = '官方没有说明能不能定时查，默认关闭';
  const { host, account, every } = await open(page, 'claude', { supported: true, interval: 0, note, accounts: {} });
  await expect(every.getByRole('radio')).toHaveCount(3);
  await expect(every.getByRole('radio', { name: '关闭', exact: true })).toBeChecked();
  await expect(account.getByText(note, { exact: true })).toBeVisible();
  host.post = async ({ interval }) => ({ ...host.quota, interval: interval as 30, nextAt: at(25, 10, 30) });
  await every.getByRole('radio', { name: '30 分钟', exact: true }).click();
  await expect(account.getByText('下次 10:30', { exact: true })).toBeVisible();
  await expect(every.getByRole('radio', { name: '30 分钟', exact: true })).toBeChecked();
  expect(host.posts).toEqual([{ interval: 30 }]);
  host.post = async () => { throw new Error('主机正在维护，请稍后再试。'); };
  await every.getByRole('radio', { name: '1 小时', exact: true }).click();
  await expect(every.getByRole('alert')).toHaveText('主机正在维护，请稍后再试。');
  await expect(every.getByRole('radio', { name: '30 分钟', exact: true })).toBeChecked();
  await expectFits(account);
});

test('the page shows what the host found by itself, without asking the harness', async ({ page }) => {
  const { host, account } = await open(page, 'antigravity', { supported: true, interval: 60, nextAt: at(25, 9, 59), accounts: {} });
  await expect(account.getByText('正在更新', { exact: true })).toBeVisible();
  host.quota = { supported: true, interval: 60, nextAt: at(25, 11), accounts: { default: ok([week(12)], at(25, 10)) } };
  await expect(meter(account, '每周')).toContainText('已用 12%', { timeout: 30_000 });
  await expect(account.getByText('下次 11:00', { exact: true })).toBeVisible();
  expect(host.posts).toEqual([]);
});

test('signed out there is no quota to see, and a new login shows none of the old one\'s', async ({ page }) => {
  const { host, account } = await open(page, 'claude', { supported: true, interval: 0, accounts: { default: ok([week(90)]) } });
  await expect(meter(account, '每周')).toBeVisible();
  await page.route('**/api/settings/accounts/claude/sign-in?*', route => route.fulfill({ json: { id: 'login-1', state: 'done', message: '登录完成。' } }));
  await page.route('**/api/settings/accounts/claude/sign-in', route =>
    route.fulfill({ json: { id: 'login-1', state: 'running', message: '正在启动…' } }));
  // The next read of the quota is late: until then nothing of the old login shows.
  const late = Promise.withResolvers<void>();
  await page.route('**/api/settings/accounts/claude/quota', async route => {
    await late.promise;
    await route.fulfill({ json: { supported: true, interval: 0, accounts: {} } });
  });
  await account.getByRole('button', { name: '重新登录', exact: true }).click();
  await expect(account.getByText('登录流程已结束', { exact: true })).toBeVisible();
  await expect(account.getByRole('meter')).toHaveCount(0);
  late.resolve();
  await expect(account.getByText('额度未知', { exact: true })).toBeVisible();
  host.signedIn = false;
  await settingsPage(page).locator('.pf-settings-page-head').getByRole('button', { name: '刷新', exact: true }).click();
  await expect(account.getByRole('status').first()).toHaveText('未登录');
  await expect(account.getByText('额度未知', { exact: true })).toHaveCount(0);
  await expect(account.getByRole('group', { name: '自动刷新额度', exact: true })).toHaveCount(0);
});

test('the longest labels wrap and cut no figure off, at every width of a computer\'s window', async ({ page }) => {
  const { account } = await open(page, 'antigravity', { supported: true, interval: 60, nextAt: at(25, 10, 57), accounts: { default: {
    status: 'failed', checkedAt: at(25, 9, 57), dataAt: at(24, 21, 5), meters: long } } });
  for (const width of [1280, 1100, 900, 720]) {
    await page.setViewportSize({ width, height: 740 });
    await expect(meter(account, 'Claude and GPT models 每周')).toHaveText('Claude and GPT models 每周已用 100%12-28 23:59 重置');
    await expect(account.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
    await expectFits(account);
  }
});

test('an account that uses a key is not called signed in and has no subscription quota; a balance it has shows', async ({ page }) => {
  const { host, account, harnesses, refresh, every } = await open(page, 'claude',
    { supported: true, interval: 0, accounts: { default: { status: 'unavailable', checkedAt: at(25, 9, 57), meters: [] } } });
  const show = async () => {
    await harnesses.getByRole('button', { name: 'Pi', exact: true }).click();
    await harnesses.getByRole('button', { name: 'Claude Code', exact: true }).click();
  };
  host.account = { credential: 'api-key', detail: 'oauth_token' };
  await show();
  await expect(account.getByRole('status').first()).toHaveText('使用密钥');
  await expect(account.getByRole('status').first().locator('.pf-settings-badge')).not.toHaveAttribute('data-tone', /./);
  await expect(account.getByText('没有订阅额度', { exact: true })).toBeVisible();
  await expect(account.getByText('官方 Claude Code CLI · oauth_token', { exact: true })).toBeVisible();
  await expect(account.getByText(/已登录|查不到额度/)).toHaveCount(0);
  await expect(refresh).toHaveCount(0);
  await expect(every).toHaveCount(0);
  await expect(account.getByRole('button', { name: '开始登录', exact: true })).toBeEnabled();
  // The windows of a subscription used before the key are not the key's.
  host.quota = { supported: true, interval: 0, accounts: { default: ok([{ type: 'limit', id: 'five_hour', label: '5 小时', usedPercent: 35 }]) } };
  const { reads } = host;
  await show();
  await expect.poll(() => host.reads).toBeGreaterThan(reads);
  await expect(account.getByText('没有订阅额度', { exact: true })).toBeVisible();
  await expect(meter(account, '5 小时')).toHaveCount(0);
  await expect(refresh).toHaveCount(0);
  host.quota = { supported: true, interval: 0, accounts: { default: ok([{ type: 'balance', label: '余额', total: '110.00', unit: 'CNY' }]) } };
  await show();
  await expect(meter(account, '余额')).toBeVisible();
  await expect(refresh).toBeVisible();
  await expect(every).toBeVisible();
});
