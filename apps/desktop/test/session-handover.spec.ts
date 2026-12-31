// carries: packages/ui/src/session/ModelOut.tsx, packages/ui/src/session/model-out.css, packages/ui/src/session/Handover.tsx, packages/ui/src/session/handover.css, packages/ui/src/session/composer-state.ts, packages/ui/src/session/send-queue.ts, packages/ui/src/session/pane-layout.ts, apps/desktop/src/renderer/useDesktop.tsx, packages/ui/src/session/session-age.ts, packages/ui/src/session/context-level.ts, packages/ui/src/session/ContextUsageDetail.tsx, packages/ui/src/session/SessionContextMeter.tsx, packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/list/index.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-client.ts, apps/desktop/src/renderer/App.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, open as openAgents, opens, prompts, row, spaces } from './agents-fixture.ts';
import { openStarted } from './agent-spawn-fixture.ts';
import { signIn } from './page-fixture.ts';
import { advanceClock, installFakeClock, stepListPoll } from './page-requests.ts';
import { age, body, byItself, calls, child, chip, dialog, emit, handedOver, handoverWorld, handsOver, letter, link, modelOut, next, old, outAll, outOther, outSame, outThird, over, past, picture, pop, post, refusesWords, ring, say, started, title } from './session-handover-fixture.ts';

test.use({ viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] });

const main = (page: Page) => page.getByRole('main', { name: '当前会话' });
const box = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const files = (page: Page) => page.getByRole('list', { name: '待发送附件' }).getByRole('listitem');
const other = { id: next, name: '别的会话', harness: 'claude', cwd: '/fixture/work', context: [say('user', '你好'), say('assistant', '在。')] };
const pick = (page: Page, name = title) => page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: new RegExp(`^${name} `) }).first().click();

async function pickOfAgent(page: Page, agent: string, name: string) {
  await page.locator(`[data-rail-agent="${agent}"]`).click();
  await page.getByRole('dialog', { name: '代审的会话' }).getByRole('button', { name: new RegExp(`^${name}`) }).click();
}

async function open(page: Page, scene: Parameters<typeof handoverWorld>[0] = {}, name = title) {
  expect((await page.request.post('/__fixture/reset', { data: handoverWorld(scene) })).ok()).toBe(true);
  await signIn(page, { ready: false });
  const agent = scene.first?.agent?.id;
  if (agent) await pickOfAgent(page, agent, title);
  else if (name === title) await pick(page);
  else await openStarted(page, name);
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

test('a nearly full context asks for nothing; its ring turns colour and still leads to the handover', async ({ page }) => {
  await open(page, { used: 156_000, first: { running: true } });
  await expect(main(page).getByText('实时事件已连接')).toBeAttached();
  await expect(ring(page)).toHaveAttribute('data-level', 'mid');
  await expect(page.locator('.session-notice')).toHaveCount(0);
  await emit(page, { type: 'context_usage', usedTokens: 184_000, contextWindow: 200_000, stats: { autoCompact: false } });
  await expect(ring(page)).toHaveAttribute('data-level', 'high');
  await expect(page.locator('.session-notice')).toHaveCount(0);
  await post(page, 'release', {});
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await ring(page).click();
  await age(page).getByRole('button', { name: '交接给新会话' }).click();
  await expect(pop(page)).toHaveCount(0);
  await expect(chip(page, true)).toBeVisible();
});

test('no button until one is needed; yellow advises, tells of the timers and may wait', async ({ page }) => {
  await installFakeClock(page);
  await open(page, { timers: ['每天 9:00 跑一遍 npm test', '每小时看一眼线上报错'] });
  await expect(chip(page)).toHaveCount(0);
  await post(page, 'row', { handover: past });
  await stepListPoll(page);
  await expect(chip(page)).toBeVisible({ timeout: 15_000 });
  await chip(page).click();
  await expect(pop(page).locator('p')).toHaveText([over, '2 个定时任务会停，由新会话重建。']);
  await pop(page).getByRole('button', { name: '以后再说' }).click();
  await expect(pop(page)).toHaveCount(0);
  await expect(chip(page)).toBeVisible();
  expect(await calls(page, 'handover')).toEqual([]);
});

test('one press and the host does it all: each step shows, also after a reload, and it may be cancelled until the new session starts', async ({ page }) => {
  await installFakeClock(page);
  await open(page, { first: { handover: past } });
  await chip(page).click();
  await pop(page).getByRole('button', { name: '交接', exact: true }).click();
  const step = pop(page).locator('[aria-current=step]');
  await expect(step).toHaveText('等手上的事做完');
  await expect(chip(page, true)).toBeVisible();
  await pop(page).getByRole('button', { name: '取消交接' }).click();
  await expect(pop(page)).toContainText(over);
  expect((await calls(page, 'handover')).length).toBe(1);
  expect((await calls(page, 'cancel_handover')).length).toBe(1);
  await post(page, 'row', { handover: { ...past, step: 'writing', since: Date.now() - 40_000 } });
  await page.reload();
  await chip(page, true).click();
  await expect(pop(page).locator('p')).toHaveText(byItself);
  await expect(step).toHaveText(/^写交接说明4\d 秒$/);
  await expect(pop(page).locator('[data-state=done]')).toHaveText(['等手上的事做完']);
  await ring(page).click();
  await expect(age(page).getByRole('button', { name: '交接给新会话' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await chip(page, true).click();
  await post(page, 'row', { handover: { ...past, step: 'moving', since: Date.now() } });
  await stepListPoll(page);
  await expect(step).toHaveText('换到新会话', { timeout: 15_000 });
  await expect(pop(page).getByRole('button', { name: '取消交接' })).toBeDisabled();
  await handsOver(page);
  await stepListPoll(page);
  await expect(link(page)).toContainText('交接来', { timeout: 15_000 });
  await expect(chip(page, true)).toHaveCount(0);
});

test('the ring starts it at once, below the line and while the session is at work too', async ({ page }) => {
  await open(page, { first: { running: true } });
  await ring(page).click();
  await age(page).getByRole('button', { name: '交接给新会话' }).click();
  await expect(age(page)).toHaveCount(0);
  await expect(ring(page)).toBeFocused();
  await chip(page, true).click();
  await expect(pop(page).locator('p')).toHaveText('正在换到新会话。');
});

test('one that failed says why; it may be tried again, or the note written by hand and another harness chosen', async ({ page }) => {
  await open(page, { timers: ['看一眼线上报错，'.repeat(60)], first: { handover: { ...past, failed: 'API Error: 529' } } });
  await chip(page).click();
  await expect(pop(page)).toContainText('没交接成：API Error: 529。');
  await expect(pop(page).getByRole('button')).toHaveText(['自己写说明', '再试一次']);
  await pop(page).getByRole('button', { name: '自己写说明' }).click();
  await expect(body(page)).toBeFocused();
  await expect(dialog(page).getByRole('button', { name: '交接', exact: true })).toBeDisabled();
  await expect(dialog(page)).toContainText('这个会话的 1 个定时任务会停掉');
  expect(await dialog(page).getByRole('listitem').evaluate(item => item.clientHeight)).toBeLessThan(30);
  await body(page).fill('还差一条手机宽度的测试。');
  const pick = dialog(page).getByRole('combobox');
  await expect(pick.locator('option:not([disabled])')).toHaveText(['Pi', 'Claude Code（和现在一样）', 'Codex']);
  await expect(pick.locator('option[disabled]')).toHaveText(['Antigravity（未安装）']);
  await pick.selectOption('codex');
  await expect(dialog(page)).toContainText('模型和 Effort 用 Codex 的默认。');
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'handover'
    ? route.fulfill({ status: 409, json: { accepted: false, error: 'Codex 还没登录，新会话没起来。' } }) : route.fallback());
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await expect(dialog(page).getByRole('alert')).toHaveText('Codex 还没登录，新会话没起来。');
  await expect(body(page)).toHaveValue('还差一条手机宽度的测试。');
  await page.unroute(`**/api/agent/${old}`);
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await expect(link(page)).toContainText('从「修登录超时」交接来');
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, 'handover')).toEqual([expect.objectContaining({ harness: 'codex', text: '还差一条手机宽度的测试。' })]);
  await expect(main(page).locator('form')).toHaveAttribute('data-harness', 'codex');
});

test('the ring also opens an empty note to write by hand', async ({ page }) => {
  await open(page);
  await ring(page).click();
  await age(page).getByRole('button', { name: '自己写说明' }).click();
  await expect(body(page)).toHaveValue('');
  await expect(dialog(page).getByRole('combobox')).toHaveValue('claude');
  expect(await calls(page, 'handover')).toEqual([]);
});

test('a session that has no model opens an empty note at once', async ({ page }) => {
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'get_harness_options'
    ? route.fulfill({ json: { requested: {}, runtime: {}, locked: false, catalog: { models: [] } } }) : route.fallback());
  await open(page);
  await expect(page.locator('.session-composer-hint')).toContainText('暂无可用模型。');
  await ring(page).click();
  await age(page).getByRole('button', { name: '交接给新会话' }).click();
  await expect(body(page)).toHaveValue('');
  expect(await calls(page, 'handover')).toEqual([]);
});

test('the open tab goes on in the new session with what was typed and what waited; a look back stays, and it can be taken back', async ({ page }) => {
  await installFakeClock(page);
  await open(page, { more: [other], first: { running: true, handover: { ...past, step: 'writing', since: Date.now() } } });
  await refusesWords(page);
  await box(page).fill('文案改成「请稍后再试」。');
  await page.getByRole('button', { name: /^(发送|引导)/ }).first().click();
  await box(page).fill('还有，手机上再看一眼');
  await handsOver(page);
  await stepListPoll(page);
  await expect(link(page)).toHaveText('从「修登录超时」交接来看原来的换回去', { timeout: 15_000 });
  await expect(box(page)).toHaveValue('还有，手机上再看一眼');
  await expect(box(page)).toBeFocused();
  await page.keyboard.type('，谢谢');
  await expect(box(page)).toHaveValue('还有，手机上再看一眼，谢谢');
  await expect(main(page)).toContainText('文案改成「请稍后再试」。');
  await expect(page.getByRole('tab', { name: new RegExp(title) })).toHaveCount(1);
  await link(page).getByRole('button', { name: '看原来的' }).click();
  await post(page, 'row', { age: { rounds: 47 } });
  await stepListPoll(page);
  await advanceClock(page, 1_000);
  await expect(link(page)).toHaveText('已交接给「修登录超时」，写给它的信也转过去了去新会话换回去');
  await link(page).getByRole('button', { name: '换回去' }).click();
  await expect(page.getByText('已换回。新会话还开着。')).toBeVisible();
  await expect(box(page)).toBeVisible();
  await expect(link(page)).toHaveCount(0);
});

test('a message whose answer was lost waits in the new session for the user, and is not sent again by itself', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'prompt' ? route.abort() : route.fallback());
  const failed = page.waitForEvent('requestfailed', req => new URL(req.url()).pathname === `/api/agent/${old}`);
  await box(page).fill('再跑一遍测试');
  await page.getByRole('button', { name: /^发送/ }).first().click();
  await failed;
  await expect(main(page)).toContainText('再跑一遍测试');
  await handsOver(page);
  await stepListPoll(page);
  await expect(link(page)).toContainText('交接来', { timeout: 15_000 });
  await expect(main(page)).toContainText('换会话时没收到结果，先看原来的会话里有没有这条。');
  await advanceClock(page, 3_000);
  expect(await calls(page, 'prompt')).toEqual([]);
});

test('a message the old session refused goes back into the box, before what was typed since', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 400, json: { accepted: false, error: '模型不可用。' } }) : route.fallback());
  await box(page).fill('再跑一遍测试');
  await page.getByRole('button', { name: /^发送/ }).first().click();
  await expect(main(page)).toContainText(/未送达：.*模型不可用。/);
  await box(page).fill('还有手机上');
  await handsOver(page);
  await stepListPoll(page);
  await expect(link(page)).toContainText('交接来', { timeout: 15_000 });
  await expect(box(page)).toHaveValue('再跑一遍测试\n\n还有手机上');
});

test('a note half written by hand goes into the box of the session that took over', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await box(page).fill('先放着');
  await ring(page).click();
  await age(page).getByRole('button', { name: '自己写说明' }).click();
  await body(page).fill('还差一条手机宽度的测试。');
  await handsOver(page);
  await stepListPoll(page);
  await expect(link(page)).toContainText('交接来', { timeout: 15_000 });
  await expect(dialog(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('先放着\n\n还差一条手机宽度的测试。');
});

test('a note handed over with its answer lost does not come back in the box of the new session', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await ring(page).click();
  await age(page).getByRole('button', { name: '自己写说明' }).click();
  await body(page).fill('还差一条手机宽度的测试。');
  await page.route(`**/api/agent/${old}`, async route => {
    if (route.request().postDataJSON()?.type !== 'handover') return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await dialog(page).getByRole('button', { name: '交接', exact: true }).click();
  await stepListPoll(page);
  await expect(link(page)).toContainText('交接来', { timeout: 15_000 });
  await expect(dialog(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('');
});

test('a tab behind changes without taking the view, and its files go along', async ({ page }) => {
  await installFakeClock(page);
  await open(page, { more: [other] });
  await box(page).fill('先放着');
  await main(page).locator('input[type=file]').setInputFiles(picture);
  await expect(files(page)).toHaveCount(1);
  await pick(page, '别的会话');
  await expect(main(page).getByText('在。', { exact: true })).toBeVisible();
  await handsOver(page);
  await stepListPoll(page);
  await advanceClock(page, 1_500);
  await expect(main(page).getByText('在。', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: new RegExp(title) }).click();
  await expect(link(page)).toContainText('交接来');
  await expect(box(page)).toHaveValue('先放着');
  await expect(files(page)).toHaveCount(1);
});

test('the opening message of an agent does not go to the session that took over', async ({ page }) => {
  await installFakeClock(page);
  await openAgents(page, { empty: true, workspaces: spaces, agents: [opens], harnesses: { pi: 'ready' } });
  const said = prompts(page);
  await row(page, '代审').click();
  await button(page, '开始会话').click();
  await page.getByRole('menuitem', { name: /^网关/ }).click();
  await expect.poll(() => said).toEqual(['看限流配置。']);
  await handsOver(page, 'fixture-1');
  await stepListPoll(page);
  await expect(link(page)).toContainText('交接来', { timeout: 15_000 });
  await expect(main(page).locator('article')).toHaveCount(1);
  await expect(main(page).locator('article')).toContainText('修「登录超时后页面一直转圈」');
  await page.reload();
  await pickOfAgent(page, 'opens', '看限流配置。');
  await expect(main(page).locator('article')).toHaveCount(1);
  expect(said).toEqual(['看限流配置。']);
  expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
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
  await expect(link(page)).toHaveText('从「修登录超时」交接来看原来的换回去');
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

  await link(page).getByRole('button', { name: '看原来的' }).click();
  await expect(link(page)).toHaveText('已交接给「修登录超时」，写给它的信也转过去了去新会话换回去');
  await expect(main(page)).toContainText('已归档会话不可发送消息。');
  await expect(main(page).getByRole('button', { name: '交接给新会话' })).toHaveCount(0);
  await link(page).getByRole('button', { name: '去新会话' }).click();
  await expect(link(page)).toContainText('交接来');
});

test('a session on duty is not taken back', async ({ page }) => {
  await installFakeClock(page);
  const agent = { id: 'watch', name: '代审' }, talk = [say('user', '看一遍')], at = { harness: 'claude', cwd: '/fixture/work', agent, context: talk };
  await open(page, { agents: [{ ...agent, onDuty: true }], archived: [old, next], first: { name: '最早的', agent, handedTo: next },
    more: [{ id: next, name: '第二个', ...at, handedTo: child }, { id: child, name: title, ...at }] });
  const look = async (name: string) => {
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
    await expect(link(page)).toContainText('交接');
  };
  await expect(link(page)).toHaveText('从「第二个」交接来看原来的');
  await page.getByRole('button', { name: /^已归档 2$/ }).click();
  await look('第二个');
  await expect(link(page)).toHaveText('已交接给「修登录超时」，写给它的信也转过去了去新会话');
  await look('最早的');
  await expect(link(page)).toHaveText('已交接给「第二个」，写给它的信也转过去了去新会话');

  expect((await page.request.post('/api/settings/agents', { headers: { origin: new URL(page.url()).origin },
    data: { action: 'change', id: 'watch', change: { onDuty: false } } })).ok()).toBe(true);
  await stepListPoll(page);
  await expect(link(page)).toHaveText('已交接给「第二个」，写给它的信也转过去了去新会话换回去', { timeout: 15_000 });
});

test('started again before the page knows it was handed over, a session on duty is open once', async ({ page }) => {
  const agent = { id: 'watch', name: '代审' };
  await open(page, { agents: [{ ...agent, onDuty: true }], first: { agent } });
  const reading = Promise.withResolvers<void>(), pane = page.locator('.conversation-pane[data-selected="true"]');
  await page.route('**/api/sessions', async route => { await reading.promise; await route.fallback(); });
  await handsOver(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '在 web-app 新建会话', exact: true }).click();
  await page.getByRole('menuitem', { name: /^代审/ }).click();
  await expect(pane).toHaveAttribute('data-session', /^handed-/);
  reading.resolve();
  await expect(link(page)).toContainText('交接来', { timeout: 15_000 });
  await expect(page.getByRole('tab', { name: new RegExp(title) })).toHaveCount(1);
});

test('taken back out of the archive, a session no longer says where it went', async ({ page }) => {
  await open(page, handedOver);
  await link(page).getByRole('button', { name: '看原来的' }).click();
  await expect(link(page)).toContainText('已交接给');
  await page.route(/\/api\/sessions(?:\?|$)/, () => undefined);
  await page.getByRole('button', { name: /^已归档 1$/ }).click();
  await page.getByRole('button', { name: `恢复会话 ${title}`, exact: true }).click();
  await expect(main(page).getByRole('textbox', { name: '消息' })).toBeVisible();
  await expect(link(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a model that cannot be used asks to go on with the next', async ({ page }) => {
  const words = modelOut(page).locator('p'), press = (name: string) => modelOut(page).getByRole('button', { name });
  await open(page, { first: { modelOut: outSame } });
  await expect(words).toHaveText([/^Opus 5\.6（Claude Code）额度用完了，(?:(?:\d{4}-)?\d\d-\d\d )?\d\d:\d\d 恢复。换成备用接着做？$/,
    'Sonnet 5 · Claude Code · Effort 高。还在这个会话里，前面说过的它都知道。']);
  await expect(modelOut(page)).toContainText('不换也行：等恢复了再发消息。');
  const refusal = '还有派出去的会话没做完，做完再换。';
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'next_model'
    ? route.fulfill({ status: 409, json: { accepted: false, error: refusal } }) : route.fallback());
  await press('换成 Sonnet 5').click();
  await expect(modelOut(page).getByRole('alert')).toHaveText(refusal);
  await page.unroute(`**/api/agent/${old}`);
  let answer!: () => void;
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route(`**/api/agent/${old}`, async route => {
    if (route.request().postDataJSON()?.type === 'next_model') await held;
    await route.fallback();
  });
  await press('换成 Sonnet 5').dblclick();
  await expect(press('换成 Sonnet 5')).toBeDisabled();
  await expect(modelOut(page).getByRole('alert')).toHaveCount(0);
  answer();
  await expect(modelOut(page)).toHaveCount(0);
  expect(await calls(page, 'next_model')).toHaveLength(1);
  await expect(main(page)).toContainText('换了模型，从停下的地方接着做');
  await expect(link(page)).toHaveCount(0);

  await open(page, { first: { modelOut: outOther } });
  await expect(words.nth(1)).toHaveText('gpt-6.3-astra · Codex · Effort 最高。会换到一个新会话，它先读这里的记录再接着做；这个会话归档。');
  await box(page).fill('手机上也看一眼');
  await page.route(`**/api/agent/${old}`, async route => {
    if (route.request().postDataJSON()?.type !== 'next_model') return route.fallback();
    await post(page, 'row', { modelOut: outThird });
    await route.fulfill({ status: 502, json: { error: 'Codex 没有启动。' } });
  });
  await press('换成 gpt-6.3-astra').click();
  await expect(words.first()).toHaveText(/^Opus 5\.6（Claude Code）额度用完了，.* 恢复；gpt-6\.3-astra（Codex）：登录失效或没有权限。换成备用接着做？$/, { timeout: 2_000 });
  await expect(press('换成 glm-5.3')).toBeEnabled();
  await page.unroute(`**/api/agent/${old}`);
  await post(page, 'row', { modelOut: outOther });
  await press('换成 gpt-6.3-astra').click({ timeout: 10_000 });
  await expect(link(page)).toContainText('从「修登录超时」交接来');
  await expect(main(page).locator('form')).toHaveAttribute('data-harness', 'codex');
  await expect(box(page)).toHaveValue('手机上也看一眼');
  await expect(modelOut(page)).toHaveCount(0);

  await open(page, { first: { modelOut: outAll } });
  await expect(words).toHaveText(['没有下一个能用的备用模型了', /^Opus 5\.6（Claude Code）额度用完了，.* 恢复$/,
    'gpt-6.3-astra（Codex）：登录失效或没有权限', 'glm-5.3（Pi）：503: overloaded']);
  await expect(modelOut(page).getByRole('button')).toHaveCount(0);
  await box(page).fill('再试一次');
  await page.getByRole('button', { name: /^发送/ }).first().click();
  await expect(modelOut(page)).toHaveCount(0);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await post(page, 'release', {});
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(modelOut(page)).toHaveCount(0);
});

/** 「再跑一遍测试」 was not delivered, and the host tells the next model to do `asked`. */
async function takenOver(page: Page, out: object, asked: string, left: number, typed: string, context?: object[]) {
  await open(page, { ...(context && { context }), first: { modelOut: out, asked } });
  await page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 502, json: { accepted: false, error: '没有启动。' } }) : route.fallback());
  await box(page).fill('再跑一遍测试');
  await page.getByRole('button', { name: /^发送/ }).first().click();
  await expect(main(page)).toContainText(/未送达：.*没有启动。/);
  await page.unroute(`**/api/agent/${old}`);
  await box(page).fill('还有手机上');
  await modelOut(page).getByRole('button', { name: /^换成 / }).click();
  if (out === outOther) await expect(link(page)).toContainText('交接来');
  await expect(main(page)).toContainText(new RegExp(`最后的要求：\\s*${asked.replace(/\n+/, '\\s*')}`));
  await expect(main(page).getByText(/未送达：/)).toHaveCount(left);
  await expect(box(page)).toHaveValue(typed);
}

test('the next model takes over what was not delivered, and only that', async ({ page }) => {
  for (const [out, asked, left, typed] of [[outSame, '再跑一遍测试', 0, '还有手机上'], [outSame, '先看登录页', 1, '还有手机上'],
    [outOther, '再跑一遍测试', 0, '还有手机上'], [outOther, '先看登录页', 0, '再跑一遍测试\n\n还有手机上']] as const) await takenOver(page, out, asked, left, typed);
});

test('a longer request that begins with what was not delivered does not take its place', async ({ page }) => {
  for (const [out, left, typed] of [[outSame, 1, '还有手机上'], [outOther, 0, '再跑一遍测试\n\n还有手机上']] as const) {
    await takenOver(page, out, '再跑一遍测试\n\n先别改代码', left, typed);
  }
});

test('what an earlier change of model said again does not count for this one', async ({ page }) => {
  const earlier = say('user', '换了模型，从停下的地方接着做；做完的不要重做。\n\n最后的要求：\n\n再跑一遍测试');
  await takenOver(page, outSame, '先看登录页', 1, '还有手机上', [earlier, say('assistant', '跑过了。')]);
});

test('an answer the next model gave at once shows, with its model', async ({ page }) => {
  let id = 'claude-opus-5-6';
  await page.route(`**/api/agent/${old}`, async route => {
    const { type } = route.request().postDataJSON() ?? {};
    if (type === 'get_harness_options') return route.fulfill({ json: { requested: { model: { id } }, runtime: {}, locked: false } });
    if (type === 'next_model') id = 'claude-sonnet-5';
    await route.fallback();
  });
  await open(page, { first: { modelOut: outSame, asked: '再跑一遍测试', quick: true } });
  const picker = main(page).locator('[data-picker="model"]');
  await expect(picker).toContainText('claude-opus-5-6');
  await modelOut(page).getByRole('button', { name: '换成 Sonnet 5' }).click();
  await expect(main(page)).toContainText('备用已经答完');
  await expect(picker).toContainText('claude-sonnet-5');
});

test('a session that can only be read offers no next model', async ({ page }) => {
  await open(page, { harnesses: { claude: 'missing' }, first: { modelOut: outSame } });
  await expect(main(page)).toContainText('只读');
  await expect(modelOut(page)).toHaveCount(0);
});

test('the question goes once the host takes it back, as when a model is picked by hand', async ({ page }) => {
  await installFakeClock(page);
  await open(page, { first: { modelOut: outSame } });
  await expect(modelOut(page)).toBeVisible();
  await post(page, 'row', { modelOut: null });
  await stepListPoll(page);
  await expect(modelOut(page)).toHaveCount(0, { timeout: 10_000 });
});
