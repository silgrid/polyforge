// carries: packages/ui/src/session/live/link.ts, packages/ui/src/session/useSessionPane.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { advanceClock, installFakeClock, stepListPoll } from './page-requests.ts';

test.describe.configure({ timeout: 90_000 });
const id = 'seed-pi';
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const post = async (request: APIRequestContext, path: string, data: object) => expect((await request.post(`/__fixture/${path}`, { data: { id, ...data } })).ok()).toBe(true);
const says = (role: string, text: string) => ({ role, content: [{ type: 'text', text }], timestamp: Date.now() });
const letter = (request: APIRequestContext) => post(request, 'emit', { event: { type: 'agent_start' }, history: says('user', '别的会话来信') });
const pageNow = (page: Page) => page.evaluate(() => Date.now());

async function openIdle(page: Page, request: APIRequestContext) {
  await installFakeClock(page);
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await signIn(page);
  const asked = { history: 0, status: 0, watch: 0 };
  page.on('request', sent => {
    const { pathname } = new URL(sent.url());
    if (pathname === `/api/sessions/${id}` && sent.method() === 'GET') asked.history++;
    if (pathname === `/api/agent/${id}/lease`) asked.status++;
    if (/^\/api\/stream\/[\w-]+\/watch$/.test(pathname) && sent.postDataJSON().session === id) asked.watch++;
  });
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
  await stepListPoll(page);
  return asked;
}

test('a turn another session\'s letter opens in an idle session shows within seconds', async ({ page, request }) => {
  const asked = await openIdle(page, request);
  const started = await pageNow(page);
  await letter(request);
  await stepListPoll(page);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(thread(page).getByText('别的会话来信')).toBeVisible();
  expect(await pageNow(page) - started).toBeLessThanOrEqual(8_000);
  await expect.poll(() => asked.watch).toBe(1);
  await advanceClock(page, 1_000);
  expect(asked.history).toBe(2);
});

test('one that begins and ends while the page reads what an outage hid shows once it has', async ({ page, request }) => {
  await openIdle(page, request);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const gate = Promise.withResolvers<void>();
  let held = 0;
  await page.route(new RegExp(`/api/sessions/${id}\\?`), async route => {
    const answer = await route.fetch();
    held++;
    if (held === 1) await gate.promise;
    await route.fulfill({ response: answer });
  });
  await post(request, 'mute', {});
  await post(request, 'release', { reply: says('assistant', '第一轮答完') });
  await request.post('/__fixture/drop', { data: { failures: 1 } });
  await advanceClock(page, 2_000, { heartbeat: null });
  await expect.poll(() => held, { timeout: 20_000 }).toBe(1);
  await letter(request);
  await post(request, 'release', { reply: says('assistant', '断线时答完') });
  await stepListPoll(page);
  await stepListPoll(page);
  gate.resolve();
  await expect(thread(page).getByText('断线时答完')).toBeVisible({ timeout: 8_000 });
});

test('one that begins and ends between two reads of the list shows too', async ({ page, request }) => {
  await openIdle(page, request);
  const started = await pageNow(page);
  let lists = 0;
  page.on('request', sent => { if (new URL(sent.url()).pathname === '/api/sessions') lists++; });
  await letter(request);
  await post(request, 'release', { reply: says('assistant', '很快答完') });
  expect(lists).toBe(0);
  await stepListPoll(page);
  await expect(thread(page).getByText('很快答完')).toBeVisible();
  expect(await pageNow(page) - started).toBeLessThanOrEqual(8_000);
  await expect(page.locator('.session-state')).toHaveText('空闲');
});

test('one that ends at once and leaves work in the background shows too', async ({ page, request }) => {
  const asked = await openIdle(page, request);
  const started = await pageNow(page);
  await letter(request);
  await post(request, 'background', { task: { taskId: 'a1b2c3d4', kind: 'shell', label: '跑测试', status: 'running', startedAt: Date.now() } });
  await post(request, 'release', { reply: says('assistant', '测试在后台跑') });
  expect(asked.status).toBe(1);
  await stepListPoll(page);
  await expect(thread(page).getByText('测试在后台跑')).toBeVisible();
  expect(await pageNow(page) - started).toBeLessThanOrEqual(8_000);
  await expect.poll(() => asked.watch).toBe(1);
});

test('a session at rest is read once and asked no more often, also after a turn of its own', async ({ page, request }) => {
  const asked = await openIdle(page, request);
  await stepListPoll(page);
  await stepListPoll(page);
  expect(asked).toEqual({ history: 1, status: 1, watch: 0 });
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await post(request, 'release', {});
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await advanceClock(page, 500);
  const { history } = asked;
  await stepListPoll(page);
  await stepListPoll(page);
  expect(asked).toMatchObject({ history, watch: 1 });
});

test('a turn opened externally after abort reopens the stream and shows live text', async ({ page, request }) => {
  const asked = await openIdle(page, request);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await page.request.post(`/api/agent/${id}`, { data: { type: 'abort' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('已暂停');
  const watchesAfterStop = asked.watch;
  await letter(request);
  await post(request, 'emit', { event: { type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } } });
  await post(request, 'emit', { event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '恢复后的流式' },
  } });
  await stepListPoll(page);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(() => asked.watch).toBe(watchesAfterStop + 1);
  await expect(thread(page).getByText('恢复后的流式')).toBeVisible();
  await post(request, 'emit', { event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '输出' },
  } });
  await expect(thread(page).getByText('恢复后的流式输出')).toBeVisible();
});

test('a stopped session stays paused and does not reopen the stream when no new turn starts', async ({ page, request }) => {
  const asked = await openIdle(page, request);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await page.request.post(`/api/agent/${id}`, { data: { type: 'abort' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('已暂停');
  const watchesAfterStop = asked.watch;
  await stepListPoll(page);
  await stepListPoll(page);
  await expect(page.locator('.session-state')).toHaveText('已暂停');
  expect(asked.watch).toBe(watchesAfterStop);
});
