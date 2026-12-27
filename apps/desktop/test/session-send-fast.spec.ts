// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/pending-send.ts, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';

// A sent message shows at once: the composer empties on 发送 and the message stands at the end of the
// conversation with its state under it — 正在发送… until the host confirms it, gone once the Harness echoes it (never
// twice). A refused or lost one keeps its text in place with the reason, 重试 and 改后重发.
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const message = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const sendButton = (page: Page) => page.getByRole('button', { name: '发送', exact: true });
const isPrompt = (route: Route) => route.request().method() === 'POST' && route.request().postDataJSON()?.type === 'prompt';
async function prompts(request: APIRequestContext) {
  const trace: { type?: string }[] = await (await request.get('/__fixture/trace')).json();
  return trace.filter(entry => entry.type === 'prompt').length;
}

async function openPi(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
}

/** Holds the next prompts until `release()`, as a slow link or a cold runtime does; then they reach the fixture host. */
async function holdPrompts(page: Page) {
  const { promise, resolve } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (isPrompt(route)) await promise;
    return route.fallback();
  });
  return resolve;
}

// Each case's own budget: a shared, loaded machine (BRIEF: every case states its timeout).
test.describe.configure({ timeout: 60_000 });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('发送 empties the composer at once and shows the message with 正在发送… under it, then once when the host echoes it', async ({ page, request }) => {
  await openPi(page);
  const release = await holdPrompts(page);
  await composer(page).fill('先看一下配置');
  await sendButton(page).click();
  // Before any answer: the box is empty and the message is in the conversation, its state under it.
  await expect(composer(page)).toHaveValue('');
  const sent = message(page, '先看一下配置');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  // The state is the message's, not the session's.
  await expect(page.locator('.session-state')).not.toHaveText('正在发送…');
  // The next message can be written meanwhile, and sent: it waits in the send queue for this one.
  await composer(page).fill('第二条');
  await expect(composer(page)).toHaveValue('第二条');
  await expect(sendButton(page)).toBeEnabled();
  release();
  // The host's echo takes the message's place: one message, no state under it.
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('status')).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  // Read back with the history: still once; the second message is still being written.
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
  // The host takes the prompt and runs the turn; its runtime fails before it echoes the message (host.ts dispatch).
  expect((await request.post('/__fixture/reset', { data: { startFails: true } })).ok()).toBe(true);
  await openPi(page);
  await composer(page).fill('启动失败时的消息');
  await sendButton(page).click();
  const sent = message(page, '启动失败时的消息');
  await expect(page.locator('.session-state')).toHaveText('运行中');
  // Taken by the host: no state under it while the runtime starts.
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
  // The turn ends with no run error and no echo of the prompt.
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
  // The host's answer is unreadable: whether the prompt ran is unknown. It never reached the fixture host here.
  let garble = true;
  await page.route(/\/api\/agent\/seed-pi$/, route => isPrompt(route) && garble
    ? route.fulfill({ status: 502, json: { error: 'bad gateway' } }) : route.fallback());
  await composer(page).fill('结果未知的消息');
  await sendButton(page).click();
  const sent = message(page, '结果未知的消息');
  await expect(sent.getByRole('alert')).toContainText('发送结果未知');
  await sent.getByRole('button', { name: '刷新核对', exact: true }).click();
  // Not in the history: it did not go, and may go again.
  await expect(sent.getByRole('alert')).toContainText('历史里没有这条消息');
  garble = false;
  await sent.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(sent).toHaveCount(1);
  expect(await prompts(request)).toBe(1);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});

test('a picture sent with the message shows in it at once and once after the echo', async ({ page }) => {
  await openPi(page);
  const release = await holdPrompts(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
  await composer(page).fill('看这个点');
  await sendButton(page).click();
  const sent = message(page, '看这个点');
  await expect(sent.getByRole('list', { name: '待发送的图片' }).getByRole('img')).toHaveCount(1);
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  // The composer let the picture go with the text.
  await expect(page.locator('.session-attachments').getByRole('listitem')).toHaveCount(0);
  release();
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole('list', { name: '消息图片' })).toHaveCount(1);
  await expect(sent.getByRole('list', { name: '待发送的图片' })).toHaveCount(0);
});

// The review's cases: a message is never lost to an earlier one with the same text, to a
// check that ran while the host still held it, to a queued one it would overwrite, to another live prompt, or to a
// tab switch.

test('a message with the same text as the last prompt still fails when its runtime does not start', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { startFails: true } })).ok()).toBe(true);
  await openPi(page);
  // 「历史提问」 is the history's last prompt: it is no echo of this one.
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
  // The host takes the prompt; its answer is lost on the way back (a proxy's 502).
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
  // Running: it may still show up; not 未送达, no 重试 that would send it twice.
  await expect(sent.getByRole('alert')).toContainText('发送结果未知');
  await expect(sent.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  // The runtime echoes it late; the host names the send it echoes (host.ts stamp).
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
  // The host's history and status reads fail, as a phone's link that drops right after it connects.
  await page.route(/\/api\/sessions\/seed-pi\?/, route => route.abort());
  await page.route(/\/api\/agent\/seed-pi\/lease$/, route => route.abort());
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  // The queue the page kept over the reload.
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
  // Pi takes in an earlier follow-up meanwhile: another prompt, not this one.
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

/** A Pi `/compact` runs, a steer sent meanwhile waits behind it. The history has no row of `/compact`, as Pi's, and is read slower than the status. */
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
