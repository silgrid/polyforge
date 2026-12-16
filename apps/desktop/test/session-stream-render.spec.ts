// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx
import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

// A reply streaming into a long session re-renders only the streaming row: the finished messages above it keep their
// render (review R1-15). The page's React reports each commit to a stand-in for the DevTools hook, which counts the
// session messages whose component ran in that commit. SESSION_RENDER_PERF=<file> also measures main-thread time per
// streamed chunk (500 messages, 300 chunks) and writes the numbers there.

type Counts = { commits: number; completed: number; streaming: number; keys: string[] };
declare global { interface Window { __renderCounts: Counts; __renderWalk: boolean } }

/** A stand-in for React DevTools' global hook: React's production build reports each commit to it. */
function installRenderHook() {
  const counts = { commits: 0, completed: 0, streaming: 0, keys: [] as string[] };
  window.__renderCounts = counts;
  window.__renderWalk = true;
  // The fibers of the last committed tree: one found again was not rendered in this commit, nor was anything under it.
  let previous = new WeakSet<object>();
  type Fiber = { tag: number; flags: number; alternate: Fiber | null; child: Fiber | null; sibling: Fiber | null; return: Fiber | null; stateNode: unknown };
  const component = new Set([0, 1, 11, 14, 15]); // function, class, forwardRef, memo, simple memo
  const hook = {
    supportsFiber: true, isDisabled: false, renderers: new Map(),
    inject(renderer: unknown) { hook.renderers.set(hook.renderers.size + 1, renderer); return hook.renderers.size; },
    checkDCE() {}, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, setStrictMode() {},
    onCommitFiberRoot(_id: number, root: { current: Fiber }) {
      counts.commits++;
      if (!window.__renderWalk) return;
      const seen = new WeakSet<object>();
      const stack: Fiber[] = [root.current];
      while (stack.length) {
        const fiber = stack.pop()!;
        seen.add(fiber);
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
        const node = fiber.stateNode;
        if (fiber.tag !== 5 || !(node instanceof HTMLElement) || !node.matches('article.session-message')) continue;
        let owner = fiber.return;
        while (owner && !component.has(owner.tag)) owner = owner.return;
        // PerformedWork (flag 1): the component ran, rather than bailing out.
        if (!owner || previous.has(owner) || (owner.alternate !== null && !(owner.flags & 1))) continue;
        if (node.dataset.streaming !== undefined) counts.streaming++;
        else {
          counts.completed++;
          if (node.dataset.messageKey) counts.keys.push(node.dataset.messageKey);
        }
      }
      previous = seen;
    },
  };
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true });
}

type Row = [string, Record<string, unknown>];
const at = (n: number) => Date.UTC(2026, 11, 1, 2, 0, 0) + n * 1_000;
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** About 500 messages over 240 turns: Markdown replies, every tenth turn with a reply and a tool call in its process. */
function longHistory(): Row[] {
  const rows: Row[] = [];
  for (let turn = 0; turn < 240; turn++) {
    rows.push([`u${turn}`, { role: 'user', content: `第 ${turn} 个问题：核对模块 ${turn}`, timestamp: at(turn * 10) }]);
    if (turn % 10 === 0) {
      rows.push([`p${turn}`, { role: 'assistant', content: `先查看模块 ${turn}。`, timestamp: at(turn * 10 + 1) }]);
      rows.push([`t${turn}`, { type: 'tool', toolKey: key(turn), toolName: 'Bash', ended: true, isError: false, output: 'ok',
        args: { command: `npm test -- ${turn}` } }]);
    }
    rows.push([`a${turn}`, { role: 'assistant', timestamp: at(turn * 10 + 5), content:
      `**模块 ${turn}** 已核对：\n\n- 接口一致\n- 测试 ${turn} 项通过\n\n\`\`\`ts\nconst module${turn} = ${turn};\n\`\`\`\n\n详见 [说明](https://example.com/${turn})。` }]);
  }
  return rows;
}

/** The rows the turn added, as the host records them: a read after the turn holds them, as it holds the rows before. */
let added: Row[] = [];
async function routeHistory(page: Page, history: Row[]) {
  added = [];
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => {
    const rows = [...history, ...added];
    return route.fulfill({ json: { sessionId: 'seed-pi', context: {
      messages: rows.map(([, row]) => row), entryIds: rows.map(([id]) => id), oldestEntryId: rows[0]?.[0], hasMore: false,
    } } });
  });
}

/** Ends the turn with the fixture's answer, which the history then holds too. */
async function release(request: APIRequestContext) {
  added.push(['live-answer', { role: 'assistant', content: [{ type: 'text', text: '流式回答完成' }], timestamp: Date.now() }]);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi', entryId: 'live-answer' } })).ok()).toBe(true);
}

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const streamingRow = (page: Page) => thread(page).locator('article[data-streaming]');

/** Opens seed-pi with the long history and starts a turn, whose reply has streamed its first chunk. */
async function startStreaming(page: Page) {
  await page.addInitScript(installRenderHook);
  await routeHistory(page, longHistory());
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  // A phone lists the sessions behind the navigation's button.
  if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(thread(page).getByText('模块 239', { exact: true })).toBeVisible();
  // The prompt's echo names the row the history keeps it under.
  expect((await page.request.post('/__fixture/prompt-rows', { data: { id: 'seed-pi', rows: ['live-prompt'] } })).ok()).toBe(true);
  added.push(['live-prompt', { role: 'user', content: '总结全部模块', timestamp: Date.now() }]);
  await page.getByLabel('消息', { exact: true }).fill('总结全部模块');
  // Enter is a line break on a phone: its 发送 sends.
  if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '发送', exact: true }).click();
  else await page.getByLabel('消息', { exact: true }).press('Enter');
  await expect(streamingRow(page)).toContainText('流式');
  // The turn's start reads the history again and the lease follows: let them settle before counting.
  await page.waitForTimeout(500);
}

const chunk = (n: number) => n % 12 === 11 ? `\n\n- 第 ${n} 段要点\n` : ` 片段${n}`;

/** Streams `count` chunks, each one waiting for the page to show it, so each reaches its own commit. */
async function stream(page: Page, request: APIRequestContext, count: number, from = 0) {
  for (let n = from; n < from + count; n++) {
    const response = await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: chunk(n) },
    } } });
    expect(response.ok()).toBe(true);
    await page.waitForFunction(mark => document.querySelector('article[data-streaming]')?.textContent?.includes(mark),
      n % 12 === 11 ? `第 ${n} 段要点` : `片段${n}`, { polling: 'raf' });
  }
}

/** Scrolls the thread by `by` and waits for its scroll event, as a reader's scroll reaches it before the next chunk. */
const scrollThread = (page: Page, by: number) => thread(page).evaluate(async (el, distance) => {
  const event = new Promise<void>(resolve => el.addEventListener('scroll', () => resolve(), { once: true }));
  el.scrollTop = distance === null ? el.scrollHeight : el.scrollTop + distance;
  await event;
  return el.scrollTop;
}, Number.isFinite(by) ? by : null);

const resetCounts = (page: Page, walk = true) => page.evaluate(walking => {
  Object.assign(window.__renderCounts, { commits: 0, completed: 0, streaming: 0, keys: [] });
  window.__renderWalk = walking;
}, walk);
const readCounts = (page: Page) => page.evaluate(() => ({ ...window.__renderCounts, keys: [...window.__renderCounts.keys] }));

/**
 * The page's layouts while it runs, from a Chrome trace: how many, their CPU time (which a loaded machine does not stretch
 * as it does wall time), and how many the page's own scripts forced — a read of a layout value such as the thread's
 * scrollHeight after a change, which lays the transcript out once more. Playwright's own reads (its trace snapshots) are
 * not the page's.
 */
async function traceLayouts(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  type Frame = { url?: string };
  const events: { name: string; tdur?: number; args?: { beginData?: { stackTrace?: Frame[] } } }[] = [];
  cdp.on('Tracing.dataCollected', ({ value }) => { events.push(...value as unknown as typeof events); });
  await cdp.send('Tracing.start', { traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline.stack'] },
    transferMode: 'ReportEvents' });
  return {
    async stop() {
      const done = new Promise<void>(resolve => cdp.once('Tracing.tracingComplete', () => resolve()));
      await cdp.send('Tracing.end');
      await done;
      await cdp.detach();
      const layouts = events.filter(event => event.name === 'Layout');
      const own = new URL(page.url()).origin;
      return {
        count: layouts.length,
        forced: layouts.filter(event => event.args?.beginData?.stackTrace?.some(frame => frame.url?.startsWith(own))).length,
        cpuMs: layouts.reduce((sum, event) => sum + (event.tdur ?? 0), 0) / 1_000,
      };
    },
  };
}

// A streaming reply follows its tail without laying the transcript out from script for each chunk (the thread's size
// observer scrolls after the frame's own layout); a reader scrolled up still hears of new text.
for (const [name, phone] of [['desktop', false], ['phone', true]] as const) {
  test.describe(`on a ${name}`, () => {
    if (phone) test.use({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    test('streamed chunks force no layout of the transcript from the page\'s scripts, and the tail stays in view', async ({ page, request }) => {
      test.setTimeout(90_000);
      await startStreaming(page);
      const trace = await traceLayouts(page);
      await stream(page, request, 40);
      const layouts = await trace.stop();
      expect(layouts.count).toBeGreaterThan(20);
      expect(layouts.forced).toBeLessThanOrEqual(2);
      const tail = await thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
      expect(tail).toBeLessThan(80);
      await expect(streamingRow(page)).toBeInViewport();
    });
  });
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('completed messages do not re-render while a reply streams into a long session', async ({ page, request }) => {
  await startStreaming(page);
  const articles = await thread(page).locator('article.session-message').count();
  expect(articles).toBeGreaterThan(400);
  await resetCounts(page);
  await stream(page, request, 40);
  const counts = await readCounts(page);
  // Each chunk renders the streaming row; no finished message renders again.
  expect(counts.streaming).toBeGreaterThanOrEqual(40);
  expect(counts.completed).toBe(0);
  // The thread follows the growing reply at its bottom; scrolled up, it stays where the reader is.
  const gap = () => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  expect(await gap()).toBeLessThan(2);
  const top = await scrollThread(page, -600);
  await stream(page, request, 12, 40);
  expect(await thread(page).evaluate(el => el.scrollTop)).toBe(top);
  await scrollThread(page, Infinity);
  await stream(page, request, 12, 52);
  expect(await gap()).toBeLessThan(2);
  expect((await readCounts(page)).completed).toBe(0);
  // A call's progress renders the view (its card and the running list), still not the finished messages.
  const emit = (event: object) => request.post('/__fixture/emit', { data: { id: 'seed-pi', event } });
  const call = { toolCallId: 'live-bash', toolName: 'Bash' };
  expect((await emit({ type: 'tool_execution_start', ...call, args: { command: 'npm test' } })).ok()).toBe(true);
  for (const output of ['第一行', '第一行\n第二行', '第一行\n第二行\n第三行']) {
    expect((await emit({ type: 'tool_execution_update', ...call, partialResult: output })).ok()).toBe(true);
  }
  await expect(thread(page).locator('details.session-tool').last()).toContainText('第三行');
  expect((await readCounts(page)).completed).toBe(0);
  // The streamed Markdown still renders, and the turn ends with its answer in place of the streaming row.
  await expect(streamingRow(page).locator('li')).toHaveCount(5);
  await release(request);
  await expect(streamingRow(page)).toHaveCount(0);
  await expect(thread(page).getByText('流式回答完成', { exact: true })).toBeVisible();
  await expect(thread(page).getByText('总结全部模块', { exact: true })).toBeVisible();
});

test('a turn\'s end re-renders none of the messages the history held before it: only the rows it adds', async ({ page, request }) => {
  await startStreaming(page);
  const before = new Set(await thread(page).locator('article.session-message[data-message-key]')
    .evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.messageKey!)));
  expect(before.size).toBeGreaterThan(400);
  await resetCounts(page);
  // The turn ends: the page reads the history again (its tail, the new rows with it) and its status.
  await release(request);
  await expect(thread(page).getByText('流式回答完成', { exact: true })).toBeVisible();
  await page.waitForTimeout(1_000);
  const { keys } = await readCounts(page);
  expect(keys.filter(key => before.has(key))).toEqual([]);
});

test('under 4x CPU throttling a reply streamed at 20 chunks a second, with a call reporting progress, shows each chunk once its main thread is free', async ({ page, request }) => {
  test.setTimeout(120_000);
  await startStreaming(page);
  // A call of the turn runs on (a background one, as a sub-agent's): it started before the reply that now streams.
  const call = { toolCallId: 'paced-bash', toolName: 'Bash' };
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: {
    type: 'tool_execution_start', ...call, args: { command: 'npm test' } } } })).ok()).toBe(true);
  await expect(thread(page).locator('details.session-tool').filter({ hasText: 'npm test' })).toBeVisible();
  // Timed without the counting walk (it visits every element of the page at each commit).
  await resetCounts(page, false);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  // In the page: each change of the streaming row's text, each read of the event stream that brought a chunk, and each
  // long task of the main thread.
  await page.evaluate(() => {
    const seen = { changes: [] as number[], arrivals: [] as number[], busy: [] as [number, number][] };
    (window as unknown as { __stream: typeof seen }).__stream = seen;
    let last = document.querySelector('article[data-streaming]')?.textContent ?? '';
    new MutationObserver(() => {
      const text = document.querySelector('article[data-streaming]')?.textContent ?? '';
      if (text !== last) { last = text; seen.changes.push(performance.now()); }
    }).observe(document.querySelector('section.session-thread')!, { subtree: true, childList: true, characterData: true });
    new PerformanceObserver(list => { for (const entry of list.getEntries()) seen.busy.push([entry.startTime, entry.duration]); })
      .observe({ type: 'longtask' });
    const read = ReadableStreamDefaultReader.prototype.read;
    const decoder = new TextDecoder();
    ReadableStreamDefaultReader.prototype.read = function (this: ReadableStreamDefaultReader<unknown>) {
      return read.call(this).then(result => {
        if (result.value instanceof Uint8Array && decoder.decode(result.value).includes('text_delta')) seen.arrivals.push(performance.now());
        return result;
      });
    } as typeof read;
  });
  const events: object[] = [];
  for (let n = 0; n < 160; n++) {
    events.push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: chunk(n) } });
    // A busy call's output, as often as the host sends it (host.ts coalesceMs: one each 150 ms).
    if (n % 3 === 2) events.push({ type: 'tool_execution_update', ...call, partialResult: `第 ${n} 行输出` });
  }
  expect((await request.post('/__fixture/pace', { data: { id: 'seed-pi', events, everyMs: 50 } })).ok()).toBe(true);
  await expect.poll(async () => (await (await request.get('/__fixture/paced')).json()).done, { timeout: 60_000 }).toBe(true);
  await expect(streamingRow(page)).toContainText('片段159', { timeout: 30_000 });
  const { changes, arrivals, busy } = await page.evaluate(() =>
    (window as unknown as { __stream: { changes: number[]; arrivals: number[]; busy: [number, number][] } }).__stream);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  // How long the page held each chunk it had read before showing it, less the time its main thread was busy meanwhile.
  // The wall clock between changes is not the page's to keep on a shared machine: there the 4x throttle comes on top of
  // the other processes' load and stretches every task (the main thread busy 80–90% of the stream, against 10% alone),
  // and a stretch of busy tasks is no chunk held back. What stays the page's: rendering a chunk as soon as it is free.
  const held = arrivals.map(arrived => {
    const shown = changes.find(at => at >= arrived) ?? arrived;
    const working = busy.reduce((sum, [start, length]) => sum + Math.max(0, Math.min(start + length, shown) - Math.max(start, arrived)), 0);
    return shown - arrived - working;
  });
  const gaps = changes.slice(1).map((at, index) => at - changes[index]);
  console.log(JSON.stringify({ changes: changes.length, arrivals: arrivals.length, span: Math.round(changes.at(-1)! - changes[0]),
    maxGap: Math.round(Math.max(...gaps)), maxHeld: Math.round(Math.max(...held)), busy: Math.round(busy.reduce((sum, [, length]) => sum + length, 0)) }));
  // The 160 chunks came over about 11 s (213 events, one each 50 ms): the row changed throughout (a frame shows what came
  // since the last), and no chunk waited 250 ms on an idle main thread (a frame is 16 ms; reads come about each 50 ms).
  expect(changes.at(-1)! - changes[0]).toBeGreaterThan(8_000);
  expect(arrivals.length).toBeGreaterThan(30);
  expect(Math.max(...held)).toBeLessThan(250);
});

test('main-thread time per streamed chunk (SESSION_RENDER_PERF)', async ({ page, request }) => {
  const out = process.env.SESSION_RENDER_PERF;
  test.skip(!out, 'set SESSION_RENDER_PERF=<file> to measure');
  test.setTimeout(180_000);
  await startStreaming(page);
  const articles = await thread(page).locator('article.session-message').count();
  const chunks = 300;
  // Counted with the fiber walk; timed without it.
  await resetCounts(page);
  await stream(page, request, chunks);
  const counts = await readCounts(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(item => [item.name, item.value]));
  await resetCounts(page, false);
  const trace = await traceLayouts(page);
  const before = await metric();
  const started = Date.now();
  await stream(page, request, chunks, chunks);
  const after = await metric();
  const layouts = await trace.stop();
  const timed = await readCounts(page);
  const ms = (name: string) => (after[name] - before[name]) * 1_000;
  const result = {
    articles, chunks,
    commitsPerChunk: counts.commits / chunks,
    completedRowRendersPerChunk: counts.completed / chunks,
    streamingRowRendersPerChunk: counts.streaming / chunks,
    timedCommitsPerChunk: timed.commits / chunks,
    scriptMsPerChunk: ms('ScriptDuration') / chunks,
    layoutMsPerChunk: ms('LayoutDuration') / chunks,
    taskMsPerChunk: ms('TaskDuration') / chunks,
    layoutsPerChunk: layouts.count / chunks,
    pageForcedLayoutsPerChunk: layouts.forced / chunks,
    layoutCpuMsPerChunk: layouts.cpuMs / chunks,
    wallMs: Date.now() - started,
  };
  writeFileSync(out!, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
});
