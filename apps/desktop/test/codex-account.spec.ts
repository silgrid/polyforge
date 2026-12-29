// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/account-client.ts, apps/desktop/test/codex-fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { missed } from './finger-target.ts';
import { expectFits, meter } from './harness-quota-fixture.ts';
import { signIn } from './page-fixture.ts';
import { shot } from './run-world.ts';
import { pickSettings, settingsDialog, settingsNav, settingsPage } from './settings-nav.ts';

const key = 'sk-fixture-not-a-key';
const link = 'https://auth.openai.com/codex/device';
const card = (page: Page) => settingsPage(page).getByRole('region', { name: 'Codex 登录', exact: true });
const state = (page: Page) => card(page).getByRole('status').first();
const steps = (page: Page) => card(page).getByLabel('Codex 登录步骤', { exact: true });
const field = (page: Page) => card(page).getByLabel('API key', { exact: true });
const press = (page: Page, name: string) => card(page).getByRole('button', { name, exact: true }).click();
const outside = async (page: Page, event: 'approve' | 'refuse') =>
  expect((await page.request.post('/__fixture/codex-sign-in', { data: { event } })).ok()).toBe(true);

async function open(page: Page, codex = {}, phone = false) {
  expect((await page.request.post('/__fixture/reset', { data: { codex, harnesses: { pi: { state: 'ready', version: '1.0.0' },
    claude: { state: 'ready', version: '2.0.0' }, codex: { state: 'ready', version: '0.180.0' } } } })).ok()).toBe(true);
  await page.route('**/api/settings/connections', route => route.fulfill({ json: { connections: [] } }));
  const posts: unknown[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/settings/accounts/codex/sign-in')) posts.push(request.postDataJSON());
  });
  await signIn(page);
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  if (phone) {
    await settingsNav(page).getByRole('button', { name: 'Harness', exact: true }).click();
    await settingsDialog(page).getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Codex', exact: true }).click();
  } else await pickSettings(page, 'Harness', 'Codex');
  await card(page).scrollIntoViewIfNeeded();
  return posts;
}

for (const [width, phone] of [['电脑', false], ['手机', true]] as const) test.describe(width, () => {
  if (phone) test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const fits = async (page: Page) => {
    await expectFits(card(page));
    if (phone) expect(await missed(card(page))).toEqual([]);
  };

  test('one card offers the key field at once and the device code beside it; the web page finishes it, with the plan and its limits', async ({ page }) => {
    const posts = await open(page, {}, phone);
    await expect(state(page)).toHaveText('未登录');
    await fits(page);
    await shot(page, `${width}-没登录`);
    await press(page, '开始登录');
    await expect(field(page)).toBeVisible();
    await expect(card(page).getByText('在 platform.openai.com 建的 key，按用量计费', { exact: true })).toBeVisible();
    await expect(steps(page).getByRole('link', { name: link, exact: true })).toHaveAttribute('href', link);
    await expect(card(page).getByLabel('设备码', { exact: true })).toHaveText('ABCD-12345');
    await fits(page);
    await shot(page, `${width}-设备码和key`);
    await outside(page, 'approve');
    await expect(state(page)).toHaveText('已登录');
    await expect(card(page).getByText('me@example.com · Plus', { exact: true })).toBeVisible();
    await expect(meter(card(page), '5 小时')).toContainText('已用 12%');
    await expect(meter(card(page), '每周')).toContainText('已用 34%');
    await expect(field(page)).toHaveCount(0);
    await fits(page);
    await shot(page, `${width}-ChatGPT已登录`);
    await press(page, '退出登录');
    await expect(state(page)).toHaveText('未登录');
    expect(posts).toEqual([{ action: 'start' }, { action: 'sign-out' }]);
  });

  test('without a device code the card says why and what to do; a key signs in, stays unsaid, and has no plan\'s limits', async ({ page }) => {
    const posts = await open(page, { noCode: 'device code login is not enabled' }, phone);
    await press(page, '开始登录');
    await expect(steps(page)).toHaveText('拿不到设备码：device code login is not enabled。可以先在 ChatGPT 的安全设置里打开设备码登录，或在下面填 API key。');
    await expect(card(page).getByText('正在等待官方授权链接…', { exact: true })).toHaveCount(0);
    await fits(page);
    await shot(page, `${width}-拿不到设备码`);
    await expect(field(page)).toHaveAttribute('type', 'password');
    await field(page).fill(key);
    await press(page, '提交');
    await expect(state(page)).toHaveText('使用密钥');
    await expect(card(page).getByText('没有订阅额度', { exact: true })).toBeVisible();
    await expect(card(page).getByRole('meter')).toHaveCount(0);
    expect(await page.content()).not.toContain(key);
    await fits(page);
    await shot(page, `${width}-用key登录`);
    expect(posts).toEqual([{ action: 'start' }, { action: 'input', id: expect.any(String), input: key }]);
  });
});

test('a key Codex refuses is told with its reason, and the card can start again', async ({ page }) => {
  await open(page);
  await page.route('**/api/settings/accounts/codex/sign-in?*', async route => {
    const answer = await (await route.fetch()).json();
    return route.fulfill({ json: answer.state === 'done' ? { ...answer, state: 'failed', message: 'Codex 登录失败：API key login is disabled。' } : answer });
  });
  await press(page, '开始登录');
  await field(page).fill(key);
  await press(page, '提交');
  await expect(steps(page)).toHaveText('Codex 登录失败：API key login is disabled。');
  await expect(field(page)).toHaveCount(0);
});

test('a refusal on the web page and a cancel leave the card as it was, ready to start', async ({ page }) => {
  const posts = await open(page);
  await press(page, '开始登录');
  await expect(card(page).getByLabel('设备码', { exact: true })).toBeVisible();
  await outside(page, 'refuse');
  await expect(steps(page)).toHaveText('Codex 登录失败。');
  await press(page, '开始登录');
  await press(page, '取消登录');
  await expect(steps(page)).toHaveText('已取消 Codex 登录。');
  await expect(state(page)).toHaveText('未登录');
  await expect(card(page).getByRole('button', { name: '开始登录', exact: true })).toBeEnabled();
  expect(posts).toEqual([{ action: 'start' }, { action: 'start' }, { action: 'cancel', id: expect.any(String) }]);
});
