// carries: packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/send-queue.ts, packages/ui/src/session/pending-send.ts, packages/ui/src/session/connection/index.ts
import { expect as baseExpect, test } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { cardOf, conversation, openPane, tool, world } from './run-world.ts';

// Every message goes in the order sent, once, under one request ID, whether it goes at once or waits; one that goes at
// once never shows in the 待发送 list. What did not go goes again by itself; an unknown outcome waits for the user.
const expect = baseExpect.configure({ timeout: 20_000 });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const state = (page: Page) => page.locator('.session-state');
const list = (page: Page) => page.getByRole('region', { name: '待发送', exact: true });
const row = (page: Page, text: string) => list(page).getByRole('listitem').filter({ hasText: text });
const copies = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const press = (page: Page, name: '发送' | '引导' | '排队') => page.getByRole('button', { name, exact: true }).click();
const post = async (request: APIRequestContext, path: string, data: object = {}) =>
  expect((await request.post(`/__fixture/${path}`, { data })).ok()).toBe(true);
const release = (request: APIRequestContext) => post(request, 'release', { id: 'seed-pi' });
const start = (request: APIRequestContext) => post(request, 'emit', { id: 'seed-pi', event: { type: 'agent_start' } });
const command = /\/api\/agent\/seed-pi$/;
const lease = /\/api\/agent\/seed-pi\/lease$/;
const prompt = (route: Route) => {
  const body = route.request().postDataJSON() as { type?: string; message?: string } | null;
  return body?.type === 'prompt' ? body.message : undefined;
};

function watchSends(page: Page) {
  const seen: { text: string; as: string; requestId: string }[] = [];
  page.on('request', sent => {
    if (sent.method() !== 'POST' || !command.test(sent.url())) return;
    const body = sent.postDataJSON() as { type?: string; message?: string; streamingBehavior?: string } | null;
    if (body?.type === 'prompt') seen.push({ text: body.message!, as: body.streamingBehavior ?? 'prompt', requestId: sent.headers()['idempotency-key'] ?? '' });
  });
  return seen;
}
const order = (sends: ReturnType<typeof watchSends>) => sends.map(({ text, as }) => [text, as]);

/** What the 待发送 lists on the page say from now on, frame by frame. */
async function watchLists(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { __lists: seen });
    new MutationObserver(() => {
      for (const queue of document.querySelectorAll('.session-send-queue')) seen.push(queue.textContent ?? '');
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  return () => page.evaluate(() => (window as unknown as { __lists: string[] }).__lists);
}

async function open(page: Page) {
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
}
/** Another session's tab over Pi's. */
async function leave(page: Page) {
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(thread(page).getByText('Claude 历史回答', { exact: true })).toBeVisible();
}
async function send(page: Page, text: string, how: '发送' | '引导' | '排队' = '发送') {
  await composer(page).fill(text);
  await press(page, how);
}
/** The host refuses every message until the returned call. */
async function refuseSends(page: Page) {
  let refuse = true;
  await page.route(command, route => prompt(route) !== undefined && refuse
    ? route.fulfill({ status: 409, json: { error: '先不收。', accepted: false } }) : route.fallback());
  return () => { refuse = false; };
}

test.describe.configure({ timeout: 90_000 });
test.beforeEach(({ request }) => post(request, 'reset'));

test('重试 of a refused message goes before the one that waited behind it', async ({ page, request }) => {
  await open(page);
  let refuse = true;
  const sends = watchSends(page);
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  await page.route(command, async route => {
    if (prompt(route) === undefined || !refuse) return route.fallback();
    await answered;
    return route.fulfill({ status: 409, json: { error: '先不收。', accepted: false } });
  });
  await send(page, '第一条');
  await send(page, '第二条');
  answer();
  await expect(copies(page, '第一条').getByRole('alert')).toContainText('先不收。');
  await expect(row(page, '第二条')).toContainText('等前一条处理');
  refuse = false;
  await copies(page, '第一条').getByRole('button', { name: '重试', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await release(request);
  await expect.poll(() => order(sends)).toEqual([['第一条', 'prompt'], ['第一条', 'prompt'], ['第二条', 'prompt']]);
  expect(sends[1]!.requestId).not.toBe(sends[0]!.requestId);
});

test('重试 while a turn started elsewhere runs goes into that turn', async ({ page, request }) => {
  await open(page);
  const sends = watchSends(page);
  const accept = await refuseSends(page);
  await send(page, '没收下的');
  await expect(copies(page, '没收下的').getByRole('alert')).toContainText('先不收。');
  await start(request);
  await expect(state(page)).toHaveText('运行中');
  accept();
  await copies(page, '没收下的').getByRole('button', { name: '重试', exact: true }).click();
  await expect.poll(() => order(sends)).toEqual([['没收下的', 'prompt'], ['没收下的', 'steer']]);
});

for (const how of ['发送'] as const) {
  test(`${how}: an outcome that cannot be read, the tab left meanwhile, says so on the way back and is not sent again`, async ({ page }) => {
    await open(page);
    const sends = watchSends(page);
    const { promise: left, resolve: answer } = Promise.withResolvers<void>();
    await page.route(command, async route => {
      if (prompt(route) !== '读不出结果') return route.fallback();
      await left;
      return route.fulfill({ status: 500, json: { error: 'The host is restarting.' } });
    });
    await send(page, '读不出结果', how);
    await expect.poll(() => sends.length).toBe(1);
    await leave(page);
    answer();
    await page.waitForTimeout(1_500);
    await page.getByRole('tab', { name: 'Pi 历史', exact: true }).click();
    await expect(copies(page, '读不出结果').getByRole('alert')).toContainText('发送结果未知');
    await page.waitForTimeout(3_000);
    expect(sends).toHaveLength(1);
  });
}

for (const text of ['直接发出', '/compact']) {
  test(`${text} to the idle session never shows in the 待发送 list, not for one frame`, async ({ page, request }) => {
    await open(page);
    await page.route(command, async route => {
      if (prompt(route) !== undefined) await page.waitForTimeout(300);
      return route.fallback();
    });
    const lists = await watchLists(page);
    await send(page, text);
    await expect(copies(page, text).getByRole('status')).toHaveText('正在发送…');
    await expect(state(page)).toHaveText('运行中');
    await release(request);
    await expect(state(page)).toHaveText('空闲');
    expect(await lists()).toEqual([]);
  });
}

test('one session open in two places: a message sent from either shows in neither 待发送 list, not for one frame', async ({ page, request }) => {
  const item = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status: 'running', goal: '登录页修复' };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [item] } : { item: { ...item, content: '# 工单' } } }));
  await page.setViewportSize({ width: 1440, height: 980 });
  const prompts = await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').click();
  await conversation(page).getByRole('button', { name: '打开工单', exact: true }).click();
  // The page takes the panel's place: opened again, both show.
  await tool(page).click();
  await cardOf(page, 'polyforge#500').click();
  const places = [page.getByRole('region', { name: '工单详情', exact: true }).getByRole('region', { name: '票管家', exact: true }), conversation(page)];
  for (const place of places) await expect(place.locator('.session-state')).toHaveText('空闲');
  const lists = await watchLists(page);
  for (const [index, place] of places.entries()) {
    const text = `从第 ${index + 1} 处发的`;
    await place.getByRole('textbox', { name: '消息', exact: true }).fill(text);
    await place.getByRole('button', { name: '发送', exact: true }).click();
    for (const each of places) {
      await expect(each.getByRole('article').filter({ hasText: text })).toHaveCount(1);
      await expect(each.locator('.session-state')).toHaveText('运行中');
    }
    await post(request, 'release', { id: 'butler-wi_a' });
    for (const each of places) await expect(each.locator('.session-state')).toHaveText('空闲');
  }
  expect(await lists()).toEqual([]);
  expect(prompts).toEqual(['从第 1 处发的', '从第 2 处发的']);
});

test('a message sent before the session said whether it runs stands at the end of the conversation at once', async ({ page }) => {
  const { promise: read, resolve: answer } = Promise.withResolvers<void>();
  await page.route(lease, async route => { await read; return route.fallback(); });
  await open(page);
  await send(page, '状态还没读到');
  await expect(copies(page, '状态还没读到').getByRole('status')).toHaveText('正在发送…');
  await expect(list(page)).toHaveCount(0);
  answer();
  await expect(state(page)).toHaveText('运行中');
  await expect(copies(page, '状态还没读到')).toHaveCount(1);
});
