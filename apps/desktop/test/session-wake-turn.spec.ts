// carries: packages/ui/src/session/session-turns.ts, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/contract/src/wire/client/wire.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts
import { expect as quick, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

// D24: a round the agent runs with no user message — woken by background work that ended — continues the turn before
// it. Its notice stays in place, no second 「harness · 模型」 head appears (a changed model shows 「改用 X」), its reply
// becomes the turn's answer with 复制 and the time, and the answer before it becomes part of the process. While the wake
// runs, and when it ends without a reply, the turn before it stays as it had ended and the wake is one line after it, which
// names what woke it and what it is at. Once a wake answers the whole turn folds as one, the last reply of each round
// still shown. Live and read back, Pi and Claude.
// The wake is not a turn of its own and has no head of its own.
const expect = quick.configure({ timeout: 20_000 });

type Row = [string, Record<string, unknown>];
const key = (n: number) => `00000000-0000-4000-8000-${String(800 + n).padStart(12, '0')}`;
const at = (second: number) => Date.UTC(2026, 11, 2, 3, 0, 0) + second * 1000;
const user = (text: string, second?: number) => ({ role: 'user', content: text, ...(second === undefined ? {} : { timestamp: at(second) }) });
const reply = (text: string, model: string, provider: string, second?: number) =>
  ({ role: 'assistant', content: [{ type: 'text', text }], model, provider, ...(second === undefined ? {} : { timestamp: at(second) }) });
const notice = (text: string, source = 'background_task') => ({ role: 'notice', source, content: [{ type: 'text', text }] });
const call = (n: number, toolName: string, args: Record<string, unknown>) =>
  ({ type: 'tool', toolKey: key(n), toolName, ended: true, isError: false, output: 'ok', args });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const fold = (page: Page) => thread(page).locator('.session-process:not([data-wake]) > .session-process-toggle');
const wakeLine = (page: Page) => thread(page).locator('.session-process[data-wake] .session-process-toggle');
const heads = (page: Page) => thread(page).locator('.session-turn-head');
const article = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const actions = (page: Page, text: string) => article(page, text).getByRole('group', { name: '消息操作' });
const marker = (page: Page, text: string) => article(page, text).locator('.session-model-switch');

const prompt = '用后台任务跑 sleep 30 && echo done';
const bgRun = { command: 'sleep 30 && echo done' };
const startedText = '后台任务已经启动，结束时这边会收到通知，到时我再把输出给你看。';
const noticeText = 'Background task `c8ac0b73` succeeded\ncommand: sleep 30 && echo done · exit code 0 · duration 30.0s · log: /tmp/c8ac0b73.log';
const doneText = '后台任务跑完了，输出是：done';
const texts = ['用后台任务跑', '后台任务已经启动', '后台任务：', '后台任务跑完了', '先读日志', '下一个问题', '下一个回答', '输出是', '再读一下输出',
  '把开发版频道做完', '开发版频道交给子 Agent 了', '子 Agent：', '等检查跑完', '检查红了', '频道已合入',
  '把这一批做完', '已经派出去了', '检查完了', '等两件事', '都派出去了'];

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
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
}

async function reopen(page: Page, name: RegExp) {
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
}

const emit = async (request: APIRequestContext, id: string, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id, event } })).ok()).toBe(true);
/** The turn's last message, naming the row the routed history holds it under (`entryId`), as the host's live ones do. */
const release = async (request: APIRequestContext, id: string, last: object, entryId: string) =>
  expect((await request.post('/__fixture/release', { data: { id, reply: { ...last, entryId } } })).ok()).toBe(true);
/** The rows the next prompts' echoes take in the routed history. */
const promptRows = async (request: APIRequestContext, id: string, rows: string[]) =>
  expect((await request.post('/__fixture/prompt-rows', { data: { id, rows } })).ok()).toBe(true);

async function runCall(request: APIRequestContext, id: string, n: number, toolName: string, args: Record<string, unknown>) {
  const identity = { toolCallId: `call-${n}`, toolName, toolKey: key(n) };
  await emit(request, id, { type: 'tool_execution_start', ...identity, args });
  await emit(request, id, { type: 'tool_execution_end', ...identity, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
}

/**
 * The transcript from the prompt `from` on, in document order: `head:` a turn's head, `user:`/`say:` a message and
 * `notice:` a notice row (by the first of `texts` it holds), `tool:` a card's title, `fold` the fold line, `wake` a wake's,
 * `working`.
 */
async function order(page: Page, from: string) {
  const items = await thread(page).locator('.session-tools').evaluate((root, needles) =>
    [...root.querySelectorAll('.session-turn-head, article.session-message, details.session-tool, .session-notice-row, .session-process-toggle, .session-working')]
      .map(node => {
        if (node.matches('.session-turn-head')) return `head:${node.textContent!.trim()}`;
        if (node.matches('.session-process-toggle')) return node.closest('[data-wake]') ? 'wake' : 'fold';
        if (node.matches('.session-working')) return 'working';
        if (node.matches('details')) return `tool:${node.querySelector('.session-tool-label')!.textContent!.trim().replace(/^工具调用 · /, '')}`;
        const text = node.textContent!;
        const kind = node.matches('.session-notice-row') ? 'notice' : node.getAttribute('data-role') === 'user' ? 'user' : 'say';
        return `${kind}:${needles.find(needle => text.includes(needle)) ?? text.trim()}`;
      }), texts);
  return items.slice(items.indexOf(`user:${from}`));
}

/** The final answer keeps 复制 and its time under it; an intermediate reply floats 复制 and shows no time. */
async function expectAnswer(page: Page, text: string, intermediate: string[]) {
  await expect(article(page, text)).not.toHaveAttribute('data-intermediate');
  await expect(actions(page, text).getByRole('button', { name: '复制' })).toBeVisible();
  await expect(actions(page, text).locator('time')).toHaveCount(1);
  for (const earlier of intermediate) {
    await expect(article(page, earlier)).toHaveAttribute('data-intermediate', 'true');
    await expect(actions(page, earlier).locator('time')).toHaveCount(0);
  }
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

const folded = ['user:用后台任务跑', 'fold', 'head:pi/glm-5.3', 'say:后台任务已经启动', 'say:后台任务跑完了'];
const opened = ['user:用后台任务跑', 'fold', 'tool:bg_run', 'say:后台任务已经启动', 'notice:后台任务：',
  'tool:bg_output', 'head:pi/glm-5.3', 'say:后台任务跑完了'];

test('Pi live: a background-task wake continues the turn — the notice in place, one head, its reply the answer; it folds as one', async ({ page, request }) => {
  let rows: Row[] = [['u0', user('历史提问')], ['a0', reply('Pi 历史回答', 'glm-5.3', 'zai')]];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  await expect(thread(page).getByText('Pi 历史回答')).toBeVisible();
  await promptRows(request, 'seed-pi', ['u1']);
  await page.getByLabel('消息', { exact: true }).fill(prompt);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await runCall(request, 'seed-pi', 1, 'bg_run', bgRun);
  const started = reply(startedText, 'glm-5.3', 'zai', 4);
  rows = [...rows, ['u1', user(prompt, 0)], ['t1', call(1, 'bg_run', bgRun)], ['a1', started]];
  await release(request, 'seed-pi', started, 'a1');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  // The first round ends as a turn of its own, folded under its answer.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'head:pi/glm-5.3', 'say:后台任务已经启动']);
  await expectAnswer(page, '后台任务已经启动', []);

  // 30 s later the extension wakes the session: the host records its notice row and runs a round with no prompt.
  rows = [...rows, ['n1', notice(noticeText)]];
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await runCall(request, 'seed-pi', 2, 'bg_output', { id: 'c8ac0b73' });
  // Running, the wake's notice and calls spread open under the answer so far, with the at-work line at the bottom.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'head:pi/glm-5.3', 'say:后台任务已经启动',
    'notice:后台任务：', 'tool:bg_output', 'working']);
  await expect(wakeLine(page)).toHaveCount(0);
  await expect(thread(page).locator('.session-working')).toContainText('正在处理');
  // The turn before the wake stays as it had ended: its fold's line, its answer.
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*1 次工具调用 · 耗时 4 秒$/);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(heads(page)).toHaveText(['pi/glm-5.3', 'pi/glm-5.3']);
  // A card: what the work was, how it ended and how long it took (notice-card.ts reads the extension's words).
  const card = thread(page).locator('.session-notice-row');
  await expect(card.locator('.session-notice-title')).toHaveText('后台任务：sleep 30 && echo done');
  await expect(card.locator('.session-notice-state')).toHaveText('已完成');
  await expect(card.locator('.session-notice-time')).toHaveText('30 秒');
  await expectAnswer(page, '后台任务已经启动', []);

  const done = reply(doneText, 'glm-5.3', 'zai', 36);
  rows = [...rows, ['t2', call(2, 'bg_output', { id: 'c8ac0b73' })], ['a2', done]];
  await release(request, 'seed-pi', done, 'a2');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  // Ended: the turn folds as one — from the prompt to the wake's answer — and the answer stays visible.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(folded);
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*已唤醒 1 次 · 2 次工具调用 · 耗时 36 秒$/);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await expectAnswer(page, '后台任务跑完了', []);
  await fold(page).click();
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(opened);
  await expectAnswer(page, '后台任务跑完了', ['后台任务已经启动']);
  await expect(heads(page)).toHaveCount(2);
  await expect(marker(page, '后台任务跑完了')).toHaveCount(0);
});

test('read back after a reload, a wake round reads the same: one head, the notice in place, folded as one', async ({ page }) => {
  const rows: Row[] = [['u1', user(prompt, 0)], ['t1', call(1, 'bg_run', bgRun)], ['a1', reply(startedText, 'glm-5.3', 'zai', 4)],
    ['n1', notice(noticeText)], ['t2', call(2, 'bg_output', { id: 'c8ac0b73' })], ['a2', reply(doneText, 'glm-5.3', 'zai', 36)],
    ['u2', user('下一个问题', 50)], ['a3', reply('下一个回答', 'glm-5.3', 'zai', 52)]];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  for (const pass of ['first read', 'reload']) {
    if (pass === 'reload') await reopen(page, /^Pi 历史/);
    await expect.poll(() => order(page, '用后台任务跑')).toEqual([...folded, 'user:下一个问题', 'head:pi/glm-5.3', 'say:下一个回答']);
    await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*已唤醒 1 次 · 2 次工具调用 · 耗时 36 秒$/);
    await expectAnswer(page, '后台任务跑完了', []);
    await fold(page).click();
    await expect.poll(() => order(page, '用后台任务跑')).toEqual([...opened, 'user:下一个问题', 'head:pi/glm-5.3', 'say:下一个回答']);
    await expectAnswer(page, '后台任务跑完了', ['后台任务已经启动']);
    // The notice continues the turn: it sits in line with the turn's tool rows (the column's edge, no avatar), with no
    // turn gap before it.
    const gap = await thread(page).locator('.session-notice-row').evaluate(node => {
      const style = getComputedStyle(node);
      return { top: style.marginBlockStart, start: style.marginInlineStart };
    });
    expect(gap).toEqual({ top: '0px', start: '0px' });
  }
});

test('a wake by another model shows 「改用」 where it changed — folded on the answer, open on the reply — live and read back', async ({ page, request }) => {
  let rows: Row[] = [];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  await promptRows(request, 'seed-pi', ['u1']);
  await page.getByLabel('消息', { exact: true }).fill(prompt);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await runCall(request, 'seed-pi', 1, 'bg_run', bgRun);
  const started = reply(startedText, 'glm-5.3', 'zai', 4);
  rows = [['u1', user(prompt, 0)], ['t1', call(1, 'bg_run', bgRun)], ['a1', started]];
  await release(request, 'seed-pi', started, 'a1');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'head:pi/glm-5.3', 'say:后台任务已经启动']);

  rows = [...rows, ['n1', notice(noticeText)]];
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const woke = reply('后台任务跑完了，再读一下输出。', 'kimi-k2', 'moonshot', 34);
  await emit(request, 'seed-pi', { type: 'message_end', message: { ...woke, entryId: 'a2' } });
  // Live: no head of its own; the wake's first reply names the model that took over.
  await expect(marker(page, '后台任务跑完了')).toHaveText('改用 kimi-k2');
  await expect(heads(page)).toHaveText(['pi/glm-5.3']);
  await runCall(request, 'seed-pi', 2, 'bg_output', { id: 'c8ac0b73' });
  // Running, the wake's notice, its reply and the call follow open; no fold line yet.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'head:pi/glm-5.3', 'say:后台任务已经启动',
    'notice:后台任务：', 'say:后台任务跑完了', 'tool:bg_output', 'working']);
  const done = reply('输出是：done', 'kimi-k2', 'moonshot', 36);
  rows = [...rows, ['a2', woke], ['t2', call(2, 'bg_output', { id: 'c8ac0b73' })], ['a3', done]];
  await release(request, 'seed-pi', done, 'a3');
  await expect(page.locator('.session-state')).toHaveText('空闲');

  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page, /^Pi 历史/);
    // Folded, the round before the wake shows its last reply, then the answer: it names the model that took over.
    await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'head:pi/glm-5.3', 'say:后台任务已经启动', 'say:输出是']);
    await expect(marker(page, '输出是')).toHaveText('改用 kimi-k2');
    await expect(marker(page, '输出是')).toHaveAttribute('title', 'moonshot / kimi-k2');
    await fold(page).click();
    // Open, the switch shows where it happened, and only there.
    await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'tool:bg_run',
      'say:后台任务已经启动', 'notice:后台任务：', 'say:后台任务跑完了', 'tool:bg_output', 'head:pi/glm-5.3', 'say:输出是']);
    await expect(marker(page, '后台任务跑完了')).toHaveText('改用 kimi-k2');
    await expect(marker(page, '后台任务已经启动')).toHaveCount(0);
    await expect(marker(page, '输出是')).toHaveCount(0);
    await expect(heads(page)).toHaveText(['pi/glm-5.3']);
    await expectAnswer(page, '输出是', ['后台任务已经启动', '后台任务跑完了']);
  }
});

test('a wake after a turn that had already folded leaves it as the reader had it while it runs, then folds the turn again as one — even opened by hand', async ({ page, request }) => {
  const first = ['user:用后台任务跑', 'fold', 'head:pi/glm-5.3', 'say:后台任务已经启动'];
  let rows: Row[] = [];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  await promptRows(request, 'seed-pi', ['u1']);
  await page.getByLabel('消息', { exact: true }).fill(prompt);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const look = reply('先读日志。', 'glm-5.3', 'zai', 1);
  await emit(request, 'seed-pi', { type: 'message_end', message: { ...look, entryId: 'a0' } });
  await runCall(request, 'seed-pi', 9, 'read', { path: 'run.log' });
  await runCall(request, 'seed-pi', 1, 'bg_run', bgRun);
  const started = reply(startedText, 'glm-5.3', 'zai', 4);
  rows = [['u1', user(prompt, 0)], ['a0', look], ['t0', call(9, 'read', { path: 'run.log' })], ['t1', call(1, 'bg_run', bgRun)], ['a1', started]];
  await release(request, 'seed-pi', started, 'a1');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  // The turn ended and folded under its answer.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(first);
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*1 条消息 · 2 次工具调用 · 耗时 4 秒$/);
  // Opened by hand before the wake.
  await fold(page).click();
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');

  rows = [...rows, ['n1', notice(noticeText)]];
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await expect(page.locator('.session-state')).toHaveText('运行中');
  // Running, the turn before stays open as the reader left it; the wake's notice is open; no second head.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'say:先读日志', 'tool:读取 run.log', 'tool:bg_run',
    'head:pi/glm-5.3', 'say:后台任务已经启动', 'notice:后台任务：', 'working']);
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*1 条消息 · 2 次工具调用 · 耗时 4 秒$/);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  const done = reply(doneText, 'glm-5.3', 'zai', 36);
  rows = [...rows, ['a2', done]];
  await release(request, 'seed-pi', done, 'a2');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  // Ended: one fold again, under the new answer, folded although the turn was open by hand before.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(folded);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*已唤醒 1 次 · 1 条消息 · 2 次工具调用 · 耗时 36 秒$/);
  await expectAnswer(page, '后台任务跑完了', []);
  await fold(page).click();
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'say:先读日志',
    'tool:读取 run.log', 'tool:bg_run', 'say:后台任务已经启动', 'notice:后台任务：', 'head:pi/glm-5.3', 'say:后台任务跑完了']);
  await expectAnswer(page, '后台任务跑完了', ['先读日志', '后台任务已经启动']);
  // Read back after a reload it starts folded under the wake's answer.
  await reopen(page, /^Pi 历史/);
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(folded);
});

test('Claude: a turn Claude starts by itself after background work continues the turn, live and read back', async ({ page, request }) => {
  const opus = (text: string, second: number) => reply(text, 'claude-opus-5-5', 'claude', second);
  const claudeNotice = 'Background task `b7x2k9` completed\ncommand: sleep 30 && echo done · duration 30.0s';
  let rows: Row[] = [['c0', user('Claude 历史问题')], ['c1', opus('Claude 历史回答', 1)]];
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  await expect(thread(page).getByText('Claude 历史回答')).toBeVisible();
  await promptRows(request, 'seed-claude', ['c2']);
  await page.getByLabel('消息', { exact: true }).fill(prompt);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await runCall(request, 'seed-claude', 11, 'Bash', { command: 'sleep 30 && echo done', run_in_background: true });
  const started = opus(startedText, 4);
  rows = [...rows, ['c2', user(prompt, 0)], ['c3', call(11, 'Bash', { command: 'sleep 30 && echo done', run_in_background: true })], ['c4', started]];
  await release(request, 'seed-claude', started, 'c4');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  const head = 'head:Claude Code/Opus 5.5';
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', head, 'say:后台任务已经启动']);

  // The adapter opens Claude's own turn with a notice row, which the host records (claude.ts wake()).
  rows = [...rows, ['c5', notice(claudeNotice)]];
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const look = opus('再读一下输出。', 34);
  await emit(request, 'seed-claude', { type: 'message_end', message: { ...look, entryId: 'c6' } });
  await runCall(request, 'seed-claude', 12, 'Read', { file_path: '/tmp/b7x2k9.output' });
  // Running: the round before folds, its answer shown; the wake's notice, reply and call spread open under it.
  await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', head,
    'say:后台任务已经启动', 'notice:后台任务：', 'say:再读一下输出', 'tool:读取 /tmp/b7x2k9.output', 'working']);
  await expect(heads(page)).toHaveCount(2);
  // A steer into a turn Claude started by itself is refused, not 「结果未知」: it waits in the send queue, its row saying
  // nothing (session-send-queue.spec.ts), and 编辑 puts it back in the composer; 排队 is there too: the page holds it for
  // the turn's end.
  const composer = page.getByLabel('消息', { exact: true });
  await composer.fill('顺便看下日志');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  const steer = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '顺便看下日志' });
  await expect(steer).toHaveAttribute('data-state', 'held');
  await expect(steer.getByRole('status')).toHaveCount(0);
  await steer.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(steer).toHaveCount(0);
  await expect(composer).toHaveValue('顺便看下日志');
  await expect(page.getByRole('button', { name: '排队', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: '排队', exact: true })).toHaveAttribute('title', /^这一轮结束后发送/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const done = opus(doneText, 36);
  rows = [...rows, ['c6', look], ['c7', call(12, 'Read', { file_path: '/tmp/b7x2k9.output' })], ['c8', done]];
  await release(request, 'seed-claude', done, 'c8');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page, /^Claude 历史/);
    await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', head, 'say:后台任务已经启动', 'say:后台任务跑完了']);
    await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*已唤醒 1 次 · 1 条消息 · 2 次工具调用 · 耗时 36 秒$/);
    await fold(page).click();
    await expect.poll(() => order(page, '用后台任务跑')).toEqual(['user:用后台任务跑', 'fold', 'tool:运行 sleep 30 && echo done',
      'say:后台任务已经启动', 'notice:后台任务：', 'say:再读一下输出', 'tool:读取 /tmp/b7x2k9.output', head, 'say:后台任务跑完了']);
    await expectAnswer(page, '后台任务跑完了', ['后台任务已经启动', '再读一下输出']);
    await expect(heads(page)).toHaveCount(2);
  }
});

// A real wake of a main session: a sub-agent's end wakes it, it reads two files, starts a gate in the
// background and ends without a word.
const reportText = '开发版频道交给子 Agent 了，它做完我接着合入。';
const agentCall: Row = ['w1', { type: 'tool', toolKey: key(41), toolName: 'Agent', ended: true, isError: false,
  args: { description: '开发版频道', prompt: 'Build the channel.', run_in_background: true },
  output: 'Async agent launched successfully.\nagentId: a41f0e22c7', agent: { status: 'running', toolCount: 0, tools: [], background: true, agentId: 'a41f0e22c7' } }];
const agentDone: Row = ['w3', notice('Background agent `a41f0e22c7` completed: 开发版频道', 'subagent')];
const gate = { command: 'bash tools/gate/run.sh merge', description: '合入检查', run_in_background: true };
const gateRow = (entry: string): Row => [entry, { type: 'tool', toolKey: key(44), toolName: 'Bash', ended: true, isError: false, args: gate,
  output: 'Command running in background with ID: b77x2k. Output is being written to: /tmp/b77x2k.output' }];
const wakeWork: Row[] = [['w4', call(42, 'Read', { file_path: 'handoff.md' })], ['w5', call(43, 'Bash', { command: 'git diff --stat' })], gateRow('w6')];
const asked: Row[] = [['w0', user('把开发版频道做完，合入前跑检查', 0)], agentCall, ['w2', reply(reportText, 'claude-opus-5-5', 'claude', 5)]];
const beforeWake = ['user:把开发版频道做完', 'fold', 'head:Claude Code/Opus 5.5', 'say:开发版频道交给子 Agent 了'];
/** In light and dark, where WAKE_SHOTS names a directory. */
async function shot(page: Page, name: string) {
  if (!process.env.WAKE_SHOTS) return;
  for (const [theme, scheme] of [['浅色', 'light'], ['深色', 'dark']] as const) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), scheme);
    await page.screenshot({ path: `${process.env.WAKE_SHOTS}/${name}-${theme}.png`, animations: 'disabled' });
  }
}
const oneLine = async (page: Page, selector = '.session-wake-line') => {
  const box = (await thread(page).locator(selector).boundingBox())!;
  expect(box.height).toBeLessThan(32);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
};

test('a wake that ends without a word is one line under the answer, live, read back and on a phone; what it only started is not called done', async ({ page, request }) => {
  // The page watches the turn it opens in, and the wake after it.
  let rows = asked.slice(0, 2);
  await routeHistory(page, 'seed-claude', () => rows);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  rows = asked;
  await release(request, 'seed-claude', asked[2]![1], 'w2');
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual(beforeWake);

  rows = [...asked, agentDone];
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await expect(wakeLine(page)).toHaveCount(0);
  await expect(thread(page).locator('.session-notice-row')).toBeVisible();
  await runCall(request, 'seed-claude', 42, 'Read', { file_path: 'handoff.md' });
  // A call running: the bottom line names it, from its start time.
  const now = thread(page).locator('.session-working');
  await emit(request, 'seed-claude', { type: 'tool_execution_start', toolCallId: 'call-43', toolName: 'Bash', toolKey: key(43),
    args: { command: 'git diff --stat' }, startedAt: Date.now() - 80_000 });
  await expect(now).toContainText('正在运行：git diff --stat');
  await expect(now).toContainText('1 分 20 秒');
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual([...beforeWake, 'notice:子 Agent：',
    'tool:读取 handoff.md', 'tool:运行 git diff --stat', 'working']);
  await oneLine(page, '.session-working');
  await shot(page, '进行中-桌面');
  await page.setViewportSize({ width: 390, height: 844 });
  await oneLine(page, '.session-working');
  await expect(now).toBeInViewport();
  await shot(page, '进行中-390');
  await page.setViewportSize({ width: 1280, height: 720 });
  await emit(request, 'seed-claude', { type: 'tool_execution_end', toolCallId: 'call-43', toolName: 'Bash', toolKey: key(43), isError: false,
    result: { content: [{ type: 'text', text: 'ok' }] } });
  // Its last message is thinking alone: the line says it thinks, and the thought folds with the calls.
  for (const step of [{ type: 'thinking_start' }, { type: 'thinking_delta', delta: '等检查跑完。' }]) {
    await emit(request, 'seed-claude', { type: 'message_update', assistantMessageEvent: { ...step, contentIndex: 0 } });
  }
  await expect(now).toContainText('思考中');
  // Open while the wake runs, its thinking summary shows too.
  await expect(thread(page).locator('.session-thinking')).toHaveCount(1);
  await emit(request, 'seed-claude', { type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } });
  await expect(now).toContainText('正在处理');
  const thought = { role: 'assistant', content: [{ type: 'thinking', thinking: '等检查跑完。' }], model: 'claude-opus-5-5', provider: 'claude', timestamp: at(60) };
  rows = [...asked, agentDone, ...wakeWork, ['w6t', thought]];
  await release(request, 'seed-claude', thought, 'w6t');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page, /^Claude 历史/);
    await expect.poll(() => order(page, '把开发版频道做完'), { message: pass }).toEqual([...beforeWake, 'wake']);
    await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*开发版频道 · 子 Agent 已完成 · 合入检查 已启动 · 3 次工具调用$/);
    await expect(wakeLine(page)).toHaveAttribute('aria-expanded', 'false');
    // The answer before stays the turn's: 复制 and its time under it.
    await expectAnswer(page, reportText, []);
    await oneLine(page);
  }
  await shot(page, '结束收起-桌面');
  // Opened, every row in its order; the notice shows the card of the sub-agent that ended.
  await wakeLine(page).click();
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual([...beforeWake, 'wake', 'notice:子 Agent：',
    'tool:读取 handoff.md', 'tool:运行 git diff --stat', 'tool:运行 合入检查', 'say:等检查跑完']);
  await shot(page, '展开-桌面');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, '展开-390');
  await wakeLine(page).click();
  await oneLine(page);
  await shot(page, '结束收起-390');
  await page.setViewportSize({ width: 1280, height: 720 });
  await wakeLine(page).click();
  await thread(page).getByRole('button', { name: '定位' }).click();
  await expect(thread(page).locator(`details[data-tool-key="${key(41)}"]`)).toHaveAttribute('open', '');

  // The gate's own end wakes it again: the same line tells of both, the gate by its end.
  rows = [...rows, ['w7', notice('Background task `b77x2k` completed\ncommand: bash tools/gate/run.sh merge · duration 61.0s')], ['w8', call(45, 'Read', { file_path: 'gate.log' })]];
  await reopen(page, /^Claude 历史/);
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*合入检查 等 2 项 · 已完成 · 4 次工具调用$/);
  // Answered, the turn folds as one.
  rows = [...rows, ['w9', reply('频道已合入，检查过了。', 'claude-opus-5-5', 'claude', 90)]];
  await reopen(page, /^Claude 历史/);
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual([...beforeWake, 'say:频道已合入']);
});

test('what failed, what the wake said and a request for the owner show beside its line', async ({ page, request }) => {
  const failedCall: Row = ['w5', { ...call(43, 'Bash', { command: 'npm run build' }), isError: true, output: 'exit 2' }];
  const failedTask: Row = ['w3', notice('Background task `b77x2k` failed\ncommand: bash tools/gate/run.sh merge · exit code 1 · duration 61.0s')];
  let rows = [...asked, failedTask, wakeWork[0], failedCall];
  await routeHistory(page, 'seed-claude', () => rows);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const beside = ['notice:后台任务：', 'tool:读取 handoff.md', 'tool:运行 npm run build'];
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual([...beforeWake, ...beside, 'working']);
  await expect(wakeLine(page)).toHaveCount(0);
  // The reply it writes shows as it comes; its thinking alone does not.
  const words = thread(page).getByText('检查红了，我去修。');
  await emit(request, 'seed-claude', { type: 'message_update', message: { role: 'assistant', content: [] },
    assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
  await emit(request, 'seed-claude', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '检查红了，我去修。' } });
  await expect(words).toBeVisible();
  await expect(thread(page).locator('.session-working')).toContainText('正在回复');
  const said: Row = ['w6', reply('检查红了，我去修。', 'claude-opus-5-5', 'claude', 80)];
  rows = [...rows, said, ['w7', call(46, 'Edit', { file_path: 'a.ts' })]];
  await emit(request, 'seed-claude', { type: 'message_end', message: { ...said[1], entryId: 'w6' } });
  await runCall(request, 'seed-claude', 46, 'Edit', { file_path: 'a.ts' });
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual([...beforeWake, ...beside, 'say:检查红了', 'tool:编辑 a.ts', 'working']);
  const dialog = { id: 'permission-1', method: 'confirm', title: '允许重跑检查吗？', message: 'npm run build' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-claude', dialog } })).ok()).toBe(true);
  await expect(page.getByText(dialog.title, { exact: true })).toBeVisible();
  // Waiting for the owner's answer, the at-work line is away and the wake is not folded.
  await expect(page.locator('.session-working')).toHaveCount(0);
  await expect(thread(page).locator('.session-notice-row')).toBeVisible();
  await shot(page, '失败与权限-桌面');
});

/** The host's own pages of `rows`: the last `tail` before `before`, each read counted in `reads`; `held` delays an answer. */
async function routePages(page: Page, rows: () => Row[], reads: string[], held?: (before: string) => Promise<void> | undefined) {
  await page.route(/\/api\/sessions\/seed-claude(?:\/context)?\?/, async route => {
    const url = new URL(route.request().url()), before = url.searchParams.get('before'), all = rows();
    reads.push(before ?? '');
    const end = before ? all.findIndex(([id]) => id === before) : all.length;
    const part = all.slice(Math.max(0, end - Number(url.searchParams.get('tail') ?? 50)), end);
    const opens = (row?: Record<string, unknown>) => row?.role === 'user' || (row?.role === 'notice' && row.source !== 'compaction' && row.source !== 'error');
    const from = opens(part[0]?.[1]) ? undefined : all.slice(0, end - part.length).findLast(([, row]) => opens(row));
    const wake = from?.[1].role === 'notice' ? { wake: { entryId: from[0], message: from[1] } } : {};
    await held?.(before ?? '');
    return route.fulfill({ json: { sessionId: 'seed-claude', ...(before ? { before } : {}), context: {
      messages: part.map(([, row]) => row), entryIds: part.map(([id]) => id), oldestEntryId: part[0]?.[0], hasMore: end > part.length, ...wake } } });
  });
}
const steps = (count: number): Row[] => Array.from({ length: count }, (_, n): Row => [`l${n}`, call(1000 + n, 'Read', { file_path: `part-${n}.md` })]);
/** No older page read for a while: the count stands. */
async function settledReads(page: Page, reads: string[]) {
  let seen = -1;
  await expect.poll(async () => {
    const same = reads.length === seen;
    seen = reads.length;
    await page.waitForTimeout(400);
    return same && reads.length === seen;
  }).toBe(true);
  return reads.filter(Boolean).length;
}

test('a turn of 1500 steps the owner started reads back open, with the pages it always read', async ({ page, request }) => {
  const reads: string[] = [];
  await routePages(page, () => [asked[0]!, ...steps(1500)], reads);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(thread(page).locator('details.session-tool').first()).toBeAttached();
  expect(await settledReads(page, reads)).toBeLessThanOrEqual(1);
  await expect(wakeLine(page)).toHaveCount(0);
  expect(await thread(page).locator('details.session-tool').count()).toBeLessThanOrEqual(70);
});

for (const order of ['the latest rows answered first', 'the earlier page answered first', 'the latest rows asked for last'] as const) {
  test(`the latest rows read again beside an earlier page, ${order}: the page joins them, read once and with no error`, async ({ page, request }) => {
    const reads: string[] = [];
    const both = Promise.withResolvers<void>(), first = Promise.withResolvers<void>();
    const last = order === 'the latest rows asked for last' ? 3 : 2;
    let latest = 0, older = 0;
    await routePages(page, () => [asked[0]!, ...steps(1500)], reads, async before => {
      if (before) older++; else latest++;
      if (latest >= last && older) both.resolve();
      // The read that opens the session is answered at once, and so is any after these two.
      if (before ? older > 1 : latest !== last) return;
      await both.promise;
      if (Boolean(before) === (order === 'the earlier page answered first')) setTimeout(first.resolve, 300);
      else await first.promise;
    });
    await emit(request, 'seed-claude', { type: 'agent_start' });
    await open(page, /^Claude 历史/);
    if (last === 3) {
      await expect.poll(() => reads.length).toBe(3);
      await emit(request, 'seed-claude', { type: 'agent_start' });
    }
    await both.promise;
    await expect.poll(() => thread(page).locator('details.session-tool').count()).toBe(70);
    expect(await settledReads(page, reads)).toBe(1);
    await expect(page.locator('.session-notice')).toHaveCount(0);
  });
}

test('a long wake read back folds once the page holds its notice, and does not read on by itself; a reader asks for more', async ({ page, request }) => {
  const reads: string[] = [];
  const earlier = Array.from({ length: 200 }, (_, n): Row => [`e${n}`, call(3000 + n, 'Read', { file_path: `old-${n}.md` })]);
  await routePages(page, () => [asked[0]!, ...earlier, asked[2]!, agentDone, ...steps(49)], reads);
  await open(page, /^Claude 历史/);
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*开发版频道 · 子 Agent 已完成$/);
  await expect(thread(page).getByText('暂无文本消息')).toHaveCount(0);
  const own = await settledReads(page, reads);
  expect(own).toBeLessThanOrEqual(1);
  await expect(thread(page).locator('details.session-tool')).toHaveCount(0);
  await page.getByRole('button', { name: '加载更早记录' }).click();
  await expect.poll(() => reads.filter(Boolean).length).toBeGreaterThan(own);
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*开发版频道 · 子 Agent 已完成 · 49 次工具调用$/);
});

test('a wake longer than a page reads back as the one line it was, named by its notice, and opens in place', async ({ page, request }) => {
  const reads: string[] = [];
  await routePages(page, () => [...asked, agentDone, ...steps(200)], reads);
  await open(page, /^Claude 历史/);
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*开发版频道 · 子 Agent 已完成$/);
  // The line says what is there: no 「暂无文本消息」 over it.
  await expect(thread(page).getByText('暂无文本消息')).toHaveCount(0);
  expect(await settledReads(page, reads)).toBeLessThanOrEqual(1);
  await expect(thread(page).locator('details.session-tool')).toHaveCount(0);
  await wakeLine(page).click();
  await expect(thread(page).locator('details.session-tool').first()).toBeAttached();
});

for (const opening of [0, 60]) test(`a wake of 80 steps watched to its end, after a turn of ${opening}, stays one line under the answer, with no page read for it`, async ({ page, request }) => {
  const reads: string[] = [];
  const work = steps(80);
  let rows = asked.slice(0, 2);
  await routePages(page, () => rows, reads);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const first = Array.from({ length: opening }, (_, n): Row => [`o${n}`, call(600 + n, 'Read', { file_path: `first-${n}.md` })]);
  for (const n of first.keys()) await runCall(request, 'seed-claude', 600 + n, 'Read', { file_path: `first-${n}.md` });
  const turn = [asked[0]!, ...first, ...asked.slice(1)];
  rows = turn;
  await release(request, 'seed-claude', asked[2]![1], 'w2');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  rows = [...turn, agentDone];
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await expect(wakeLine(page)).toHaveCount(0);
  for (const n of work.keys()) await runCall(request, 'seed-claude', 1000 + n, 'Read', { file_path: `part-${n}.md` });
  // Running, all 80 steps of the wake stay open directly; no fold line yet.
  await expect(thread(page).locator('.session-notice-row')).toHaveCount(1);
  await expect(thread(page).locator('.session-process[data-wake]')).toHaveCount(0);
  await expect(thread(page).locator('.session-working')).toBeVisible();
  const thought = { role: 'assistant', content: [{ type: 'thinking', thinking: '等检查跑完。' }] };
  rows = [...turn, agentDone, ...work, ['l80', thought]];
  const before = reads.length;
  await release(request, 'seed-claude', thought, 'l80');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect.poll(() => reads.length).toBeGreaterThan(before);
  await settledReads(page, reads);
  await expect(article(page, reportText)).toBeVisible();
  if (!opening) await expect.poll(() => order(page, '把开发版频道做完')).toEqual([...beforeWake, 'wake']);
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*开发版频道 · 子 Agent 已完成 · 80 次工具调用$/);
  // The first turn, folded, may have read earlier pages; the wake's end reads none.
  expect(reads.slice(before).filter(Boolean)).toEqual([]);
  // Every step is there once, in its order.
  await wakeLine(page).click();
  await expect(thread(page).locator('.session-process[data-wake] details.session-tool .session-tool-subject')).toHaveText(work.map((_, n) => `part-${n}.md`));
});

test('what a wake says stays beside its line until it answers; the answer before it stays as it was, the calls after it too', async ({ page, request }) => {
  // The turn ended on starting the sub-agent, with no word after it.
  const before: Row[] = [asked[0]!, ['r0', call(47, 'Read', { file_path: 'plan.md' })], asked[2]!, agentCall];
  const words = (entry: string, text: string, second: number): Row => [entry, reply(text, 'claude-opus-5-5', 'claude', second)];
  let rows = before;
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  const ended = [...beforeWake, 'tool:开发版频道'];
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual(ended);
  const label = await fold(page).textContent();
  await expectAnswer(page, reportText, []);
  rows = [...before, agentDone, words('s1', '检查红了，我去修。', 60), wakeWork[0]!, words('s2', '再读一下输出。', 70), wakeWork[1]!];
  await emit(request, 'seed-claude', { type: 'agent_start' });
  for (const pass of ['running', 'ended']) {
    if (pass === 'ended') await release(request, 'seed-claude', { role: 'assistant', content: [{ type: 'thinking', thinking: '等检查跑完。' }] }, 's3');
    await reopen(page, /^Claude 历史/);
    await expect(page.locator('.session-state')).toHaveText(pass === 'running' ? '运行中' : '空闲');
    await expect.poll(() => order(page, '把开发版频道做完'), { message: pass }).toEqual(pass === 'running'
      ? [...ended, 'notice:子 Agent：', 'say:检查红了', 'tool:读取 handoff.md', 'say:再读一下输出', 'tool:运行 git diff --stat', 'working']
      : [...ended, 'wake', 'say:检查红了', 'say:再读一下输出']);
    await expect(fold(page)).toHaveText(label!);
    await expectAnswer(page, reportText, []);
  }
  rows = [...rows, words('s4', '频道已合入。', 90)];
  await reopen(page, /^Claude 历史/);
  await expect.poll(() => order(page, '把开发版频道做完')).toEqual(['user:把开发版频道做完', 'fold', 'head:Claude Code/Opus 5.5', 'say:频道已合入']);
});

test('two wakes that only failed both show; an answer keeps its time over a compaction after it', async ({ page }) => {
  const failure = (n: number): Row => [`f${n}`, notice(`Background task \`fail000${n}\` failed\ncommand: npm run part-${n} · exit code ${n} · duration 1.0s`)];
  let rows: Row[] = [...asked, failure(1), wakeWork[0]!, failure(2), failure(3)];
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  await expect(thread(page).locator('.session-notice-state')).toHaveText(['失败（退出码 1）', '失败（退出码 2）', '失败（退出码 3）']);
  // Nothing but failures: no line over them.
  rows = [...asked, failure(1), ['fw', { ...call(48, 'Read', { file_path: 'x' }), isError: true }], failure(2)];
  await reopen(page, /^Claude 历史/);
  await expect(thread(page).locator('.session-notice-state')).toHaveText(['失败（退出码 1）', '失败（退出码 2）']);
  await expect(wakeLine(page)).toHaveCount(0);
  rows = [...asked, agentDone, wakeWork[0]!, ['c2', reply('频道已合入。', 'claude-opus-5-5', 'claude', 90)], ['cc', notice('上下文已压缩', 'compaction')]];
  await reopen(page, /^Claude 历史/);
  await expect(fold(page)).toHaveAccessibleName(/耗时 1 分 30 秒$/);
  await expect(wakeLine(page)).toHaveCount(0);
});

test('on a phone the line keeps how the work ended and cuts the name; work whose call the page has not read takes no other call\'s name', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const long = '把整个开发版频道从头到尾重新核对一遍并整理成报告再交给主会话合入';
  const launch: Row = ['w1', { ...agentCall[1], args: { description: long, prompt: 'Check.', run_in_background: true } }];
  let rows: Row[] = [asked[0]!, launch, asked[2]!, agentDone];
  await routeHistory(page, 'seed-claude', () => rows);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  const enter = async () => {
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  };
  await enter();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  await emit(request, 'seed-claude', { type: 'tool_execution_start', toolCallId: 'call-43', toolName: 'Bash', toolKey: key(43),
    args: { command: 'git log --oneline --stat --all --graph -- packages apps' } });
  await expect(page.locator('.session-working')).toContainText('正在运行：git log --oneline');
  await oneLine(page, '.session-working');
  await shot(page, '长名字-进行中-390');
  const [name, state] = [1, 2].map(n => page.locator(`.session-wake-label > span:nth-child(${n})`));
  const whole = (part: typeof state) => part!.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth);
  // Four ends of three kinds, and a reader of one of the logs, whose card is not the one that started it.
  const task = (n: number, how: string): Row => [`k${n}`, notice(`Background task \`task000${n}\` ${how}\ncommand: npm run part-${n}`)];
  rows = [...asked, task(1, 'completed'), task(2, 'stopped'), task(3, 'completed'),
    ['w4', { ...call(42, 'BashOutput', { description: '读检查日志' }), output: 'task0003 npm run part-3' }]];
  await release(request, 'seed-claude', { role: 'assistant', content: [{ type: 'thinking', thinking: '等。' }] }, 'k9');
  await page.reload();
  await enter();
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*后台任务 等 3 项 · 2 项已完成、1 项已停止 · 1 次工具调用$/);
  await expect(state!).toHaveText(' 等 3 项 · 2 项已完成、1 项已停止');
  await expect.poll(() => whole(state)).toBe(true);
  expect(await whole(name)).toBe(false);
  await oneLine(page);
  rows = [...asked, task(3, 'completed'), rows.at(-1)!];
  await page.reload();
  await enter();
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*后台任务已完成 · 1 次工具调用$/);
});

const wakeNotice = (id: string, name: string) => notice(`Background task \`${id}\` completed\ncommand: ${name} · exit code 0 · duration 30.0s`);

test('a wake at work shows its steps open and folds once it ends', async ({ page, request }) => {
  let rows: Row[] = [['u0', user('把这一批做完', 0)], ['t0', call(900, 'bg_run', bgRun)], ['a0', reply('已经派出去了。', 'glm-5.3', 'zai', 4)]];
  rows = [...rows, ['n1', wakeNotice('w702a001', 'npm test')]];
  const callIdentity = { toolCallId: 'call-1', toolName: 'Bash', toolKey: key(1) };
  const args = { command: 'npm test', description: '运行测试' };
  await routeHistory(page, 'seed-pi', () => rows);
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await open(page, /^Pi 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  // Woken and working: the notice and the running call are open directly, with the at-work line at the bottom.
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...callIdentity, args, startedAt: Date.now() - 65_000 });
  await expect.poll(() => order(page, '把这一批做完')).toEqual(['user:把这一批做完', 'fold', 'head:pi/glm-5.3',
    'say:已经派出去了', 'notice:后台任务：', 'tool:运行 运行测试', 'working']);
  await expect(wakeLine(page)).toHaveCount(0);
  await expect(thread(page).locator('.session-working')).toContainText('正在运行：运行测试');
  await expect(thread(page).locator('.session-working')).toContainText('1 分 5 秒');
  // A word written later comes after its steps.
  const interim = reply('检查完了，去修。', 'glm-5.3', 'zai', 20);
  await emit(request, 'seed-pi', { type: 'message_end', message: { ...interim, entryId: 'a2' } });
  await expect(thread(page).getByText('检查完了，去修。')).toBeVisible();
  await expect.poll(() => order(page, '把这一批做完')).toEqual(['user:把这一批做完', 'fold', 'head:pi/glm-5.3',
    'say:已经派出去了', 'notice:后台任务：', 'tool:运行 运行测试', 'say:检查完了', 'working']);
  await emit(request, 'seed-pi', { type: 'tool_execution_end', ...callIdentity, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
  const answer = reply(doneText, 'glm-5.3', 'zai', 40);
  rows = [...rows, ['t1', call(1, 'Bash', args)], ['a2', interim], ['a3', answer]];
  await release(request, 'seed-pi', answer, 'a3');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  const folded = ['user:把这一批做完', 'fold', 'head:pi/glm-5.3', 'say:已经派出去了', 'say:后台任务跑完了'];
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page, /^Pi 历史/);
    await expect.poll(() => order(page, '把这一批做完'), { message: pass }).toEqual(folded);
    await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*已唤醒 1 次 · 1 条消息 · 2 次工具调用 · 耗时 40 秒$/);
    await expect(wakeLine(page)).toHaveCount(0);
  }
});

test('wakes without an answer stay open while one runs', async ({ page, request }) => {
  let rows: Row[] = [['u0', user('等两件事', 0)], ['t0', call(900, 'bg_run', bgRun)], ['a0', reply('都派出去了。', 'glm-5.3', 'zai', 4)]];
  const before = ['user:等两件事', 'fold', 'head:pi/glm-5.3', 'say:都派出去了'];
  // The first wake starts before the page joins it, with no answer yet.
  rows = [...rows, ['n1', wakeNotice('w702a002', 'npm test')]];
  await routeHistory(page, 'seed-pi', () => rows);
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await open(page, /^Pi 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await runCall(request, 'seed-pi', 902, 'Read', { file_path: 'one.md' });
  await expect.poll(() => order(page, '等两件事')).toEqual([...before, 'notice:后台任务：', 'tool:读取 one.md', 'working']);
  // Woken a second time, still no answer: both wakes stay open in order.
  rows = [...rows, ['t1', call(902, 'Read', { file_path: 'one.md' })], ['n2', wakeNotice('w702a003', 'npm run lint')]];
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await runCall(request, 'seed-pi', 903, 'Bash', { command: 'git status' });
  await expect.poll(() => order(page, '等两件事')).toEqual([...before, 'notice:后台任务：', 'tool:读取 one.md',
    'notice:后台任务：', 'tool:运行 git status', 'working']);
  await expect(wakeLine(page)).toHaveCount(0);
  rows = [...rows, ['t2', call(903, 'Bash', { command: 'git status' })]];
  // Ended without a word: both wakes fold together into one line after the answer.
  const thought = { role: 'assistant', content: [{ type: 'thinking', thinking: '等下一次。' }] };
  rows = [...rows, ['a2', { ...thought, entryId: 'a2' }]];
  await release(request, 'seed-pi', thought, 'a2');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page, /^Pi 历史/);
    await expect.poll(() => order(page, '等两件事'), { message: pass }).toEqual([...before, 'wake']);
    await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*后台任务 等 2 项 · 已完成 · 2 次工具调用$/);
    await expect(thread(page).locator('details.session-tool, .session-notice-row')).toHaveCount(0);
  }
});
