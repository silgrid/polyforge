// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/send-queue.ts, packages/ui/src/session/SendQueueList.tsx, apps/desktop/src/renderer/ConnectionBar.tsx, packages/ui/src/kit/browser/page-stream.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts, apps/station/src/event-stream.ts, packages/session/src/host.ts, apps/station/src/request-ids.ts, apps/station/src/faces/sessions.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { advanceClock, flushPage, hide, installFakeClock, sendHeartbeat } from './page-requests.ts';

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
  await expect(page.getByText('对话', { exact: true })).toBeVisible();
}

async function open(page: Page, name: string) {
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
  await expect(composer()).toHaveValue('');
  await expect(composer()).toHaveJSProperty('readOnly', false);
  await expect(pane.locator('article[data-role="user"]').filter({ hasText: '断网时' })).toHaveCount(0);
  const count = page.locator('.connection-bar').getByRole('button', { name: '2 条消息待发送', exact: true });
  await expect(count).toBeVisible({ timeout: 10_000 });
  await count.click();
  await expect(pane.getByRole('region', { name: '待发送', exact: true })).toBeFocused();
  expect(await sent(page, id)).toEqual([]);

  await page.reload();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('polyforge.sendQueue.v2') ?? '[]').map((item: { text: string }) => item.text)))
    .toEqual(['断网时写的消息', '断网时第二条']);
  await control(page, 'network', { offline: false });
  await page.reload();
  pane = page.locator('.conversation-pane[data-selected="true"]');
  if (!await composer().isVisible().catch(() => false)) pane = await open(page, '离线发送');
  await expect(pane.getByText('回复：断网时第二条', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(pane.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
  await expect(pane.locator('article[data-role="user"]').filter({ hasText: '断网时写的消息' })).toHaveCount(1);
  await expect(composer()).toHaveValue('');
  expect(await sent(page, id)).toEqual(['断网时写的消息', '断网时第二条']);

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
  await control(page, 'blackhole', { on: true });
  for (const text of ['乙', '丙', '丁']) {
    await control(page, 'emit', { id, text });
    await page.clock.runFor(6_700);
  }
  await control(page, 'blackhole', { on: false });
  await control(page, 'emit', { id, text: '戊' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙丙丁戊', { timeout: 40_000 });
  expect(await reopened(page, id, before)).toEqual({ stream: true, watch: true });
  expect(await page.evaluate(() => (window as Window & { __pfShrunk?: string[] }).__pfShrunk), 'the reply never showed less than before').toEqual([]);
  const history = (await hostLog(page)).slice(before).filter(row => row.method === 'GET' && row.url.startsWith(`/api/sessions/${id}`));
  expect(history).toEqual([]);
  await control(page, 'settle', { id });
  await expect(pane.getByText('甲乙丙丁戊', { exact: true })).toHaveCount(1);
});

async function reopened(page: Page, id: string, from: number) {
  const rows = (await hostLog(page)).slice(from);
  return { stream: rows.some(row => row.url === '/api/stream'), watch: rows.some(row => row.session === id) };
}
async function watchBar(page: Page) {
  await page.addInitScript(() => {
    const seen = window as Window & { __pfBarSeen?: number };
    new MutationObserver(() => {
      if (seen.__pfBarSeen === undefined && document.querySelector('.connection-bar[data-phase="down"]')) seen.__pfBarSeen = performance.now();
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
  return () => page.evaluate(() => (window as Window & { __pfBarSeen?: number }).__pfBarSeen ?? null);
}

test('a stream quiet for 10 s goes on without being made again', async ({ page }) => {
  test.setTimeout(90_000);
  await page.clock.install();
  const barSeen = await watchBar(page);
  const { id } = await control(page, 'session', { name: '安静十秒' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '安静十秒');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 安静十秒');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await control(page, 'emit', { id, text: '甲' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲');
  const before = (await hostLog(page)).length;
  await control(page, 'blackhole', { on: true });
  await control(page, 'emit', { id, text: '乙' });
  await page.clock.runFor(10_000);
  await expect(pane.locator('[data-streaming]')).not.toContainText('乙');
  await control(page, 'blackhole', { on: false });
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙');
  expect(await barSeen(), 'the bar never showed').toBeNull();
  expect(await reopened(page, id, before)).toEqual({ stream: false, watch: false });
  await control(page, 'settle', { id });
  await expect(pane.getByText('甲乙', { exact: true })).toHaveCount(1);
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
  const before = (await hostLog(page)).length;
  await control(page, 'blackhole', { on: true });
  await page.clock.runFor(8_000);
  await control(page, 'emit', { id, text: '丙丁' });
  await control(page, 'settle', { id });
  await page.clock.runFor(12_000);
  await control(page, 'blackhole', { on: false });
  await expect(pane.getByText('甲乙丙丁', { exact: true })).toHaveCount(1, { timeout: 40_000 });
  expect(await reopened(page, id, before)).toEqual({ stream: true, watch: true });
  await expect(pane.locator('[data-streaming]')).toHaveCount(0);
  await page.clock.runFor(2_000);
  expect(await page.evaluate(() => [...new Set((window as Window & { __pfWrong?: string[] }).__pfWrong)]), 'what showed wrong meanwhile').toEqual([]);
});

const networkWords = /主机请求超时或已取消|主机无响应|无法连接主机|主机服务暂时连不上|主机已断开/;
const networkNotices = (page: Page) => page.getByRole('alert').filter({ hasText: networkWords });

test('offline, only the connection bar says so: no notice above the composer or in the sidebar, and a message sent meanwhile goes once', async ({ page }) => {
  await page.clock.install();
  const { id } = await control(page, 'session', { name: '断网一处提示' }) as { id: string };
  await signIn(page);
  await expect(page.getByRole('button', { name: /^断网一处提示/ }).first()).toBeVisible();
  await control(page, 'network', { offline: true });
  const pane = await open(page, '断网一处提示');
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…', { timeout: 15_000 });
  await expect(networkNotices(page)).toHaveCount(0);
  await expect(pane.locator('.session-notice')).toHaveCount(0);

  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('断网时只提示一次');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.connection-bar')).toContainText('1 条消息待发送', { timeout: 10_000 });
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
  await installFakeClock(page, { abortTimeout: true });
  const { id } = await control(page, 'session', { name: '请求超时' }) as { id: string };
  await signIn(page);
  await expect(page.getByRole('button', { name: /^请求超时/ }).first()).toBeVisible();
  const before = (await hostLog(page)).length;
  let timedOut = false;
  page.on('requestfailed', request => {
    if (new URL(request.url()).pathname === `/api/sessions/${id}`) timedOut = true;
  });
  await control(page, 'stall', { on: true });
  const pane = await open(page, '请求超时');
  await advanceClock(page, 28_000, { heartbeat: `${base}/__conn/heartbeat`, stepMs: 4_000 });
  expect(timedOut, 'the stalled request timed out').toBe(true);
  expect((await reopened(page, id, before)).stream, 'the event stream stayed open').toBe(false);
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…', { timeout: 45_000 });
  await expect(page.locator('.connection-bar')).toHaveAttribute('data-sources', /\brequest\b/);
  await expect(networkNotices(page)).toHaveCount(0);
  await expect(pane.locator('.session-notice')).toHaveCount(0);
  await control(page, 'stall', { on: false });
  for (let step = 0; step < 15 && await page.locator('.connection-bar').count() > 0; step++) {
    await advanceClock(page, 2_000, { heartbeat: `${base}/__conn/heartbeat`, stepMs: 2_000 });
  }
  await expect(page.locator('.connection-bar')).toHaveCount(0, { timeout: 40_000 });
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('超时之后');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('回复：超时之后', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(networkNotices(page)).toHaveCount(0);
});

test('a refusal the host answered is still shown in place, and the connection bar stays away', async ({ page }) => {
  await installFakeClock(page);
  const { id } = await control(page, 'session', { name: '主机拒绝' }) as { id: string };
  await signIn(page);
  await control(page, 'refuse', { path: `/api/sessions/${id}`, status: 403, error: '主机不允许读取这个会话。' });
  const pane = await open(page, '主机拒绝');
  await expect(pane.getByText(/主机不允许读取这个会话。/)).toBeVisible();
  await advanceClock(page, 3_500, { heartbeat: `${base}/__conn/heartbeat` });
  await expect(page.locator('.connection-bar')).toHaveCount(0);
});

test('a 10 s stall that only short requests meet shows no connection bar, and the pane opened meanwhile loads once it passes', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page, { abortTimeout: true });
  await control(page, 'session', { name: '短暂停顿甲' });
  const { id } = await control(page, 'session', { name: '短暂停顿乙' }) as { id: string };
  const barSeen = await watchBar(page);
  await signIn(page);
  await open(page, '短暂停顿甲');
  const before = (await hostLog(page)).length;
  await control(page, 'stall', { on: true });
  const pane = await open(page, '短暂停顿乙');
  await advanceClock(page, 10_000, { heartbeat: `${base}/__conn/heartbeat`, stepMs: 4_000 });
  await control(page, 'stall', { on: false });
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('停顿之后');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('回复：停顿之后', { exact: true })).toBeVisible({ timeout: 20_000 });
  await advanceClock(page, 8_000, { heartbeat: `${base}/__conn/heartbeat`, stepMs: 4_000 });
  expect(await barSeen(), 'the bar never showed').toBeNull();
  expect((await reopened(page, id, before)).stream, 'the event stream stayed open').toBe(false);
  await expect(networkNotices(page)).toHaveCount(0);
});

test('a message taken while another tab was shown, its row off the page read, is not called undelivered', async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '长回合' }) as { id: string };
  await control(page, 'session', { name: '别的会话' });
  await signIn(page);
  await open(page, '别的会话');
  const pane = await open(page, '长回合');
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

async function asked(page: Page, id: string, from: number) {
  const rows = (await hostLog(page)).slice(from);
  return { watches: rows.filter(row => row.session === id).length, states: rows.filter(row => row.url === `/api/agent/${id}/lease`).length,
    histories: rows.filter(row => row.method === 'GET' && row.url.startsWith(`/api/sessions/${id}`)).length };
}
async function laterWhileHidden(page: Page, ms: number) {
  await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + ms);
  await sendHeartbeat(page, `${base}/__conn/heartbeat`);
  await flushPage(page);
}

test('a stream cut while the page is in the background is not tried again and no state is read, until the page is back: then at once', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  const { id } = await control(page, 'session', { name: '后台断流' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '后台断流');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 后台断流');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await control(page, 'emit', { id, text: '甲' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲', { timeout: 20_000 });
  await hide(page, true);
  await flushPage(page);
  const before = (await hostLog(page)).length;
  await control(page, 'cut');
  await control(page, 'emit', { id, text: '乙' });
  await advanceClock(page, 4_000, { heartbeat: null });
  expect(await asked(page, id, before)).toEqual({ watches: 0, states: 0, histories: 0 });
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1_000);
  await hide(page, false);
  await expect.poll(async () => (await asked(page, id, before)).watches, { timeout: 20_000 }).toBe(1);
  await page.clock.resume();
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙', { timeout: 20_000 });
  await control(page, 'settle', { id });
  await expect(pane.getByText('甲乙', { exact: true })).toHaveCount(1, { timeout: 20_000 });
});

test('back after more than 20 s away, a watch that looks connected is made again and goes on from where it stood', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  const { id } = await control(page, 'session', { name: '离开再回来' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '离开再回来');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 离开再回来');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await control(page, 'emit', { id, text: '甲' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲', { timeout: 20_000 });
  const before = (await hostLog(page)).length;
  await hide(page, true);
  await laterWhileHidden(page, 10_000);
  await hide(page, false);
  await advanceClock(page, 1_000, { heartbeat: `${base}/__conn/heartbeat` });
  expect((await asked(page, id, before)).watches, 'a short absence').toBe(0);
  await hide(page, true);
  await laterWhileHidden(page, 21_000);
  await hide(page, false);
  await expect.poll(async () => (await asked(page, id, before)).watches, { timeout: 20_000 }).toBe(1);
  await control(page, 'emit', { id, text: '乙' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙', { timeout: 20_000 });
  expect(await asked(page, id, before)).toMatchObject({ watches: 1, histories: 0 });
  await control(page, 'settle', { id });
  await expect(pane.getByText('甲乙', { exact: true })).toHaveCount(1, { timeout: 20_000 });
});

test('a stopped session with background work has its state read but is not watched, until 恢复 or the next message', async ({ page }) => {
  test.setTimeout(120_000);
  await installFakeClock(page);
  const { id } = await control(page, 'session', { name: '停止之后' }) as { id: string };
  await signIn(page);
  const pane = await open(page, '停止之后');
  const composer = pane.getByRole('textbox', { name: '消息', exact: true });
  const stopped = async (text: string) => {
    await composer.fill(`hold ${text}`);
    await pane.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => sent(page, id), { timeout: 20_000 }).toContain(`hold ${text}`);
    await control(page, 'emit', { id, text });
    await expect(pane.locator('[data-streaming]')).toContainText(text, { timeout: 20_000 });
    await control(page, 'background', { id, task: { taskId: 'bg-1', kind: 'bash', label: '后台构建', status: 'running' } });
    await pane.getByRole('button', { name: '停止', exact: true }).click();
    await expect(pane.getByRole('button', { name: '恢复', exact: true })).toBeVisible({ timeout: 20_000 });
    await flushPage(page);
    const from = (await hostLog(page)).length;
    await advanceClock(page, 31_000, { heartbeat: `${base}/__conn/heartbeat`, stepMs: 4_000 });
    await expect.poll(async () => (await asked(page, id, from)).states, { timeout: 20_000 }).toBeGreaterThan(0);
    await flushPage(page);
    expect((await asked(page, id, from)).watches).toBe(0);
    return from;
  };
  const first = await stopped('第一轮');
  await expect(pane.getByRole('button', { name: /^后台：/ })).toBeVisible();
  await pane.getByRole('button', { name: '恢复', exact: true }).click();
  await expect.poll(async () => (await asked(page, id, first)).watches, { timeout: 20_000 }).toBe(1);
  await expect(pane.getByRole('button', { name: '恢复', exact: true })).toHaveCount(0, { timeout: 20_000 });
  const second = await stopped('第二轮');
  await composer.fill('接着说');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('回复：接着说', { exact: true })).toBeVisible({ timeout: 20_000 });
  expect((await asked(page, id, second)).watches).toBe(1);
});
