// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/SendQueueList.tsx, apps/client/src/renderer/send-queue.ts, apps/client/src/renderer/pending-send.ts, apps/client/src/renderer/session-view.css, apps/client/src/shared/pi-web.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Request } from '@playwright/test';

// One list of what the user sent and the session has not taken in yet, above the composer, in the order sent. A message
// the idle session can take goes at once, at the end of the conversation, with no list. A steer the host took waits there as
// 「已收到，等待处理」 until the runtime echoes it; a message for after the turn (Claude's own turn, a Claude follow-up) as 「本轮结束后发送」;
// each goes once, in order, and leaves the list when the conversation shows it. A reload keeps the list; a row not sent
// yet can be cancelled or recalled into the composer.
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const state = (page: Page) => page.locator('.session-state');
const list = (page: Page) => page.getByRole('region', { name: '待发送', exact: true });
const row = (page: Page, text: string) => list(page).getByRole('listitem').filter({ hasText: text });
const copies = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });

const post = async (request: APIRequestContext, path: string, data: object) =>
  expect((await request.post(path, { data })).ok()).toBe(true);
const release = (request: APIRequestContext, id = 'seed-claude') => post(request, '/__fixture/release', { id });

/** What the page posts to session `id`: each message's text, how it went and its request ID, in order. */
function watchSends(page: Page, id: string) {
  const seen: { text: string; as: string; requestId: string }[] = [];
  page.on('request', (sent: Request) => {
    if (sent.method() !== 'POST' || !new RegExp(`/api/agent/${id}$`).test(sent.url())) return;
    const body = sent.postDataJSON() as { type?: string; message?: string; streamingBehavior?: string } | null;
    if (body?.type === 'prompt' && body.message) {
      seen.push({ text: body.message, as: body.streamingBehavior ?? 'prompt', requestId: sent.headers()['idempotency-key'] ?? '' });
    }
  });
  return seen;
}

async function open(page: Page, name: RegExp, answer: string) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
  await expect(thread(page).getByText(answer, { exact: true })).toBeVisible();
}

/** A turn of the user's ends; then Claude starts one of its own (background work woke it). */
async function ownTurn(page: Page, request: APIRequestContext) {
  await composer(page).fill('先跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await post(request, '/__fixture/emit', { id: 'seed-claude', event: { type: 'agent_start' } });
  await expect(state(page)).toHaveText('运行中');
}

test.describe.configure({ timeout: 60_000 });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a message to the idle session goes at once, at the end of the conversation, with no list', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const { promise: held, resolve: go } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-claude$/, async route => {
    if (route.request().postDataJSON()?.type === 'prompt') await held;
    return route.fallback();
  });
  await composer(page).fill('直接发出');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(copies(page, '直接发出').getByRole('status')).toHaveText('正在发送…');
  await expect(list(page)).toHaveCount(0);
  go();
  await expect(state(page)).toHaveText('运行中');
  await expect(copies(page, '直接发出')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request);
});

test('a steer waits in the list as 「已收到，等待处理」 until Claude echoes it, then shows once in the conversation', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const sends = watchSends(page, 'seed-claude');
  await composer(page).fill('跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  // Claude takes the steer into its queue at once and echoes it only when it starts on it (adapters/claude.ts).
  await page.route(/\/api\/agent\/seed-claude$/, route => route.request().postDataJSON()?.streamingBehavior
    ? route.fulfill({ json: { success: true, data: null } }) : route.fallback());
  await composer(page).fill('顺便看一下日志');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(composer(page)).toHaveValue('');
  await expect(row(page, '顺便看一下日志').getByRole('status')).toHaveText('已收到，等待处理');
  // On its way to Claude: nothing to take back.
  await expect(row(page, '顺便看一下日志').getByRole('button')).toHaveCount(0);
  await expect(copies(page, '顺便看一下日志')).toHaveCount(0);

  const steer = sends.find(item => item.text === '顺便看一下日志')!;
  const echo = { role: 'user', content: [{ type: 'text', text: '顺便看一下日志' }], requestId: steer.requestId };
  await post(request, '/__fixture/emit', { id: 'seed-claude', event: { type: 'message_end', message: echo }, history: echo });
  await expect(list(page)).toHaveCount(0);
  await expect(copies(page, '顺便看一下日志')).toHaveCount(1);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await expect(copies(page, '顺便看一下日志')).toHaveCount(1);
  expect(sends.map(item => [item.text, item.as])).toEqual([['跑一轮', 'prompt'], ['顺便看一下日志', 'steer']]);
});

test('Pi: a follow-up waits as 「后续消息 · 等本轮结束」 until Pi takes it in', async ({ page, request }) => {
  await open(page, /^Pi 历史/, 'Pi 历史回答');
  const sends = watchSends(page, 'seed-pi');
  await composer(page).fill('跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await page.route(/\/api\/agent\/seed-pi$/, route => route.request().postDataJSON()?.streamingBehavior
    ? route.fulfill({ json: { success: true, data: null } }) : route.fallback());
  await composer(page).fill('完了再总结');
  await page.getByRole('button', { name: '后续消息', exact: true }).click();
  await expect(row(page, '完了再总结').getByRole('status')).toHaveText('后续消息 · 等本轮结束');
  const followUp = sends.find(item => item.text === '完了再总结')!;
  expect(followUp.as).toBe('followUp');
  const echo = { role: 'user', content: [{ type: 'text', text: '完了再总结' }], requestId: followUp.requestId };
  await post(request, '/__fixture/emit', { id: 'seed-pi', event: { type: 'message_end', message: echo }, history: echo });
  await expect(list(page)).toHaveCount(0);
  await expect(copies(page, '完了再总结')).toHaveCount(1);
  await release(request, 'seed-pi');
});

test('in Claude\'s own turn a steer and a follow-up both wait for its end, then go in the order sent, once each', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const sends = watchSends(page, 'seed-claude');
  await ownTurn(page, request);
  await composer(page).fill('第一条引导');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(row(page, '第一条引导').getByRole('status')).toHaveText('本轮结束后发送');
  // Claude has no follow-up queue of its own: the page keeps it for the turn's end.
  await composer(page).fill('第二条后续');
  await page.getByRole('button', { name: '后续消息', exact: true }).click();
  await expect(row(page, '第二条后续').getByRole('status')).toHaveText('等前一条发出');
  await expect(page.getByRole('alert')).toHaveCount(0);

  await release(request);
  // The first goes as the next prompt, at the end of the conversation; the follow-up waits for that turn's end.
  await expect(state(page)).toHaveText('运行中');
  await expect(copies(page, '第一条引导')).toHaveCount(1);
  await expect(row(page, '第二条后续').getByRole('status')).toHaveText('本轮结束后发送');
  await release(request);
  await expect(copies(page, '第二条后续')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.text !== '先跑一轮').map(item => [item.text, item.as]))
    .toEqual([['第一条引导', 'steer'], ['第一条引导', 'prompt'], ['第二条后续', 'prompt']]);
  expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
});

test('a steer the host refuses as its turn ends (409 turn-ended) waits for the end and goes as the next prompt, once', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const sends = watchSends(page, 'seed-claude');
  await composer(page).fill('跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  // The turn ended on the host just before the steer reached it.
  const { promise: held, resolve: answer } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-claude$/, async route => {
    if (!route.request().postDataJSON()?.streamingBehavior) return route.fallback();
    await held;
    return route.fulfill({ status: 409, json: { error: 'The session cannot accept a message during this turn.', accepted: false, reason: 'turn-ended' } });
  });
  await composer(page).fill('刚好晚了一步');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(row(page, '刚好晚了一步').getByRole('status')).toHaveText('正在发送…');
  answer();
  await expect(row(page, '刚好晚了一步').getByRole('status')).toHaveText('本轮结束后发送');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await release(request);
  await expect(copies(page, '刚好晚了一步')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.text === '刚好晚了一步').map(item => item.as)).toEqual(['steer', 'prompt']);
});

test('a reload keeps the list as it was and sends nothing twice', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const sends = watchSends(page, 'seed-claude');
  await ownTurn(page, request);
  for (const text of ['刷新前一', '刷新前二']) {
    await composer(page).fill(text);
    await page.getByRole('button', { name: '引导', exact: true }).click();
    await expect(row(page, text)).toHaveCount(1);
  }
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(state(page)).toHaveText('运行中');
  await expect(list(page).getByRole('listitem')).toHaveText([/刷新前一.*本轮结束后发送/, /刷新前二.*等前一条发出/]);
  await release(request);
  await expect(copies(page, '刷新前一')).toHaveCount(1);
  await expect(copies(page, '刷新前二')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.as === 'prompt' && item.text.startsWith('刷新前')).map(item => item.text)).toEqual(['刷新前一']);
  expect(sends.filter(item => item.text === '刷新前二').map(item => item.as)).toEqual(['steer']);
});

test('a row not sent yet can be recalled into the composer or cancelled; neither goes', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const sends = watchSends(page, 'seed-claude');
  await ownTurn(page, request);
  for (const text of ['撤回这条', '取消这条']) {
    await composer(page).fill(text);
    await page.getByRole('button', { name: '引导', exact: true }).click();
    await expect(row(page, text)).toHaveCount(1);
  }
  await composer(page).fill('正在写的');
  await row(page, '撤回这条').getByRole('button', { name: '撤回', exact: true }).click();
  await expect(composer(page)).toHaveValue('撤回这条\n\n正在写的');
  await expect(row(page, '取消这条').getByRole('status')).toHaveText('本轮结束后发送');
  await row(page, '取消这条').getByRole('button', { name: '取消', exact: true }).click();
  await expect(list(page)).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.as === 'prompt' && item.text !== '先跑一轮')).toEqual([]);
});
