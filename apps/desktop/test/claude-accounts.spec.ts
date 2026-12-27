// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/harness-quota.css, packages/ui/src/session/account-client.ts, packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/settings/settings/ConnectionForm.tsx, packages/ui/src/kit/RailMenu.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-turns.ts, packages/contract/src/harness-account.ts
import { expect, test } from '@playwright/test';
import { contrasts } from './contrast.ts';
import { expectApart, expectInUse, expectOneGateway, link, main, openAccounts, serveAccounts, used, work } from './claude-accounts-fixture.ts';
import { expectFits, meter } from './harness-quota-fixture.ts';
import { fold, open, routeHistory, thread } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';
import { settingsDialog } from './settings-nav.ts';
import { chooseTheme } from './theme-mist-fixture.ts';

// 设置 › Harness › Claude Code › 授权状态 with several accounts and a gateway, one of them in use.

const switched = '正在跑的这一轮用原来的账号跑完，各会话从下一条消息起用新账号。';
const gateway = { name: '团队网关' };

test('one account alone reads as before, with 添加账号 beside 添加连接', async ({ page }) => {
  await serveAccounts(page, { rows: [{ ...main, organization: '示例团队（研发）' }], quotas: { default: used(42, 63) } });
  const { auth, row } = await openAccounts(page);
  const account = row('Claude Code 登录');
  await expect(meter(account, '每周')).toHaveText('每周已用 63%12-28 08:00 重置');
  await expect(account.getByRole('button', { name: '重新登录', exact: true })).toBeVisible();
  await expect(account.getByRole('button', { name: '刷新 Claude Code 额度', exact: true })).toBeVisible();
  await expect(account.getByRole('group', { name: '自动刷新额度', exact: true })).toBeVisible();
  await expect(auth.getByText('使用中', { exact: true })).toHaveCount(0);
  await expectInUse(auth);
  await expect(auth.locator('summary')).toHaveCount(0);
  await expect(auth.getByText('示例团队（研发）')).toHaveCount(0);
  await expect(auth.locator('.pf-add-bar').getByRole('button')).toHaveText(['添加账号', '添加连接']);
  await expect(auth.locator('.pf-set-card')).toHaveCount(1);
});

test('the interval stands apart from the accounts', async ({ page }) => {
  await serveAccounts(page, { rows: [{ ...main, organization: '研发组' }, work], inUse: 'gateway', gateway, quotas: { default: used(42, 63), work: used(12, 29) } });
  const { auth, row } = await openAccounts(page);
  await expect(row('连接 团队网关').getByText('使用中', { exact: true })).toBeVisible();
  await expectApart(auth, ['默认账号', '工作账号', '连接 团队网关']);
  // The gateway's name reads as an account's, API 网关 as its organization, 使用中 right after them.
  await expect(row('连接 团队网关').locator('.pf-account-name')).toHaveText('团队网关· API 网关');
  const name = (region: string, text: string) => row(region).getByText(text, { exact: true });
  const type = (region: string, text: string) => name(region, text).evaluate(node => {
    const { fontWeight, fontSize, color } = getComputedStyle(node);
    return { fontWeight, fontSize, color };
  });
  expect(await type('连接 团队网关', '团队网关')).toEqual(await type('默认账号', '默认账号'));
  expect(await type('连接 团队网关', '· API 网关')).toEqual(await type('默认账号', '· 研发组'));
  const [title, using] = [(await name('连接 团队网关', '· API 网关').boundingBox())!, (await name('连接 团队网关', '使用中').boundingBox())!];
  expect(using.x - title.x - title.width).toBeGreaterThan(0);
  expect(using.x - title.x - title.width).toBeLessThanOrEqual(12);
});

test('with a gateway the page says there is only one', async ({ page }) => {
  await serveAccounts(page, { gateway });
  await expectOneGateway((await openAccounts(page)).auth);
});

test('two accounts and a gateway: each its own quota, one in use, which can be neither signed out nor removed', async ({ page }) => {
  const host = await serveAccounts(page, { rows: [{ ...main, organization: '示例团队（研发）' }, { ...work, organization: '研发组' }], gateway, quotas: { default: used(100, 63), work: used(12, 29) } });
  const { auth, row, menu } = await openAccounts(page);
  await expect(meter(row('默认账号'), '5 小时')).toHaveText('5 小时已用 100%12:45 重置');
  await expect(meter(row('工作账号'), '5 小时')).toHaveText('5 小时已用 12%12:45 重置');
  await expect(row('默认账号').getByText('使用中', { exact: true })).toBeVisible();
  await expect(auth.getByText('使用中', { exact: true })).toHaveCount(1);
  await expectInUse(auth, '默认账号');
  // The card's first row: its colour keeps inside the card's corners.
  await expect(row('默认账号')).toHaveCSS('border-top-left-radius', '12px');
  await expect(row('默认账号').locator('.pf-account-name')).toHaveText('默认账号· 示例团队（研发）');
  await expect(row('工作账号').locator('.pf-account-name')).toHaveText('工作账号· 研发组');
  // The host asks for every account at once: one 刷新 and one interval for them all.
  await expect(auth.getByRole('group', { name: '自动刷新额度', exact: true })).toHaveCount(1);
  await auth.getByRole('button', { name: '刷新 Claude Code 额度', exact: true }).click();
  await expect.poll(() => host.quotaPosts).toEqual([{ action: 'refresh' }]);
  await row('默认账号').locator('summary').click();
  await expect(row('默认账号').getByRole('menuitem')).toHaveText(['改名', '重新登录']);
  await page.keyboard.press('Escape');
  await expect(row('默认账号').getByRole('button', { name: /^启用/ })).toHaveCount(0);
  await expectFits(row('默认账号'));
  await row('工作账号').locator('summary').click();
  await expect(row('工作账号').getByRole('menuitem')).toHaveText(['改名', '重新登录', '退出登录', '移除']);
  await page.keyboard.press('Escape');

  await row('工作账号').getByRole('button', { name: '启用 工作账号', exact: true }).click();
  await expect(row('工作账号').getByText('使用中', { exact: true })).toBeVisible();
  await expect(row('工作账号').getByText(switched, { exact: true })).toBeVisible();
  await expect(auth.getByText('使用中', { exact: true })).toHaveCount(1);
  await expectInUse(auth, '工作账号');
  await menu('默认账号', '退出登录');
  await expect(row('默认账号').getByRole('status').first()).toHaveText('未登录');
  await expect(row('默认账号').getByRole('button', { name: /^启用/ })).toHaveCount(0);
  await expect(row('默认账号').getByRole('button', { name: '开始登录', exact: true })).toBeVisible();
  expect(host.posts).toEqual([{ action: 'enable', account: 'work' }, { action: 'sign-out' }]);
});

test('a refusal reads the accounts again: another page had taken this one into use', async ({ page }) => {
  const host = await serveAccounts(page, { rows: [main, work], quotas: { default: used(42, 63), work: used(12, 29) } });
  const { row, menu } = await openAccounts(page);
  await expect(row('默认账号').getByText('使用中', { exact: true })).toBeVisible();
  host.inUse = 'work';
  host.refuse = '正在使用的账号不能退出登录或移除，请先启用另一个。';
  await menu('工作账号', '退出登录');
  await expect(row('工作账号').getByText('使用中', { exact: true })).toBeVisible();
  await expect(row('默认账号').getByRole('button', { name: '启用 默认账号', exact: true })).toBeVisible();
  await expect(row('工作账号').getByRole('alert')).toHaveText(host.refuse);
});

test('改名 and 移除: the name is changed in place, a removal asks first and says it only leaves the list', async ({ page }) => {
  const host = await serveAccounts(page, { rows: [main, work], quotas: { default: used(42, 63), work: used(12, 29) } });
  const { row, menu } = await openAccounts(page);
  await menu('工作账号', '改名');
  const name = row('工作账号').getByRole('textbox', { name: '名字', exact: true });
  await expect(name).toHaveValue('工作账号');
  await name.fill('公司订阅');
  await row('工作账号').getByRole('button', { name: '保存', exact: true }).click();
  await expect(row('公司订阅')).toBeVisible();
  await expect(name).toHaveCount(0);
  await menu('公司订阅', '移除');
  const dialog = page.getByRole('dialog', { name: '移除「公司订阅」？' });
  await expect(dialog).toContainText('只从列表里摘掉，不退出登录，也不删数据。');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row('公司订阅')).toBeVisible();
  await menu('公司订阅', '移除');
  await dialog.getByRole('button', { name: '移除', exact: true }).click();
  // The one left reads as one account does.
  await expect(row('Claude Code 登录')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(host.posts).toEqual([{ action: 'rename', account: 'work', name: '公司订阅' }, { action: 'remove', account: 'work' }]);
});

test('the first switch to the gateway says what may go there; the next one does not', async ({ page }) => {
  const host = await serveAccounts(page, { gateway });
  const { auth, row } = await openAccounts(page);
  const card = row('连接 团队网关');
  const enable = card.getByRole('button', { name: '启用 团队网关', exact: true });
  const dialog = page.getByRole('dialog', { name: '改用「团队网关」？' });
  await enable.click();
  await expect(dialog).toContainText('以前的对话、代码和项目记忆可能会发给这个网关。');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(host.posts).toEqual([]);
  await enable.click();
  await dialog.getByRole('button', { name: '启用', exact: true }).click();
  await expect(card.getByText('使用中', { exact: true })).toBeVisible();
  await expect(card.getByText(switched, { exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expectInUse(auth, '连接 团队网关');
  await row('默认账号').getByRole('button', { name: '启用 默认账号', exact: true }).click();
  await expect(row('默认账号').getByText('使用中', { exact: true })).toBeVisible();
  await expectInUse(auth, '默认账号');
  await enable.click();
  await expect(card.getByText('使用中', { exact: true })).toBeVisible();
  await expect(auth.getByText('使用中', { exact: true })).toHaveCount(1);
  expect(host.posts.map(post => 'account' in post && post.account)).toEqual(['gateway', 'default', 'gateway']);
});

for (const [theme, label] of [['light', '浅色'], ['dark', '深色'], ['mist', '雾青']] as const) {
  test(`in ${theme} the row in use stays readable, an account's and the gateway's`, async ({ page }) => {
    await serveAccounts(page, { rows: [{ ...main, organization: '研发组' }, work], gateway, quotas: { default: used(100, 63), work: used(12, 29) } });
    const { auth, row } = await openAccounts(page);
    await page.keyboard.press('Escape');
    await chooseTheme(page, label);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await settingsDialog(page).getByRole('button', { name: 'Claude Code', exact: true }).click();
    const readable = async (name: string, least: number) => {
      await expectInUse(auth, name);
      // A switch reads the settings again: a line above the rows comes and goes, and they move.
      await expect(settingsDialog(page).locator('.pf-settings-page-head').getByRole('button', { name: '刷新', exact: true })).toBeEnabled();
      const found = await contrasts(row(name));
      expect(found.length, name).toBeGreaterThanOrEqual(least);
      expect(found.filter(({ ratio }) => ratio < 4.5), name).toEqual([]);
    };
    await expect(meter(row('默认账号'), '每周')).toBeVisible();
    await readable('默认账号', 10);
    await row('连接 团队网关').getByRole('button', { name: '启用 团队网关', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '改用「团队网关」？' });
    await dialog.getByRole('button', { name: '启用', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await readable('连接 团队网关', 7);
  });
}

test('a gateway without its key cannot be taken into use and says why; a sign-in written by hand is a row of its own', async ({ page }) => {
  await serveAccounts(page, { gateway, ready: false });
  const first = await openAccounts(page);
  await expect(first.row('连接 团队网关').getByText('密钥还没存好，重新填写后才能启用。', { exact: true })).toBeVisible();
  await expect(first.auth.getByRole('button', { name: /^启用/ })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'wait' });
  await serveAccounts(page, { inUse: 'gateway', gateway: { name: '现有配置', manual: true } });
  await settingsDialog(page).locator('.pf-settings-page-head').getByRole('button', { name: '刷新', exact: true }).click();
  await expect(first.row('现有配置').getByText('使用中', { exact: true })).toBeVisible();
  await expectInUse(first.auth, '现有配置');
  await expect(first.row('现有配置')).not.toContainText('API 网关');
  await expect(first.row('默认账号').getByRole('button', { name: '启用 默认账号', exact: true })).toBeVisible();
});

test('添加账号 names it, then signs in to it; signed in, it waits to be taken into use', async ({ page }) => {
  const host = await serveAccounts(page, { quotas: { default: used(42, 63) } });
  const { auth, row, menu } = await openAccounts(page);
  await auth.getByRole('button', { name: '添加账号', exact: true }).click();
  const form = auth.getByRole('group', { name: '添加账号', exact: true });
  await form.getByRole('textbox', { name: '名字', exact: true }).fill('工作账号');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  const added = row('工作账号');
  await expect(added.getByRole('link', { name: link, exact: true })).toBeVisible();
  await expect(row('默认账号').getByLabel('Claude Code 登录步骤')).toHaveCount(0);
  // One sign-in at a time.
  await expect(auth.getByRole('button', { name: '添加账号', exact: true })).toBeDisabled();
  await row('默认账号').locator('summary').click();
  await expect(row('默认账号').getByRole('menuitem', { name: '重新登录', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await added.getByLabel('一次性授权输入', { exact: true }).fill('fixture-code');
  await added.getByRole('button', { name: '提交', exact: true }).click();
  await expect(added.getByRole('status').first()).toHaveText('已登录');
  await expect(added.getByText('· 研发组', { exact: true })).toBeVisible();
  await expect(row('默认账号').getByText('使用中', { exact: true })).toBeVisible();
  await expect(added.getByRole('button', { name: '启用 工作账号', exact: true })).toBeVisible();
  expect(host.posts).toEqual([{ action: 'add', name: '工作账号' }, { action: 'start', account: 'new-1' }, { action: 'input', id: 'login-1', input: 'fixture-code' }]);
  // What the host refuses is said on the row it was asked of.
  host.refuse = '此账号还没有登录。';
  await added.getByRole('button', { name: '启用 工作账号', exact: true }).click();
  await expect(added.getByRole('alert')).toHaveText('此账号还没有登录。');
  host.refuse = undefined;
  await menu('工作账号', '重新登录');
  await expect(added.getByRole('link', { name: link, exact: true })).toBeVisible();
  await expect(added.getByRole('alert')).toHaveCount(0);
});

test('a new account\'s quota shows once it signed in', async ({ page }) => {
  const host = await serveAccounts(page, { quotas: { default: used(42, 63), 'new-1': used(12, 29) } });
  Object.assign(host, { interval: 0, querying: 'new-1' });
  const { auth, row } = await openAccounts(page);
  await auth.getByRole('button', { name: '添加账号', exact: true }).click();
  await auth.getByRole('textbox', { name: '名字', exact: true }).fill('工作账号');
  await auth.getByRole('group', { name: '添加账号', exact: true }).getByRole('button', { name: '添加', exact: true }).click();
  const added = row('工作账号');
  await added.getByLabel('一次性授权输入', { exact: true }).fill('fixture-code');
  await added.getByRole('button', { name: '提交', exact: true }).click();
  await expect(added.getByText('正在查询额度…', { exact: true })).toBeVisible();
  await expect(meter(row('默认账号'), '每周')).toBeVisible();
  // Read every 2 seconds meanwhile, not every 15.
  const reads = host.quotaReads;
  await expect.poll(() => host.quotaReads, { timeout: 20_000 }).toBeGreaterThanOrEqual(reads + 3);
  host.querying = undefined;
  await expect(meter(added, '每周')).toHaveText('每周已用 29%12-28 08:00 重置', { timeout: 20_000 });
  await expect(added.getByText('正在查询额度…', { exact: true })).toHaveCount(0);
  await expect(auth.getByText('仅手动刷新', { exact: true })).toBeVisible();
  expect(host.quotaPosts).toEqual([]);
});

test('a session says which account a message goes to in a small line before it, outside the fold of the turn before', async ({ page }) => {
  const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text', text }] });
  const note = (text: string) => ({ role: 'notice', source: 'account', content: [{ type: 'text', text }] });
  expect((await page.request.post('/__fixture/reset')).ok()).toBe(true);
  const rows: Row[] = [
    ['u1', say('user', '先看一下登录页')], ['a0', say('assistant', '我先读代码。')], ['a1', say('assistant', '登录页已经看完。')],
    ['n1', note('后台任务还在跑，这条先用原来的账号')], ['u2', say('user', '接着改')], ['a2', say('assistant', '改好了。')],
    ['n2', note('已改用「工作账号」')], ['u3', say('user', '再跑一次测试')], ['a3', say('assistant', '测试都过了。')],
  ];
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  await expect(thread(page).getByText('测试都过了。')).toBeVisible();
  await expect(fold(page).first()).toBeVisible();
  const lines = thread(page).locator('.session-account-note');
  await expect(lines).toHaveText(['后台任务还在跑，这条先用原来的账号', '已改用「工作账号」']);
  const top = async (text: string) => (await thread(page).getByText(text, { exact: true }).boundingBox())!.y;
  expect(await top('登录页已经看完。')).toBeLessThan(await top('后台任务还在跑，这条先用原来的账号'));
  expect(await top('后台任务还在跑，这条先用原来的账号')).toBeLessThan(await top('接着改'));
  expect(await top('改好了。')).toBeLessThan(await top('已改用「工作账号」'));
  expect(await top('已改用「工作账号」')).toBeLessThan(await top('再跑一次测试'));
  // The line of a turn that has just begun shows with its message, not once the turn is over.
  await expect(page.locator('.session-state')).toHaveText('空闲');
  rows.push(['n3', note('已改用「团队网关」')]);
  await page.getByLabel('消息', { exact: true }).fill('写个小结');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(lines).toHaveCount(3);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(thread(page).getByText('写个小结', { exact: true })).toHaveCount(1);
  expect(await top('测试都过了。')).toBeLessThan(await top('已改用「团队网关」'));
  expect(await top('已改用「团队网关」')).toBeLessThan(await top('写个小结'));
});
