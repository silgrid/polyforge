// carries: packages/ui/src/session/stream-token-rate.ts, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/kit/SessionIcon.tsx, packages/ui/src/session/session-view.css, packages/contract/src/wire/client/wire.ts
// The page's clock is held, so each 300 ms tick runs when the test says and the rate is exact.
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { pickTheme, settingsDialog } from './theme-mist-fixture.ts';

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const streamingRow = (page: Page) => thread(page).locator('article[data-streaming]');
const head = (page: Page) => thread(page).locator('.session-turn-head').last();
const rate = (page: Page) => head(page).locator('.session-stream-rate');
const tps = (page: Page) => rate(page).locator('.session-stream-tps');

const emit = async (request: APIRequestContext, id: string, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id, event } })).ok()).toBe(true);
const delta = (request: APIRequestContext, id: string, text: string) =>
  emit(request, id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } });
const release = async (request: APIRequestContext, id: string) =>
  expect((await request.post('/__fixture/release', { data: { id } })).ok()).toBe(true);

/** From here on only `runFor` moves the clock. */
async function open(page: Page, session: string) {
  await page.clock.install();
  await signIn(page);
  await page.getByRole('button', { name: session, exact: true }).click();
  await expect(thread(page).locator('article.session-message').first()).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  return page.evaluate(() => Date.now());
}

async function send(page: Page, text: string) {
  await page.getByLabel('消息', { exact: true }).fill(text);
  await page.getByLabel('消息', { exact: true }).press('Enter');
  await expect(streamingRow(page)).toContainText('流式');
}

/** The rate as the badge shows it. */
const shown = (tokens: number, seconds: number) => `${(tokens / seconds).toFixed(1)} t/s`;

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a streaming reply shows its tokens and rate beside the model, keeps its rate across a switch and drops both at its end', async ({ page, request }) => {
  test.setTimeout(60_000);
  const at = await open(page, 'Pi 历史 Pi');
  await send(page, '数一数');
  // 「流式」: two CJK characters, two tokens. No rate before the first tick, nor in the first half second.
  await expect(rate(page)).toHaveText('估算输出 Token 2');
  await expect(rate(page)).toHaveAttribute('title', '流式输出期间的估算 Token 数');
  await expect(head(page).locator('h2')).toHaveText(/^pi/);
  await page.clock.runFor(300);
  // 400 more characters, a hundred tokens: the measurement started at the first tick, with two.
  await delta(page.request, 'seed-pi', 'x'.repeat(400));
  await expect(rate(page)).toContainText('102');
  await page.clock.runFor(300);
  await expect(tps(page)).toHaveCount(0);
  await page.clock.runFor(600);
  expect(await page.evaluate(() => Date.now())).toBe(at + 1_200);
  await expect(tps(page)).toHaveText(shown(100, 0.9));
  await expect(tps(page)).toHaveAttribute('data-tier', 'fast');
  await expect(tps(page)).toHaveAttribute('title', '估算速率：快（≥50 Token/秒）');
  // Nothing more streams: the rate falls through the four colours.
  await page.clock.runFor(1_200);
  await expect(tps(page)).toHaveText(shown(100, 2.1));
  await expect(tps(page)).toHaveAttribute('data-tier', 'good');
  await expect(tps(page)).toHaveAttribute('title', '估算速率：较快（30–50 Token/秒）');
  await page.clock.runFor(2_100);
  await expect(tps(page)).toHaveText(shown(100, 4.2));
  await expect(tps(page)).toHaveAttribute('data-tier', 'fair');
  await expect(tps(page)).toHaveAttribute('title', '估算速率：一般（15–30 Token/秒）');
  // One more token before the clock goes on: page-stream.ts reopens a stream quiet for idleTimeoutMs, and the reopened
  // one starts the head over while the clock is held.
  await delta(page.request, 'seed-pi', 'x'.repeat(4));
  await expect(rate(page)).toContainText('103');
  await page.clock.runFor(3_000);
  await expect(tps(page)).toHaveText(shown(101, 7.2));
  await expect(tps(page)).toHaveAttribute('data-tier', 'slow');
  await expect(tps(page)).toHaveAttribute('title', '估算速率：慢（<15 Token/秒）');

  // The view is new, the reply is not: the host's live snapshot brings its text so far, and the rate goes on from the
  // reply's first tick rather than starting over.
  await page.getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  await expect(rate(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(streamingRow(page)).toContainText('x'.repeat(404));
  await expect(rate(page)).toContainText('103');
  const back = await page.evaluate(() => Date.now());
  await page.clock.runFor(300);
  await expect(tps(page)).toHaveText(shown(101, (back + 300 - (at + 300)) / 1000));

  await release(page.request, 'seed-pi');
  await expect(streamingRow(page)).toHaveCount(0);
  await expect(thread(page).getByText('流式回答完成', { exact: true })).toBeVisible();
  await expect(thread(page).locator('.session-stream-rate')).toHaveCount(0);
});

test('a reply joined without its stamp times only what streams after; the next reply of the turn starts its own', async ({ page, request }) => {
  test.setTimeout(60_000);
  await open(page, 'Pi 历史 Pi');
  await send(page, '数一数');
  await page.clock.runFor(300);
  await delta(page.request, 'seed-pi', 'x'.repeat(400));
  await expect(rate(page)).toContainText('102');
  // The next reply starts with no time of its own: a new measurement, from its own first tokens.
  await emit(request, 'seed-pi', { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '流式' + 'x'.repeat(400) }] } });
  await emit(request, 'seed-pi', { type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: '第二段' }] } });
  await expect(rate(page)).toHaveText('估算输出 Token 3');
  await page.clock.runFor(300);
  // The row redraws once an animation frame and the clock is held: only now has a frame run. (When both events land in
  // one render the row stays mounted and shows the first reply until then.)
  await expect(streamingRow(page)).toHaveText('第二段');
  await delta(page.request, 'seed-pi', 'y'.repeat(80));
  await expect(rate(page)).toContainText('23');
  await page.clock.runFor(600);
  await expect(tps(page)).toHaveText(shown(20, 0.6));
  // Without the reply's stamp there is nothing to go on from; the text already there took an unknown time, so only what
  // streams after it counts.
  await page.getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(rate(page)).toContainText('23');
  await page.clock.runFor(300);
  await expect(tps(page)).toHaveCount(0);
  await delta(page.request, 'seed-pi', 'z'.repeat(40));
  await expect(rate(page)).toContainText('33');
  await page.clock.runFor(600);
  await expect(tps(page)).toHaveText(shown(10, 0.6));
  await release(page.request, 'seed-pi');
  await expect(thread(page).locator('.session-stream-rate')).toHaveCount(0);
});

/** The reply has written nothing yet. Returns the clock's time. */
async function startReply(page: Page, request: APIRequestContext) {
  const id = 'seed-pi';
  await emit(request, id, { type: 'agent_start' });
  const at = await open(page, 'Pi 历史 Pi');
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain(id);
  await emit(request, id, { type: 'message_start', message: { role: 'assistant', content: [], timestamp: at, provider: 'fixture', model: 'fixture-model' } });
  return at;
}
const update = (request: APIRequestContext, id: string, assistantMessageEvent: object) =>
  emit(request, id, { type: 'message_update', assistantMessageEvent });

// The reply's text, its thinking and the arguments of the calls it writes all count: one reply, one start.
test('thinking, then text, then a call\'s arguments: each counts, the rate shows from the thinking on and never starts over', async ({ page, request }) => {
  test.setTimeout(60_000);
  await startReply(page, request);
  // 400 characters, a hundred tokens, on the head with no text written.
  await update(request, 'seed-pi', { type: 'thinking_start', contentIndex: 0 });
  await update(request, 'seed-pi', { type: 'thinking_delta', contentIndex: 0, delta: 'x'.repeat(400) });
  await expect(rate(page)).toHaveText('估算输出 Token 100');
  await page.clock.runFor(300);
  await update(request, 'seed-pi', { type: 'thinking_delta', contentIndex: 0, delta: 'x'.repeat(400) });
  await expect(rate(page)).toContainText('200');
  await page.clock.runFor(600);
  await expect(tps(page)).toHaveText(shown(100, 0.6));
  await update(request, 'seed-pi', { type: 'thinking_end', contentIndex: 0 });
  await update(request, 'seed-pi', { type: 'text_delta', contentIndex: 1, delta: '流式' });
  await expect(rate(page)).toContainText('202');
  await page.clock.runFor(300);
  await expect(tps(page)).toHaveText(shown(102, 0.9));
  // 800 bytes of arguments, about 200 tokens more; they still count once the call is written.
  await update(request, 'seed-pi', { type: 'toolcall_start', contentIndex: 2, id: 'call-write', toolName: 'Write' });
  await update(request, 'seed-pi', { type: 'toolcall_delta', contentIndex: 2, id: 'call-write', toolName: 'Write', bytes: 800 });
  await expect(rate(page)).toContainText('402');
  await page.clock.runFor(300);
  await expect(tps(page)).toHaveText(shown(302, 1.2));
  await update(request, 'seed-pi', { type: 'toolcall_end', contentIndex: 2 });
  await page.clock.runFor(300);
  await expect(rate(page)).toContainText('402');
  await release(page.request, 'seed-pi');
  await expect(thread(page).locator('.session-stream-rate')).toHaveCount(0);
});

test('a call\'s arguments alone, with no text or thinking, show their tokens and rate on the head', async ({ page, request }) => {
  test.setTimeout(60_000);
  await startReply(page, request);
  await update(request, 'seed-pi', { type: 'toolcall_start', contentIndex: 0, id: 'call-bash', toolName: 'Bash' });
  await update(request, 'seed-pi', { type: 'toolcall_delta', contentIndex: 0, id: 'call-bash', toolName: 'Bash', bytes: 400 });
  await expect(rate(page)).toHaveText('估算输出 Token 100');
  await page.clock.runFor(300);
  await update(request, 'seed-pi', { type: 'toolcall_delta', contentIndex: 0, id: 'call-bash', toolName: 'Bash', bytes: 1200 });
  await page.clock.runFor(600);
  await expect(tps(page)).toHaveText(shown(200, 0.6));
  await release(page.request, 'seed-pi');
});

test('with 显示思考过程 off the thinking shows not, yet counts: the head has its tokens and rate', async ({ page, request }) => {
  test.setTimeout(60_000);
  expect((await request.post('/__fixture/reset', { data: { clientState: { chatShowThinking: false } } })).ok()).toBe(true);
  await startReply(page, request);
  await update(request, 'seed-pi', { type: 'thinking_start', contentIndex: 0 });
  await update(request, 'seed-pi', { type: 'thinking_delta', contentIndex: 0, delta: 'x'.repeat(400) });
  await expect(rate(page)).toHaveText('估算输出 Token 100');
  await expect(thread(page).locator('.session-thinking')).toHaveCount(0);
  await page.clock.runFor(300);
  await update(request, 'seed-pi', { type: 'thinking_delta', contentIndex: 0, delta: 'x'.repeat(400) });
  await page.clock.runFor(600);
  await expect(tps(page)).toHaveText(shown(100, 0.6));
  await release(page.request, 'seed-pi');
});

/** The page's theme colours as the badge draws them: text and fill, `[r, g, b]`. */
const tierColours = (page: Page) => page.evaluate(() => {
  const box = document.createElement('div');
  document.body.append(box);
  const parse = (value: string) => value.match(/\d+(\.\d+)?/g)!.slice(0, 3).map(Number);
  const colours = Object.fromEntries(['fast', 'good', 'fair', 'slow'].map(tier => {
    const badge = document.createElement('span');
    badge.className = 'session-stream-tps';
    badge.dataset.tier = tier;
    box.append(badge);
    const style = getComputedStyle(badge);
    return [tier, { text: parse(style.color), fill: parse(style.backgroundColor) }];
  }));
  box.remove();
  return colours;
});
const distance = (a: number[], b: number[]) => Math.hypot(...a.map((value, index) => value - b[index]));
const luminance = (rgb: number[]) => {
  const [r, g, b] = rgb.map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: number[], b: number[]) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

test('the four rate colours tell apart at a glance and read clearly in each theme', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, 'Pi 历史 Pi');
  await page.clock.resume();
  const themes = [['light', () => page.emulateMedia({ colorScheme: 'light' })], ['dark', () => page.emulateMedia({ colorScheme: 'dark' })],
    ['mist', async () => {
      await page.emulateMedia({ colorScheme: 'light' });
      await pickTheme(page, '雾青');
      await settingsDialog(page).press('Escape');
    }]] as const;
  for (const [theme, apply] of themes) {
    await apply();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const colours = await tierColours(page);
    const tiers = Object.keys(colours);
    for (const tier of tiers) {
      expect(contrast(colours[tier].text, colours[tier].fill), `${theme} ${tier} contrast`).toBeGreaterThanOrEqual(4.5);
    }
    // RGB distance; 雾青's accent is a teal close to its green.
    for (const [index, a] of tiers.entries()) {
      for (const b of tiers.slice(index + 1)) {
        const apart = Math.max(distance(colours[a].text, colours[b].text), distance(colours[a].fill, colours[b].fill));
        expect(apart, `${theme} ${a}/${b}`).toBeGreaterThanOrEqual(48);
      }
    }
  }
});
