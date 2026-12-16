// carries: packages/ui/src/session/TurnActivity.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/pending-send.ts, packages/session/src/host.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// From the press of 发送 to the reply's first words the turn always says where it is, against a real host service
// (test/conn-host-server.mjs) whose runtime the test paces: 正在发送… → 已送达，等待模型… with the seconds waited → what the
// model is at (思考中, 正在写 X 参数) → the reply. Sampled each 100 ms, no sample is blank.

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 9;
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

async function signIn(page: Page, name: string) {
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  // A phone keeps the session list behind 会话导航.
  if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await expect(pane.getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  return pane;
}

/**
 * Samples, each 100 ms from now on, what the conversation's end says of the turn: the at-work line when it is the last
 * thing there (under the newest message, not above a message still waiting for its echo), the pending message's state,
 * the streaming reply's words. Read back with `samples`.
 */
async function sample(page: Page) {
  await page.evaluate(() => {
    const read = () => {
      const pane = document.querySelector('.conversation-pane[data-selected="true"]');
      const text = (selector: string) => pane?.querySelector(selector)?.textContent?.trim() ?? '';
      const last = [...pane?.querySelectorAll('.session-working, article.session-message') ?? []].at(-1);
      return { at: Date.now(), working: last?.matches('.session-working') ? last.textContent?.trim() ?? '' : '',
        pending: text('article[data-pending] .session-message-status'), reply: text('article[data-streaming] .session-message-body'),
        sent: [...pane?.querySelectorAll('article[data-role="user"]') ?? []].some(row => row.textContent?.includes('核对清单')) };
    };
    const target = window as unknown as { turnSamples: ReturnType<typeof read>[] };
    target.turnSamples = [];
    setInterval(() => target.turnSamples.push(read()), 100);
  });
}
type Sample = { at: number; working: string; pending: string; reply: string; sent: boolean };
const samples = (page: Page) => page.evaluate(() => (window as unknown as { turnSamples: Sample[] }).turnSamples);
const blank = (item: Sample) => !item.working && !item.pending && !item.reply;

for (const [screen, viewport, name] of [['desktop', { width: 1100, height: 740 }, '状态甲'], ['phone', { width: 390, height: 800 }, '状态丙']] as const) {
  test(`${screen}: from 发送 to the reply's first words the turn always says where it is: sending, waiting for the model with its seconds, thinking, writing`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    const { id } = await control(page, 'session', { name }) as { id: string };
    // A cold runtime: the host takes the message at once and starts the Harness for 1.5 s.
    await control(page, 'pace', { start: 1_500 });
    const pane = await signIn(page, name);
    await sample(page);
    await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 核对清单');
    await pane.getByRole('button', { name: '发送', exact: true }).click();
    const line = pane.locator('.session-working');
    // The host took it; the model has not answered: it says so, with the seconds waited.
    await expect(line).toContainText('已送达，等待模型');
    await expect(line).toContainText(/\d+ 秒/);
    // Running, the model still silent for a while.
    await expect(pane.locator('.session-state')).toHaveText('运行中');
    await page.waitForTimeout(1_200);
    await expect(line).toContainText('已送达，等待模型');
    await control(page, 'update', { id, event: { type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } } });
    await expect(line).toContainText('思考中');
    await page.waitForTimeout(600);
    await control(page, 'update', { id, event: { type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } } });
    await page.waitForTimeout(600);
    await control(page, 'update', { id, event: { type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: 'c1', toolName: 'Write' } } });
    await expect(line).toContainText('正在写 Write 参数');
    await control(page, 'update', { id, event: { type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, id: 'c1', toolName: 'Write' } } });
    await page.waitForTimeout(600);
    await control(page, 'emit', { id, text: '第三项缺签字。' });
    await expect(pane.locator('article[data-streaming]')).toContainText('第三项缺签字。');
    await expect.poll(async () => (await samples(page)).some(item => item.reply)).toBe(true);
    const taken = await samples(page);
    // From the message's first showing (the press puts it at the conversation's end) to the reply's first words.
    const from = taken.findIndex(item => item.sent);
    const to = taken.findIndex(item => item.reply);
    expect(to).toBeGreaterThan(from);
    const gaps = taken.slice(from, to).filter(blank);
    expect(gaps, JSON.stringify(taken.slice(from, to).map(item => [item.working, item.pending].join('|')))).toEqual([]);
    await control(page, 'settle', { id });
    await expect(pane.locator('.session-state')).toHaveText('空闲');
  });
}

test('a model silent for more than 20 seconds reads as slow, still waited for', async ({ page }) => {
  test.setTimeout(90_000);
  await control(page, 'pace', { start: 0 });
  const { id } = await control(page, 'session', { name: '状态乙' }) as { id: string };
  await page.clock.install();
  const pane = await signIn(page, '状态乙');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('hold 慢一点');
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  const line = pane.locator('.session-working');
  await expect(line).toContainText('已送达，等待模型');
  await page.clock.fastForward(19_000);
  await expect(line).toContainText('已送达，等待模型');
  await page.clock.fastForward(2_000);
  await expect(line).toContainText('模型响应较慢，仍在等待');
  await expect(pane.locator('.session-state')).toHaveText('运行中');
  // Its first frame ends the wait.
  await control(page, 'update', { id, event: { type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } } });
  await expect(line).toContainText('思考中');
  await control(page, 'settle', { id });
});
