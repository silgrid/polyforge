// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/session-turns.ts, packages/ui/src/session/session-view.css, packages/contract/src/wire/client/wire.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { emit, fold, open, routeHistory, thread } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';
import { earlierRepliesStayPut } from './long-turns.ts';

// A long Claude turn as pi-web lays it out: each call's thinking and the calls it made are one block while it runs;
// ended, the user message, one fold line and the answer's text, nothing under it — though the history read after the
// turn is a tail of it that leaves its first rows out (live rows it does not hold were shown after the answer).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text', text }] });
const thinking = (text: string, durationMs?: number) => ({ type: 'thinking', thinking: text, ...(durationMs ? { durationMs } : {}) });
const toolKey = (n: number) => `00000000-0000-4000-8000-${String(4180 + n).padStart(12, '0')}`;

/** What shows outside the folds, in order: `user`, `fold`, `call` (a call's thinking and its calls), `tool`, `say:<text>`. */
async function layout(page: Page) {
  return thread(page).locator('.session-tools').evaluate(root =>
    [...root.querySelectorAll('.session-call, article.session-message, details.session-tool, .session-process-toggle')]
      .filter(node => !node.closest('.session-process-body') && (node.matches('.session-call') || !node.closest('.session-call')))
      .map(node => {
        if (node.matches('.session-call')) return 'call';
        if (node.matches('.session-process-toggle')) return 'fold';
        if (node.matches('details')) return 'tool';
        if (node.getAttribute('data-role') === 'user') return 'user';
        const copy = node.cloneNode(true) as Element;
        copy.querySelectorAll('.session-thinking, .session-message-actions').forEach(part => part.remove());
        return `say:${copy.textContent?.trim()}`;
      }));
}

test('a turn of 30 calls ends as one fold over its answer, in place and once, with a history tail that leaves its start out', async ({ page, request }) => {
  const id = 'seed-claude';
  const calls = 30;
  const at = Date.now();
  const ask = say('user', '把清单逐项核对一遍');
  const rows = { now: [['u1', { ...ask, timestamp: at }]] as Row[] };
  // The read is the history's last 50 rows, as the host's default tail.
  await routeHistory(page, id, () => rows.now.slice(-50), () => rows.now.length > 50);
  await emit(request, id, { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain(id);

  const history: Row[] = [['u1', { ...ask, timestamp: at }]];
  for (let n = 1; n <= calls; n++) {
    // The first call thought 0.3 s (no time shows), the rest 1.6 s (2 秒, rounded).
    const quiet = { role: 'assistant', content: [thinking(`**第 ${n} 步**：读 item-${n}.md。\n再往下看。`, n === 1 ? 300 : 1600)], timestamp: at + n * 10 };
    await emit(request, id, { type: 'message_end', message: { ...quiet, entryId: `s${n}` } });
    const call = { toolCallId: `call-${n}`, toolName: 'read', toolKey: toolKey(n) };
    await emit(request, id, { type: 'tool_execution_start', ...call, args: { path: `item-${n}.md` } });
    await emit(request, id, { type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
    history.push([`s${n}`, quiet],
      [`t${n}`, { type: 'tool', toolKey: toolKey(n), toolName: 'read', args: { path: `item-${n}.md` }, ended: true, isError: false, output: 'ok' }]);
  }
  // Running: each call's thinking and its call are one block, not a line of their own.
  const blocks = thread(page).locator('.session-call');
  await expect(blocks).toHaveCount(calls);
  await expect(blocks.first().locator('.session-thinking')).toHaveCount(1);
  await expect(blocks.first().locator('details.session-tool')).toHaveCount(1);
  await expect(thread(page).locator('.session-thinking:not(.session-call .session-thinking)')).toHaveCount(0);
  // Folded, the thinking reads as its first line, Markdown marks left out; its time rounded, none under half a second.
  await expect(blocks.nth(0).locator('.session-thinking-preview')).toHaveText('思考过程：第 1 步：读 item-1.md。');
  await expect(blocks.nth(0).locator('.session-thinking-time')).toHaveCount(0);
  await expect(blocks.nth(1).locator('.session-thinking-time')).toHaveText('，已思考 2 秒');

  const answer = { role: 'assistant', content: [thinking('都核对完了。', 2000), say('assistant', '30 项都已核对，无缺漏。').content[0]],
    timestamp: at + 1_000 };
  history.push(['a1', answer]);
  rows.now = history;
  expect((await request.post('/__fixture/release', { data: { id, reply: { ...answer, entryId: 'a1' } } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');

  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') {
      await page.reload();
      await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
    }
    const final = thread(page).getByRole('article').filter({ hasText: '30 项都已核对，无缺漏。' });
    await expect(final, pass).toBeVisible();
    // One fold, then the answer's text: no thinking above or under it, no call's thinking after it, none twice.
    // The tail starts inside the turn (its user message and first six calls lie before it): a turn without its anchor.
    await expect.poll(() => layout(page), pass).toEqual(['fold', 'say:30 项都已核对，无缺漏。']);
    await expect(final.locator('.session-thinking'), pass).toHaveCount(0);
    await expect(thread(page).locator('.session-thinking'), pass).toHaveCount(0);
    await fold(page).click();
    const body = thread(page).locator('.session-process-body');
    // In the fold: the calls the tail holds (from the 7th), each once, and the answer's thinking last.
    await expect(body.locator('.session-call'), pass).toHaveCount(calls - 6);
    await expect(body.locator('.session-thinking-preview').filter({ hasText: '第 7 步' }), pass).toHaveCount(1);
    await expect(body.locator('.session-thinking-preview').filter({ hasText: '第 6 步' }), pass).toHaveCount(0);
    await expect(body.locator('.session-thinking-preview').last(), pass).toHaveText('思考过程：都核对完了。');
  }
});

test("thinking after a turn's answer folds with its process: nothing but the answer under the fold line", async ({ page }) => {
  const rows: Row[] = [['u1', say('user', '看一下')],
    ['s1', { role: 'assistant', content: [thinking('先读文件。')] }],
    ['t1', { type: 'tool', toolKey: toolKey(90), toolName: 'read', args: { path: 'a.md' }, ended: true, isError: false, output: 'ok' }],
    ['a1', say('assistant', '看完了。')],
    ['s2', { role: 'assistant', content: [thinking('还有别的吗？')] }]];
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  await expect(thread(page).getByText('看完了。')).toBeVisible();
  await expect.poll(() => layout(page)).toEqual(['user', 'fold', 'say:看完了。']);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
});

/** Records every text the thread shows from now on that holds a piece of a thinking tag. */
async function watchTags(page: Page) {
  await thread(page).evaluate(root => {
    const seen: string[] = [];
    Object.assign(window, { tagsSeen: seen });
    new MutationObserver(() => {
      const text = root.textContent ?? '';
      if (/[<>]|thinking/.test(text)) seen.push(text);
    }).observe(root, { childList: true, subtree: true, characterData: true });
  });
  return () => page.evaluate(() => (window as unknown as { tagsSeen: string[] }).tagsSeen);
}

for (const shown of [true, false]) {
  test(`a thinking tag in the text folds as thinking, live and read back${shown ? '' : '; with 显示思考过程 off only the text shows'}`, async ({ page, request }) => {
    if (!shown) expect((await request.post('/__fixture/reset', { data: { clientState: { chatShowThinking: false } } })).ok()).toBe(true);
    const id = 'seed-pi';
    const wait = { timeout: 20_000 };
    const ask = say('user', '核对清单第三项');
    const rows = { now: [['u1', ask]] as Row[] };
    await routeHistory(page, id, () => rows.now);
    await emit(request, id, { type: 'agent_start' });
    await open(page, /^Pi 历史/);
    await expect(page.locator('.session-state')).toHaveText('运行中', wait);
    await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json()), wait).toContain(id);
    await expect(thread(page).getByText('核对清单第三项')).toBeVisible(wait);
    const tagsSeen = await watchTags(page);
    const start = () => emit(request, id, { type: 'message_start', message: { role: 'assistant', content: [] } });
    const write = async (...pieces: string[]) => {
      for (const delta of pieces) await emit(request, id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } });
    };
    const folds = thread(page).locator('.session-thinking');
    const working = thread(page).locator('.session-working');
    /** The reply being written is one line of thinking, or with thinking off the at-work line alone. */
    const thinks = async (line: string) => {
      if (shown) {
        await expect(folds.last().locator('.session-thinking-toggle')).toHaveText(`思考过程：${line}`, wait);
        await expect(folds.last().locator('.session-thinking-toggle')).toHaveAttribute('aria-expanded', 'false');
      } else await expect(working).toHaveText('正在处理', wait);
    };

    // Closed, then its text.
    await start();
    await write('\n<thin', 'king>\n先看', '清单。</thi');
    await thinks('先看清单。');
    await write('nking>\n\n先读', '清单。');
    await expect(thread(page).getByText('先读清单。', { exact: true })).toBeVisible(wait);
    const first = { ...say('assistant', '\n<thinking>\n先看清单。</thinking>\n\n先读清单。'), entryId: 'a1' };
    await emit(request, id, { type: 'message_end', message: first });

    // Left open before a call: thinking while it is written, text once it ended.
    await start();
    await write('<thinking>\n要读 ', 'checklist.md。');
    await thinks('要读 checklist.md。');
    const opened = { ...say('assistant', '<thinking>\n要读 checklist.md。'), entryId: 'a2' };
    await emit(request, id, { type: 'message_end', message: opened });
    await expect(thread(page).getByRole('article').getByText('要读 checklist.md。', { exact: true })).toBeVisible(wait);
    await expect(folds).toHaveCount(shown ? 1 : 0);
    const read = { toolCallId: 'tag-read', toolName: 'read', toolKey: toolKey(92) };
    await emit(request, id, { type: 'tool_execution_start', ...read, args: { path: 'checklist.md' } });
    await emit(request, id, { type: 'tool_execution_end', ...read, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });

    const answer = { ...say('assistant', '<thinking>第三项缺签字。</thinking>\n第三项缺少签字。'), entryId: 'a3' };
    rows.now = [['u1', ask], ['a1', first], ['a2', opened],
      ['t1', { type: 'tool', toolKey: read.toolKey, toolName: 'read', args: { path: 'checklist.md' }, ended: true, isError: false, output: 'ok' }],
      ['a3', answer]];
    expect((await request.post('/__fixture/release', { data: { id, reply: answer } })).ok()).toBe(true);
    await expect(page.locator('.session-state')).toHaveText('空闲', wait);

    for (const pass of ['live', 'reload']) {
      if (pass === 'reload') {
        expect(await tagsSeen()).toEqual([]);
        await page.reload();
        await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
      }
      await expect.poll(() => layout(page), { ...wait, message: pass }).toEqual(['user', 'fold', 'say:第三项缺少签字。']);
      await fold(page).click();
      const body = thread(page).locator('.session-process-body');
      await expect(body.locator('.session-message p'), pass).toHaveText(['先读清单。', '要读 checklist.md。']);
      await expect(body.locator('.session-thinking-toggle'), pass).toHaveText(shown ? ['思考过程：先看清单。', '思考过程：第三项缺签字。'] : []);
      await expect(thread(page), pass).not.toContainText('thinking');
    }
  });
}

test('a reply of tagged thinking alone is no answer: the reply before it is, and copies without the tag', async ({ page }) => {
  const rows: Row[] = [['u1', say('user', '看一下')],
    ['a1', say('assistant', '<thinking>\n先读文件。\n</thinking>\n\n看完了。')],
    ['a2', say('assistant', '<thinking>\n还有别的吗？\n</thinking>')]];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await expect.poll(() => layout(page), { timeout: 20_000 }).toEqual(['user', 'fold', 'say:看完了。']);
  const answer = thread(page).getByRole('article').filter({ hasText: '看完了。' });
  await answer.hover();
  await answer.getByRole('button', { name: '复制', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 20_000 }).toBe('看完了。');
});

test('a long thinking line keeps its time inside the column on a 360 px screen: the line ends in an ellipsis', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  const long = '核对第 3 项：先读 item-3.md，看签字和日期是否齐全，再对照总表里的编号与金额。';
  const rows: Row[] = [['u1', say('user', '核对')],
    ['s1', { role: 'assistant', content: [thinking(long, 4200)] }],
    ['t1', { type: 'tool', toolKey: toolKey(91), toolName: 'read', args: { path: 'item-3.md' }, ended: true, isError: false, output: 'ok' }],
    ['a1', { role: 'assistant', content: [thinking(long, 3000), say('assistant', '齐了。').content[0]] }]];
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  await fold(page).click();
  const lines = thread(page).locator('.session-process-body .session-thinking');
  await expect(lines).toHaveCount(2);
  for (const line of await lines.all()) {
    const [box, time] = [await line.boundingBox(), await line.locator('.session-thinking-time').boundingBox()];
    expect(time!.x + time!.width).toBeLessThanOrEqual(box!.x + box!.width + 0.5);
    expect(await line.locator('.session-thinking-preview').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  }
});

for (const [harness, id, name] of [['Claude', 'seed-claude', /^Claude 历史/], ['Pi', 'seed-pi', /^Pi 历史/]] as const) {
  test(`${harness}: turn after turn longer than the history tail, with background work: an earlier reply never shows again at the end, nor twice, nor as the answer`, async ({ page, request }) => {
    test.setTimeout(120_000);
    await earlierRepliesStayPut(page, request, { id, name });
  });
}
