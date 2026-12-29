// carries: packages/ui/src/session/Handover.tsx, packages/ui/src/session/session-age.ts, packages/ui/src/session/context-level.ts, packages/ui/src/session/ContextUsageDetail.tsx, packages/ui/src/session/SessionContextMeter.tsx, packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/list/index.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-client.ts, apps/desktop/src/renderer/App.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { childUnfinishedText } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { age, answered, asked, body, calls, dialog, emit, handedOver, handoverWorld, letter, link, next, note, notice, notices, old, post, ring, say, started, title } from './session-handover-fixture.ts';

test.use({ viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] });

const main = (page: Page) => page.getByRole('main', { name: '当前会话' });
const button = (page: Page, name = '交接给新会话') => notices(page).getByRole('button', { name, exact: true });
const full = '上下文快满了，再聊下去会忘掉前面的事。';
const pick = (page: Page, name = title) => page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: new RegExp(`^${name} `) }).first().click();

async function open(page: Page, scene: Parameters<typeof handoverWorld>[0] = {}, name = title) {
  expect((await page.request.post('/__fixture/reset', { data: handoverWorld(scene) })).ok()).toBe(true);
  await signIn(page, { ready: false });
  if (name !== title) await page.getByRole('button', { name: /^派出 / }).click();
  await pick(page, name);
  await expect(main(page)).toBeVisible();
}

test('the ring tells how long a session worked, its rounds and the size of its record, and leaves out what is not known', async ({ page }) => {
  await open(page);
  await ring(page).click();
  await expect(age(page).locator('dl > div')).toHaveText(['跑了3 小时 20 分', '对话46 轮', '记录12 MB']);
  await expect(age(page).getByRole('button', { name: '交接给新会话' })).toBeEnabled();
  await open(page, { first: { age: { rounds: 3 } } });
  await ring(page).click();
  await expect(age(page).locator('dl > div')).toHaveText(['对话3 轮']);
  await open(page, { first: { age: {} } });
  await ring(page).click();
  await expect(age(page).locator('dl')).toHaveCount(0);
});

test('a nearly full session says so, by its own compaction or else by the window, until it is not', async ({ page }) => {
  await open(page, { used: 150_000, first: { running: true } });
  await expect(main(page).getByText('实时事件已连接')).toBeAttached();
  await expect(notices(page)).not.toContainText(full);
  await emit(page, { type: 'context_usage', usedTokens: 156_000, contextWindow: 200_000, stats: { autoCompact: 167_000 } });
  await expect(notices(page)).toContainText(full);
  await expect(button(page)).toBeVisible();
  await emit(page, { type: 'context_usage', usedTokens: 156_000, contextWindow: 200_000, stats: { autoCompact: false } });
  await expect(notices(page)).not.toContainText(full);
  await emit(page, { type: 'context_usage', usedTokens: 184_000, contextWindow: 200_000, stats: { autoCompact: false } });
  await expect(notices(page)).toContainText(full);
  await emit(page, { type: 'context_usage', usedTokens: 20_000, contextWindow: 200_000, stats: { autoCompact: false } });
  await expect(notices(page)).not.toContainText(full);
});

test('one press has the session write its note; the user reads and changes it, may cancel, and the new session opens with it', async ({ page }) => {
  await open(page, { timers: ['每天 9:00 跑一遍 npm test', '每小时看一眼线上报错'] });
  await ring(page).click();
  await age(page).getByRole('button', { name: '交接给新会话' }).click();
  await expect(age(page)).toHaveCount(0);
  await expect(ring(page)).toBeFocused();
  await expect(main(page).getByRole('article').filter({ hasText: '请写一份交接说明' })).toBeVisible();
  await expect(notices(page)).toHaveText('正在写交接说明，写好了在这里给你看。');
  await page.reload();
  await expect(notices(page)).toHaveText('正在写交接说明，写好了在这里给你看。');
  await post(page, 'release', { reply: { role: 'assistant', content: [{ type: 'text', text: note }] } });
  await expect(notices(page)).toContainText('交接说明写好了，看过再交接。');

  await button(page, '看交接说明').click();
  await expect(body(page)).toHaveValue(note);
  await expect(body(page)).toBeFocused();
  await expect(dialog(page).getByText('这个会话的 2 个定时任务会停掉：').getByRole('listitem')).toHaveText(['每天 9:00 跑一遍 npm test', '每小时看一眼线上报错']);
  await dialog(page).getByRole('button', { name: '取消' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, 'handover')).toEqual([]);

  await button(page, '看交接说明').click();
  await body(page).fill('');
  await expect(dialog(page).getByRole('button', { name: '交接', exact: true })).toBeDisabled();
  await body(page).fill('还差一条手机宽度的测试。');
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await expect(link(page)).toHaveText('从「修登录超时」交接来看原来的会话');
  await expect(dialog(page)).toHaveCount(0);
  await expect(main(page).getByRole('article').first()).toContainText('还差一条手机宽度的测试。');
  expect(await calls(page, 'handover')).toEqual([expect.objectContaining({ pathname: `/api/agent/${old}`, text: '还差一条手机宽度的测试。' })]);
});

test('one list offers the harness that takes over; another one starts with its own defaults', async ({ page }) => {
  await open(page, { context: answered });
  await button(page, '看交接说明').click();
  const pick = dialog(page).getByRole('combobox');
  await expect(pick).toHaveCount(1);
  await expect(pick.locator('option:not([disabled])')).toHaveText(['Pi', 'Claude Code（和现在一样）', 'Codex']);
  await expect(pick.locator('option[disabled]')).toHaveText(['Antigravity（未安装）']);
  await expect(dialog(page)).not.toContainText('定时任务会停掉');
  await expect(dialog(page)).not.toContainText('的默认。');
  await pick.selectOption('codex');
  await expect(dialog(page)).toContainText('模型和 Effort 用 Codex 的默认。');
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await expect(link(page)).toContainText('交接来');
  expect(await calls(page, 'handover')).toEqual([expect.objectContaining({ harness: 'codex', text: note })]);
  await expect(main(page).locator('form')).toHaveAttribute('data-harness', 'codex');
});

test('a note that was not written may be asked for again or written by hand, and any other message drops it', async ({ page }) => {
  await open(page, { context: asked });
  await expect(notices(page)).toContainText('交接说明没写出来。');
  await button(page, '自己写').click();
  await expect(body(page)).toHaveValue('');
  await dialog(page).getByRole('button', { name: '取消' }).click();
  await button(page, '再写一次').click();
  await expect(notices(page)).toHaveText('正在写交接说明，写好了在这里给你看。');
  await post(page, 'emit', { event: { type: 'message_end' }, history: say('assistant', '写了一半') });
  await expect(main(page).getByText('写了一半')).toBeVisible();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(notices(page)).toContainText('交接说明没写出来。');

  await page.getByRole('textbox', { name: '消息', exact: true }).fill('先不交接了');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(notices(page)).not.toContainText('交接');
  await post(page, 'release', {});
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(notices(page)).not.toContainText('交接');
});

const failed = /交接说明没写出来。再写一次自己写$/, ready = /交接说明写好了，看过再交接。看交接说明$/, writing = '正在写交接说明，写好了在这里给你看。';
const other = { id: next, name: '别的会话', harness: 'claude', cwd: '/fixture/work', context: [say('user', '你好'), say('assistant', '在。')] };
async function write(page: Page, scene: Parameters<typeof handoverWorld>[0] = {}) {
  await open(page, { context: asked, ...scene });
  await button(page, '再写一次').click();
  await expect(notices(page)).toHaveText(writing);
  await expect(page.locator('.session-state')).toHaveText('运行中');
}

test('a turn that breaks off has no note, also after a look at another session or in a record read back; the next one may', async ({ page }) => {
  await write(page, { more: [other] });
  await emit(page, { type: 'prompt_error', errorMessage: '这一轮断了' });
  await post(page, 'release', { reply: say('assistant', 'API Error: 500') });
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(notices(page)).toHaveText(failed);
  await pick(page, '别的会话');
  await expect(main(page).getByText('在。', { exact: true })).toBeVisible();
  await pick(page);
  await expect(main(page).getByText('API Error: 500')).toBeVisible();
  await expect(notices(page)).toHaveText(failed);
  await pick(page, '别的会话');
  await post(page, 'emit', { event: { type: 'agent_start' }, history: asked.at(-1) });
  await pick(page);
  await expect(notices(page)).toHaveText(writing);
  await post(page, 'release', { reply: say('assistant', note) });
  await expect(notices(page)).toHaveText(ready);

  await open(page, { context: [...asked, say('assistant', '写了一半'), notice('error', '服务出错了')] });
  await expect(notices(page)).toHaveText(failed);
});

test('a command refused on the way does not spoil the note', async ({ page }) => {
  await write(page);
  await emit(page, { type: 'extension_error', errorMessage: 'claude 拒绝了 Bash' });
  await expect(main(page).getByText('claude 拒绝了 Bash')).toBeVisible();
  await post(page, 'release', { reply: say('assistant', note) });
  await expect(notices(page)).toHaveText(ready);
});

test('a timer that wakes the session after its note leaves the note as it is, also while it runs', async ({ page }) => {
  const context = [...answered, notice('wake', '自行开始的一轮'), say('assistant', '每小时检查：线上没有新报错。')];
  for (const running of [false, true]) {
    await open(page, { context, first: { running } });
    await expect(main(page).getByText('线上没有新报错。')).toBeVisible();
    await expect(page.locator('.session-state')).toHaveText(running ? '运行中' : '空闲');
    await expect(notices(page)).toHaveText(ready);
    await button(page, '看交接说明').click();
    await expect(body(page)).toHaveValue(note);
  }
});

test('back at a session that wrote its note meanwhile, no line shows until its record is read', async ({ page }) => {
  await write(page, { more: [other], used: 156_000 });
  await pick(page, '别的会话');
  await expect(main(page).getByText('在。', { exact: true })).toBeVisible();
  await post(page, 'release', { reply: say('assistant', note) });
  let read = () => {};
  const held = new Promise<void>(resolve => { read = resolve; });
  await page.route(new RegExp(`/api/sessions/${old}(?:/context)?\\?`), async route => { await held; await route.fallback(); });
  await pick(page);
  await expect(main(page).getByRole('article').filter({ hasText: '请写一份交接说明' }).first()).toBeVisible();
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(notices(page)).not.toContainText(/交接/);
  read();
  await expect(notices(page)).toHaveText(ready);
});

test('only timers count as stopped, a long one on one line; the dialog stays until the new session answers', async ({ page }) => {
  await open(page, { context: answered, timers: ['看一眼线上报错，'.repeat(60)] });
  await post(page, 'background', { task: { taskId: 'bg-1', kind: 'bash', label: 'npm run dev', status: 'running', startedAt: Date.now() } });
  await expect(page.getByRole('button', { name: /^后台：2 个/ }).first()).toBeVisible();
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route(`**/api/agent/${old}`, async route => {
    if (route.request().postDataJSON()?.type !== 'handover') return route.fallback();
    await held;
    await route.fulfill({ status: 409, json: { accepted: false, error: '新会话没起来。' } });
  });
  await button(page, '看交接说明').click();
  await expect(dialog(page)).toContainText('这个会话的 1 个定时任务会停掉');
  expect(await dialog(page).getByRole('listitem').evaluate(item => item.clientHeight)).toBeLessThan(30);
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await expect(dialog(page).getByRole('button', { name: '取消' })).toBeDisabled();
  for (let press = 0; press < 3; press++) await page.keyboard.press('Escape');
  answer();
  await expect(dialog(page).getByRole('alert')).toHaveText('新会话没起来。');
  await dialog(page).getByRole('button', { name: '取消' }).click();
  await expect(dialog(page)).toHaveCount(0);
});

test('a session that has no model opens an empty note at once', async ({ page }) => {
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'get_harness_options'
    ? route.fulfill({ json: { requested: {}, runtime: {}, locked: false, catalog: { models: [] } } }) : route.fallback());
  await open(page);
  await expect(page.locator('.session-composer-hint')).toContainText('暂无可用模型。');
  await ring(page).click();
  await age(page).getByRole('button', { name: '交接给新会话' }).click();
  await expect(body(page)).toHaveValue('');
  expect(await calls(page, 'prompt')).toEqual([]);
});

test('a new session that does not start leaves its reason and the changed note in the dialog', async ({ page }) => {
  await open(page, { context: answered });
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'handover'
    ? route.fulfill({ status: 409, json: { accepted: false, error: 'Claude Code 还没登录，新会话没起来。' } }) : route.fallback());
  await button(page, '看交接说明').click();
  await body(page).fill('改过的说明');
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await expect(dialog(page).getByRole('alert')).toHaveText('Claude Code 还没登录，新会话没起来。');
  await expect(body(page)).toHaveValue('改过的说明');
  await page.unroute(`**/api/agent/${old}`);
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await expect(link(page)).toContainText('从「修登录超时」交接来');
});

test('a session that cannot hand over now says why, below the button and on a press', async ({ page }) => {
  const why = async (words: string) => {
    await ring(page).click();
    const target = age(page).getByRole('button', { name: '交接给新会话' });
    await expect(target).toHaveAttribute('aria-disabled', 'true');
    await expect(age(page).locator('p')).toHaveText(words);
    await target.click({ force: true });
    await expect(page.locator('.desktop-toast').last()).toHaveText(words);
    await page.keyboard.press('Escape');
    await expect(age(page)).toHaveCount(0);
  };
  await open(page, { first: { running: true } });
  await why('这一轮还在运行：等它结束或先停止，再交接。');
  await post(page, 'dialog', { dialog: { id: 'ask', method: 'input', title: '用哪一句？' } });
  await why('会话在等你答复：答复后再交接。');
  await open(page);
  const task = { taskId: 'bg-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() };
  await post(page, 'background', { task });
  await why('后台任务还在运行，交接会结束它们：等它们结束或先停止，再交接。');
  await open(page, { more: [started({ running: true })], used: 156_000 });
  await why(childUnfinishedText('看登录超时的改动'));
  await expect(button(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(button(page)).toHaveAttribute('title', childUnfinishedText('看登录超时的改动'));
  expect((await calls(page, 'prompt'))).toEqual([]);
});

test('a started session shows its facts and never a way to hand over', async ({ page }) => {
  await open(page, { more: [started({ contextUsage: { usedTokens: 195_000, contextWindow: 200_000 } })] }, '看登录超时的改动');
  await expect(link(page)).toContainText('由「修登录超时」派出');
  await ring(page).click();
  await expect(age(page).locator('dl > div')).toHaveText(['跑了3 分钟', '对话1 轮', '记录195 KB']);
  await expect(main(page).getByRole('button', { name: '交接给新会话' })).toHaveCount(0);
});

test('a session nobody spoke in has no way to hand over', async ({ page }) => {
  await open(page, { context: [], first: { contextUsage: undefined, usageStats: undefined, age: { rounds: 0, worked: 0 } } });
  await ring(page).click();
  await expect(page.getByRole('dialog', { name: '上下文用量' })).toBeVisible();
  await expect(main(page).getByRole('button', { name: '交接给新会话' })).toHaveCount(0);
});

test('both ends lead to each other, and the note shows alone while a copy has all of it', async ({ page }) => {
  await open(page, handedOver);
  await expect(link(page)).toHaveText('从「修登录超时」交接来看原来的会话');
  const card = main(page).getByRole('article').first();
  await expect(card).toContainText('交接说明 · 来自「修登录超时」');
  await expect(card.getByRole('heading', { name: '在做什么' })).toBeVisible();
  await expect(card).not.toContainText('它的完整记录在');
  await expect(card.getByRole('button', { name: '展开全文' })).toHaveAttribute('aria-expanded', 'false');
  await card.getByRole('button', { name: '展开全文' }).click();
  await expect(card.getByText('有失败就告诉我。')).toBeInViewport();
  await card.hover();
  await card.getByRole('button', { name: '复制', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(letter);

  await link(page).getByRole('button', { name: '看原来的会话' }).click();
  await expect(link(page)).toHaveText('已交接给「修登录超时」，写给它的信也转过去了去新会话');
  await expect(main(page)).toContainText('已归档会话不可发送消息。');
  await expect(main(page).getByRole('button', { name: '交接给新会话' })).toHaveCount(0);
  await expect(notices(page)).not.toContainText('交接说明');
  await link(page).getByRole('button', { name: '去新会话' }).click();
  await expect(link(page)).toContainText('交接来');
});

test('taken back out of the archive, a session no longer says where it went', async ({ page }) => {
  await open(page, handedOver);
  await link(page).getByRole('button', { name: '看原来的会话' }).click();
  await expect(link(page)).toContainText('已交接给');
  await page.route(/\/api\/sessions(?:\?|$)/, () => undefined);
  await page.getByRole('button', { name: /^已归档 1$/ }).click();
  await page.getByRole('button', { name: `恢复会话 ${title}`, exact: true }).click();
  await expect(main(page).getByRole('textbox', { name: '消息' })).toBeVisible();
  await expect(link(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
