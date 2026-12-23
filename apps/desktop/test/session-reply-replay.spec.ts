// carries: packages/session/src/host.ts, packages/session/src/live-reply.ts, apps/station/src/event-stream.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/stream-token-rate.ts, packages/contract/src/wire/client/wire.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

// The page against a real host service (test/conn-host-server.mjs): a reply that streams on while the page shows another
// session is whole when the page comes back — the host's new watch sends it so far — and its rate goes on from its first
// tick instead of starting over. The page's clock is held, so each 300 ms tick runs when the test says.

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 8;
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
const hostLog = async (page: Page) => (await (await page.request.get(`${base}/__conn/log`)).json()) as { method: string; url: string; session?: string }[];

async function open(page: Page, name: string) {
  // A row reads its name, then when and with which Harness (「刚刚 · pi」).
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await expect(pane.getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  return pane;
}
const thread = (pane: Locator) => pane.getByRole('region', { name: '会话历史' });
const streamingRow = (pane: Locator) => thread(pane).locator('article[data-streaming]');
const rate = (pane: Locator) => thread(pane).locator('.session-turn-head').last().locator('.session-stream-rate');
const tps = (pane: Locator) => rate(pane).locator('.session-stream-tps');
/** pi-web's rate as the badge shows it. */
const shown = (tokens: number, seconds: number) => `${(tokens / seconds).toFixed(1)} t/s`;

test('switched away and back while a reply streams, the page shows it whole and its rate goes on', async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '重放甲' }) as { id: string };
  const { id: other } = await control(page, 'session', { name: '重放乙' }) as { id: string };
  await page.clock.install();
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  let pane = await open(page, '重放甲');
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  const at = await page.evaluate(() => Date.now());

  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 重放');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await control(page, 'emit', { id, text: '流式' });
  await expect(streamingRow(pane)).toHaveText('流式');
  await expect(rate(pane)).toHaveText('估算输出 Token 2');
  // The measurement starts at the first tick, with two tokens; a hundred more come.
  await page.clock.runFor(300);
  await control(page, 'emit', { id, text: 'x'.repeat(400) });
  await expect(rate(pane)).toContainText('102');
  await page.clock.runFor(900);
  await expect(tps(pane)).toHaveText(shown(100, 0.9));

  // To the other session: the page stops watching this one, which streams on without it.
  const before = (await hostLog(page)).length;
  pane = await open(page, '重放乙');
  await expect(streamingRow(pane)).toHaveCount(0);
  await control(page, 'emit', { id, text: 'y'.repeat(40) });
  // Back: a new watch, whose start brings the reply so far, the part streamed while away included.
  pane = await open(page, '重放甲');
  await expect(streamingRow(pane)).toHaveText(`流式${'x'.repeat(400)}${'y'.repeat(40)}`);
  await expect(rate(pane)).toContainText('112');
  // The idle session took no watch: the one since is this session's new one.
  const watches = (await hostLog(page)).slice(before).filter(row => row.method === 'POST' && row.url.endsWith('/watch'));
  expect(watches.filter(row => row.session === id)).toHaveLength(1);
  expect(watches.filter(row => row.session === other)).toHaveLength(0);
  // The rate goes on from the reply's first tick: 110 tokens since then, not since the page came back.
  const back = await page.evaluate(() => Date.now());
  await page.clock.runFor(300);
  await expect(tps(pane)).toHaveText(shown(110, (back + 300 - (at + 300)) / 1000));
  await control(page, 'emit', { id, text: '尾' });
  // The streaming row renders on requestAnimationFrame: advance the held clock until the tail is actually painted.
  await expect.poll(async () => {
    await page.clock.runFor(20);
    return streamingRow(pane).textContent();
  }).toBe(`流式${'x'.repeat(400)}${'y'.repeat(40)}尾`);

  // The reply ends: it reads once, as the answer.
  await control(page, 'settle', { id });
  await expect(streamingRow(pane)).toHaveCount(0);
  await expect(thread(pane).getByText(`流式${'x'.repeat(400)}${'y'.repeat(40)}尾`, { exact: true })).toHaveCount(1);
  await expect(thread(pane).locator('.session-stream-rate')).toHaveCount(0);
});

// A refresh watches again (SessionView.tsx rewatch: the watch may look connected and be dead, as on a phone back from
// sleep): on this host, which keeps the session's journal, the new watch catches up from where the old one stood, so the
// reply shows whole and goes on, nothing streamed twice.
test('a pull past the history\'s top while a reply streams watches again and keeps the reply whole', async ({ page }) => {
  test.setTimeout(90_000);
  const { id } = await control(page, 'session', { name: '重连丙' }) as { id: string };
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const pane = await open(page, '重连丙');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 重连');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await control(page, 'emit', { id, text: '甲段' });
  await expect(streamingRow(pane)).toHaveText('甲段');

  const before = (await hostLog(page)).length;
  await thread(pane).evaluate(el => { el.scrollTop = 0; });
  await thread(pane).hover();
  await page.waitForTimeout(350);
  await page.mouse.wheel(0, -120);
  await expect.poll(async () => (await hostLog(page)).slice(before)
    .filter(row => row.method === 'POST' && row.url.endsWith('/watch') && row.session === id).length).toBe(1);
  await expect(pane.locator('.session-thread > .shell-pull')).not.toHaveAttribute('data-refreshing');
  await control(page, 'emit', { id, text: '乙段' });
  await expect(streamingRow(pane)).toHaveText('甲段乙段');
  await control(page, 'settle', { id });
  await expect(thread(pane).getByText('甲段乙段', { exact: true })).toHaveCount(1);
});
