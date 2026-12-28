// carries: packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/TurnActivity.tsx, packages/ui/src/session/session-turns.ts, packages/ui/src/session/session-view.css
import { test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { emit, fold, open, routeHistory, thread } from './session-quiet.ts';
import { expect, send, working } from './session-turn-error.ts';

// Nothing in a session's thread makes it slide sideways on a phone: a fold's line longer than the screen ends in an
// ellipsis, and the at-work line cuts a long tool name or description. Each test sizes the page itself, at every phone width.
const widths = [360, 390, 412];

const text = (value: string) => [{ type: 'text', text: value }];
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A turn background agents woke 28 times, its context compacted once: a fold line with all five of its parts. */
function wokenTurn(): [string, Record<string, unknown>][] {
  let minute = 0, call = 0;
  const say = (role: string, value: string) => ({ role, content: text(value), timestamp: Date.UTC(2026, 11, 2, 3, ++minute) });
  const calls = () => Array.from({ length: 5 }, () => ({ type: 'tool', toolKey: key(++call), toolName: 'Bash', args: { command: 'git status' },
    ended: true, isError: false, output: 'ok' }));
  const rows = [say('user', '把这一批做完'), ...calls(), say('assistant', '已经派出去了。'), ...Array.from({ length: 28 }, (_, round) => [
    ...(round === 25 ? [{ role: 'notice', source: 'compaction', content: text('上下文已压缩') }] : []),
    { role: 'notice', source: 'subagent', content: text(`Background agent \`agent${round}\` completed: 第 ${round} 步`) },
    say('assistant', '先看一眼。'), ...calls(), say('assistant', `第 ${round} 步合入了。`)]).flat()];
  return rows.map((row, index) => [`row-${index}`, row]);
}

/** The thread at `width`: how far it slides sideways, and how far `line` reaches past the message column. */
async function fit(page: Page, width: number, line: string) {
  await page.setViewportSize({ width, height: 800 });
  return thread(page).evaluate((element, line) => ({ sideways: element.scrollWidth - element.clientWidth,
    past: Math.max(0, Math.round(element.querySelector(line)!.getBoundingClientRect().right
      - element.querySelector('.session-tools')!.getBoundingClientRect().right)) }), line);
}

test('a fold line longer than the screen ends in an ellipsis and the thread does not slide sideways, folded or open @phone-390-only', async ({ page, request }, info) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await routeHistory(page, 'seed-pi', wokenTurn);
  await open(page, /^Pi 历史/);
  await expect(fold(page)).toContainText(/已唤醒 28 次 · 上下文压缩 1 次 · 28 条消息 · 145 次工具调用 · 耗时/);
  for (const state of ['folded', 'open']) {
    if (state === 'open') await fold(page).click();
    await expect(fold(page)).toHaveAttribute('aria-expanded', String(state === 'open'));
    for (const width of widths) {
      await expect.poll(() => fit(page, width, '.session-process-toggle'), `${state} at ${width}`).toEqual({ sideways: 0, past: 0 });
      const label = fold(page).locator('> span');
      expect(await label.evaluate(element => element.scrollWidth > element.clientWidth && getComputedStyle(element).textOverflow),
        `${state} at ${width}: cut`).toBe('ellipsis');
      await page.screenshot({ path: info.outputPath(`${state}-${width}.png`) });
    }
  }
});

test('the at-work line cuts a long tool name and the thread does not slide sideways @phone-390-only', async ({ page, request }, info) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const toolName = 'mcp__project_documents__search_every_shared_folder_by_its_content';
  await open(page, /^Pi 历史/);
  await send(page, '找一下资料');
  await emit(request, 'seed-pi', { type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, id: 'call-1', toolName, bytes: 8_602 } });
  const line = working(page);
  await expect(line).toContainText(`正在写 ${toolName} 参数`);
  await expectCut(page, name => info.outputPath(`writing-${name}.png`));
  // A command's description is cut the same way, its time beside it whole.
  const description = '把整个安卓应用从干净目录重新打一遍并核对所有签名与渠道包';
  await emit(request, 'seed-pi', { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'Bash', toolKey: key(721),
    args: { command: './build-android.sh --release --all-channels', description }, startedAt: Date.now() - 125_000 });
  await expect(line).toContainText(`正在运行：${description}`);
  await expect(line.locator('.session-working-detail')).toContainText('2 分 5 秒');
  await expectCut(page, name => info.outputPath(`running-${name}.png`));
});

/** At every phone width the at-work line stays one line in the screen: what it names cut with an ellipsis, its detail whole. */
async function expectCut(page: Page, shot: (name: string) => string) {
  const line = working(page);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => fit(page, width, '.session-working'), `at ${width}`).toEqual({ sideways: 0, past: 0 });
    const box = (await line.boundingBox())!;
    expect(box.height, `at ${width}`).toBeLessThan(32);
    const label = line.locator('span').first();
    expect(await label.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow), `at ${width}`).toBe('ellipsis');
    const detail = line.locator('.session-working-detail');
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth), `at ${width}`).toBe(true);
    await expect(detail).toBeInViewport();
    await page.screenshot({ path: shot(String(width)) });
  }
}
