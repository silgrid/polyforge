// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/pending-send.ts, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page, Route } from '@playwright/test';
import { openComposerSession } from './composer-layout.ts';
import { signIn } from './page-fixture.ts';

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const message = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const queue = (page: Page) => page.getByRole('region', { name: '待发送', exact: true });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const sendButton = (page: Page) => page.getByRole('button', { name: '发送', exact: true });
const isPrompt = (route: Route) => route.request().method() === 'POST' && route.request().postDataJSON()?.type === 'prompt';
async function expectAbove(above: Locator, below: Locator) {
  const [top, bottom] = [await above.boundingBox(), await below.boundingBox()];
  expect(top).not.toBeNull();
  expect(bottom).not.toBeNull();
  expect(top!.y + top!.height).toBeLessThanOrEqual(bottom!.y + 1);
}

const notePath = '.polyforge-attachments/0b5f1a2c-1d2e-4f3a-8b9c-0d1e2f3a4b5c-note.txt';
async function routeUpload(page: Page) {
  await page.route(/\/api\/sessions\/seed-pi\/uploads\?/, route => route.fulfill({ json: { path: notePath } }));
}

async function prompts(request: APIRequestContext) {
  const trace: { type?: string }[] = await (await request.get('/__fixture/trace')).json();
  return trace.filter(entry => entry.type === 'prompt').length;
}

async function openPi(page: Page) {
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
}

async function holdPrompts(page: Page) {
  const { promise, resolve } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (isPrompt(route)) await promise;
    return route.fallback();
  });
  return resolve;
}

test.describe.configure({ timeout: 60_000 });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('发送 empties the composer at once and shows the message with 正在发送… under it, then once when the host echoes it', async ({ page, request }) => {
  await openPi(page);
  const release = await holdPrompts(page);
  await composer(page).fill('先看一下配置');
  await sendButton(page).click();
  await expect(composer(page)).toHaveValue('');
  const sent = message(page, '先看一下配置');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  await expect(queue(page)).toHaveCount(0);
  await expect(page.locator('.session-state')).not.toHaveText('正在发送…');
  await composer(page).fill('第二条');
  await expect(composer(page)).toHaveValue('第二条');
  await expect(sendButton(page)).toBeEnabled();
  release();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('status')).toHaveCount(0);
  await expect(queue(page)).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(sent).toHaveCount(1);
  await expect(composer(page)).toHaveValue('第二条');
  await expect(sendButton(page)).toBeEnabled();
  expect(await prompts(request)).toBe(1);
});

test('a refused message keeps its text under the reason: 重试 sends it once, 改后重发 puts it back in the composer', async ({ page, request }) => {
  await openPi(page);
  let refuse = true;
  await page.route(/\/api\/agent\/seed-pi$/, route => isPrompt(route) && refuse
    ? route.fulfill({ status: 409, json: { error: '运行时正忙，请稍后再发。', accepted: false } }) : route.fallback());
  await composer(page).fill('被拒的消息');
  await sendButton(page).click();
  await expect(composer(page)).toHaveValue('');
  const sent = message(page, '被拒的消息');
  await expect(sent.getByRole('alert')).toContainText('运行时正忙，请稍后再发。');
  await expect(sendButton(page)).toBeDisabled();

  refuse = false;
  await sent.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('alert')).toHaveCount(0);
  expect(await prompts(request)).toBe(1);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');

  refuse = true;
  await composer(page).fill('改一下再发');
  await sendButton(page).click();
  const again = message(page, '改一下再发');
  await expect(again.getByRole('alert')).toBeVisible();
  await again.getByRole('button', { name: '改后重发', exact: true }).click();
  await expect(again).toHaveCount(0);
  await expect(composer(page)).toHaveValue('改一下再发');
  await expect(sendButton(page)).toBeEnabled();
});

test('a message the runtime never took in (it failed to start) stays with the reason and 重试, its text not lost', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { startFails: true } })).ok()).toBe(true);
  await openPi(page);
  await composer(page).fill('启动失败时的消息');
  await sendButton(page).click();
  const sent = message(page, '启动失败时的消息');
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('status')).toHaveCount(0);
  expect((await request.post('/__fixture/start-failed', { data: { id: 'seed-pi', error: 'Runtime could not start.' } })).ok()).toBe(true);
  await expect(sent.getByRole('alert')).toContainText('未送达：Runtime could not start.');
  await expect(composer(page)).toHaveValue('');

  await sent.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('alert')).toHaveCount(0);
  expect(await prompts(request)).toBe(2);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});

test('a turn that ends cleanly without echoing the message (Pi runs /compact so) takes it as gone, not failed', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { startFails: true } })).ok()).toBe(true);
  await openPi(page);
  await composer(page).fill('/compact 只留结论');
  await sendButton(page).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const sent = thread(page).locator('article[data-pending]');
  await expect(sent).toHaveCount(1);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(sent).toHaveCount(0);
  await expect(thread(page).getByRole('alert')).toHaveCount(0);
  await expect(sendButton(page)).toBeDisabled();
  await composer(page).fill('下一条');
  await expect(sendButton(page)).toBeEnabled();
});

test('an outcome the host never answered says so under the message; 刷新核对 finds it in the history or offers 重试', async ({ page, request }) => {
  await openPi(page);
  let garble = true;
  await page.route(/\/api\/agent\/seed-pi$/, route => isPrompt(route) && garble
    ? route.fulfill({ status: 502, json: { error: 'bad gateway' } }) : route.fallback());
  await composer(page).fill('结果未知的消息');
  await sendButton(page).click();
  const sent = message(page, '结果未知的消息');
  await expect(sent.getByRole('alert')).toContainText('发送结果未知');
  await sent.getByRole('button', { name: '刷新核对', exact: true }).click();
  await expect(sent.getByRole('alert')).toContainText('历史里没有这条消息');
  garble = false;
  await sent.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(sent).toHaveCount(1);
  expect(await prompts(request)).toBe(1);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});

test('the hint of an empty session goes with the first message, and stays away when that does not arrive', async ({ page }) => {
  await page.route(/\/api\/sessions\/seed-pi\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: { hasMore: false, entryIds: [], messages: [] } } }));
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const hint = thread(page).getByText('开启一段新对话。', { exact: true });
  await expect(hint).toBeVisible();
  const { promise: held, resolve: refuse } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (!isPrompt(route)) return route.fallback();
    await held;
    return route.fulfill({ status: 409, json: { error: '运行时正忙，请稍后再发。', accepted: false } });
  });
  await composer(page).fill('你好');
  await sendButton(page).click();
  const sent = message(page, '你好');
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  await expect(hint).toHaveCount(0);
  refuse();
  await expect(sent.getByRole('alert')).toContainText('运行时正忙');
  await expect(hint).toHaveCount(0);
});

test('a picture sent with the message stays above the words and a file below them, at once and after the echo', async ({ page }) => {
  await openPi(page);
  await routeUpload(page);
  const release = await holdPrompts(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.session-attachments input[type=file]').setInputFiles([
    { name: 'dot.png', mimeType: 'image/png', buffer: png },
    { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('记录') },
  ]);
  await composer(page).fill('看这个点');
  await sendButton(page).click();
  const sent = message(page, '看这个点');
  const pendingImages = sent.getByRole('list', { name: '待发送的图片' });
  const historyImages = sent.getByRole('list', { name: '消息图片' });
  const body = sent.locator('.session-message-body');
  const files = sent.getByRole('list', { name: '消息附件' });
  await expect(pendingImages.getByRole('img')).toHaveCount(1);
  await expect(files).toHaveCount(1);
  await expectAbove(pendingImages, body);
  await expectAbove(body, files);
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  await expect(page.locator('.session-attachments').getByRole('listitem')).toHaveCount(0);
  release();
  await expect(sent).toHaveCount(1);
  await expect(historyImages).toHaveCount(1);
  await expect(pendingImages).toHaveCount(0);
  await expectAbove(historyImages, body);
  await expectAbove(body, files);
});

test('a message with only a picture has no empty text card before or after the echo', async ({ page }) => {
  await openPi(page);
  const release = await holdPrompts(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
  await sendButton(page).click();
  const pending = thread(page).locator('article[data-pending]');
  await expect(pending.getByRole('list', { name: '待发送的图片' })).toHaveCount(1);
  await expect(pending.locator('.session-message-body')).toHaveCount(0);
  release();
  const only = thread(page).locator('article.session-message[data-role="user"]').filter({ has: page.locator('.history-images') });
  await expect(only).toHaveCount(1);
  await expect(only.locator('.session-message-body')).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  test('a picture and a file sent with a message keep the picture above the words and the file below them', async ({ page, request }) => {
    await openComposerSession(page, request);
    await routeUpload(page);
    const release = await holdPrompts(page);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    await page.locator('.session-attachments input[type=file]').setInputFiles([
      { name: 'dot.png', mimeType: 'image/png', buffer: png },
      { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('记录') },
    ]);
    await composer(page).fill('手机上看图');
    await sendButton(page).click();
    const sent = message(page, '手机上看图');
    const body = sent.locator('.session-message-body');
    const files = sent.getByRole('list', { name: '消息附件' });
    await expectAbove(sent.getByRole('list', { name: '待发送的图片' }), body);
    await expectAbove(body, files);
    release();
    await expect(sent.getByRole('list', { name: '消息图片' })).toHaveCount(1);
    await expectAbove(sent.getByRole('list', { name: '消息图片' }), body);
    await expectAbove(body, files);
  });
});

test('a message with the same text as the last prompt still fails when its runtime does not start', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { startFails: true } })).ok()).toBe(true);
  await openPi(page);
  await composer(page).fill('历史提问');
  await sendButton(page).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await request.post('/__fixture/start-failed', { data: { id: 'seed-pi', error: 'Runtime could not start.' } })).ok()).toBe(true);
  const sent = thread(page).locator('article[data-pending]');
  await expect(sent.getByRole('alert')).toContainText('未送达：Runtime could not start.');
  await expect(sent.getByRole('button', { name: '重试', exact: true })).toBeVisible();
});

test('刷新核对 while the session runs keeps the outcome unknown; the echo then takes the message, shown once', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { startFails: true } })).ok()).toBe(true);
  await openPi(page);
  let requestId = '';
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (!isPrompt(route)) return route.fallback();
    requestId = route.request().headers()['idempotency-key'] ?? '';
    await route.fetch();
    return route.fulfill({ status: 502, json: { error: 'bad gateway' } });
  });
  await composer(page).fill('冷启动时结果未知');
  await sendButton(page).click();
  const sent = message(page, '冷启动时结果未知');
  await expect(sent.getByRole('alert')).toContainText('发送结果未知');
  await sent.getByRole('button', { name: '刷新核对', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(sent.getByRole('alert')).toContainText('发送结果未知');
  await expect(sent.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  const echo = { role: 'user', content: [{ type: 'text', text: '冷启动时结果未知' }], requestId };
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', history: echo, event: { type: 'message_end', message: echo } } })).ok()).toBe(true);
  await expect(sent).toHaveCount(1);
  await expect(thread(page).getByRole('alert')).toHaveCount(0);
  expect(await prompts(request)).toBe(1);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});

test('a message queued before a reload shows at once and the next one queues behind it, even when the first reads fail', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('polyforge.sendQueue.v2', JSON.stringify([{ session: 'seed-pi', requestId: 'old-queued-1', text: '旧的待发', images: [],
      kind: 'prompt', state: 'held', queuedAt: 1, seq: 1 }]));
  });
  await page.route(/\/api\/sessions\/seed-pi\?/, route => route.abort());
  await page.route(/\/api\/agent\/seed-pi\/lease$/, route => route.abort());
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const rows = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem');
  await expect(rows.filter({ hasText: '旧的待发' })).toHaveCount(1);
  await expect(rows.filter({ hasText: '旧的待发' }).getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await composer(page).fill('新消息');
  await sendButton(page).click();
  await expect(rows.filter({ hasText: '新消息' }).getByRole('status')).toHaveText('离线 · 恢复后发送');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('polyforge.sendQueue.v2') ?? '[]').map((item: { text: string }) => item.text)))
    .toEqual(['旧的待发', '新消息']);
});

test('a steer on its way is not taken for an earlier prompt the agent reads meanwhile; refused during a compaction, it waits for its end', async ({ page, request }) => {
  await openPi(page);
  await composer(page).fill('开始一轮');
  await sendButton(page).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (!isPrompt(route) || !route.request().postDataJSON()?.streamingBehavior) return route.fallback();
    await held;
    return route.fulfill({ status: 409, json: { error: 'Pi is compacting the context; send once it ends.', accepted: false, reason: 'pi-compacting' } });
  });
  await composer(page).fill('引导的内容');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  const steer = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '引导的内容' });
  await expect(steer.getByRole('status')).toHaveText('正在发送…');
  const earlier = { role: 'user', content: [{ type: 'text', text: '更早排队的后续消息' }] };
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'message_end', message: earlier } } })).ok()).toBe(true);
  await expect(message(page, '更早排队的后续消息')).toHaveCount(1);
  await expect(steer.getByRole('status')).toHaveText('正在发送…');
  release();
  await expect(steer).toHaveAttribute('data-state', 'held');
  await expect(steer.getByRole('status')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});

test('a message whose turn ended while another tab was shown is not taken as sent: its outcome is checked', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { startFails: true } })).ok()).toBe(true);
  await openPi(page);
  await composer(page).fill('切走时发的消息');
  await sendButton(page).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(page.getByText('Claude 历史回答', { exact: true })).toBeVisible();
  expect((await request.post('/__fixture/start-failed', { data: { id: 'seed-pi', error: 'Runtime could not start.' } })).ok()).toBe(true);
  await page.getByRole('tab', { name: 'Pi 历史' }).click();
  const sent = message(page, '切走时发的消息');
  await expect(sent.getByRole('alert')).toContainText('发送结果未知');
  await expect(sent.getByRole('button', { name: '改后重发', exact: true })).toBeVisible();
});

async function queueBehindCompaction(page: Page, request: APIRequestContext) {
  await page.route(/\/api\/sessions\/seed-pi\?/, async route => {
    const response = await route.fetch();
    const body = await response.json();
    const { messages, entryIds } = body.context as { messages: { content: { text?: string }[] }[]; entryIds: string[] };
    const kept = messages.flatMap((message, n) => message.content[0]?.text?.startsWith('/compact') ? [] : [n]);
    await new Promise(done => setTimeout(done, 600));
    return route.fulfill({ response, json: { ...body,
      context: { ...body.context, messages: kept.map(n => messages[n]), entryIds: kept.map(n => entryIds[n]) } } });
  });
  expect((await request.post('/__fixture/reset', { data: { lagEcho: true } })).ok()).toBe(true);
  await composer(page).fill('/compact ');
  await sendButton(page).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await composer(page).fill('压缩后再看');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '压缩后再看' })).toHaveAttribute('data-state', 'held');
}

test('a message queued behind a compaction and then refused stays, with the reason', async ({ page, request }) => {
  await openPi(page);
  await page.route(/\/api\/agent\/seed-pi$/, route => {
    const body = isPrompt(route) ? route.request().postDataJSON() : undefined;
    return body?.message === '压缩后再看' && !body.streamingBehavior
      ? route.fulfill({ status: 409, json: { error: '工作空间已删除。', accepted: false } }) : route.fallback();
  });
  await queueBehindCompaction(page, request);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(message(page, '压缩后再看').getByRole('alert')).toHaveText(/未送达：.*工作空间已删除。/);
  await expect(message(page, '压缩后再看')).toHaveCount(1);
});

test('a message queued behind a compaction goes within 2 s of its end, once', async ({ page, request }) => {
  await openPi(page);
  let sends = 0;
  page.on('request', sent => {
    if (sent.method() !== 'POST' || !sent.url().endsWith('/api/agent/seed-pi')) return;
    const body = sent.postDataJSON() as { message?: string; streamingBehavior?: string };
    if (body.message === '压缩后再看' && !body.streamingBehavior) sends++;
  });
  await queueBehindCompaction(page, request);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect.poll(() => sends, { timeout: 2_000 }).toBe(1);
  await expect(message(page, '压缩后再看')).toHaveCount(1);
  await page.waitForTimeout(3_000);
  expect(sends).toBe(1);
});
