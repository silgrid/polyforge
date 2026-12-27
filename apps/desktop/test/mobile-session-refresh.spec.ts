// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/kit/pull-refresh.ts, packages/ui/src/kit/pull-refresh.css, packages/ui/src/session/session-view.css, apps/desktop/test/fixture.mjs, apps/desktop/src/renderer/refresh-check.ts, apps/desktop/src/renderer/pages/SessionNavigation.tsx
// On a phone at 390. A phone may come back from sleep,
// the background or another network with no visibility change, its watch dead though it looks connected
// (/__fixture/mute: the host stops sending the session's events, the page stream says nothing). The newest end is the
// history's bottom (its top loads older rows), so a finger pulling up there, released past 64 px, watches again, reads
// the history and the status: the reply that went on meanwhile shows as the host has it, and the text streams on with
// nothing lost or doubled. A pull let go short does nothing. A network back online, or a page shown again from the
// back-forward cache, watches again by itself. The drawer's 刷新页面 loads the whole page again.
import { expect, test } from '@playwright/test';
import type { APIRequestContext, CDPSession, Page, Route } from '@playwright/test';

test.describe.configure({ timeout: 90_000 });

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const streaming = (page: Page) => thread(page).locator('article[data-streaming]');
const delta = (text: string) => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } });

async function fixture(request: APIRequestContext, path: string, data: Record<string, unknown>) {
  expect((await request.post(`/__fixture/${path}`, { data })).ok(), path).toBe(true);
}

/** A long history of turns, emitted before the page opens; `streamingReply` then sends a prompt at its foot. */
async function longHistory(request: APIRequestContext) {
  for (let turn = 0; turn < 20; turn++) {
    for (const [role, text] of [['user', `长对话第 ${turn} 问`], ['assistant', `长对话第 ${turn} 答`]] as const) {
      const message = { role, content: [{ type: 'text', text }] };
      await fixture(request, 'emit', { id: 'seed-pi', history: message, event: { type: 'message_end', message } });
    }
  }
}

/** Signed in, Pi 历史 open, a prompt sent: its reply streams (the fixture's 「流式…」), the page watching. */
async function streamingReply(page: Page, request: APIRequestContext, long = false) {
  await fixture(request, 'reset', {});
  if (long) await longHistory(request);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByTitle('Pi 历史', { exact: true }).click();
  await expect(thread(page).getByText('Pi 历史回答')).toBeVisible();
  await page.getByLabel('消息', { exact: true }).fill('继续');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(streaming(page)).toContainText('流式');
  await fixture(request, 'emit', { id: 'seed-pi', event: delta('（第一段）') });
  await expect(streaming(page)).toContainText('（第一段）');
}

const indicator = (page: Page) => page.locator('.shell-pull[data-edge="bottom"]');

/** A finger at the history's bottom dragging up `distance` px, then lifted (before it lifts, `held` runs). */
async function pullUp(page: Page, cdp: CDPSession, distance: number, held?: () => Promise<void>, started?: () => Promise<void>) {
  await thread(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  const box = (await thread(page).boundingBox())!;
  const x = box.x + box.width / 2;
  const from = box.y + box.height - 30;
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x, y, id: 0 }] });
  await touch('touchStart', from);
  await started?.();
  for (let step = 1; step <= 6; step++) await touch('touchMove', from - distance * step / 6);
  await held?.();
  await touch('touchEnd');
}

/** The thread's foot, the phone note and the last row, as painted. */
async function footGeometry(page: Page) {
  return page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('.session-thread')!;
    const note = document.querySelector<HTMLElement>('.shell-pull[data-edge="bottom"]')!;
    const last = [...list.querySelectorAll<HTMLElement>('.session-transcript .session-message')].at(-1)!;
    const l = list.getBoundingClientRect(), n = note.getBoundingClientRect(), r = last.getBoundingClientRect();
    return { height: list.clientHeight, bottom: l.bottom, under: list.scrollHeight - list.scrollTop - list.clientHeight,
      noteTop: n.top, noteBottom: n.bottom, noteHeight: n.height, lastTop: r.top, lastBottom: r.bottom };
  });
}

/** The note takes a line of its own: it has height, the thread ends at its top, the last row stays whole, the thread is at its bottom. */
async function expectNoteTakesRoom(page: Page) {
  const box = await footGeometry(page);
  expect(box.noteHeight, 'the note has height').toBeGreaterThan(0);
  expect(box.bottom, 'the thread ends above the note').toBeLessThanOrEqual(box.noteTop + 1);
  expect(Math.abs(box.bottom - box.noteTop), 'the thread gives up the note\'s height').toBeLessThanOrEqual(1);
  expect(box.lastBottom, 'the last row clears the note').toBeLessThanOrEqual(box.noteTop + 1);
  expect(box.under, 'the thread stays at its bottom').toBeLessThanOrEqual(1);
  return box;
}

async function expectAtBottom(page: Page) {
  await expect.poll(async () => (await footGeometry(page)).under).toBeLessThanOrEqual(1);
}

/** A finger at the history's bottom moving up through `positions` px from the start (e.g. 80 then 20 is pulled back). */
async function pullPath(page: Page, cdp: CDPSession, positions: number[], held?: () => Promise<void>) {
  await thread(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  const box = (await thread(page).boundingBox())!;
  const x = box.x + box.width / 2;
  const from = box.y + box.height - 30;
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x, y, id: 0 }] });
  await touch('touchStart', from);
  for (const position of positions) await touch('touchMove', from - position);
  await held?.();
  await touch('touchEnd');
}

test('a pull up past the history\'s bottom watches a dead watch again: the reply shows as the host has it and streams on whole @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request);
  await fixture(request, 'mute', { id: 'seed-pi' });
  await fixture(request, 'emit', { id: 'seed-pi', event: delta('（第二段）') });
  // No visibility change, no error: the page stays where it was.
  await page.waitForTimeout(1_500);
  await expect(streaming(page)).not.toContainText('（第二段）');
  const cdp = await page.context().newCDPSession(page);
  // Let go short of 64 px: nothing.
  await pullUp(page, cdp, 40, async () => { await expect(indicator(page)).toContainText('继续上拉刷新'); });
  await page.waitForTimeout(800);
  await expect(streaming(page)).not.toContainText('（第二段）');
  // Past it: 「松开刷新」, and the release refreshes.
  await pullUp(page, cdp, 120, async () => { await expect(indicator(page)).toContainText('松开刷新'); });
  await expect(streaming(page)).toContainText('（第一段）（第二段）', { timeout: 10_000 });
  // It streams on, nothing doubled.
  await fixture(request, 'emit', { id: 'seed-pi', event: delta('（第三段）') });
  await expect(streaming(page)).toContainText('（第一段）（第二段）（第三段）');
  expect(await streaming(page).evaluate(el => el.textContent!.split('（第二段）').length - 1)).toBe(1);
  await expect(indicator(page)).not.toHaveAttribute('data-refreshing');
  // The top is the older rows' end: no pull-to-refresh indicator there on a phone.
  await expect(page.locator('.session-thread > .shell-pull')).toHaveCount(0);
});

test('an up-pull during recovery shows the connection state without starting a second watch @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request);
  const cdp = await page.context().newCDPSession(page);
  const watch = /\/api\/stream\/[\w-]+\/watch$/;
  const operation = /\/api\/stream\/[\w-]+\/(watch|close)$/;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let operations = 0;
  page.on('request', req => { if (operation.test(req.url())) operations++; });
  await page.route(watch, async route => {
    if (!route.request().postDataJSON().session) return route.continue();
    reached.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await fixture(request, 'drop', { id: 'seed-pi' });
    await reached.promise;
    const before = operations;
    await pullUp(page, cdp, 120, async () => {
      await expect(indicator(page)).toBeVisible({ timeout: 1_000 });
      await expect(indicator(page)).toHaveText('连接中…');
    });
    await expect(indicator(page)).toHaveText('连接中…');
    expect(operations).toBe(before);
    const close = page.waitForRequest(req => /\/api\/stream\/[\w-]+\/close$/.test(req.url()));
    await pullUp(page, cdp, 120, async () => {
      await expect(indicator(page)).toHaveText('松开刷新', { timeout: 1_000 });
      await expect(indicator(page)).toBeVisible();
    }, async () => {
      release.resolve();
      await expect(indicator(page)).toBeHidden();
    });
    await close;
  } finally { release.resolve(); }
});

test('a failed history refresh clears its indicator and the next up-pull reads again @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request);
  const cdp = await page.context().newCDPSession(page);
  const history = /\/api\/sessions\/seed-pi\?tail=\d+$/;
  const closeReached = Promise.withResolvers<void>();
  const closeRelease = Promise.withResolvers<void>();
  await page.route(/\/api\/stream\/[\w-]+\/close$/, async route => {
    closeReached.resolve();
    await closeRelease.promise;
    await route.continue();
  }, { times: 1 });
  const failedRead = page.waitForResponse(response => history.test(response.url()) && response.status() === 500);
  try {
    await pullUp(page, cdp, 120);
    await closeReached.promise;
    await expect(indicator(page)).toBeVisible();
    await expect(indicator(page)).toHaveText('正在刷新…');
    // The new watch can read history alongside the refresh; fail both reads so the refresh itself sees the 500.
    const failHistory = (route: Route) => route.fulfill({ status: 500, json: { error: '读取历史失败。' } });
    await page.route(history, failHistory);
    closeRelease.resolve();
    await failedRead;
    await expect(indicator(page)).not.toHaveAttribute('data-refreshing');
    await expect(indicator(page)).toBeHidden();
    await page.unroute(history, failHistory);
    const nextRead = page.waitForResponse(response => history.test(response.url()) && response.ok());
    await pullUp(page, cdp, 120, async () => {
      await expect(indicator(page)).toHaveText('松开刷新', { timeout: 1_000 });
      await expect(indicator(page)).toBeVisible();
    });
    await nextRead;
  } finally { closeRelease.resolve(); }
});

test('back online, or shown again from the back-forward cache, the page watches again by itself @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request);
  await fixture(request, 'mute', { id: 'seed-pi' });
  await fixture(request, 'emit', { id: 'seed-pi', event: delta('（离线时）') });
  await page.waitForTimeout(1_000);
  await expect(streaming(page)).not.toContainText('（离线时）');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(streaming(page)).toContainText('（第一段）（离线时）', { timeout: 10_000 });

  await fixture(request, 'mute', { id: 'seed-pi' });
  await fixture(request, 'emit', { id: 'seed-pi', event: delta('（缓存里）') });
  await page.waitForTimeout(1_000);
  await expect(streaming(page)).not.toContainText('（缓存里）');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(streaming(page)).toContainText('（离线时）（缓存里）', { timeout: 10_000 });
});

test('刷新页面 in the drawer\'s brand loads the page again, once, on the same host and session, whose run goes on @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request);
  const drawer = page.getByRole('complementary', { name: '会话导航' });
  const refresh = drawer.getByRole('button', { name: '刷新页面', exact: true });
  const loads: string[] = [];
  const commands: string[] = [];
  page.on('load', () => { loads.push(page.url()); });
  page.on('request', sent => { if (sent.method() === 'POST' && sent.url().endsWith('/api/agent/seed-pi')) commands.push(sent.postDataJSON().type); });
  const url = page.url();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await refresh.tap();
  await expect(streaming(page)).toContainText('（第一段）', { timeout: 20_000 });
  await expect(drawer).toBeHidden();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'seed-pi');
  await fixture(request, 'emit', { id: 'seed-pi', event: delta('（第二段）') });
  await expect(streaming(page)).toContainText('（第一段）（第二段）');
  expect(loads).toEqual([url]);
  // The session was read, not sent to and not stopped.
  expect(commands.filter(type => !type.startsWith('get_'))).toEqual([]);

  // From another page too, by the keyboard.
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await drawer.getByRole('button', { name: '工单入口' }).click();
  await expect(page.getByRole('navigation', { name: '工作分类' })).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await refresh.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => loads.length, { timeout: 20_000 }).toBe(2);
  await expect(drawer).toBeHidden();
  await expect(page.getByRole('navigation', { name: '工作分类' })).toBeVisible();
});

test('a phone\'s page loaded again whole comes back to the page it showed, 设置 to its list or its page; a later visit starts at the conversation @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request);
  const drawer = page.getByRole('complementary', { name: '会话导航' });
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const title = settings.locator('.pf-settings-head').getByRole('heading', { level: 2 });
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await drawer.getByRole('button', { name: '记忆', exact: true }).click();
  const memory = page.getByRole('main', { name: '记忆', exact: true });
  await expect(memory).toBeVisible();
  // 设置 covers the drawer, so its reload is the browser's or the app's own.
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await drawer.getByRole('button', { name: '设置', exact: true }).click();
  await expect(title).toHaveText('设置');
  await page.reload();
  await expect(title).toHaveText('设置', { timeout: 20_000 });
  await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '外观' }).click();
  await expect(title).toHaveText('外观');
  await page.reload();
  await expect(title).toHaveText('外观', { timeout: 20_000 });
  await settings.getByRole('button', { name: '返回设置列表', exact: true }).click();
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(memory).toBeVisible();
  // A new visit is no reload.
  await page.goto('about:blank');
  await page.goto('/');
  await expect(streaming(page)).toContainText('（第一段）', { timeout: 20_000 });
  await expect(memory).toHaveCount(0);
});

test('刷新页面 asks before it loses an unsent message: 取消 keeps it, 仍要刷新 loads the page @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request);
  const loads: string[] = [];
  page.on('load', () => { loads.push(page.url()); });
  const box = page.getByLabel('消息', { exact: true });
  await box.fill('还没发出的话');
  const drawer = page.getByRole('complementary', { name: '会话导航' });
  const refresh = drawer.getByRole('button', { name: '刷新页面', exact: true });
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await refresh.tap();
  const ask = page.getByRole('dialog', { name: '刷新页面？', exact: true });
  await expect(ask).toContainText('还没发出或保存，刷新后会丢：会话输入。');
  await ask.getByRole('button', { name: '取消', exact: true }).click();
  await expect(ask).toHaveCount(0);
  await page.getByRole('button', { name: '关闭会话导航', exact: true }).click({ position: { x: 380, y: 400 } });
  await expect(box).toHaveValue('还没发出的话');
  expect(loads).toEqual([]);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await refresh.tap();
  await ask.getByRole('button', { name: '仍要刷新', exact: true }).click();
  await expect.poll(() => loads.length, { timeout: 20_000 }).toBe(1);
  await expect(streaming(page)).toContainText('（第一段）', { timeout: 20_000 });
  await expect(ask).toHaveCount(0);
});

for (const app of [false, true]) test(app ? '刷新页面 asks once in the phone app, whose own reload never asks @phone-390-only'
  : '刷新页面 asks once: the browser adds no question of its own @phone-390-only', async ({ page, request }) => {
  if (app) await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeClient', { configurable: true, value: Object.freeze({
      platform: 'android', version: '0.1.0-test', onBack: () => () => undefined,
    }) });
  });
  await streamingReply(page, request);
  const asked: string[] = [];
  page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.accept(); });
  const box = page.getByLabel('消息', { exact: true });
  // Typed by hand: the browser asks only on a page the user acted on.
  const write = async (text: string) => { await box.tap(); await page.keyboard.type(text); await expect(box).toHaveValue(text); };
  await write('还没发出的话');
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '刷新页面', exact: true }).tap();
  const loaded = page.waitForEvent('load');
  await page.getByRole('dialog', { name: '刷新页面？', exact: true }).getByRole('button', { name: '仍要刷新', exact: true }).click();
  await loaded;
  expect(asked).toEqual([]);
  await expect(streaming(page)).toContainText('（第一段）', { timeout: 20_000 });
  await expect(box).toHaveValue('');
  await write('又写了一句');
  await page.reload();
  expect(asked).toEqual(app ? [] : ['beforeunload']);
});

test('刷新页面 asks before it loses a message that did not go or may not have gone @phone-390-only', async ({ page, request }) => {
  await fixture(request, 'reset', {});
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const drawer = page.getByRole('complementary', { name: '会话导航' });
  const ask = page.getByRole('dialog', { name: '刷新页面？', exact: true });
  for (const [name, session, status, body, words] of [
    ['Pi 历史', 'seed-pi', 409, { accepted: false, error: '主机拒绝了。' }, '未送达：'],
    ['Claude 历史', 'seed-claude', 502, { outcome: 'unknown', error: '回执丢失' }, '发送结果未知'],
  ] as const) {
    await page.route(url => url.pathname === `/api/agent/${session}`, route => route.request().postDataJSON()?.type === 'prompt'
      ? route.fulfill({ status, json: body }) : route.fallback());
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await drawer.getByTitle(name, { exact: true }).click();
    await expect(thread(page).getByText(`${name}回答`)).toBeVisible();
    await page.getByLabel('消息', { exact: true }).fill('这一句没送到');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const sent = thread(page).locator('article[data-pending]').filter({ hasText: '这一句没送到' });
    await expect(sent.getByRole('alert')).toContainText(words);
    await expect(page.getByLabel('消息', { exact: true })).toHaveValue('');
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await drawer.getByRole('button', { name: '刷新页面', exact: true }).tap();
    await expect(ask).toContainText('还没发出或保存，刷新后会丢：会话输入。');
    await ask.getByRole('button', { name: '仍要刷新', exact: true }).click();
    // The page loaded again holds neither: the next round starts clean.
    await expect(sent).toHaveCount(0, { timeout: 20_000 });
    await expect(drawer).toBeHidden();
    await expect(page.getByLabel('消息', { exact: true })).toBeEnabled({ timeout: 20_000 });
  }
});

test('the note at the history\'s foot takes room of its own: the last line stays whole @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request, true);
  const cdp = await page.context().newCDPSession(page);
  await thread(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expectAtBottom(page);
  const base = (await footGeometry(page)).height;
  const checkRest = async () => {
    await expect(indicator(page)).toBeHidden();
    await expect.poll(async () => (await footGeometry(page)).height, { message: 'the thread has its height back' }).toBe(base);
    await expectAtBottom(page);
  };
  // 1. A finger short of 64 px: the note is there, takes room, and goes when the finger lifts.
  await pullUp(page, cdp, 40, async () => {
    await expect(indicator(page)).toContainText('继续上拉刷新');
    await expectNoteTakesRoom(page);
  });
  await checkRest();
  // 2. Past 64 px: 「松开刷新」 takes room while held; the release refreshes and 「正在刷新…」 keeps the same room.
  const closeReached = Promise.withResolvers<void>();
  const closeRelease = Promise.withResolvers<void>();
  await page.route(/\/api\/stream\/[\w-]+\/close$/, async route => {
    closeReached.resolve();
    await closeRelease.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await pullUp(page, cdp, 120, async () => {
      await expect(indicator(page)).toHaveText('松开刷新');
      await expectNoteTakesRoom(page);
    });
    await closeReached.promise;
    await expect(indicator(page)).toHaveText('正在刷新…');
    await expectNoteTakesRoom(page);
  } finally { closeRelease.resolve(); }
  await checkRest();
  // 3. 「连接中…」 while the watch is back: the note takes room, then gives it back when the watch reconnects.
  const watch = /\/api\/stream\/[\w-]+\/watch$/;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(watch, async route => {
    if (!route.request().postDataJSON().session) return route.continue();
    reached.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await fixture(request, 'drop', { id: 'seed-pi' });
    await reached.promise;
    await expect(indicator(page)).toHaveText('连接中…', { timeout: 10_000 });
    await expectNoteTakesRoom(page);
  } finally { release.resolve(); }
  await checkRest();
});

test('a pull on a long history is not dropped as the note grows @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request, true);
  const cdp = await page.context().newCDPSession(page);
  // Every touchmove records how far the thread stands from its bottom in the page itself, after the event was handled.
  await page.evaluate(() => {
    const distances: number[] = [];
    Object.assign(window, { __pullDistances: distances });
    window.addEventListener('touchmove', () => {
      const el = document.querySelector<HTMLElement>('.session-thread')!;
      distances.push(el.scrollHeight - el.scrollTop - el.clientHeight);
    });
  });
  let refreshes = 0;
  page.on('request', req => { if (/\/api\/stream\/[\w-]+\/close$/.test(req.url())) refreshes++; });
  await thread(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  const box = (await thread(page).boundingBox())!;
  const x = box.x + box.width / 2;
  const from = box.y + box.height - 30;
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x, y, id: 0 }] });
  // Twelve moves of 10 px, back to back: no wait for the page and no assertion between them.
  await touch('touchStart', from);
  for (let step = 1; step <= 12; step++) await touch('touchMove', from - 10 * step);
  await expect(indicator(page)).toHaveText('松开刷新');
  await touch('touchEnd');
  await expect(indicator(page)).toBeHidden({ timeout: 10_000 });
  expect(refreshes, 'the release refreshes exactly once').toBe(1);
  const distances = await page.evaluate(() => (window as unknown as { __pullDistances: number[] }).__pullDistances);
  expect(distances.length, 'touchmove events were seen by the page').toBeGreaterThan(0);
  expect(Math.max(...distances), 'every touchmove saw the thread at its bottom').toBeLessThanOrEqual(1);
  await expectAtBottom(page);
});

test('the note moves nothing for a reader further up @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request, true);
  const watch = /\/api\/stream\/[\w-]+\/watch$/;
  let reached = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  await page.route(watch, async route => {
    if (!route.request().postDataJSON().session) return route.continue();
    reached.resolve();
    await release.promise;
    await route.continue();
  });
  const scrollUp = async (under: number) => {
    await thread(page).evaluate(async (el, distance) => {
      el.scrollTop = el.scrollHeight - el.clientHeight - distance;
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, under);
  };
  const anchor = () => page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('.session-thread')!;
    const top = list.getBoundingClientRect().top;
    const rows = [...list.querySelectorAll<HTMLElement>('.session-message')];
    const row = rows.find(item => item.getBoundingClientRect().top >= top - 1) ?? rows.at(-1)!;
    return { key: row.dataset.messageKey!, top: row.getBoundingClientRect().top };
  });
  const showConnecting = async () => {
    reached = Promise.withResolvers();
    release = Promise.withResolvers();
    await fixture(request, 'drop', { id: 'seed-pi' });
    await reached.promise;
    await expect(indicator(page)).toHaveText('连接中…', { timeout: 10_000 });
  };
  try {
    // A reader about 100 px above the bottom (over 80, under a quarter of the thread): the note leaves their row where it was.
    await scrollUp(100);
    const read = await anchor();
    await showConnecting();
    expect((await footGeometry(page)).noteHeight, 'the note is shown').toBeGreaterThan(0);
    const after = await page.evaluate(key => [...document.querySelectorAll<HTMLElement>('.session-message')]
      .find(row => row.dataset.messageKey === key)!.getBoundingClientRect().top, read.key);
    expect(Math.abs(after - read.top), 'the row being read did not move').toBeLessThanOrEqual(1);
    release.resolve();
    await expect(indicator(page)).toBeHidden({ timeout: 10_000 });
    const gone = await page.evaluate(key => [...document.querySelectorAll<HTMLElement>('.session-message')]
      .find(row => row.dataset.messageKey === key)!.getBoundingClientRect().top, read.key);
    expect(Math.abs(gone - read.top), 'the row being read did not move when the note went').toBeLessThanOrEqual(1);
    // A reader about 60 px above the bottom (under 80, still counted as at the bottom): the note brings them to the bottom.
    await scrollUp(60);
    await showConnecting();
    await expect.poll(async () => (await footGeometry(page)).under, { message: 'brought to the bottom' }).toBeLessThanOrEqual(1);
    expect((await footGeometry(page)).noteHeight).toBeGreaterThan(0);
  } finally { release.resolve(); }
});

test('a pull taken back gives the line back @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request, true);
  const cdp = await page.context().newCDPSession(page);
  let refreshes = 0;
  page.on('request', req => { if (/\/api\/stream\/[\w-]+\/close$/.test(req.url())) refreshes++; });
  await thread(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expectAtBottom(page);
  const base = (await footGeometry(page)).height;
  const checkRest = async () => {
    await expect(indicator(page)).toBeHidden();
    await expect.poll(async () => (await footGeometry(page)).height, { message: 'the thread has its height back' }).toBe(base);
    await expectAtBottom(page);
    expect(refreshes, 'no refresh').toBe(0);
  };
  // Pulled up and taken back before lifting.
  await pullPath(page, cdp, [80, 20], async () => {
    await expect(indicator(page)).toContainText('继续上拉刷新');
    const box = await footGeometry(page);
    expect(box.noteHeight, 'the note is shown').toBeGreaterThan(0);
    expect(box.height, 'the thread makes room as the note appears').toBeLessThan(base);
  });
  await checkRest();
  // 40 px is short of the 64 px threshold.
  await pullPath(page, cdp, [40], async () => {
    await expect(indicator(page)).toContainText('继续上拉刷新');
    const box = await footGeometry(page);
    expect(box.noteHeight, 'the note is shown').toBeGreaterThan(0);
    expect(box.height, 'the thread makes room as the note appears').toBeLessThan(base);
  });
  await checkRest();
});


// While a session reconnects, a reader scrolling through the quarter-screen line where 「连接中…」 comes and goes
// sees the note come once on the way down and go once on the way up: the note's own line must not change the measure.
test('the 连接中… note comes once and goes once as a reader scrolls through its line @phone-390-only', async ({ page, request }) => {
  await streamingReply(page, request, true);
  const watch = /\/api\/stream\/[\w-]+\/watch$/;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(watch, async route => {
    if (!route.request().postDataJSON().session) return route.continue();
    reached.resolve();
    await release.promise;
    await route.continue();
  });
  const shownAt = (top: number) => thread(page).evaluate(async (el, value) => {
    el.scrollTop = value;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    return document.querySelector<HTMLElement>('.shell-pull[data-edge="bottom"]')!.getBoundingClientRect().height > 0;
  }, top);
  const changes = (seen: boolean[]) => seen.filter((shown, n) => n > 0 && shown !== seen[n - 1]).length;
  try {
    const end = await thread(page).evaluate(el => el.scrollHeight - el.clientHeight);
    expect(await shownAt(end - 260)).toBe(false);
    await fixture(request, 'drop', { id: 'seed-pi' });
    await reached.promise;
    await page.waitForTimeout(1500);
    const down: boolean[] = [], up: boolean[] = [];
    for (let under = 260; under >= 60; under -= 4) down.push(await shownAt(end - under));
    for (let under = 60; under <= 260; under += 4) up.push(await shownAt(end - under));
    expect(down.at(-1), 'near the bottom the note shows').toBe(true);
    expect(up.at(-1), 'far up it does not').toBe(false);
    expect(changes(down), 'on the way down the note comes once').toBe(1);
    expect(changes(up), 'on the way up the note goes once').toBe(1);
  } finally { release.resolve(); }
});
