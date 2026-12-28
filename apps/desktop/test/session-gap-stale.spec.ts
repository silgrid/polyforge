// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts, apps/station/src/event-stream.ts, packages/session/src/host.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// A real host service behind a proxy that takes the network away (test/conn-host-server.mjs). The reply ends while the
// page is away, with more since than the host keeps: the turn comes back as still running with no reply being written.
// The half reply must go as soon as the history read holds the whole one, not wait for the turn's next reply.

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 2;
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
const hostLog = async (page: Page) => (await (await page.request.get(`${base}/__conn/log`)).json()) as { method: string; url: string }[];

test('a gap the host cannot fill while the turn runs a tool drops the stale half reply with the history read, once', async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '缺口' }) as { id: string };
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: /^缺口/ }).first().click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 缺口');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('hold 缺口', { exact: true })).toBeVisible();
  await control(page, 'emit', { id, text: '甲乙半截' });
  await expect(pane.locator('[data-streaming]')).toContainText('甲乙半截');

  await control(page, 'network', { offline: true });
  // Away: the reply ends with a call, the call starts, and the host's journal moves past everything the page saw.
  await control(page, 'event', { id, event: { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(),
    content: [{ type: 'text', text: '甲乙半截写完' }, { type: 'toolCall', id: 'call-gap', name: 'bash', arguments: { command: 'sleep 60' } }] } } });
  await control(page, 'event', { id, event: { type: 'tool_execution_start', toolCallId: 'call-gap', toolName: 'bash', args: { command: 'sleep 60' } } });
  await control(page, 'flood', { id, count: 2100 });
  const before = (await hostLog(page)).length;
  await control(page, 'network', { offline: false });

  // The watch could not catch up, so the page reads the history, which holds the whole reply.
  await expect.poll(async () => (await hostLog(page)).slice(before).some(row => row.method === 'GET' && row.url.startsWith(`/api/sessions/${id}`)),
    { timeout: 30_000 }).toBe(true);
  await expect(pane.getByText('甲乙半截写完', { exact: true })).toHaveCount(1, { timeout: 15_000 });
  await expect(pane.locator('[data-streaming]')).toHaveCount(0, { timeout: 5_000 });
  await expect(pane.getByText('甲乙半截', { exact: true })).toHaveCount(0);
  await expect(pane.getByRole('button', { name: '停止', exact: true })).toBeVisible();
});

test('a call that ran before a gap the host cannot fill is named again as what the turn waits for', async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '长命令' }) as { id: string };
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: /^长命令/ }).first().click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 长命令');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('hold 长命令', { exact: true })).toBeVisible();
  await control(page, 'event', { id, event: { type: 'tool_execution_start', toolCallId: 'call-long', toolName: 'bash', args: { command: 'npm test' } } });
  const working = pane.locator('.session-working');
  await expect(working).toContainText('正在运行：npm test');
  await control(page, 'network', { offline: true });
  await control(page, 'flood', { id, count: 2100 });
  const before = (await hostLog(page)).length;
  await control(page, 'network', { offline: false });
  await expect.poll(async () => (await hostLog(page)).slice(before).some(row => row.method === 'GET' && row.url.startsWith(`/api/sessions/${id}`)),
    { timeout: 30_000 }).toBe(true);
  await expect(working).toContainText('正在运行：npm test', { timeout: 15_000 });
  await expect(pane.locator('details.session-tool[data-state="running"]')).toHaveCount(1);
});

test("a reply that comes while the recovery's history read is on its way stays, once", async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '迟到的历史' }) as { id: string };
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: /^迟到的历史/ }).first().click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 迟到的历史');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('hold 迟到的历史', { exact: true })).toBeVisible();
  await control(page, 'emit', { id, text: '半截' });
  await expect(pane.locator('[data-streaming]')).toContainText('半截');

  await control(page, 'network', { offline: true });
  await control(page, 'flood', { id, count: 2100 });
  // The host answers each read at once; the page gets the answers only after the reply below.
  const { promise: replied, resolve: reply } = Promise.withResolvers<void>();
  let answered = 0;
  await page.route(new RegExp(`/api/sessions/${id}\\?`), async route => {
    const response = await route.fetch().catch(() => undefined);
    if (!response) return route.abort();
    answered++;
    await replied;
    return route.fulfill({ response });
  });
  await control(page, 'network', { offline: false });
  // The new watch's own read and the recovery's.
  await expect.poll(() => answered, { timeout: 30_000 }).toBeGreaterThan(1);
  await control(page, 'event', { id, event: { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(),
    content: [{ type: 'text', text: '中间回复' }, { type: 'toolCall', id: 'call-late', name: 'bash', arguments: { command: 'sleep 60' } }] } } });
  await control(page, 'event', { id, event: { type: 'tool_execution_start', toolCallId: 'call-late', toolName: 'bash', args: { command: 'sleep 60' } } });
  await expect(pane.getByText('中间回复', { exact: true })).toBeVisible();
  reply();
  await page.waitForTimeout(1_500);
  await expect(pane.getByText('中间回复', { exact: true })).toHaveCount(1);
});

test('a finished call opened while the turn runs stays open when the history is read again after a gap the host cannot fill', async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '展开的卡片' }) as { id: string };
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: /^展开的卡片/ }).first().click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 展开的卡片');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.getByText('hold 展开的卡片', { exact: true })).toBeVisible();
  // Two calls after one reply: neither is drawn inline.
  const calls = [{ id: 'call-one', command: 'npm run lint' }, { id: 'call-two', command: 'npm run build' }];
  await control(page, 'event', { id, event: { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(),
    content: [{ type: 'text', text: '先跑两项检查' }, ...calls.map(call => ({ type: 'toolCall', id: call.id, name: 'bash', arguments: { command: call.command } }))] } } });
  for (const call of calls) {
    await control(page, 'event', { id, event: { type: 'tool_execution_start', toolCallId: call.id, toolName: 'bash', args: { command: call.command } } });
    const content = [{ type: 'text', text: `${call.id} 的输出` }];
    await control(page, 'event', { id, event: { type: 'tool_execution_end', toolCallId: call.id, toolName: 'bash', result: { content }, isError: false } });
    await control(page, 'event', { id, event: { type: 'message_end', message: { role: 'toolResult', toolCallId: call.id, toolName: 'bash', content,
      isError: false, timestamp: Date.now() } } });
  }
  const card = pane.locator('details.session-tool').filter({ hasText: 'npm run lint' });
  await expect(card).toHaveAttribute('data-state', 'success');
  await card.locator('summary').click();
  await expect(card).toHaveAttribute('open', '');

  await control(page, 'network', { offline: true });
  await control(page, 'event', { id, event: { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(),
    content: [{ type: 'text', text: '断线时写的' }, { type: 'toolCall', id: 'call-three', name: 'bash', arguments: { command: 'sleep 60' } }] } } });
  await control(page, 'flood', { id, count: 2100 });
  await control(page, 'network', { offline: false });
  // Only the history read holds it.
  await expect(pane.getByText('断线时写的', { exact: true })).toHaveCount(1, { timeout: 30_000 });
  await expect(pane.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('open', '');
});
