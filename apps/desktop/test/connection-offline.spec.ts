// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/send-queue.ts, packages/ui/src/session/SendQueueList.tsx, apps/desktop/src/renderer/ConnectionBar.tsx, packages/ui/src/kit/browser/page-stream.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, apps/station/src/event-stream.ts, packages/session/src/host.ts, apps/station/src/request-ids.ts, apps/station/src/station.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// The page against a real host service behind a proxy that takes the network away (test/conn-host-server.mjs): messages
// sent offline wait in the send queue above the composer, survive a reload, can be recalled into the composer, and go
// once each, in the order sent, when the host is back; a send whose answer was lost goes again with its request ID and runs once; a stream cut mid-reply
// catches up with what it missed without reading the history again.

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 7;
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess | undefined;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = spawn(process.execPath, ['test/conn-host-server.mjs'], { env: { ...process.env, CONN_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    server!.once('exit', code => reject(new Error(`conn-host-server exited ${code}`)));
    server!.stdout!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
  });
});
test.afterAll(() => { server?.kill('SIGTERM'); });

async function control(page: Page, path: string, data: Record<string, unknown> = {}) {
  const response = await page.request.post(`${base}/__conn/${path}`, { data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<Record<string, unknown>>;
}
const sent = async (page: Page, id: string) => (await (await page.request.get(`${base}/__conn/sent?id=${id}`)).json()) as string[];
const hostLog = async (page: Page) => (await (await page.request.get(`${base}/__conn/log`)).json()) as { method: string; url: string; replayed: boolean; session?: string }[];

async function signIn(page: Page) {
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  // The host keeps the page's tabs: an earlier test's may open again.
  await expect(page.getByText('对话', { exact: true })).toBeVisible();
}

async function open(page: Page, name: string) {
  // A row reads its name, then when and with which Harness (「刚刚 · pi」).
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await expect(pane.getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  return pane;
}

test('offline, messages wait in the send queue, survive a reload, can be recalled, and go once each, in order, when the host is back', async ({ page }) => {
  const { id } = await control(page, 'session', { name: '离线发送' }) as { id: string };
  await signIn(page);
  let pane = await open(page, '离线发送');
  const composer = () => pane.getByRole('textbox', { name: '消息', exact: true });
  const rows = () => pane.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem');

  await control(page, 'network', { offline: true });
  for (const text of ['断网时写的消息', '断网时第二条']) {
    await composer().fill(text);
    await pane.getByRole('button', { name: '发送', exact: true }).click();
    await expect(rows().filter({ hasText: text }).getByRole('status')).toHaveText('离线 · 恢复后发送');
  }
  // The composer is free for the next one; the conversation does not show them yet.
  await expect(composer()).toHaveValue('');
  await expect(composer()).toHaveJSProperty('readOnly', false);
  await expect(pane.locator('article[data-role="user"]').filter({ hasText: '断网时' })).toHaveCount(0);
  // The connection bar counts them; its count brings the list into view.
  const count = page.locator('.connection-bar').getByRole('button', { name: '2 条消息待发送', exact: true });
  await expect(count).toBeVisible({ timeout: 10_000 });
  await count.click();
  await expect(pane.getByRole('region', { name: '待发送', exact: true })).toBeFocused();
  expect(await sent(page, id)).toEqual([]);

  // A reload keeps them: the queue is in the page's storage.
  await page.reload();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('polyforge.sendQueue.v2') ?? '[]').map((item: { text: string }) => item.text)))
    .toEqual(['断网时写的消息', '断网时第二条']);
  await control(page, 'network', { offline: false });
  await page.reload();
  pane = page.locator('.conversation-pane[data-selected="true"]');
  if (!await composer().isVisible().catch(() => false)) pane = await open(page, '离线发送');
  // Back online, they go by themselves, once each, in the order sent, and show once.
  await expect(pane.getByText('回复：断网时第二条', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(pane.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
  await expect(pane.locator('article[data-role="user"]').filter({ hasText: '断网时写的消息' })).toHaveCount(1);
  await expect(composer()).toHaveValue('');
  expect(await sent(page, id)).toEqual(['断网时写的消息', '断网时第二条']);

  // Recalled, it goes back into the composer and never goes.
  await control(page, 'network', { offline: true });
  await composer().fill('撤回的消息');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(rows().filter({ hasText: '撤回的消息' })).toHaveCount(1);
  await rows().filter({ hasText: '撤回的消息' }).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(pane.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
  await expect(composer()).toHaveValue('撤回的消息');
  await control(page, 'network', { offline: false });
  await expect(page.locator('.connection-bar')).toHaveCount(0, { timeout: 20_000 });
  expect(await sent(page, id)).toEqual(['断网时写的消息', '断网时第二条']);
});

test('a send whose answer was lost goes again with the same request ID once the connection is back, and runs once', async ({ page }) => {
  const { id } = await control(page, 'session', { name: '丢失回应' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '丢失回应');
  const composer = pane.getByRole('textbox', { name: '消息', exact: true });
  await control(page, 'lose', { path: `/api/agent/${id}` });
  await composer.fill('只执行一次');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('回复：只执行一次', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(composer).toHaveValue('');
  // The send went again with its request ID: the host answered it from the first run (the page's option reads share the route).
  const posts = (await hostLog(page)).filter(row => row.method === 'POST' && row.url === `/api/agent/${id}`);
  expect(posts.filter(row => row.replayed)).toHaveLength(1);
  expect(await sent(page, id)).toEqual(['只执行一次']);
});

test('a stream cut mid-reply catches up with what it missed, without reading the history again', async ({ page }) => {
  const { id } = await control(page, 'session', { name: '续传' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '续传');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 续传');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('hold 续传', { exact: true })).toBeVisible();
  await control(page, 'emit', { id, text: '甲' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲');
  const before = (await hostLog(page)).length;
  await control(page, 'cut');
  // The reply goes on while the page is away.
  await control(page, 'emit', { id, text: '乙' });
  await expect.poll(async () => (await hostLog(page)).slice(before).filter(row => row.url.endsWith('/watch') && row.session).map(row => row.session), { timeout: 10_000 }).toEqual([id]);
  await control(page, 'emit', { id, text: '丙' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙丙');
  const history = (await hostLog(page)).slice(before).filter(row => row.method === 'GET' && row.url.startsWith(`/api/sessions/${id}`));
  expect(history).toEqual([]);
  await control(page, 'settle', { id });
  await expect(pane.getByText('甲乙丙', { exact: true })).toHaveCount(1);
});

test('a reply streaming through a 20 s outage keeps what it showed, catches up from where it stood, and never reads the history again', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  const { id } = await control(page, 'session', { name: '断网续传' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '断网续传');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 断网续传');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('hold 断网续传', { exact: true })).toBeVisible();
  await control(page, 'emit', { id, text: '甲' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲');
  // The longest reply text shown so far, and every moment it showed less: a blank or shrunk reply is the glitch.
  await page.evaluate(() => {
    const seen = window as Window & { __pfShrunk?: string[]; __pfMost?: number };
    seen.__pfShrunk = [];
    seen.__pfMost = 0;
    setInterval(() => {
      const reply = [...document.querySelectorAll('.conversation-pane[data-selected="true"] article[data-role="assistant"]')]
        .map(node => node.textContent ?? '').find(text => text.includes('甲')) ?? '';
      const parts = (reply.match(/[甲乙丙丁戊]/g) ?? []).length;
      if (parts < seen.__pfMost!) seen.__pfShrunk!.push(`${parts}<${seen.__pfMost}`);
      seen.__pfMost = Math.max(seen.__pfMost!, parts);
    }, 100);
  });
  const before = (await hostLog(page)).length;
  // The network goes silent for 20 s (no error, no close: a phone's radio gone), then comes back.
  await control(page, 'blackhole', { on: true });
  for (const text of ['乙', '丙', '丁']) {
    await control(page, 'emit', { id, text });
    await page.clock.runFor(6_700);
  }
  await control(page, 'blackhole', { on: false });
  await control(page, 'emit', { id, text: '戊' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙丙丁戊', { timeout: 40_000 });
  expect(await page.evaluate(() => (window as Window & { __pfShrunk?: string[] }).__pfShrunk), 'the reply never showed less than before').toEqual([]);
  // It caught up from the journal: no read of the history.
  const history = (await hostLog(page)).slice(before).filter(row => row.method === 'GET' && row.url.startsWith(`/api/sessions/${id}`));
  expect(history).toEqual([]);
  await control(page, 'settle', { id });
  await expect(pane.getByText('甲乙丙丁戊', { exact: true })).toHaveCount(1);
});

test('a reply that ends during a 20 s outage stays on screen, then shows whole and once: never blank, never twice', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  const { id } = await control(page, 'session', { name: '断网中结束' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '断网中结束');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 断网中结束');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('hold 断网中结束', { exact: true })).toBeVisible();
  await control(page, 'emit', { id, text: '甲乙' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙');
  // Every 50 ms: how many replies hold its words, and how much of it shows.
  await page.evaluate(() => {
    const seen = window as Window & { __pfWrong?: string[]; __pfMost?: number };
    seen.__pfWrong = [];
    seen.__pfMost = 0;
    setInterval(() => {
      const replies = [...document.querySelectorAll('.conversation-pane[data-selected="true"] article[data-role="assistant"]')]
        .map(node => node.textContent ?? '').filter(text => text.includes('甲'));
      const parts = Math.max(0, ...replies.map(text => (text.match(/[甲乙丙丁]/g) ?? []).length));
      if (replies.length > 1) seen.__pfWrong!.push(`shown ${replies.length} times`);
      if (parts < seen.__pfMost!) seen.__pfWrong!.push(`${parts} of ${seen.__pfMost} parts`);
      seen.__pfMost = Math.max(seen.__pfMost!, parts);
    }, 50);
  });
  await control(page, 'blackhole', { on: true });
  await page.clock.runFor(8_000);
  await control(page, 'emit', { id, text: '丙丁' });
  await control(page, 'settle', { id });
  await page.clock.runFor(12_000);
  await control(page, 'blackhole', { on: false });
  await expect(pane.getByText('甲乙丙丁', { exact: true })).toHaveCount(1, { timeout: 40_000 });
  await expect(pane.locator('[data-streaming]')).toHaveCount(0);
  await page.clock.runFor(2_000);
  expect(await page.evaluate(() => [...new Set((window as Window & { __pfWrong?: string[] }).__pfWrong)]), 'what showed wrong meanwhile').toEqual([]);
});

// A lost connection is said once, by the connection bar at the top of the page: never again above the composer or in the
// sidebar, whatever request met it (no answer, its time running out). A refusal the host answered stays where it happened.
const networkWords = /主机请求超时或已取消|主机无响应|无法连接主机|主机服务暂时连不上|主机已断开/;
const networkNotices = (page: Page) => page.getByRole('alert').filter({ hasText: networkWords });

test('offline, only the connection bar says so: no notice above the composer or in the sidebar, and a message sent meanwhile goes once', async ({ page }) => {
  await page.clock.install();
  const { id } = await control(page, 'session', { name: '断网一处提示' }) as { id: string };
  await signIn(page);
  // Signed in: the sidebar lists the session (its heading shows before the sign-in ends).
  await expect(page.getByRole('button', { name: /^断网一处提示/ }).first()).toBeVisible();
  await control(page, 'network', { offline: true });
  const pane = await open(page, '断网一处提示');
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…', { timeout: 15_000 });
  await expect(networkNotices(page)).toHaveCount(0);
  await expect(pane.locator('.session-notice')).toHaveCount(0);

  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('断网时只提示一次');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.connection-bar')).toContainText('1 条消息待发送', { timeout: 10_000 });
  // The sidebar's next read and the pane's retries meet the same outage meanwhile.
  await page.clock.runFor(4_000);
  await expect(networkNotices(page)).toHaveCount(0);
  await expect(pane.locator('.session-notice')).toHaveCount(0);

  await control(page, 'network', { offline: false });
  await expect(pane.getByText('回复：断网时只提示一次', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.connection-bar')).toHaveCount(0, { timeout: 20_000 });
  await expect(networkNotices(page)).toHaveCount(0);
  expect(await sent(page, id)).toEqual(['断网时只提示一次']);
});

test('a request whose time runs out is said by the connection bar alone, and the pane reads again once the host answers', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  await control(page, 'session', { name: '请求超时' });
  await signIn(page);
  await expect(page.getByRole('button', { name: /^请求超时/ }).first()).toBeVisible();
  await control(page, 'stall', { on: true });
  const pane = await open(page, '请求超时');
  // The page gives the pane's history read 25 s (kit/requests page-transport.ts): look once it has run out.
  await page.clock.runFor(30_000);
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…', { timeout: 45_000 });
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…');
  await expect(networkNotices(page)).toHaveCount(0);
  await expect(pane.locator('.session-notice')).toHaveCount(0);
  await control(page, 'stall', { on: false });
  await expect(page.locator('.connection-bar')).toHaveCount(0, { timeout: 40_000 });
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('超时之后');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('回复：超时之后', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(networkNotices(page)).toHaveCount(0);
});

test('a refusal the host answered is still shown in place, and the connection bar stays away', async ({ page }) => {
  await page.clock.install();
  const { id } = await control(page, 'session', { name: '主机拒绝' }) as { id: string };
  await signIn(page);
  await control(page, 'refuse', { path: `/api/sessions/${id}`, status: 403, error: '主机不允许读取这个会话。' });
  const pane = await open(page, '主机拒绝');
  // A first read that fails takes the thread's place, with the host's reason and its retry.
  await expect(pane.getByText(/主机不允许读取这个会话。/)).toBeVisible();
  await page.clock.runFor(3_500);
  await expect(page.locator('.connection-bar')).toHaveCount(0);
});

// A mobile link stalls for a few seconds and comes back: the short requests that waited go on late, the event stream
// carries on, and the bar stays away while only short requests were down for less than 5 s.
test('a 10 s stall that only short requests meet shows no connection bar, and the pane opened meanwhile loads once it passes', async ({ page }) => {
  test.setTimeout(90_000);
  // The host's page heartbeat and the short requests must use the same clock.
  await control(page, 'session', { name: '短暂停顿甲' });
  await control(page, 'session', { name: '短暂停顿乙' });
  await page.addInitScript(() => {
    const seen = window as Window & { __pfBarSeen?: number };
    new MutationObserver(() => {
      if (seen.__pfBarSeen === undefined && document.querySelector('.connection-bar[data-phase="down"]')) seen.__pfBarSeen = performance.now();
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
  await signIn(page);
  await open(page, '短暂停顿甲');
  await control(page, 'stall', { on: true });
  const pane = await open(page, '短暂停顿乙');
  // The permissions read gives up after 8 s, the first short request down; the stall ends at 10 s.
  await page.waitForTimeout(10_000);
  await control(page, 'stall', { on: false });
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('停顿之后');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('回复：停顿之后', { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(8_000);
  expect(await page.evaluate(() => (window as Window & { __pfBarSeen?: number }).__pfBarSeen ?? null), 'the bar never showed').toBeNull();
  await expect(networkNotices(page)).toHaveCount(0);
});

test('a message taken while another tab was shown, its row off the page read, is not called undelivered', async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '长回合' }) as { id: string };
  await control(page, 'session', { name: '别的会话' });
  await signIn(page);
  await open(page, '别的会话');
  const pane = await open(page, '长回合');
  // The send reaches the host only once the pane is gone: its echo meets no view.
  const { promise: away, resolve: leave } = Promise.withResolvers<void>();
  const { promise: posted, resolve: post } = Promise.withResolvers<void>();
  await page.route(new RegExp(`/api/agent/${id}$`), async route => {
    if (route.request().postDataJSON()?.type === 'prompt') { post(); await away; }
    return route.fallback();
  });
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 切走时发的');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await posted;
  await page.getByRole('tab', { name: '别的会话' }).click();
  leave();
  await expect.poll(() => sent(page, id)).toEqual(['hold 切走时发的']);
  // More rows than the page reads back.
  for (let n = 0; n < 30; n++) {
    const call = { toolCallId: `call-${n}`, toolName: 'bash' };
    await control(page, 'event', { id, event: { type: 'tool_execution_start', ...call, args: { command: `echo ${n}` } } });
    await control(page, 'event', { id, event: { type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } } });
  }
  await control(page, 'emit', { id, text: '做完了' });
  await control(page, 'settle', { id });
  await page.getByRole('tab', { name: '长回合' }).click();
  await expect(pane.getByText('做完了', { exact: true })).toBeVisible();
  await page.waitForTimeout(1_500);
  await expect(pane.getByText(/发送结果未知/)).toHaveCount(0);
  await expect(pane.getByRole('button', { name: '改后重发' })).toHaveCount(0);
});
