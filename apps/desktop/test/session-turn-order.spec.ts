// carries: packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-turns.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/kit/model-label.ts, packages/ui/src/session/session-view.css, packages/ui/src/session/session-tools.css
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

// A turn reads as one reply: its harness and model head it once, its texts and tool calls follow in the order they
// happened — live, after it ends and folds, and read back from the history — and a model switched mid-turn shows where
// it changed. The model calls of a turn used to read as separate replies, each with its own head, all texts first and
// all tool cards after them.
type Row = [string, Record<string, unknown>];
const key = (n: number) => `00000000-0000-4000-8000-${String(500 + n).padStart(12, '0')}`;
const user = (text: string) => ({ role: 'user', content: text });
const reply = (text: string, model?: string, provider?: string) =>
  ({ role: 'assistant', content: [{ type: 'text', text }], ...(model ? { model } : {}), ...(provider ? { provider } : {}) });
const call = (n: number, toolName: string, args: Record<string, unknown>, isError = false) =>
  ({ type: 'tool', toolKey: key(n), toolName, ended: true, isError, output: isError ? 'DAEMON-503' : 'ok', args });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const fold = (page: Page) => thread(page).locator('.session-process-toggle');
const heads = (page: Page) => thread(page).locator('.session-turn-head');

/** Answers the session's history from `rows()`, read on every request. */
async function routeHistory(page: Page, id: string, rows: () => Row[]) {
  await page.route(new RegExp(`/api/sessions/${id}(?:/context)?\\?`), route => route.fulfill({ json: { sessionId: id, context: {
    messages: rows().map(([, row]) => row), entryIds: rows().map(([entry]) => entry), oldestEntryId: rows()[0]?.[0], hasMore: false,
  } } }));
}

async function open(page: Page, name: RegExp) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
}

const emit = async (request: APIRequestContext, id: string, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id, event } })).ok()).toBe(true);
/** A message as the host reports it live: naming the row the routed history holds it under. */
const said = async (request: APIRequestContext, id: string, message: object, entryId: string) =>
  emit(request, id, { type: 'message_end', message: { ...message, entryId } });
/** The rows the next prompts' echoes take in the routed history. */
const promptRows = async (request: APIRequestContext, id: string, rows: string[]) =>
  expect((await request.post('/__fixture/prompt-rows', { data: { id, rows } })).ok()).toBe(true);

/** Runs a call the way the host reports it: its start, then its end. */
async function runCall(request: APIRequestContext, id: string, n: number, toolName: string, args: Record<string, unknown>, isError = false) {
  const identity = { toolCallId: `call-${n}`, toolName, toolKey: key(n) };
  await emit(request, id, { type: 'tool_execution_start', ...identity, args });
  await emit(request, id, { type: 'tool_execution_end', ...identity, isError,
    result: { content: [{ type: 'text', text: isError ? 'DAEMON-503' : 'ok' }] } });
}

/**
 * The transcript from the prompt `from` on, in document order: `head:` the turn's head, `user:`/`say:` a message (by
 * the first of `texts` it holds), `tool:` a card's title, `fold` the fold line, `working` the at-work line.
 */
async function order(page: Page, from: string, texts: string[]) {
  const items = await thread(page).locator('.session-tools').evaluate((root, needles) =>
    [...root.querySelectorAll('.session-turn-head, article.session-message, details.session-tool, .session-process-toggle, .session-working')]
      .map(node => {
        if (node.matches('.session-turn-head')) return `head:${node.textContent!.trim()}`;
        if (node.matches('.session-process-toggle')) return 'fold';
        if (node.matches('.session-working')) return 'working';
        if (node.matches('details')) return `tool:${node.querySelector('.session-tool-label')!.textContent!.trim()}`;
        const text = node.textContent!;
        return `${node.getAttribute('data-role') === 'user' ? 'user' : 'say'}:${needles.find(needle => text.includes(needle)) ?? text.trim()}`;
      }), texts);
  return items.slice(items.indexOf(`user:${from}`));
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

const piTexts = ['查看工单队列', '我先读一下技能说明。', '连不上（DAEMON-503）', '流式回答完成'];

test('Pi: one head per turn and texts interleaved with tool cards live, after the turn folds, and after a reload', async ({ page, request }) => {
  let rows: Row[] = [['u0', user('历史提问')], ['a0', reply('Pi 历史回答')]];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  await expect(thread(page).getByText('Pi 历史回答')).toBeVisible();
  await promptRows(request, 'seed-pi', ['u1']);
  await page.getByLabel('消息', { exact: true }).fill('查看工单队列');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');

  await said(request, 'seed-pi', reply('我先读一下技能说明。', 'glm-5.3', 'zai'), 'a1');
  await runCall(request, 'seed-pi', 1, 'read', { path: 'skills/polyforge/SKILL.md' });
  await runCall(request, 'seed-pi', 2, 'bash', { command: 'pf queue' }, true);
  await said(request, 'seed-pi', reply('连不上（DAEMON-503），换个方式。', 'glm-5.3', 'zai'), 'a2');
  await runCall(request, 'seed-pi', 3, 'bash', { command: 'pf doctor' });
  const live = ['user:查看工单队列', 'head:pi/glm-5.3', 'say:我先读一下技能说明。', 'tool:读取 skills/polyforge/SKILL.md', 'tool:运行 pf queue',
    'say:连不上（DAEMON-503）', 'tool:运行 pf doctor'];
  // Running: the turn stays open, in the order it happened, under one head; the at-work line continues it.
  await expect.poll(() => order(page, '查看工单队列', piTexts)).toEqual([...live, 'working']);
  await expect(fold(page)).toHaveCount(0);
  await expect(page.locator('.session-working .session-avatar')).toHaveCount(0);
  // The turn before keeps its own head.
  await expect(heads(page)).toHaveText(['pi', 'pi/glm-5.3']);

  rows = [...rows, ['u1', user('查看工单队列')], ['a1', reply('我先读一下技能说明。', 'glm-5.3', 'zai')],
    ['t1', call(1, 'read', { path: 'skills/polyforge/SKILL.md' })], ['t2', call(2, 'bash', { command: 'pf queue' }, true)],
    ['a2', reply('连不上（DAEMON-503），换个方式。', 'glm-5.3', 'zai')], ['t3', call(3, 'bash', { command: 'pf doctor' })],
    ['a3', reply('流式回答完成', 'glm-5.3', 'zai')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi', entryId: 'a3' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  // Ended: the process folds under one line between the head and the answer.
  const ended = ['user:查看工单队列', 'fold', 'head:pi/glm-5.3', 'say:流式回答完成'];
  await expect.poll(() => order(page, '查看工单队列', piTexts)).toEqual(ended);
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*2 条消息 · 3 次工具调用$/);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await fold(page).click();
  const opened = ['user:查看工单队列', 'fold', ...live.slice(2), 'head:pi/glm-5.3', 'say:流式回答完成'];
  await expect.poll(() => order(page, '查看工单队列', piTexts)).toEqual(opened);
  await expect(heads(page)).toHaveCount(2);

  // Read back from the history after a reload: the same order and the same single head.
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect.poll(() => order(page, '查看工单队列', piTexts)).toEqual(ended);
  await fold(page).click();
  await expect.poll(() => order(page, '查看工单队列', piTexts)).toEqual(opened);
  await expect(heads(page)).toHaveCount(2);
});

test('Claude: one head per turn and texts interleaved with tool cards, live and read back', async ({ page, request }) => {
  const texts = ['列出改动', '先看一下状态。', '有两处改动。', '流式回答完成'];
  const sonnet = (text: string) => reply(text, 'claude-sonnet-4-5-20250929', 'claude');
  let rows: Row[] = [['c0', user('Claude 历史问题')], ['c1', reply('Claude 历史回答')]];
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  await expect(thread(page).getByText('Claude 历史回答')).toBeVisible();
  await promptRows(request, 'seed-claude', ['c2']);
  await page.getByLabel('消息', { exact: true }).fill('列出改动');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  // The Claude adapter reports each text block as a message of its own and each tool_use block as a call.
  await said(request, 'seed-claude', sonnet('先看一下状态。'), 'c3');
  await runCall(request, 'seed-claude', 11, 'Bash', { command: 'git status' });
  await said(request, 'seed-claude', sonnet('有两处改动。'), 'c5');
  await runCall(request, 'seed-claude', 12, 'Read', { file_path: 'README.md' });
  const live = ['user:列出改动', 'head:Claude Code/Sonnet 4.5', 'say:先看一下状态。', 'tool:运行 git status', 'say:有两处改动。',
    'tool:读取 README.md'];
  await expect.poll(() => order(page, '列出改动', texts)).toEqual([...live, 'working']);

  rows = [...rows, ['c2', user('列出改动')], ['c3', sonnet('先看一下状态。')], ['c4', call(11, 'Bash', { command: 'git status' })],
    ['c5', sonnet('有两处改动。')], ['c6', call(12, 'Read', { file_path: 'README.md' })], ['c7', sonnet('流式回答完成')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', entryId: 'c7' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect.poll(() => order(page, '列出改动', texts)).toEqual(['user:列出改动', 'fold', 'head:Claude Code/Sonnet 4.5', 'say:流式回答完成']);
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*2 条消息 · 2 次工具调用$/);
  await fold(page).click();
  await expect.poll(() => order(page, '列出改动', texts)).toEqual(['user:列出改动', 'fold', ...live.slice(2),
    'head:Claude Code/Sonnet 4.5', 'say:流式回答完成']);
});

test('a model switched mid-turn shows its name where it changed, folded or open, live or read back', async ({ page, request }) => {
  const texts = ['换模型核对', '先用 glm 看。', 'kimi 接着看。', 'kimi 的结论', '流式回答完成'];
  const rows: Row[] = [
    ['u1', user('换模型核对')], ['a1', reply('先用 glm 看。', 'glm-5.3', 'zai')], ['t1', call(21, 'read', { path: 'a.md' })],
    ['a2', reply('kimi 接着看。', 'kimi-k2', 'moonshot')], ['t2', call(22, 'read', { path: 'b.md' })],
    ['a3', reply('kimi 的结论', 'kimi-k2', 'moonshot')],
  ];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  const say = (text: string) => thread(page).getByRole('article').filter({ hasText: text });
  const marker = (text: string) => say(text).locator('.session-model-switch');
  // Folded, the answer follows the head directly: it names the model that took over.
  await expect.poll(() => order(page, '换模型核对', texts)).toEqual(['user:换模型核对', 'fold', 'head:pi/glm-5.3', 'say:kimi 的结论']);
  await expect(marker('kimi 的结论')).toHaveText('改用 kimi-k2');
  await expect(marker('kimi 的结论')).toHaveAttribute('title', 'moonshot / kimi-k2');
  // Open, the switch shows on the reply where it happened, and only there.
  await fold(page).click();
  await expect(marker('kimi 接着看。')).toHaveText('改用 kimi-k2');
  await expect(marker('先用 glm 看。')).toHaveCount(0);
  await expect(marker('kimi 的结论')).toHaveCount(0);
  await expect(heads(page)).toHaveText(['pi/glm-5.3']);

  // Live: a reply from another model than the turn's head shows the switch as it arrives.
  await page.getByLabel('消息', { exact: true }).fill('再看一次');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await emit(request, 'seed-pi', { type: 'message_end', message: reply('glm 先看。', 'glm-5.3', 'zai') });
  await runCall(request, 'seed-pi', 23, 'read', { path: 'c.md' });
  await emit(request, 'seed-pi', { type: 'message_end', message: reply('换成 Sonnet 看。', 'claude-sonnet-4-5-20250929', 'anthropic') });
  await expect(marker('换成 Sonnet 看。')).toHaveText('改用 Sonnet 4.5');
  await expect(marker('glm 先看。')).toHaveCount(0);
  await expect(heads(page).last()).toHaveText('pi/glm-5.3');
});

test('a turn read back mid-run continues in order: its stored rows first, then what arrives live, under its one head', async ({ page, request }) => {
  const texts = ['检查配置', '先读配置。', '配置缺一项。'];
  let rows: Row[] = [['u0', user('历史提问')], ['a0', reply('Pi 历史回答')]];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  await promptRows(request, 'seed-pi', ['u1']);
  await page.getByLabel('消息', { exact: true }).fill('检查配置');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await said(request, 'seed-pi', reply('先读配置。', 'glm-5.3', 'zai'), 'a1');
  await runCall(request, 'seed-pi', 31, 'read', { path: 'workspace.yaml' });
  rows = [...rows, ['u1', user('检查配置')], ['a1', reply('先读配置。', 'glm-5.3', 'zai')], ['t1', call(31, 'read', { path: 'workspace.yaml' })]];

  // A reload reads the turn so far from the history and watches the rest.
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(page.locator('.session-location .session-sr-only')).toHaveText('实时事件已连接');
  await runCall(request, 'seed-pi', 32, 'bash', { command: 'pf doctor' });
  await said(request, 'seed-pi', reply('配置缺一项。', 'glm-5.3', 'zai'), 'a2');
  await runCall(request, 'seed-pi', 33, 'edit', { path: 'workspace.yaml' });
  await expect.poll(() => order(page, '检查配置', texts)).toEqual(['user:检查配置', 'head:pi/glm-5.3', 'say:先读配置。', 'tool:读取 workspace.yaml',
    'tool:运行 pf doctor', 'say:配置缺一项。', 'tool:编辑 workspace.yaml', 'working']);
  await expect(heads(page)).toHaveCount(2);
});

test('every reply keeps 复制 in the row under its text, shown on hover or focus; only a turn\'s answer has its time there', async ({ page, request }) => {
  const at = (second: number) => Date.UTC(2026, 11, 1, 3, 0, second);
  const timed = (text: string, second: number) => ({ ...reply(text, 'glm-5.3', 'zai'), timestamp: at(second) });
  let rows: Row[] = [
    ['u1', { ...user('核对复制'), timestamp: at(0) }], ['a1', timed('先读第一份。', 1)], ['t1', call(41, 'read', { path: 'a.md' })],
    ['a2', timed('再读第二份。', 2)], ['t2', call(42, 'read', { path: 'b.md' })], ['a3', timed('两份都核对完了。', 3)],
  ];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  const article = (text: string) => thread(page).getByRole('article').filter({ hasText: text });
  const group = (text: string) => article(text).getByRole('group', { name: '消息操作' });
  const look = (text: string) => group(text).evaluate(node => {
    const style = getComputedStyle(node);
    const own = node.getBoundingClientRect();
    const row = node.closest('article')!.getBoundingClientRect();
    const body = node.closest('article')!.querySelector('.session-message-body')!.getBoundingClientRect();
    const copy = node.querySelector('button')!;
    return { position: style.position, opacity: getComputedStyle(copy).opacity, under: own.top >= body.bottom - 1,
      extra: Math.round(row.height - body.height) };
  });
  await page.mouse.move(1, 1);

  // Folded, the answer keeps its row under it: 复制 and the time.
  await expect(article('两份都核对完了。')).toBeVisible();
  expect(await look('两份都核对完了。')).toMatchObject({ position: 'static' });
  expect((await look('两份都核对完了。')).extra).toBeGreaterThanOrEqual(24);
  await expect(group('两份都核对完了。').locator('time')).toHaveCount(1);
  // Its 复制 shows on hover or focus, its time always (pi-web, owner 2026-12-03).
  const copyShown = () => group('两份都核对完了。').getByRole('button', { name: '复制', exact: true }).evaluate(node => getComputedStyle(node).opacity);
  await expect.poll(copyShown).toBe('0');
  expect(await group('两份都核对完了。').locator('time').evaluate(node => getComputedStyle(node).opacity)).toBe('1');
  await article('两份都核对完了。').hover();
  await expect.poll(copyShown).toBe('1');
  await page.mouse.move(1, 1);

  // Open, a reply before the answer keeps 复制 in its row under the text, never over it; hidden until hover.
  await fold(page).click();
  await page.mouse.move(1, 1);
  await expect.poll(() => look('先读第一份。')).toMatchObject({ position: 'static', opacity: '0', under: true });
  expect((await look('先读第一份。')).extra).toBeGreaterThanOrEqual(22);
  await expect(group('先读第一份。').getByRole('button')).toHaveText(['复制']);
  await expect(group('先读第一份。').locator('time')).toHaveCount(0);
  await article('先读第一份。').hover();
  await expect.poll(async () => (await look('先读第一份。')).opacity).toBe('1');
  await page.mouse.move(1, 1);
  await expect.poll(async () => (await look('先读第一份。')).opacity).toBe('0');
  // The keyboard reaches it from the fold line, and it shows while focused.
  await fold(page).focus();
  await page.keyboard.press('Tab');
  const copy = group('先读第一份。').getByRole('button', { name: '复制', exact: true });
  await expect(copy).toBeFocused();
  expect(await copy.evaluate(node => node.matches(':focus-visible'))).toBe(true);
  await expect.poll(async () => (await look('先读第一份。')).opacity).toBe('1');
  // 已复制 stays in view for its moment, also once the pointer and focus have left.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.keyboard.press('Enter');
  await expect(group('先读第一份。').getByRole('button', { name: '已复制', exact: true })).toBeVisible();
  await page.mouse.click(1, 1);
  expect((await look('先读第一份。')).opacity).toBe('1');

  // A running turn's replies keep 复制 under their text and no time until it ends; then its answer has the time too.
  await promptRows(request, 'seed-pi', ['u2']);
  await page.getByLabel('消息', { exact: true }).fill('再核对一次');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await said(request, 'seed-pi', timed('先看目录。', 10), 'b1');
  await runCall(request, 'seed-pi', 43, 'bash', { command: 'ls' });
  await said(request, 'seed-pi', timed('目录无误。', 11), 'b2');
  await expect(article('目录无误。')).toBeVisible();
  await page.mouse.move(1, 1);
  for (const text of ['先看目录。', '目录无误。']) {
    await expect.poll(() => look(text)).toMatchObject({ position: 'static', opacity: '0', under: true });
    await expect(group(text).locator('time')).toHaveCount(0);
  }
  rows = [...rows, ['u2', user('再核对一次')], ['b1', timed('先看目录。', 10)], ['s1', call(43, 'bash', { command: 'ls' })],
    ['b2', timed('目录无误。', 11)], ['b3', timed('流式回答完成', 12)]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi', entryId: 'b3' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  expect(await look('流式回答完成')).toMatchObject({ position: 'static', under: true });
  // Its 复制 on hover, as every message's (pi-web); the time shows.
  await page.mouse.move(1, 1);
  await expect.poll(() => group('流式回答完成').getByRole('button', { name: '复制', exact: true }).evaluate(node => getComputedStyle(node).opacity)).toBe('0');
  await expect(group('流式回答完成').locator('time')).toHaveCount(1);
});
