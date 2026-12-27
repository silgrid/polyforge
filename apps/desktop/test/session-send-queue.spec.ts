// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SendQueueList.tsx, packages/ui/src/session/send-queue.ts, packages/ui/src/session/pending-send.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Request } from '@playwright/test';

// One list of what the user sent and the session has not taken in yet, above the composer, in the order sent. A message
// the idle session can take goes at once, at the end of the conversation, with no list. A steer the host took waits there,
// its row saying nothing and offering nothing, until the runtime echoes it; a message for after the turn (Claude's own
// turn, an 排队 of Claude's or Pi's — the page holds it) waits there saying nothing either; each goes once, in order, and
// leaves the list when the conversation shows it. A reload keeps the list; a row not sent yet can be taken back — 撤销 —
// or put back into the composer — 编辑; one on its way cannot.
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
  await settings.getByLabel('主机密钥').fill('fixture-secret');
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

test('a steer waits in the list, saying nothing, until Claude echoes it, then shows once in the conversation', async ({ page, request }) => {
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
  await expect(row(page, '顺便看一下日志')).toHaveAttribute('data-state', 'delivered');
  await expect(row(page, '顺便看一下日志').getByRole('status')).toHaveCount(0);
  await expect(row(page, '顺便看一下日志').getByRole('button')).toHaveCount(0);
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

/** A turn of the user's runs; `text` waits in the list as an 排队, the page holding it. */
const queueOne = async (page: Page, text: string) => {
  await composer(page).fill('Pi 跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await composer(page).fill(text);
  await page.getByRole('button', { name: '排队', exact: true }).click();
  await expect(row(page, text)).toHaveAttribute('data-state', 'held');
};

test('Pi: an 排队 waits in the page, its row saying nothing, and goes as the next message once the turn ends', async ({ page, request }) => {
  await open(page, /^Pi 历史/, 'Pi 历史回答');
  const sends = watchSends(page, 'seed-pi');
  await queueOne(page, '完了再总结');
  await expect(row(page, '完了再总结').getByRole('status')).toHaveCount(0);
  await expect(row(page, '完了再总结').getByRole('button')).toHaveText(['编辑', '撤销']);
  expect(sends.filter(item => item.text === '完了再总结')).toEqual([]);
  await release(request, 'seed-pi');
  await expect(copies(page, '完了再总结')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request, 'seed-pi');
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.text === '完了再总结').map(item => item.as)).toEqual(['prompt']);
});

test('Pi: 撤销 takes an 排队 out — it does not go when the turn ends; 编辑 puts it back, and sent again it goes once', async ({ page, request }) => {
  await open(page, /^Pi 历史/, 'Pi 历史回答');
  const sends = watchSends(page, 'seed-pi');
  await queueOne(page, '不要发这条');
  await composer(page).fill('改一改再发');
  await page.getByRole('button', { name: '排队', exact: true }).click();
  await row(page, '不要发这条').getByRole('button', { name: '撤销', exact: true }).click();
  await expect(row(page, '不要发这条')).toHaveCount(0);
  await composer(page).fill('正在写的');
  await row(page, '改一改再发').getByRole('button', { name: '编辑', exact: true }).click();
  await expect(list(page)).toHaveCount(0);
  await expect(composer(page)).toHaveValue('改一改再发\n\n正在写的');
  await release(request, 'seed-pi');
  await expect(state(page)).toHaveText('空闲');
  await expect(copies(page, '不要发这条')).toHaveCount(0);
  await composer(page).fill('改过了再发');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(copies(page, '改过了再发')).toHaveCount(1);
  await expect(state(page)).toHaveText('运行中');
  await release(request, 'seed-pi');
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.text !== 'Pi 跑一轮').map(item => [item.text, item.as])).toEqual([['改过了再发', 'prompt']]);
});

test('Pi: once an 排队 is on its way 撤销 and 编辑 can no longer take it; pressed as the turn ends, it goes or is taken back — never both', async ({ page, request }) => {
  await open(page, /^Pi 历史/, 'Pi 历史回答');
  const sends = watchSends(page, 'seed-pi');
  // On its way: the host has not answered yet.
  await queueOne(page, '已经在路上');
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (route.request().postDataJSON()?.message !== '已经在路上') return route.fallback();
    await held;
    return route.fallback();
  });
  await release(request, 'seed-pi');
  const going = row(page, '已经在路上');
  await expect(going.getByRole('status')).toHaveText('正在发送…');
  for (const button of ['编辑', '撤销']) {
    await expect(going.getByRole('button', { name: button, exact: true })).toBeDisabled();
    await expect(going.getByRole('button', { name: button, exact: true })).toHaveAttribute('title', '已开始发送，不能撤销');
  }
  letGo();
  await expect(copies(page, '已经在路上')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request, 'seed-pi');
  await expect(state(page)).toHaveText('空闲');

  // 撤销 pressed as the turn ends, five times: each message either goes once (and stays in the conversation) or not at
  // all (and nothing of it is left).
  for (let n = 1; n <= 5; n++) {
    const text = `第 ${n} 次赛跑`;
    await composer(page).fill('Pi 跑一轮');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(state(page)).toHaveText('运行中');
    await composer(page).fill(text);
    await page.getByRole('button', { name: '排队', exact: true }).click();
    const press = row(page, text).getByRole('button', { name: '撤销', exact: true });
    await expect(press).toBeEnabled();
    await Promise.all([release(request, 'seed-pi'), press.click({ timeout: 2_000 }).catch(() => undefined)]);
    await expect(row(page, text)).toHaveCount(0);
    if (sends.some(item => item.text === text)) {
      await expect(copies(page, text)).toHaveCount(1);
      await release(request, 'seed-pi');
    } else await expect(copies(page, text)).toHaveCount(0);
    await expect(state(page)).toHaveText('空闲');
    expect(sends.filter(item => item.text === text).length).toBeLessThanOrEqual(1);
  }
});

test('in Claude\'s own turn a steer and a follow-up both wait for its end, then go in the order sent, once each', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const sends = watchSends(page, 'seed-claude');
  await ownTurn(page, request);
  await composer(page).fill('第一条引导');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(row(page, '第一条引导')).toHaveAttribute('data-state', 'held');
  await expect(row(page, '第一条引导').getByRole('status')).toHaveCount(0);
  // Claude has no follow-up queue of its own: the page keeps it for the turn's end.
  await composer(page).fill('第二条后续');
  await page.getByRole('button', { name: '排队', exact: true }).click();
  await expect(row(page, '第二条后续').getByRole('status')).toHaveText('等前一条发出');
  await expect(page.getByRole('alert')).toHaveCount(0);

  await release(request);
  // The first goes as the next prompt, at the end of the conversation; the follow-up waits for that turn's end.
  await expect(state(page)).toHaveText('运行中');
  await expect(copies(page, '第一条引导')).toHaveCount(1);
  await expect(row(page, '第二条后续')).toHaveAttribute('data-state', 'held');
  await expect(row(page, '第二条后续').getByRole('status')).toHaveCount(0);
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
  await expect(row(page, '刚好晚了一步')).toHaveAttribute('data-state', 'held');
  await expect(row(page, '刚好晚了一步').getByRole('status')).toHaveCount(0);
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
  await expect(list(page).getByRole('listitem')).toHaveText([/^引导刷新前一编辑撤销$/, /刷新前二.*等前一条发出/]);
  await release(request);
  await expect(copies(page, '刷新前一')).toHaveCount(1);
  await expect(copies(page, '刷新前二')).toHaveCount(1);
  await expect(list(page)).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.as === 'prompt' && item.text.startsWith('刷新前')).map(item => item.text)).toEqual(['刷新前一']);
  expect(sends.filter(item => item.text === '刷新前二').map(item => item.as)).toEqual(['steer']);
});

test('a row not sent yet can be put back into the composer (编辑) or taken back (撤销); neither goes', async ({ page, request }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  const sends = watchSends(page, 'seed-claude');
  await ownTurn(page, request);
  for (const text of ['编辑这条', '撤销这条']) {
    await composer(page).fill(text);
    await page.getByRole('button', { name: '引导', exact: true }).click();
    await expect(row(page, text)).toHaveCount(1);
  }
  await composer(page).fill('正在写的');
  await row(page, '编辑这条').getByRole('button', { name: '编辑', exact: true }).click();
  await expect(composer(page)).toHaveValue('编辑这条\n\n正在写的');
  await expect(row(page, '撤销这条').getByRole('status')).toHaveCount(0);
  await row(page, '撤销这条').getByRole('button', { name: '撤销', exact: true }).click();
  await expect(list(page)).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.as === 'prompt' && item.text !== '先跑一轮')).toEqual([]);
});

test('a lifecycle refusal keeps the message queued and retries after an idle status sync without spinning', async ({ page, request }) => {
  await open(page, /^Pi 历史/, 'Pi 历史回答');
  const sends = watchSends(page, 'seed-pi');
  let attempts = 0;
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (route.request().postDataJSON()?.type !== 'prompt') return route.fallback();
    attempts++;
    if (attempts === 1) {
      return route.fulfill({ status: 409, json: { error: '会话正在切换；可用后自动发送。', accepted: false, reason: 'lifecycle' } });
    }
    return route.fallback();
  });
  await composer(page).fill('切换后再发');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(row(page, '切换后再发')).toHaveAttribute('data-state', 'held');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(attempts).toBe(1);
  await expect(copies(page, '切换后再发')).toHaveCount(1, { timeout: 8_000 });
  await expect(list(page)).toHaveCount(0);
  expect(attempts).toBe(2);
  await release(request, 'seed-pi');
  await expect(state(page)).toHaveText('空闲');
  expect(sends.filter(item => item.text === '切换后再发').map(item => item.as)).toEqual(['prompt', 'prompt']);
});

test('a steer taken while another tab was shown, its row off the page read, leaves the list', async ({ page, request }) => {
  await post(request, '/__fixture/reset', { lagEcho: true });
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  let away = false;
  // The read's page holds the newest row only; its turns name every user message. Before the tab changes neither shows the
  // steer, or the page would hear of it there.
  await page.route(/\/api\/sessions\/seed-claude\?/, async route => {
    const response = await route.fetch();
    const body = await response.json();
    const { messages, entryIds } = body.context as { messages: { role: string; requestId?: string; content: { text?: string }[] }[]; entryIds: string[] };
    const text = (message: typeof messages[number]) => message.content[0]?.text ?? '';
    if (!away) {
      const rows = messages.filter(message => text(message) !== '顺便看日志');
      return route.fulfill({ response, json: { ...body, context: { messages: rows, entryIds: entryIds.slice(0, rows.length), hasMore: false } } });
    }
    const turns = messages.flatMap((message, n) => message.role === 'user'
      ? [{ entryId: entryIds[n], text: text(message), ...(message.requestId && { requestId: message.requestId }) }] : []);
    return route.fulfill({ response, json: { ...body, turns,
      context: { messages: messages.slice(-1), entryIds: entryIds.slice(-1), hasMore: true, oldestEntryId: entryIds.at(-1) } } });
  });
  await composer(page).fill('先跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await composer(page).fill('顺便看日志');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(row(page, '顺便看日志')).toHaveAttribute('data-state', 'delivered');
  const sidebar = page.getByRole('complementary', { name: '会话导航' });
  await sidebar.getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(page.getByText('Pi 历史回答', { exact: true })).toBeVisible();
  away = true;
  await release(request);
  await sidebar.getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(thread(page).getByText('流式回答完成', { exact: true })).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  await expect(page.getByText(/发送结果未知/)).toHaveCount(0);
});

test('an 排队 cut off by a closed page while it went as the next message goes again so, with its request ID', async ({ page, request, context }) => {
  await open(page, /^Claude 历史/, 'Claude 历史回答');
  await composer(page).fill('先跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await composer(page).fill('完了再总结');
  await page.getByRole('button', { name: '排队', exact: true }).click();
  await expect(row(page, '完了再总结')).toHaveAttribute('data-state', 'held');
  const first = watchSends(page, 'seed-claude');
  await page.route(/\/api\/agent\/seed-claude$/, route => {
    // Never answered.
    if (route.request().postDataJSON()?.message !== '完了再总结') return route.fallback();
  });
  await release(request);
  await expect.poll(() => first.length).toBe(1);
  // A killed app leaves the queue as it was stored; a reload would first tell the page its request was cut off, and
  // closing the page here would let the held request through.
  const stored = await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'));
  const again = await context.newPage();
  await again.addInitScript(value => localStorage.setItem('polyforge.sendQueue.v2', value!), stored);
  const second = watchSends(again, 'seed-claude');
  await again.goto('/');
  await expect.poll(() => second, { timeout: 15_000 }).toEqual(first);
  expect(first[0]!.as).toBe('prompt');
  await expect(copies(again, '完了再总结')).toHaveCount(1);
  await expect(again.getByText(/未送达/)).toHaveCount(0);
});

// The network goes while the event stream still stands, as before its watchdog notices: only new requests fail.
for (const [button, text, how] of [['发送', '断网时发的消息', 'prompt'], ['引导', '断网时发的引导', 'steer']] as const) {
  test(`offline before the event stream is known lost, a message sent by ${button} waits without spinning, then goes by itself, once`, async ({ page, request, context }) => {
    await open(page, /^Claude 历史/, 'Claude 历史回答');
    await composer(page).fill('先跑一轮');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(state(page)).toHaveText('运行中');
    if (how === 'prompt') {
      await release(request);
      await expect(state(page)).toHaveText('空闲');
    }
    let reads = 0;
    page.on('request', sent => { if (sent.url().endsWith('/api/agent/seed-claude/lease')) reads++; });
    // The first message is one of them.
    const arrived = async () => ((await (await request.get('/__fixture/trace')).json()) as { type?: string }[])
      .filter(entry => entry.type === 'prompt').length;
    await context.setOffline(true);
    await composer(page).fill(text);
    await page.getByRole('button', { name: button, exact: true }).click();
    await page.waitForTimeout(3_000);
    expect(reads).toBeLessThan(10);
    await expect(row(page, text)).toHaveAttribute('data-state', 'held');
    // The network's return is told a second time while the send still reads the status: the watch is replaced under it.
    await page.route(/\/api\/agent\/seed-claude\/lease$/, async route => { await page.waitForTimeout(500); await route.fallback(); });
    await context.setOffline(false);
    await page.waitForTimeout(150);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(arrived, { timeout: 15_000 }).toBe(2);
    await page.waitForTimeout(3_000);
    expect(await arrived()).toBe(2);
    await expect(copies(page, text).or(row(page, text))).toHaveCount(1);
    await expect(page.getByText(/未送达|发送结果未知/)).toHaveCount(0);
  });
}
