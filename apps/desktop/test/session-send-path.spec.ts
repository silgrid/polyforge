// carries: packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/send-queue.ts, packages/ui/src/session/pending-send.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts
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
const undelivered = (page: Page) => page.getByText(/未送达|发送结果未知/);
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
/** The host is gone, its event stream with it, until the outage ends. */
async function disconnect(page: Page, request: APIRequestContext) {
  await post(request, 'outage', { offline: true });
  await post(request, 'drop', { id: 'seed-pi' });
  await expect(page.locator('.connection-bar')).toBeVisible();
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

test('a message to the idle session cut off by a closed page goes again by itself, with its request ID', async ({ page, context }) => {
  await open(page);
  const first = watchSends(page);
  await page.route(command, route => { if (prompt(route) !== '还在路上') return route.fallback(); });
  await send(page, '还在路上');
  await expect.poll(() => first.length).toBe(1);
  // A killed app leaves the queue as it was stored; a reload would first tell the page its request was cut off.
  const stored = await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'));
  const again = await context.newPage();
  await again.addInitScript(value => { if (value) localStorage.setItem('polyforge.sendQueue.v2', value); }, stored);
  const second = watchSends(again);
  await again.goto('/');
  await expect.poll(() => second).toEqual(first);
  await expect(copies(again, '还在路上')).toHaveCount(1);
  await expect(undelivered(again)).toHaveCount(0);
});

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

test('重试 while the connection is down: once it is back the message goes first, the one that waited after it', async ({ page, request }) => {
  await open(page);
  const accept = await refuseSends(page);
  await send(page, '第一条');
  await expect(copies(page, '第一条').getByRole('alert')).toContainText('先不收。');
  await send(page, '第二条');
  await expect(row(page, '第二条')).toContainText('等前一条处理');
  await disconnect(page, request);
  accept();
  const sends = watchSends(page);
  await copies(page, '第一条').getByRole('button', { name: '重试', exact: true }).click();
  await expect(list(page).getByRole('listitem')).toHaveText([/第一条.*离线/, /第二条.*离线/]);
  expect(sends).toEqual([]);
  await post(request, 'outage', { offline: false });
  await expect.poll(() => order(sends)).toEqual([['第一条', 'prompt']]);
  await expect(state(page)).toHaveText('运行中');
  await release(request);
  await expect.poll(() => order(sends)).toEqual([['第一条', 'prompt'], ['第二条', 'prompt']]);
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

for (const how of ['发送', '引导'] as const) {
  test(`${how}: an outcome that cannot be read, the tab left meanwhile, says so on the way back and is not sent again`, async ({ page }) => {
    await open(page);
    if (how === '引导') {
      await send(page, '先跑一轮');
      await expect(state(page)).toHaveText('运行中');
    }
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
    const where = how === '发送' ? copies(page, '读不出结果') : row(page, '读不出结果');
    await expect(where.getByRole('alert')).toContainText('发送结果未知');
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

test('a message refused as the event stream goes waits in the 待发送 list, and goes once the connection is back', async ({ page, request }) => {
  await open(page);
  const sends = watchSends(page);
  const { promise: gone, resolve: refuse } = Promise.withResolvers<void>();
  let held = true;
  await page.route(command, async route => {
    if (prompt(route) === undefined || !held) return route.fallback();
    held = false;
    await gone;
    return route.fulfill({ status: 409, json: { error: '没有打开的事件流。', accepted: false } });
  });
  await send(page, '断流时发的');
  await expect.poll(() => sends.length).toBe(1);
  await disconnect(page, request);
  refuse();
  await expect(row(page, '断流时发的')).toHaveAttribute('data-state', 'held');
  await expect(copies(page, '断流时发的')).toHaveCount(0);
  await post(request, 'outage', { offline: false });
  await expect(state(page)).toHaveText('运行中');
  await expect(copies(page, '断流时发的')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await expect(undelivered(page)).toHaveCount(0);
  expect(sends).toEqual([sends[0], sends[0]]);
});

test('a turn that starts as a message goes: it waits for the turn\'s end, then goes once', async ({ page, request }) => {
  await open(page);
  const sends = watchSends(page);
  let started = false;
  // The status read before the send finds the turn that started since the page's own.
  await page.route(lease, async route => {
    if (!started) {
      started = true;
      await start(request);
    }
    return route.fallback();
  });
  await send(page, '撞上一轮的');
  await expect(row(page, '撞上一轮的')).toHaveAttribute('data-state', 'held');
  await expect(state(page)).toHaveText('运行中');
  await page.waitForTimeout(1_000);
  await expect(undelivered(page)).toHaveCount(0);
  expect(sends).toEqual([]);
  await release(request);
  await expect.poll(() => order(sends)).toEqual([['撞上一轮的', 'prompt']]);
  await expect(copies(page, '撞上一轮的')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
});

test('a turn that ends as a steer goes: it goes as the next message, once', async ({ page, request }) => {
  await open(page);
  await send(page, '先跑一轮');
  await expect(state(page)).toHaveText('运行中');
  const sends = watchSends(page);
  const { promise: pressed, resolve: go } = Promise.withResolvers<void>();
  let ended = false;
  await page.route(lease, async route => {
    await pressed;
    if (!ended) {
      ended = true;
      await release(request);
    }
    return route.fallback();
  });
  await send(page, '撞上结束的', '引导');
  go();
  await expect.poll(() => order(sends)).toEqual([['撞上结束的', 'prompt']]);
  await expect(copies(page, '撞上结束的')).toHaveCount(1);
  await expect(undelivered(page)).toHaveCount(0);
  await expect(list(page)).toHaveCount(0);
});
