// carries: packages/ui/src/session/Composer.tsx, packages/ui/src/models/model-controls.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/composer-state.ts, packages/ui/src/session/send-queue.ts, packages/ui/src/session/pending-send.ts, packages/ui/src/session/live/sending.ts, packages/ui/src/session/live/link.ts, packages/ui/src/session/model/session-groups.ts, packages/ui/src/session/pane-layout.ts, packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/agents/page/AgentRuns.tsx, packages/ui/src/session/connection/index.ts, packages/ui/src/session/list/index.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-client.ts, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/App.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openStarted } from './agent-spawn-fixture.ts';
import { signIn } from './page-fixture.ts';
import { ask, asked, box, calls, chip, choose, cron, elsewhere, heads, hint, line, main, old, option, picture, post, release, rows, said, say, send, shell, status, stop, switched, talk, title, words, world } from './switch-harness-fixture.ts';

test.use({ viewport: { width: 1280, height: 860 } });
test.describe.configure({ timeout: 60_000 });

async function open(page: Page, scene: Parameters<typeof world>[0] = {}) {
  expect((await page.request.post('/__fixture/reset', { data: world(scene) })).ok()).toBe(true);
  await signIn(page, { ready: false });
  await rows(page).first().click();
  await expect(chip(page)).toBeEnabled();
}
async function again(page: Page, context = page.context()) {
  const other = await context.newPage();
  await signIn(other, { ready: false });
  await rows(other).first().click();
  await expect(chip(other)).toBeEnabled();
  return other;
}
const tabs = (page: Page) => page.getByRole('tab', { name: new RegExp(title) });
const noModels = (page: Page) => page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'get_harness_options'
  ? route.fulfill({ json: { requested: {}, runtime: {}, locked: false, catalog: { models: [] } } }) : route.fallback());

test('a choice only shows until the next words go, and may be taken back; the host hears nothing of it', async ({ page }) => {
  await open(page);
  await expect(chip(page)).toHaveText('Claude Code');
  await box(page).fill('先写着');
  await choose(page);
  await expect(chip(page)).toHaveText('Codex');
  await expect(hint(page)).toHaveText('下一句起用 Codex，模型和 Effort 用它的默认。');
  await expect(main(page).getByRole('button', { name: '选择模型' })).toHaveCount(0);
  await expect(main(page).getByRole('button', { name: '选择 Effort' })).toHaveCount(0);
  await choose(page, 'Claude Code');
  await expect(chip(page)).toHaveText('Claude Code');
  await expect(hint(page)).toHaveCount(0);
  await expect(main(page).getByRole('button', { name: '选择模型' })).toBeVisible();
  await expect(box(page)).toHaveValue('先写着');
  expect(await asked(page)).toEqual([]);
});

test('the next words go on in the other harness: one tab, one session, each answer under the harness it came from', async ({ page }) => {
  await open(page);
  await expect(heads(page)).toHaveText(['Claude Code/Opus 5.6']);
  await post(page, 'row', { hold: true });
  await box(page).fill(words);
  await main(page).locator('input[type=file]').setInputFiles(picture);
  await choose(page);
  await send(page).click();
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await expect(chip(page)).toHaveText('Codex');
  await expect(chip(page)).toBeDisabled();
  await expect(stop(page)).toBeEnabled();
  await expect(main(page).getByRole('button', { name: '引导' })).toHaveCount(0);
  await box(page).fill('还有手机上');
  await post(page, 'switch-go', {});
  await switched(page, 'switched-1');
  await expect(tabs(page)).toHaveCount(1);
  await expect(box(page)).toHaveValue('还有手机上');
  await expect(box(page)).toBeFocused();
  await expect(said(page)).toHaveCount(1);
  await expect(said(page).locator('img')).toHaveCount(1);
  await release(page, 'switched-1');
  await expect(heads(page)).toHaveText(['Claude Code/Opus 5.6', /^Codex\//]);
  await expect(main(page).locator('.session-started-by')).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^已归档/ })).toHaveCount(0);
  expect(await asked(page)).toEqual([expect.objectContaining({ harness: 'codex', message: words })]);

  await page.reload();
  await switched(page, 'switched-1');
  await expect(heads(page)).toHaveText(['Claude Code/Opus 5.6', /^Codex\//]);
  await expect(said(page)).toHaveCount(1);
  await expect(tabs(page)).toHaveCount(1);
  await page.getByRole('button', { name: '筛选会话', exact: true }).click();
  await page.getByRole('textbox', { name: '筛选会话' }).fill(title);
  await expect(rows(page)).toHaveCount(1);
});

test('messages from before the line cannot be edited nor started from, and say why; those after it can', async ({ page }) => {
  await open(page);
  await ask(page);
  await switched(page, 'switched-1');
  await release(page, 'switched-1');
  const before = said(page, '手机宽度的测试还差哪几条'), after = said(page);
  await before.hover();
  for (const [name, why] of [['从此处编辑', '换 Harness 以前的消息，不能从此处编辑。'], ['新会话', '换 Harness 以前的消息，不能从此处新开会话。']] as const) {
    const button = before.getByRole('button', { name });
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAttribute('title', why);
    await button.click({ force: true });
    await expect(page.locator('.desktop-toast').filter({ hasText: why })).toBeVisible();
  }
  await after.hover();
  await expect(after.getByRole('button', { name: '新会话' })).not.toHaveAttribute('aria-disabled', 'true');
  await after.getByRole('button', { name: '从此处编辑' }).click();
  await expect(box(page)).toHaveValue(words);
  await chip(page).click();
  await expect(option(page, 'Claude Code')).toBeDisabled();
  await expect(option(page, 'Claude Code')).toContainText('先取消编辑');
  await page.keyboard.press('Escape');
  await main(page).getByRole('button', { name: '取消编辑' }).click();
  await choose(page, 'Claude Code');
  await after.hover();
  await expect(after.getByRole('button', { name: '从此处编辑' })).toHaveAttribute('title', '已选了换到 Claude Code，先选回来再编辑。');
});

test('the tasks that would stop are all listed before anything changes; left alone, the words go back into the box', async ({ page }) => {
  await open(page, { timers: [cron.label] });
  await post(page, 'row', { tasks: [shell, cron] });
  await ask(page);
  await expect(status(page).locator('p')).toHaveText(['换到 Codex 会停掉这些：', '定时任务要请 Codex 重建。']);
  await expect(status(page).getByRole('listitem')).toHaveText([`后台命令 · ${shell.label}`, `定时任务 · ${cron.label}`]);
  await status(page).getByRole('button', { name: '先不换' }).click();
  await expect(box(page)).toHaveValue(words);
  await expect(chip(page)).toHaveText('Claude Code');
  await choose(page);
  await send(page).click();
  await expect(status(page).getByRole('listitem')).toHaveCount(2);
  await post(page, 'row', { tasks: [shell, cron, { taskId: 'm1', kind: 'monitor', label: '看着部署' }] });
  await status(page).getByRole('button', { name: '停掉并换' }).click();
  await expect(status(page).getByRole('listitem')).toHaveText([`后台命令 · ${shell.label}`, `定时任务 · ${cron.label}`, '监视 · 看着部署']);
  await status(page).getByRole('button', { name: '停掉并换' }).click();
  await switched(page, 'switched-1');
  await expect(said(page)).toHaveCount(1);
  expect((await asked(page)).map(({ stops }) => stops)).toEqual([undefined, undefined, ['b1', 'c1'], ['b1', 'c1', 'm1']]);
});

test('the page reloaded while it asks what may stop, the words are kept and those behind them wait', async ({ page }) => {
  await open(page);
  await post(page, 'row', { tasks: [shell] });
  await main(page).locator('input[type=file]').setInputFiles(picture);
  await ask(page);
  await expect(status(page).getByRole('button', { name: '停掉并换' })).toBeEnabled();
  await box(page).fill('后面的一句');
  await send(page).click();
  const queue = main(page).getByRole('list', { name: '待发送的消息' }).getByRole('listitem');
  await expect(queue).toHaveCount(1);
  page.on('dialog', dialog => void dialog.accept());
  await page.reload();
  await expect(queue).toHaveCount(2);
  await expect(queue.first()).toContainText(words);
  await expect(queue.first().getByRole('alert')).toContainText('没换成：换 Harness 会停掉后台任务和定时任务：npm run dev');
  await expect(chip(page)).toHaveText('Codex');
  await page.waitForTimeout(3_000);
  expect(await asked(page)).toHaveLength(1);
  await queue.first().getByRole('button', { name: '重试' }).click();
  await status(page).getByRole('button', { name: '停掉并换' }).click();
  await switched(page, 'switched-1');
  await expect(said(page).locator('img')).toHaveCount(1);
  await release(page, 'switched-1');
  await expect(said(page, '后面的一句')).toHaveCount(1);
  await expect(queue).toHaveCount(0);
  expect((await asked(page)).map(({ harness, message, stops }) => [harness, message, stops])).toEqual([
    ['codex', words, undefined], ['codex', words, undefined], ['codex', words, ['b1']], [undefined, undefined, undefined]]);
});

test('changed from another device while this page asks, the words are back in the box, and nowhere else', async ({ page }) => {
  await open(page);
  await post(page, 'row', { tasks: [shell] });
  await ask(page);
  await expect(status(page).getByRole('button', { name: '停掉并换' })).toBeEnabled();
  await post(page, 'row', { tasks: [] });
  await elsewhere(page, 'pi', '那边先换了');
  await switched(page, 'switched-1', 'Pi');
  await expect(box(page)).toHaveValue(words);
  await expect(main(page).locator('.session-send-queue')).toHaveCount(0);
});

test('refused while its tab is left, the words wait for the user, who is asked again about what would stop', async ({ page }) => {
  await open(page, { more: [{ id: 'beside', name: '旁边的', harness: 'claude', cwd: '/fixture/work', context: talk }] });
  await post(page, 'row', { tasks: [shell] });
  await ask(page);
  await post(page, 'row', { hold: true, switchFails: 'Codex 没接上：还没登录。' });
  await status(page).getByRole('button', { name: '停掉并换' }).click();
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await rows(page, '旁边的').click();
  await expect(page.locator('.conversation-pane[data-selected="true"][data-session="beside"]')).toBeVisible();
  await post(page, 'switch-go', {});
  await post(page, 'row', { hold: undefined, tasks: [shell] });
  await page.waitForTimeout(3_000);
  await rows(page).first().click();
  await expect(status(page)).toContainText('没换成：Codex 没接上：还没登录。');
  await page.waitForTimeout(3_000);
  expect(await asked(page)).toHaveLength(2);
  await status(page).getByRole('button', { name: '重试' }).click();
  await expect(status(page).getByRole('button', { name: '停掉并换' })).toBeEnabled();
  expect((await asked(page)).map(({ stops }) => stops)).toEqual([undefined, ['b1'], undefined]);
});

test('a harness without a model takes no words, yet may be left for another, also by trying again', async ({ page }) => {
  await noModels(page);
  await open(page);
  await expect(hint(page)).toContainText('暂无可用模型。');
  await box(page).fill(words);
  await expect(send(page)).toBeDisabled();
  await choose(page);
  await expect(hint(page)).toHaveText(/^下一句起用 Codex/);
  await expect(send(page)).toBeEnabled();
  await choose(page, 'Claude Code');
  await expect(send(page)).toBeDisabled();
  await post(page, 'row', { switchFails: 'Codex 没接上：还没登录。' });
  await choose(page);
  await send(page).click();
  await expect(status(page)).toContainText('没换成：Codex 没接上：还没登录。');
  await post(page, 'row', { switchFails: '' });
  await status(page).getByRole('button', { name: '重试' }).click();
  await switched(page, 'switched-1');
});

for (const why of ['Codex 没接上：还没登录。', '后台命令 npm run dev 没停下，会话还用 Claude Code。', 'Codex 没接上：还没登录。已经停掉的任务不会自己回来：npm run dev。']) {
  test(`what was not changed says so and keeps the words (${why})`, async ({ page }) => {
    await open(page);
    await post(page, 'row', { switchFails: why });
    await ask(page);
    await expect(status(page)).toHaveAttribute('role', 'alert');
    await expect(status(page)).toContainText(`没换成：${why}`);
    await expect(status(page)).not.toContainText('结果未知');
    await expect(rows(page)).toHaveCount(1);
    await page.waitForTimeout(3_000);
    expect(await asked(page)).toHaveLength(1);
    await status(page).getByRole('button', { name: '改后重发' }).click();
    await expect(box(page)).toHaveValue(words);
    await expect(chip(page)).toHaveText('Codex');
    await send(page).click();
    await expect(status(page)).toContainText('没换成');
    await post(page, 'row', { switchFails: '' });
    await status(page).getByRole('button', { name: '重试' }).click();
    await switched(page, 'switched-1');
    await expect(said(page)).toHaveCount(1);
    expect(new Set((await asked(page)).map(({ key }) => key)).size).toBe(3);
  });
}

test('stopped while it changes, the turn of the new harness is what stops', async ({ page }) => {
  await open(page);
  await post(page, 'row', { hold: true });
  await ask(page);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await stop(page).click();
  await expect(main(page).getByRole('button', { name: '停止中…' })).toBeVisible();
  await post(page, 'switch-go', {});
  await switched(page, 'switched-1');
  await expect(main(page).locator('.session-state')).toHaveText(/空闲|已暂停/);
  await expect(said(page)).toHaveCount(1);
});

test('stopped before the words went, nothing changes and they are kept', async ({ page }) => {
  await open(page);
  const { promise: stopped, resolve: go } = Promise.withResolvers<void>();
  await page.route(`**/api/agent/${old}/lease`, async route => { await stopped; await route.fallback(); });
  await ask(page);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await stop(page).click();
  go();
  await expect(status(page)).toContainText('没换成：已停止，没有发出。');
  await page.waitForTimeout(1_000);
  expect(await asked(page)).toEqual([]);
  await status(page).getByRole('button', { name: '重试' }).click();
  await switched(page, 'switched-1');
});

test('stopped while the page still connects, the words do not go once it does', async ({ page }) => {
  await open(page);
  const { promise: connects, resolve: connect } = Promise.withResolvers<void>();
  await page.route(/\/api\/stream\/[^/]+\/watch$/, async route => { await connects; await route.fallback(); });
  await page.reload();
  await expect(chip(page)).toBeEnabled();
  await ask(page);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await stop(page).click();
  await expect(status(page)).toContainText('没换成：已停止，没有发出。');
  connect();
  await page.waitForTimeout(3_000);
  await expect(status(page)).toContainText('没换成：已停止，没有发出。');
  expect(await asked(page)).toEqual([]);
  await status(page).getByRole('button', { name: '重试' }).click();
  await switched(page, 'switched-1');
});

test('stopped before the words went and its tab left at once, they do not go', async ({ page }) => {
  await open(page, { more: [{ id: 'beside', name: '旁边的', harness: 'claude', cwd: '/fixture/work', context: talk }] });
  const { promise: left, resolve: leave } = Promise.withResolvers<void>();
  await page.route(`**/api/agent/${old}/lease`, async route => { await left; await route.fallback(); });
  await ask(page);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await stop(page).click();
  await rows(page, '旁边的').click();
  await expect(page.locator('.conversation-pane[data-selected="true"][data-session="beside"]')).toBeVisible();
  leave();
  await page.waitForTimeout(3_000);
  await rows(page).first().click();
  await expect(status(page)).toContainText('没换成：已停止，没有发出。');
  await page.waitForTimeout(3_000);
  expect(await asked(page)).toEqual([]);
});

test('stopped while it changes and then refused, the stop reaches no later turn', async ({ page }) => {
  await open(page);
  await post(page, 'row', { hold: true, switchFails: 'Codex 没接上：还没登录。' });
  await ask(page);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await stop(page).click();
  await post(page, 'switch-go', {});
  await expect(status(page)).toContainText('没换成：Codex 没接上：还没登录。');
  await page.waitForTimeout(1_000);
  expect(await calls(page, 'abort')).toEqual([]);
});

test('its outcome unknown and the page reloaded, the words are kept and those behind them wait', async ({ page }) => {
  await open(page);
  let broken = true;
  await page.route(`**/api/agent/${old}`, route => broken && route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 502, json: { error: 'Bad gateway' } }) : route.fallback());
  await ask(page);
  await expect(status(page)).toContainText('发送结果未知');
  broken = false;
  await box(page).fill('后面的一句');
  await send(page).click();
  const queue = main(page).getByRole('list', { name: '待发送的消息' }).getByRole('listitem');
  await expect(queue).toHaveCount(1);
  page.on('dialog', dialog => void dialog.accept());
  await page.reload();
  await rows(page).first().click();
  await expect(queue).toHaveCount(2);
  await expect(queue.first()).toContainText(words);
  await expect(queue.first()).toContainText('发送结果未知');
  await page.waitForTimeout(3_000);
  expect(await asked(page)).toEqual([]);
  await queue.first().getByRole('button', { name: '刷新核对' }).click();
  await queue.first().getByRole('button', { name: '重试' }).click();
  await switched(page, 'switched-1');
  await release(page, 'switched-1');
  await expect(said(page, '后面的一句')).toHaveCount(1);
  await expect(queue).toHaveCount(0);
  expect((await asked(page)).map(({ harness, message }) => [harness, message])).toEqual([['codex', words], [undefined, undefined]]);
});

test('stopped while the words are still on their way, the turn of the new harness stops', async ({ page }) => {
  await open(page);
  const { promise: arrives, resolve: arrive } = Promise.withResolvers<void>(), { promise: left, resolve: leave } = Promise.withResolvers<void>();
  await page.route(`**/api/agent/${old}`, async route => {
    if (route.request().postDataJSON()?.type === 'prompt') { leave(); await arrives; }
    await route.fallback();
  });
  await ask(page);
  await left;
  await stop(page).click();
  await page.waitForTimeout(1_000);
  expect(await calls(page, 'abort')).toEqual([]);
  arrive();
  await switched(page, 'switched-1');
  await expect.poll(async () => (await calls(page, 'abort')).length).toBe(1);
  await expect(main(page).locator('.session-state')).toHaveText(/空闲|已暂停/);
});

test('its answer lost, the words go on in the new session, once', async ({ page }) => {
  await open(page);
  await post(page, 'row', { loseSwitch: true });
  await ask(page);
  await switched(page, 'switched-1');
  await release(page, 'switched-1');
  await expect(heads(page)).toHaveCount(2);
  await page.waitForTimeout(6_000);
  await expect(said(page)).toHaveCount(1);
  await expect(status(page)).toHaveCount(0);
  await expect(main(page).locator('.session-send-queue')).toHaveCount(0);
  await expect(line(page, 'Codex')).toHaveCount(1);
  expect(new Set((await asked(page)).map(({ key }) => key)).size).toBe(1);
  await expect(rows(page)).toHaveCount(1);
});

test('the page reloaded while it changes, the words are there once', async ({ page }) => {
  await open(page);
  await post(page, 'row', { hold: true });
  await ask(page);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  page.on('dialog', dialog => void dialog.accept());
  await page.reload();
  await expect(main(page)).toBeVisible();
  await expect.poll(async () => (await asked(page)).length).toBe(2);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await expect(main(page).locator('.session-send-queue')).toHaveCount(0);
  await post(page, 'switch-go', {});
  await switched(page, 'switched-1');
  await page.waitForTimeout(3_000);
  await expect(said(page)).toHaveCount(1);
  await expect(box(page)).toHaveValue('');
  await expect(status(page)).toHaveCount(0);
  await expect(main(page).locator('.session-send-queue')).toHaveCount(0);
  expect(new Set((await asked(page)).map(({ key, pathname }) => `${pathname} ${key}`)).size).toBe(1);
});

test('told that the change was done long ago, the page takes the next words', async ({ page }) => {
  await open(page);
  await ask(page);
  await switched(page, 'switched-1');
  await release(page, 'switched-1');
  const [{ key }] = await asked(page);
  await post(page, 'row', { id: 'switched-1', context: [say('user', words), ...Array.from({ length: 40 }, () => talk).flat()] });
  await page.evaluate(([requestId, text]) => {
    localStorage.setItem('polyforge.sendQueue.v2', JSON.stringify([{ session: 'switched-1', requestId, text, images: [], kind: 'prompt', state: 'held', went: 'prompt', harness: 'codex', queuedAt: 1, seq: 1 }]));
  }, [key!, words]);
  await page.reload();
  await expect.poll(async () => (await asked(page)).length).toBe(2);
  await expect(status(page)).toHaveCount(0);
  await box(page).fill('接着来');
  await send(page).click();
  await expect(said(page, '接着来')).toHaveCount(1);
  await expect(main(page).locator('.session-send-queue')).toHaveCount(0);
});

test('a sub-agent from before the line has the mark of its own Harness and is only read, one after it takes words', async ({ page }) => {
  const agent = (at: number) => ({ type: 'tool', toolKey: `00000000-0000-4000-8000-00000000000${at}`, toolName: 'Agent', ended: true, isError: false, output: '看过了',
    args: { description: `核对 ${at}`, prompt: '看一遍' }, agent: { status: 'completed', toolCount: 0, tools: [], agentId: `agent-${at}` } });
  const steer = page.getByRole('form', { name: '插话' });
  const detail = async (at: number, harness: string) => {
    const card = main(page).locator(`details[data-tool-key="${agent(at).toolKey}"]`);
    await main(page).getByText(/1 个子 agent/).nth(at - 1).click();
    await expect(card.locator('summary [data-harness]')).toHaveAttribute('data-harness', harness);
    await card.locator('summary').click();
    await card.getByRole('button', { name: '查看详情' }).click();
    await expect(page.getByRole('dialog', { name: '子 agent 详情' }).getByRole('heading', { level: 2 })).toHaveText(`核对 ${at}`);
    await expect(page.getByRole('dialog', { name: '子 agent 详情' }).locator('[data-harness]').first()).toHaveAttribute('data-harness', harness);
  };
  await open(page, { first: { harness: 'pi' }, context: [talk[0], agent(1), talk[1]] });
  await ask(page, '接着做', 'Claude Code');
  await switched(page, 'switched-1', 'Claude Code');
  await post(page, 'row', { id: 'switched-1', context: [say('user', '接着做'), agent(2), talk[1]] });
  await release(page, 'switched-1');
  await page.reload();
  await switched(page, 'switched-1', 'Claude Code');
  await detail(2, 'claude');
  await expect(steer).toBeVisible();
  await page.keyboard.press('Escape');
  await detail(1, 'pi');
  await expect(steer).toHaveCount(0);
});

test('another page open at the old stretch goes on in the new one, reads all of it and hears what comes', async ({ page }) => {
  await open(page);
  const other = await again(page);
  await box(other).fill('这边也写着');
  await post(page, 'outage', { offline: true });
  await post(page, 'drop', { id: old });
  await post(page, 'outage', { offline: false });
  await elsewhere(page, 'codex', words);
  await switched(other, 'switched-1');
  await expect(said(other, '手机宽度的测试还差哪几条')).toHaveCount(1);
  await expect(box(other)).toHaveValue('这边也写着');
  await release(page, 'switched-1');
  await expect(main(other).getByText('补上了，390 宽全过。')).toBeVisible();
  await expect(tabs(other)).toHaveCount(1);
});

test('while it changes, words from another device wait and go once it changed, and it cannot be archived', async ({ page, browser }) => {
  await open(page);
  const device = await browser.newContext({ baseURL: test.info().project.use.baseURL }), other = await again(page, device);
  await post(page, 'row', { hold: true });
  await ask(page);
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await other.reload();
  const steer = main(other).getByRole('button', { name: '引导', exact: true });
  await expect(steer).toBeVisible({ timeout: 15_000 });
  await box(other).fill('手机上也看一眼');
  await steer.click();
  await expect.poll(async () => (await asked(page)).some(({ harness }) => !harness)).toBe(true);
  await expect(main(other).locator('.session-send-queue')).toContainText('手机上也看一眼');
  await rows(other).first().hover();
  await other.locator(`summary[aria-label="${title} 会话菜单"]`).click();
  await other.getByRole('menuitem', { name: '归档' }).click();
  const archive = other.getByRole('dialog', { name: '归档会话？' });
  await archive.getByRole('button', { name: '归档', exact: true }).click();
  await expect(archive).toContainText('会话正在换 Harness，请稍后再归档。');
  await archive.getByRole('button', { name: '取消', exact: true }).click();
  await post(page, 'switch-go', {});
  await switched(page, 'switched-1');
  await switched(other, 'switched-1');
  await release(page, 'switched-1');
  await expect(said(other, '手机上也看一眼')).toHaveCount(1);
  await expect(main(other).locator('.session-send-queue')).toHaveCount(0);
  await expect(said(page)).toHaveCount(1);
  await expect(line(other, 'Codex')).toHaveCount(1);
  await device.close();
});

test('changed twice while the page was shut, it opens at the latest stretch, with both lines', async ({ page }) => {
  await open(page);
  await page.goto('about:blank');
  const origin = test.info().project.use.baseURL!;
  const change = async (id: string, harness: string, message: string) => expect((await page.request.post(`/api/agent/${id}`,
    { headers: { origin, 'idempotency-key': harness }, data: { type: 'prompt', message, harness } })).ok()).toBe(true);
  await change(old, 'codex', words);
  await release(page, 'switched-1');
  await change(old, 'pi', '再看一眼');
  await release(page, 'switched-2', '看过了。');
  await page.goto('/');
  await switched(page, 'switched-2', 'Pi');
  await expect(line(page, 'Codex')).toBeVisible();
  await expect(tabs(page)).toHaveCount(1);
  await expect(heads(page)).toHaveText([/^Claude Code/, /^Codex/, /^pi/]);
  await expect(rows(page)).toHaveCount(1);
});

test('a notice that names the old stretch opens the session as it is now', async ({ page }) => {
  await open(page);
  await ask(page);
  await switched(page, 'switched-1');
  await page.evaluate(id => {
    localStorage.setItem('polyforge.sendQueue.v2', JSON.stringify([{ session: id, requestId: 'left-behind', text: '旧地址上的一句', images: [], kind: 'prompt', state: 'failed', error: '先不收。', queuedAt: 1, seq: 1 }]));
  }, old);
  await page.reload();
  await switched(page, 'switched-1');
  await expect(main(page).getByRole('list', { name: '待发送的消息' })).toContainText('旧地址上的一句');
  await expect(tabs(page)).toHaveCount(1);
});

test('a session that may not use the network says why Antigravity cannot take it', async ({ page }) => {
  const access = { autonomy: 'full', files: 'any', network: 'off', confirm: [], deny: [] };
  const requested = { id: 'custom', label: '自定义', description: '', access };
  await page.route('**/permissions', route => route.fulfill({ json: { requested, active: requested, presets: [] } }));
  await open(page);
  await chip(page).click();
  await expect(option(page, 'antigravity')).toBeDisabled();
  await expect(option(page, 'antigravity')).toContainText('这个会话不能联网，它做不到');
  await expect(option(page, 'Codex')).toBeEnabled();
});

test('while a turn runs, and in a session another one started, there is nothing to choose', async ({ page }) => {
  await open(page, { more: [{ id: 'sent-out', name: '派出去的', harness: 'claude', cwd: '/fixture/work', startedBy: old, context: [{ role: 'user', content: [{ type: 'text', text: '看一眼' }] }] },
    { id: 'sent-mute', name: '还没说话的', harness: 'claude', cwd: '/fixture/work', startedBy: old, context: [] }] });
  await box(page).fill('跑一轮');
  await send(page).click();
  await expect(chip(page)).toBeDisabled();
  await expect(() => release(page, old)).toPass();
  await expect(chip(page)).toBeEnabled();
  await openStarted(page, '派出去的');
  await expect(main(page).getByText('看一眼')).toBeVisible();
  await expect(chip(page)).toHaveCount(0);
  await openStarted(page, '还没说话的');
  await expect(main(page).getByText('开启一段新对话。')).toBeVisible();
  await expect(chip(page)).toHaveCount(0);
});

test('deleting says that what came before the change goes too, and takes all of it', async ({ page }) => {
  await open(page);
  await ask(page);
  await switched(page, 'switched-1');
  await release(page, 'switched-1');
  await rows(page).first().hover();
  await page.locator(`summary[aria-label="${title} 会话菜单"]`).click();
  await page.getByRole('menuitem', { name: /删除/ }).click();
  const dialog = page.getByRole('dialog', { name: '删除会话' });
  await expect(dialog).toContainText('换 Harness 以前的也在内，包括 Codex、Claude Code 自己保存的那份');
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^已归档/ })).toHaveCount(0);
});
