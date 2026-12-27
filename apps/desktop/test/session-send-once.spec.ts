// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/pending-send.ts, packages/contract/src/wire/client/wire.ts, packages/session/src/host.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

// A message the user sent shows once, after the answer before it, whichever way it went: a plain send, a steer into a
// running turn, or one refused by Claude's own turn and sent when it ended. The page's stream may run behind the history
// (a proxy buffering it): a read that already holds the message must not leave a second, live copy — the host names
// the history row of each live message and the send a user message echoes, and the page merges by those, not by text
// or time. A picture sent with it changes nothing.
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const state = (page: Page) => page.locator('.session-state');
const copies = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const post = async (request: APIRequestContext, path: string, data: object) =>
  expect((await request.post(path, { data })).ok()).toBe(true);
const release = (request: APIRequestContext) => post(request, '/__fixture/release', { id: 'seed-claude' });
/**
 * The held live echo goes out, then a reply delta: once the page shows the delta it has handled the echo (one stream,
 * in order), so a count taken then is not one from before the echo arrived.
 */
async function flush(page: Page, request: APIRequestContext, mark: string) {
  await post(request, '/__fixture/lag-flush', { id: 'seed-claude' });
  await post(request, '/__fixture/emit', { id: 'seed-claude',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: mark } } });
  await expect(page.locator('[data-streaming]')).toContainText(mark);
}

async function openClaude(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(thread(page).getByText('Claude 历史回答', { exact: true })).toBeVisible();
}

/** Where `text`'s article stands among the conversation's articles. */
async function position(page: Page, text: string) {
  const texts = await thread(page).getByRole('article').allInnerTexts();
  return texts.findIndex(item => item.includes(text));
}

/** The message shows once, after `answer`; the turn it started ends; it still shows once, and once after a reload. */
async function expectOnce(page: Page, request: APIRequestContext, text: string, answer: string) {
  expect(await copies(page, text).count()).toBe(1);
  expect(await position(page, text)).toBeGreaterThan(await position(page, answer));
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await expect(copies(page, text)).toHaveCount(1);
  expect(await position(page, text)).toBeGreaterThan(await position(page, answer));
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(thread(page).getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await expect(copies(page, text)).toHaveCount(1);
  expect(await position(page, text)).toBeGreaterThan(await position(page, answer));
}

// Each case's own budget: a shared, loaded machine (BRIEF: every case states its timeout).
test.describe.configure({ timeout: 60_000 });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: { lagEcho: true } })).ok()).toBe(true);
});

test('a plain send shows once when the history holds it before the stream does', async ({ page, request }) => {
  await openClaude(page);
  await composer(page).fill('普通发送的消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  // The turn's start makes the page read the history, which holds the message; its live echo comes after.
  await expect(copies(page, '普通发送的消息')).toHaveCount(1);
  await flush(page, request, '已接上');
  await expectOnce(page, request, '普通发送的消息', 'Claude 历史回答');
});

test('a message sent with a picture shows once, its picture with it', async ({ page, request }) => {
  await openClaude(page);
  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
  await composer(page).fill('带图的消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await flush(page, request, '已接上');
  expect(await copies(page, '带图的消息').getByRole('img').count()).toBe(1);
  await expectOnce(page, request, '带图的消息', 'Claude 历史回答');
});

test('a steer into a running turn shows once, after the answer before it', async ({ page, request }) => {
  await openClaude(page);
  await composer(page).fill('先跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await flush(page, request, '第一轮');
  const answer = { role: 'assistant', content: [{ type: 'text', text: '上一轮的中间回答' }], timestamp: Date.now() };
  await post(request, '/__fixture/emit', { id: 'seed-claude', event: { type: 'message_end', message: answer }, history: answer });
  await expect(copies(page, '上一轮的中间回答')).toHaveCount(1);
  await composer(page).fill('插一句话');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(composer(page)).toHaveValue('');
  // Taken in: the history holds it at once, the stream after.
  await expect(copies(page, '插一句话')).toHaveCount(1);
  await flush(page, request, '已接上');
  await expectOnce(page, request, '插一句话', '上一轮的中间回答');
});

test('a message refused by Claude\'s own turn and sent when it ended shows once, after that turn\'s answer', async ({ page, request }) => {
  await openClaude(page);
  await composer(page).fill('用后台任务跑一下');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await flush(page, request, '第一轮');
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await post(request, '/__fixture/emit', { id: 'seed-claude', event: { type: 'agent_start' } });
  await expect(state(page)).toHaveText('运行中');
  await composer(page).fill('等这一轮结束再发');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  const waiting = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '等这一轮结束再发' });
  await expect(waiting).toHaveAttribute('data-state', 'held');
  await expect(waiting.getByRole('status')).toHaveCount(0);
  const own = { role: 'assistant', content: [{ type: 'text', text: '自行发起这一轮的回答' }], timestamp: Date.now() };
  await post(request, '/__fixture/release', { id: 'seed-claude', reply: own });
  // The turn ended: the message goes as the next prompt; the history holds it before the stream does.
  await expect(state(page)).toHaveText('运行中');
  await expect(copies(page, '等这一轮结束再发')).toHaveCount(1);
  // 运行中 and the row hold before the message leaves the page; only the host's answer to it writes 流式.
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await flush(page, request, '已接上');
  await expectOnce(page, request, '等这一轮结束再发', '自行发起这一轮的回答');
});
