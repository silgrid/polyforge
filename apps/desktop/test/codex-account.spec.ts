// carries: packages/ui/src/session/HarnessAccount.tsx, packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/account-client.ts, apps/desktop/test/codex-fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { missed } from './finger-target.ts';
import { expectFits, meter } from './harness-quota-fixture.ts';
import { signIn } from './page-fixture.ts';
import { shot } from './run-world.ts';
import { pickSettings, settingsDialog, settingsNav, settingsPage } from './settings-nav.ts';

const key = 'sk-fixture-not-a-key';
const back = 'http://127.0.0.1:1455/auth/callback';
const wrong = '这不是这次登录的网址。请复制登录后停住的那一页的整条网址，再贴一次。';
const ways = ['打开链接', '设备码', 'API key'];
const card = (page: Page) => settingsPage(page).getByRole('region', { name: 'Codex 登录', exact: true });
const auth = (page: Page) => settingsPage(page).getByRole('region', { name: '授权状态（登录）', exact: true });
const state = (page: Page) => card(page).getByRole('status').first();
const steps = (page: Page) => card(page).getByLabel('Codex 登录步骤', { exact: true });
const field = (page: Page, name: string) => card(page).getByRole('textbox', { name, exact: true });
const keyField = (page: Page) => card(page).getByPlaceholder('粘贴 API key', { exact: true });
const choice = (page: Page) => card(page).getByRole('group', { name: '登录方式', exact: true });
const way = (page: Page, name: string) => choice(page).getByRole('radio', { name, exact: true });
const begin = (page: Page) => card(page).getByRole('button', { name: '开始登录', exact: true });
const waiting = (page: Page) => card(page).getByText('等待你完成授权', { exact: true });
const press = (page: Page, name: string) => card(page).getByRole('button', { name, exact: true }).click();
const outside = async (page: Page, event: 'approve' | 'refuse' | 'restart') =>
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
  await auth(page).scrollIntoViewIfNeeded();
  return posts;
}

for (const [width, phone] of [['电脑', false], ['手机', true]] as const) test.describe(width, () => {
  if (phone) test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const look = async (page: Page, name: string) => {
    await expectFits(card(page));
    if (phone) expect(await missed(card(page))).toEqual([]);
    await card(page).evaluate(node => node.scrollIntoView({ block: 'center' }));
    await shot(page, `${width}-${name}`);
  };

  test('the link is the first way: a wrong address can be pasted again, the right one signs in, with the plan and its limits', async ({ page }) => {
    const posts = await open(page, {}, phone);
    await expect(state(page)).toHaveText('未登录');
    await expect(choice(page)).toHaveCount(0);
    await look(page, '没登录');
    await begin(page).click();
    await expect(steps(page)).toHaveText('点链接登录。登录后网页会打不开，这是正常的：复制它的整条网址，贴到下面。\nhttps://auth.openai.com/oauth/authorize');
    await expect(steps(page).getByRole('link')).toHaveAttribute('href', /^https:\/\/auth\.openai\.com\/oauth\/authorize\?.*&state=fixture$/);
    await expect(choice(page).locator('label')).toHaveText(ways);
    await expect(way(page, '打开链接')).toBeChecked();
    await expect(waiting(page)).toBeVisible();
    await expect(begin(page)).toHaveCount(0);
    const address = field(page, '登录后的网址');
    await expect(address).toHaveAttribute('placeholder', '粘贴网址');
    await expect(address).toHaveAttribute('type', 'text');
    await expect(card(page).getByText('以 http://127.0.0.1 开头。如果这里自己变成「已登录」，就不用贴。', { exact: true })).toBeVisible();
    await look(page, '打开链接');
    for (const pasted of ['https://chatgpt.com/', `${back}?code=x&state=earlier`]) {
      await address.fill(pasted);
      await press(page, '提交');
      await expect(card(page).getByRole('alert')).toHaveText(wrong);
      await expect(address).toHaveValue('');
    }
    await expect(steps(page).getByRole('link')).toBeVisible();
    const [row, input, cancel, alert] = await Promise.all([choice(page).locator('.pf-inline-segments'), address,
      card(page).getByRole('button', { name: '取消登录', exact: true }), card(page).getByRole('alert')].map(async part => (await part.boundingBox())!));
    expect(alert!.y).toBeGreaterThanOrEqual(cancel!.y + cancel!.height);
    expect(row!.x).toBeCloseTo(input!.x, 0);
    if (phone) {
      expect(row!.width).toBeCloseTo(input!.width, 0);
      expect(cancel!.y).toBeGreaterThanOrEqual(input!.y + input!.height);
    }
    await look(page, '贴错了');
    await address.fill(`${back}?code=x&state=fixture`);
    await press(page, '提交');
    await expect(state(page)).toHaveText('已登录');
    await expect(card(page).getByText('me@example.com · Plus', { exact: true })).toBeVisible();
    await expect(meter(card(page), '5 小时')).toContainText('已用 12%');
    await expect(meter(card(page), '每周')).toContainText('已用 34%');
    await expect(choice(page)).toHaveCount(0);
    await expect(card(page).getByRole('alert')).toHaveCount(0);
    await look(page, 'ChatGPT已登录');
    await press(page, '退出登录');
    await expect(state(page)).toHaveText('未登录');
    expect(posts).toEqual([{ action: 'start', way: 'link' }, ...['https://chatgpt.com/', `${back}?code=x&state=earlier`, `${back}?code=x&state=fixture`]
      .map(input => ({ action: 'input', id: 'codex-login-1', input })), { action: 'sign-out' }]);
  });

  test('another way cancels the one under way and starts; a key stays unsaid, has no plan\'s limits and can be replaced', async ({ page }) => {
    const posts = await open(page, {}, phone);
    await begin(page).click();
    await expect(waiting(page)).toBeVisible();
    const starts = Promise.withResolvers<void>();
    await page.route('**/api/settings/accounts/codex/sign-in', async route => {
      if (route.request().postDataJSON().action === 'start') await starts.promise;
      return route.fallback();
    });
    await way(page, '设备码').click();
    await expect.poll(() => posts.length).toBe(3);
    await expect(way(page, '设备码')).toBeChecked();
    await expect(way(page, 'API key')).toBeDisabled();
    await expect(begin(page)).toHaveCount(0);
    await expect(card(page).getByText(/已取消/)).toHaveCount(0);
    starts.resolve();
    await expect(steps(page)).toHaveText('打开下面的网页，输入设备码。\n网页要你联系管理员的话，改选「打开链接」。\nhttps://auth.openai.com/codex/device\n设备码：ABCD-12345');
    await expect(waiting(page)).toBeVisible();
    await expect(card(page).getByRole('button', { name: '提交', exact: true })).toHaveCount(0);
    await look(page, '设备码');
    await way(page, 'API key').click();
    await expect(keyField(page)).toHaveAttribute('type', 'password');
    await expect(card(page).getByText('在 platform.openai.com 建的 key，按用量计费', { exact: true })).toBeVisible();
    await expect(steps(page)).toHaveCount(0);
    await expect(waiting(page)).toHaveCount(0);
    await look(page, 'API key');
    await keyField(page).fill(key);
    await press(page, '提交');
    await expect(state(page)).toHaveText('使用密钥');
    await expect(card(page).getByText('没有订阅额度', { exact: true })).toBeVisible();
    await expect(card(page).getByRole('meter')).toHaveCount(0);
    expect(await page.content()).not.toContain(key);
    await look(page, '用key登录');
    await begin(page).click();
    await expect(way(page, 'API key')).toBeChecked();
    await expect(keyField(page)).toBeVisible();
    expect(posts).toEqual([{ action: 'start', way: 'link' }, { action: 'cancel', id: 'codex-login-1' }, { action: 'start', way: 'code' },
      { action: 'cancel', id: 'codex-login-2' }, { action: 'start', way: 'key' }, { action: 'input', id: 'codex-login-3', input: key }, { action: 'start', way: 'key' }]);
  });

  test('a failure is one sentence; the ways stay, the button tries the same one again and another starts at once', async ({ page }) => {
    const posts = await open(page, { noCode: 'device code login is not enabled' }, phone);
    await begin(page).click();
    await field(page, '登录后的网址').fill(`${back}?error=access_denied&state=fixture`);
    await press(page, '提交');
    await expect(steps(page)).toHaveText('Codex 登录失败：Login server error: Sign-in failed: The user denied。');
    await expect(card(page).getByText('登录未完成', { exact: true })).toHaveCount(0);
    await expect(way(page, '打开链接')).toBeChecked();
    await look(page, '失败');
    await way(page, '设备码').click();
    await expect(steps(page)).toHaveText('Codex 登录失败：device code login is not enabled。可以改选「打开链接」。');
    await expect(way(page, '设备码')).toBeChecked();
    await look(page, '拿不到设备码');
    await begin(page).click();
    await expect.poll(() => posts.slice(2)).toEqual([{ action: 'start', way: 'code' }, { action: 'start', way: 'code' }]);
  });
});

test('a sign-in another page stopped is put away here, and starting again joins the one under way in its way', async ({ page }) => {
  await open(page);
  await begin(page).click();
  await field(page, '登录后的网址').fill('https://chatgpt.com/');
  await press(page, '提交');
  await expect(card(page).getByRole('alert')).toHaveText(wrong);
  await outside(page, 'restart');
  await expect(begin(page)).toBeEnabled();
  await expect(choice(page)).toHaveCount(0);
  await expect(steps(page)).toHaveCount(0);
  await expect(card(page).getByText('无法读取登录进度，正在重试。', { exact: true })).toHaveCount(0);
  await expect(state(page)).toHaveText('未登录');
  await expect(card(page).getByRole('alert')).toHaveCount(0);
  await begin(page).click();
  await expect(way(page, '设备码')).toBeChecked();
  await expect(card(page).getByLabel('设备码', { exact: true }).last()).toHaveText('ABCD-12345');
});

test('a sign-in finished in the browser takes a refused address\'s words away; a cancel puts the ways away', async ({ page }) => {
  const posts = await open(page);
  await begin(page).click();
  await field(page, '登录后的网址').fill('https://chatgpt.com/');
  await press(page, '提交');
  await expect(card(page).getByRole('alert')).toHaveText(wrong);
  await outside(page, 'approve');
  await expect(state(page)).toHaveText('已登录');
  await expect(card(page).getByRole('alert')).toHaveCount(0);
  await press(page, '退出登录');
  await begin(page).click();
  await press(page, '取消登录');
  await expect(steps(page)).toHaveText('已取消 Codex 登录。');
  await expect(choice(page)).toHaveCount(0);
  await expect(state(page)).toHaveText('未登录');
  await expect(begin(page)).toBeEnabled();
  expect(posts.at(-1)).toEqual({ action: 'cancel', id: 'codex-login-2' });
});

const switched = '正在跑的这一轮用原来的账号跑完，各会话从下一条消息起用新账号。';
const row = (page: Page, name: string) => settingsPage(page).getByRole('region', { name, exact: true });

for (const [width, phone] of [['电脑', false], ['手机', true]] as const) test.describe(`${width}，几个账号`, () => {
  if (phone) test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const look = async (page: Page, name: string, ...rows: string[]) => {
    for (const each of rows) await expectFits(row(page, each));
    if (phone) expect(await missed(auth(page))).toEqual([]);
    await expect(auth(page).getByText(/换一?个账号|额度不够|额度用完/)).toHaveCount(0);
    await auth(page).evaluate(node => node.scrollIntoView({ block: 'start' }));
    await shot(page, `${width}-${name}`);
  };

  test('an account is added and signed in to in its own row, each with its quota; it is used only once enabled, without a question', async ({ page }) => {
    const posts = await open(page, { account: 'chatgpt' }, phone);
    await expect(row(page, 'Codex 登录').getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
    await look(page, '一个账号', 'Codex 登录');
    await auth(page).getByRole('button', { name: '添加账号', exact: true }).click();
    const name = auth(page).getByRole('textbox', { name: '名字', exact: true });
    await name.fill('工作账号');
    await name.press('Enter');
    const work = row(page, '工作账号'), first = row(page, '默认账号');
    await expect(work.getByRole('radio', { name: '打开链接', exact: true })).toBeChecked();
    await expect(work.getByRole('link')).toBeVisible();
    await expect(first.getByRole('group', { name: '登录方式', exact: true })).toHaveCount(0);
    await look(page, '添加账号登录', '默认账号', '工作账号');
    await work.getByRole('textbox', { name: '登录后的网址', exact: true }).fill(`${back}?code=x&state=fixture`);
    await work.getByRole('button', { name: '提交', exact: true }).click();
    await expect(work.getByRole('status').first()).toHaveText('已登录');
    await expect(work.getByText('· 某某公司', { exact: true })).toBeVisible();
    await expect(meter(work, '5 小时')).toContainText('已用 3%');
    await expect(meter(first, '5 小时')).toContainText('已用 12%');
    await expect(first.getByText('使用中', { exact: true })).toBeVisible();
    await work.getByRole('button', { name: '启用 工作账号', exact: true }).click();
    await expect(work.getByText('使用中', { exact: true })).toBeVisible();
    await expect(work.getByText(switched, { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog', { name: /^改用/ })).toHaveCount(0);
    await expect(auth(page).getByText('使用中', { exact: true })).toHaveCount(1);
    await look(page, '启用工作账号', '默认账号', '工作账号');
    await work.locator('summary').click();
    await expect(work.getByRole('menuitem')).toHaveText(['改名', '重新登录']);
    expect(posts).toEqual([{ action: 'add', name: '工作账号' }, { action: 'start', account: 'new-1', way: 'link' },
      { action: 'input', id: 'codex-login-1', input: `${back}?code=x&state=fixture` }, { action: 'enable', account: 'new-1' }]);
  });

  test('several accounts, one of them a key: each row its own quota, buttons and menu; while one signs in, the others keep theirs', async ({ page }) => {
    const others = [{ id: 'work', name: '工作账号', account: 'chatgpt', organization: '某某公司' }, { id: 'key', name: '自己的 key', account: 'api-key' },
      { id: 'out', name: '家里', account: undefined }, { id: 'new', name: '新的', account: undefined }];
    const posts = await open(page, { account: 'chatgpt', others }, phone);
    const names = ['默认账号', ...others.map(({ name }) => name)];
    await expect(row(page, '自己的 key').getByText('没有订阅额度', { exact: true })).toBeVisible();
    await expect(meter(row(page, '工作账号'), '每周')).toContainText('已用 8%');
    await look(page, '几个账号', ...names);
    const home = row(page, '家里'), start = (name: string) => row(page, name).getByRole('button', { name: '开始登录', exact: true });
    await start('家里').click();
    await home.getByRole('radio', { name: 'API key', exact: true }).click();
    await expect(home.getByPlaceholder('粘贴 API key', { exact: true })).toBeVisible();
    await expect(start('家里')).toHaveCount(0);
    await expect(start('新的')).toBeDisabled();
    await home.getByRole('button', { name: '取消登录', exact: true }).click();
    await start('新的').click();
    await expect(row(page, '新的').getByRole('radio', { name: '打开链接', exact: true })).toBeChecked();
    expect(posts.at(-1)).toEqual({ action: 'start', account: 'new', way: 'link' });
  });
});
