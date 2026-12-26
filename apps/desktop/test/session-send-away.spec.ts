// carries: apps/desktop/src/renderer/App.tsx, packages/ui/src/session/connection/index.ts, packages/ui/src/session/SessionSender.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/send-queue.ts, packages/ui/src/session/pending-send.ts
import { expect as baseExpect, test } from '@playwright/test';
import type { APIRequestContext, Page, Request, Route } from '@playwright/test';

// A message sent or queued in a session goes on its own while another tab of the pane is shown: nobody has to come
// back to it. Sending from behind changes nothing in the session shown, and stops reading the session's status once
// nothing of it can go.
const expect = baseExpect.configure({ timeout: 20_000 });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const message = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const state = (page: Page) => page.locator('.session-state');
const list = (page: Page) => page.getByRole('region', { name: '待发送', exact: true });
const row = (page: Page, text: string) => list(page).getByRole('listitem').filter({ hasText: text });
const press = (page: Page, name: '发送' | '排队') => page.getByRole('button', { name, exact: true }).click();

const post = async (request: APIRequestContext, path: string, data: object) =>
  expect((await request.post(path, { data })).ok()).toBe(true);
const release = (request: APIRequestContext) => post(request, '/__fixture/release', { id: 'seed-pi' });
/** How many prompts reached the host. */
async function received(request: APIRequestContext) {
  const trace: { type?: string }[] = await (await request.get('/__fixture/trace')).json();
  return trace.filter(entry => entry.type === 'prompt').length;
}

/** The texts the page posts to Pi's session, in order. */
function watchSends(page: Page) {
  const texts: string[] = [];
  page.on('request', (sent: Request) => {
    if (sent.method() !== 'POST' || !sent.url().endsWith('/api/agent/seed-pi')) return;
    const body = sent.postDataJSON() as { type?: string; message?: string } | null;
    if (body?.type === 'prompt' && body.message) texts.push(body.message);
  });
  return texts;
}

/** How often the page has read the status of Pi's session. */
function watchReads(page: Page) {
  const reads = { count: 0 };
  page.on('request', sent => { if (sent.url().endsWith('/api/agent/seed-pi/lease')) reads.count++; });
  return reads;
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
}
const sidebar = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
/** Signs in and opens a tab for each session, Pi's shown. */
async function openBoth(page: Page) {
  await signIn(page);
  await sidebar(page).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(thread(page).getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await sidebar(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
}
async function show(page: Page, name: 'Pi 历史' | 'Claude 历史') {
  await page.getByRole('tab', { name, exact: true }).click();
  await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(thread(page).getByText(name === 'Pi 历史' ? 'Pi 历史回答' : 'Claude 历史回答', { exact: true })).toBeVisible();
}

/** Connecting to Pi's session takes 0.3 s, and lasts at least until the returned call: the tab is switched before it is done. */
async function slowWatch(page: Page) {
  const { promise: switched, resolve } = Promise.withResolvers<void>();
  await page.route(/\/api\/stream\/[^/]+\/watch$/, async route => {
    if (route.request().postDataJSON()?.session === 'seed-pi') {
      await Promise.all([switched, new Promise(done => setTimeout(done, 300))]);
    }
    // The tab left behind may have dropped its request meanwhile.
    return route.fallback().catch(() => undefined);
  });
  return resolve;
}

/** Sends `text` in Pi's idle session and shows Claude's tab before the message can go. */
async function sendAndLeave(page: Page, text: string) {
  const connect = await slowWatch(page);
  await composer(page).fill(text);
  await press(page, '发送');
  await show(page, 'Claude 历史');
  return connect;
}

/** Pi runs a turn and `texts` wait for its end. */
async function queueBehindTurn(page: Page, texts: string[]) {
  await composer(page).fill('先跑一轮');
  await press(page, '发送');
  await expect(state(page)).toHaveText('运行中');
  for (const text of texts) {
    await composer(page).fill(text);
    await press(page, '排队');
    await expect(row(page, text)).toHaveAttribute('data-state', 'held');
  }
}

/** Puts 30 long turns before what the fixture holds of session `id`. */
async function longHistory(page: Page, id: string) {
  const say = (role: string, text: string) => ({ role, content: [{ type: 'text', text }] });
  const older = Array.from({ length: 30 }, (_, turn) => [
    say('user', `旧问题 ${turn + 1}`), say('assistant', `旧回答 ${turn + 1}：${'这是一段用于滚动的历史内容。'.repeat(24)}`),
  ]).flat();
  await page.route(new RegExp(`/api/sessions/${id}\\?`), async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    return route.fulfill({ response, json: { ...body, context: { ...body.context, messages: [...older, ...body.context.messages],
      entryIds: [...older.map((_, index) => `old-${index}`), ...body.context.entryIds] } } });
  });
}
const nextFrames = (page: Page) => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const top = (page: Page) => thread(page).evaluate(el => el.scrollTop);
/** Scrolls the thread shown up to `at`, away from its end, and lets the page note the position. */
async function readAt(page: Page, at: number) {
  await expect.poll(() => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
  await thread(page).evaluate((el, to) => { el.scrollTop = to; }, at);
  await nextFrames(page);
  expect(Math.abs(await top(page) - at)).toBeLessThan(2);
}

test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ request }) => {
  await post(request, '/__fixture/reset', {});
});

test('a message sent just before the tab is switched goes once by itself, and shows once on the way back', async ({ page, request }) => {
  await openBoth(page);
  const sends = watchSends(page);
  const connect = await sendAndLeave(page, '发完就切走');
  expect(sends).toEqual([]);
  connect();
  await expect.poll(() => received(request)).toBe(1);
  await expect(page.getByRole('tab', { name: 'Claude 历史', exact: true })).toHaveAttribute('aria-selected', 'true');

  await show(page, 'Pi 历史');
  await expect(state(page)).toHaveText('运行中');
  await expect(message(page, '发完就切走')).toHaveCount(1);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await expect(message(page, '发完就切走')).toHaveCount(1);
  await expect(thread(page).getByRole('alert')).toHaveCount(0);
  expect(sends).toEqual(['发完就切走']);
  expect(await received(request)).toBe(1);
});

test('a message whose tab is left while the session\'s status is read before it goes, goes once by itself', async ({ page, request }) => {
  await openBoth(page);
  const sends = watchSends(page);
  const { promise: left, resolve: answer } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi\/lease$/, async route => {
    await left;
    return route.fallback().catch(() => undefined);
  });
  const asked = page.waitForRequest(/\/api\/agent\/seed-pi\/lease$/);
  await composer(page).fill('读状态时切走');
  await press(page, '发送');
  await asked;
  await show(page, 'Claude 历史');
  expect(sends).toEqual([]);
  answer();
  await expect.poll(() => received(request)).toBe(1);

  await show(page, 'Pi 历史');
  await expect(state(page)).toHaveText('运行中');
  await expect(message(page, '读状态时切走')).toHaveCount(1);
  await expect(thread(page).getByRole('alert')).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(sends).toEqual(['读状态时切走']);
});

test('two messages sent while the session connects go in the order sent, though the tab was left meanwhile', async ({ page, request }) => {
  await openBoth(page);
  const sends = watchSends(page);
  const connect = await slowWatch(page);
  await composer(page).fill('先发的');
  await press(page, '发送');
  await composer(page).fill('后发的');
  await press(page, '发送');
  await expect(row(page, '后发的')).toHaveAttribute('data-state', 'held');
  await show(page, 'Claude 历史');
  expect(sends).toEqual([]);
  connect();
  await expect.poll(() => received(request)).toBe(1);
  await release(request);
  await expect.poll(() => received(request)).toBe(2);
  expect(sends).toEqual(['先发的', '后发的']);
  await release(request);
});

test('the message behind one still on its way when the tab was left goes as soon as that one\'s turn ends', async ({ page, request }) => {
  await openBoth(page);
  // A slow uplink: nothing the page posts for the session arrives before the tab is left.
  const { promise: arrives, resolve: arrive } = Promise.withResolvers<void>();
  const late = async (route: Route) => {
    await arrives;
    return route.fallback().catch(() => undefined);
  };
  await page.route(/\/api\/agent\/seed-pi$/, route => route.request().postDataJSON()?.type === 'prompt' ? late(route) : route.fallback());
  await page.route(/\/api\/stream\/[^/]+\/close$/, late);
  const sends = watchSends(page);
  await composer(page).fill('慢慢提交的');
  await press(page, '发送');
  await expect.poll(() => sends).toEqual(['慢慢提交的']);
  await composer(page).fill('排在后面的');
  await press(page, '发送');
  await expect(row(page, '排在后面的')).toHaveAttribute('data-state', 'held');
  const idle = page.waitForResponse(/\/api\/agent\/seed-pi\/lease$/);
  await show(page, 'Claude 历史');
  await idle;
  await page.waitForTimeout(500);
  arrive();
  await expect.poll(() => received(request)).toBe(1);
  await release(request);
  // Read once in 30 s, the idle session would keep it waiting that long.
  await expect.poll(() => received(request), { timeout: 10_000 }).toBe(2);
  expect(sends).toEqual(['慢慢提交的', '排在后面的']);
  await release(request);
});

test('with four running sessions behind, each with a message queued, a fifth still sends, with no word of a lost connection', async ({ page, request }) => {
  const names = ['会话甲', '会话乙', '会话丙', '会话丁', '会话戊'];
  await post(request, '/__fixture/reset', { sessions: names.map((name, index) => ({ id: `many-${index}`, name, cwd: '/fixture/work' })) });
  await signIn(page);
  for (const [index, name] of names.entries()) {
    await sidebar(page).getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
    await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    await composer(page).fill(`${name}跑一轮`);
    await press(page, '发送');
    await expect.poll(() => received(request)).toBe(index + 1);
    await expect(state(page)).toHaveText('运行中');
    if (index === names.length - 1) break;
    await composer(page).fill(`${name}排队`);
    await press(page, '排队');
    await expect(row(page, `${name}排队`)).toHaveAttribute('data-state', 'held');
  }
  // The connection bar shows once a connection has been down for 3 s.
  await page.waitForTimeout(4_000);
  await expect(page.locator('.connection-bar')).toHaveCount(0);
  for (const index of [0, 1, 2, 3]) await post(request, '/__fixture/release', { id: `many-${index}` });
  await expect.poll(() => received(request)).toBe(9);
});

test('two messages queued behind a running turn go in order, one a turn, while another tab is shown', async ({ page, request }) => {
  await openBoth(page);
  const sends = watchSends(page);
  await queueBehindTurn(page, ['排队第一条', '排队第二条']);
  await show(page, 'Claude 历史');
  expect(sends).toEqual(['先跑一轮']);
  await release(request);
  await expect.poll(() => received(request)).toBe(2);
  expect(sends).toEqual(['先跑一轮', '排队第一条']);
  await release(request);
  await expect.poll(() => received(request)).toBe(3);
  expect(sends).toEqual(['先跑一轮', '排队第一条', '排队第二条']);
  await release(request);

  await show(page, 'Pi 历史');
  await expect(state(page)).toHaveText('空闲');
  await expect(list(page)).toHaveCount(0);
  for (const text of ['排队第一条', '排队第二条']) await expect(message(page, text)).toHaveCount(1);
  expect(await received(request)).toBe(3);
});

test('a send from behind neither takes the focus nor scrolls the session shown', async ({ page, request }) => {
  await longHistory(page, 'seed-claude');
  await openBoth(page);
  const connect = await sendAndLeave(page, '后台发出的消息');
  await readAt(page, 1_200);
  await composer(page).fill('正在写的草稿');
  await expect(composer(page)).toBeFocused();
  await nextFrames(page);
  const before = await top(page);
  await page.evaluate(() => {
    const moves: string[] = [];
    Object.assign(window, { moves });
    for (const type of ['focusin', 'focusout', 'scroll']) document.addEventListener(type, () => moves.push(type), true);
  });
  connect();
  await expect.poll(() => received(request)).toBe(1);
  await release(request);
  // The turn's end reaches the page and settles.
  await page.waitForTimeout(1_000);
  expect(await page.evaluate(() => (window as unknown as { moves: string[] }).moves)).toEqual([]);
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue('正在写的草稿');
  expect(await top(page)).toBe(before);
});

test('once the message has gone, the status of the session behind is read no more', async ({ page, request }) => {
  await openBoth(page);
  const connect = await sendAndLeave(page, '发完不再读状态');
  const reads = watchReads(page);
  connect();
  await expect.poll(() => received(request)).toBe(1);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
  await page.waitForTimeout(500);
  // The turn still runs: a view of the session would read its status every 2.5 s.
  const then = reads.count;
  await page.waitForTimeout(6_000);
  expect(reads.count).toBe(then);
});

test('a message refused while another tab is shown stands there with its reason and 重试 on the way back', async ({ page, request }) => {
  await openBoth(page);
  let refuse = true, refused = 0;
  await page.route(/\/api\/agent\/seed-pi$/, route => {
    if (!refuse || route.request().postDataJSON()?.type !== 'prompt') return route.fallback();
    refused++;
    return route.fulfill({ status: 409, json: { error: '运行时正忙，请稍后再发。', accepted: false } });
  });
  const connect = await sendAndLeave(page, '后台被拒的消息');
  connect();
  await expect.poll(() => refused).toBe(1);

  await show(page, 'Pi 历史');
  const sent = message(page, '后台被拒的消息');
  await expect(sent.getByRole('alert')).toHaveText(/^未送达：.*运行时正忙，请稍后再发。/);
  expect(refused).toBe(1);
  refuse = false;
  await sent.getByRole('button', { name: '重试', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('alert')).toHaveCount(0);
  expect(await received(request)).toBe(1);
});

test('with a message undelivered and another behind it, the status of the session left is not read', async ({ page, request }) => {
  await openBoth(page);
  const { promise: held, resolve: refuse } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (route.request().postDataJSON()?.type !== 'prompt') return route.fallback();
    await held;
    return route.fulfill({ status: 409, json: { error: '运行时正忙，请稍后再发。', accepted: false } });
  });
  await composer(page).fill('前一条');
  await press(page, '发送');
  await expect(message(page, '前一条').getByRole('status')).toHaveText('正在发送…');
  await composer(page).fill('后一条');
  await press(page, '发送');
  await expect(row(page, '后一条')).toHaveAttribute('data-state', 'held');
  refuse();
  await expect(message(page, '前一条').getByRole('alert')).toContainText('未送达');
  // What the refusal itself makes the page read is over.
  await page.waitForTimeout(500);

  const reads = watchReads(page);
  await show(page, 'Claude 历史');
  await page.waitForTimeout(4_000);
  expect(reads.count).toBe(0);
  await show(page, 'Pi 历史');
  await expect(message(page, '前一条').getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await expect(row(page, '后一条')).toHaveAttribute('data-state', 'held');
  expect(await received(request)).toBe(0);
});

test('the reading position left behind is still there after a queued message went meanwhile', async ({ page, request }) => {
  await longHistory(page, 'seed-pi');
  await openBoth(page);
  await queueBehindTurn(page, ['读旧消息时排队的']);
  await readAt(page, 1_200);
  const before = await top(page);
  await page.getByRole('tab', { name: 'Claude 历史', exact: true }).click();
  await expect(thread(page).getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await release(request);
  await expect.poll(() => received(request)).toBe(2);

  await page.getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  await expect(message(page, '读旧消息时排队的')).toHaveCount(1);
  await expect.poll(async () => Math.abs(await top(page) - before)).toBeLessThan(2);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(Math.abs(await top(page) - before)).toBeLessThan(2);
});

test('the connection bar\'s waiting count opens the session left behind with its waiting list in view', async ({ page, request }) => {
  await openBoth(page);
  await queueBehindTurn(page, ['离开后等着的']);
  await show(page, 'Claude 历史');
  await post(request, '/__fixture/outage', { offline: true });
  await page.locator('.connection-bar').getByRole('button', { name: '1 条消息待发送', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Pi 历史', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(row(page, '离开后等着的')).toBeInViewport();
  await expect(list(page)).toBeFocused();
  await post(request, '/__fixture/outage', { offline: false });
});
