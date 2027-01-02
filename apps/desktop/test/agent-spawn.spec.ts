// carries: packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionRunningDetail.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/AgentSessions.tsx, packages/ui/src/session/model/session-groups.ts, packages/ui/src/session/list/index.ts, packages/ui/src/session/session-view.css, packages/ui/src/session/session-tools.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page, Request, Route } from '@playwright/test';
import { eachHarnessWorld, letter, openStarted, parent, review, spawnWorld, tests } from './agent-spawn-fixture.ts';
import { signIn } from './page-fixture.ts';
import { star } from './running-popover.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const row = (page: Page, name: string) => rail(page).getByRole('button', { name, exact: true });
const items = (page: Page) => rail(page).locator('.shell-session-title');
const rowActivity = (page: Page) => rail(page).locator('.shell-session-item').filter({ hasText: '修登录超时' }).locator('[data-activity]');
const pane = (page: Page) => page.getByRole('main', { name: '当前会话' });
const button = (page: Page) => page.locator('.session-meta .session-background');
const work = (page: Page) => page.getByRole('list', { name: '运行中的子代理和任务' });
const startedTag = (page: Page, id = parent) => rail(page).locator(`[data-rail-started="${id}"]`);
const background = async (page: Page, id: string, task: object) =>
  expect((await page.request.post('/__fixture/background', { data: { id, task: { status: 'running', ...task } } })).ok()).toBe(true);
const asked = (page: Page) => page.getByRole('dialog', { name: '归档会话？' }).locator('p');
const along = '归档「修登录超时」，它派发的 2 个子代理也会归档，运行中的会停止。';
const from = (page: Page) => page.locator('.session-started-by');

const box = (page: Page) => pane(page).getByRole('textbox', { name: '消息', exact: true });
const panel = (page: Page) => page.getByRole('dialog', { name: '子代理详情' });
const card = (page: Page, title: string) => pane(page).locator('.session-dialog').filter({ hasText: `子代理「${title}」` });
const afterListPoll = { timeout: 15_000 };
const settle = async (page: Page, id: string) => expect((await page.request.post('/__fixture/release', { data: { id } })).ok()).toBe(true);
const asks = async (page: Page, id: string, dialog: object) => expect((await page.request.post('/__fixture/dialog', { data: { id, dialog } })).ok()).toBe(true);
const prompt = async (page: Page, id: string) => (await page.waitForRequest(request => request.url().endsWith(`/api/agent/${id}`) && request.postDataJSON()?.type === 'prompt')).postDataJSON();
const lint = { id: 'lint', method: 'confirm', title: '运行这条命令？', message: 'npm run lint' }, channel = { id: 'pick', method: 'select', title: '选择发布渠道', options: ['稳定版', '开发版'] };

async function open(page: Page, options: Parameters<typeof spawnWorld>[0] = {}) {
  expect((await page.request.post('/__fixture/reset', { data: spawnWorld(options) })).ok()).toBe(true);
  const told = page.waitForResponse(response => new URL(response.url()).pathname === '/api/stream');
  await signIn(page);
  await told;
}

async function menu(page: Page, title: string, choice: string) {
  const summary = page.locator(`summary[aria-label="${title} 会话菜单"]`);
  await rail(page).locator('.shell-session-item').filter({ has: summary }).hover();
  await summary.click();
  await rail(page).getByRole('menuitem', { name: choice, exact: true }).click();
}

test.use({ viewport: { width: 1280, height: 860 } });

test('started agent sessions sit under their agent row while non-agent ones stay off the sidebar; the starter row also shows their work or waiting', async ({ page }) => {
  await open(page);
  await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
  await expect(rail(page).getByText(/派出/)).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: /智能体的会话都在这里/ })).toContainText('1');
  await expect(rail(page).locator('[data-rail-agent="review"]')).toContainText('代码审查');
  await expect(rowActivity(page)).toHaveAttribute('data-activity', 'background');
  await asks(page, tests, lint);
  await expect(rowActivity(page)).toHaveAttribute('data-activity', 'awaiting', afterListPoll);
  await row(page, '修登录超时 Claude Code').click();
  await expect(page.getByRole('tab', { name: /修登录超时/ }).locator('[data-activity="awaiting"], [data-activity="background"]')).toHaveCount(0);
});

test('opening a started agent session highlights its own agent row, over a reload too', async ({ page }) => {
  await open(page);
  const kept = page.waitForResponse(response => response.url().endsWith('/api/client-state') && response.request().method() === 'PATCH'
    && Boolean(response.request().postData()?.includes(review)));
  await openStarted(page, '看登录超时的改动');
  await kept;
  for (const again of [false, true]) {
    if (again) await page.reload();
    await expect(from(page)).toContainText('由「修登录超时」派出');
    await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
    await expect(rail(page).locator('[data-rail-agent="review"]')).toHaveAttribute('aria-current', 'true');
    await expect(rail(page).locator('.shell-directory-toggle[data-current="true"]')).toContainText('智能体');
  }
});

test('a search finds started sessions by themselves, says who started each, and renames and archives one', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await rail(page).getByRole('button', { name: '筛选会话' }).click();
  await rail(page).getByRole('textbox', { name: '筛选会话' }).fill('登录超时');
  await expect(items(page)).toHaveText(['看登录超时的改动', '修登录超时']);
  await expect(row(page, '看登录超时的改动 Pi').locator('.shell-session-meta')).toHaveText('由「修登录超时」派出');
  await expect(button(page)).toHaveText('后台 1');
  await menu(page, '看登录超时的改动', '重命名');
  await rail(page).getByRole('textbox', { name: '会话名称' }).fill('登录超时看完了');
  await rail(page).getByRole('textbox', { name: '会话名称' }).press('Enter');
  await expect(items(page)).toHaveText(['登录超时看完了', '修登录超时']);
  await menu(page, '登录超时看完了', '归档');
  await expect(items(page)).toHaveText(['修登录超时']);
  await expect(rail(page).getByRole('button', { name: '已归档 1', exact: true })).toBeVisible();
});

test('what a step of a run started is not in the sidebar either; a search finds it, and it says which step that was', async ({ page }) => {
  const world = spawnWorld();
  world.sessions.push({ ...world.sessions[1]!, id: 'by-step', name: '核对两处说法', startedBy: 'step-1', fromStep: { run: 'note · run_8', step: 'write' } } as never);
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);
  await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
  await rail(page).getByRole('button', { name: '筛选会话' }).click();
  await rail(page).getByRole('textbox', { name: '筛选会话' }).fill('两处说法');
  await expect(row(page, '核对两处说法 Pi').locator('.shell-session-meta')).toHaveText('由 note · run_8 的步骤 write 派出');
  await row(page, '核对两处说法 Pi').click();
  await expect(from(page)).toHaveText('由 note · run_8 的步骤 write 派出');
});

test('without the session that started them they are listed at their own place, and say it is archived', async ({ page }) => {
  await open(page, { archived: [parent], testing: 'done' });
  await expect(items(page)).toHaveText(['手机宽度跑测试', '价格表支持多币种']);
  await rail(page).locator('[data-rail-agent="review"]').click();
  const pop = page.getByRole('dialog', { name: '代码审查的会话' });
  const reviewRow = pop.getByRole('button', { name: '看登录超时的改动 Pi', exact: true });
  await expect(reviewRow.locator('.shell-session-meta')).toContainText('web-app');
  await reviewRow.click();
  await expect(from(page)).toHaveText('由「修登录超时」（已归档）派出回到那个会话');
});

test('what still works is in 后台 N, with the session\'s own tasks, and leads there; the line on top leads back', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await expect(from(page)).toHaveCount(0);
  await expect(button(page)).toHaveText('后台 1');
  await background(page, parent, { taskId: 'timer', kind: 'cron', label: '看时间' });
  await background(page, parent, { taskId: 'job', kind: 'bash', label: 'npm test', startedAt: Date.now() });
  await expect(button(page)).toHaveText('后台 3');
  await expect(button(page)).toHaveAccessibleName('后台：3 个子代理、任务或工作流在运行');
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText(['手机宽度跑测试运行中', /npm test/, /看时间/]);
  await expect(page.locator('.session-running-part')).toHaveCount(0);
  await expect(page.locator('.session-running-popover')).not.toContainText('看登录超时的改动');
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await panel(page).getByRole('button', { name: '打开完整会话' }).click();
  await expect(from(page)).toHaveText('由「修登录超时」派出，做完把结论交回去回到那个会话');
  expect((await from(page).boundingBox())!.height).toBeLessThanOrEqual(44);
  await expect(button(page)).toHaveCount(0);
  await from(page).getByRole('button', { name: '回到那个会话' }).click();
  await expect(from(page)).toHaveCount(0);
  await expect(row(page, '修登录超时 Claude Code')).toHaveAttribute('aria-current', 'true');
  await expect(pane(page).getByText('代码审查回来了，我现在改这一处。')).toBeVisible();
});

test('one that waits for an answer is said before one that runs, and is asked about before it is archived', async ({ page }) => {
  const clientState = { leftSidebarWidth: 224, uiFontSizeStandard: '18' };
  expect((await page.request.post('/__fixture/reset', { data: { ...spawnWorld({ testing: 'awaiting', reviewing: true }), clientState } })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveText('后台 2 · 1 个待答复');
  await expect(button(page)).toHaveAccessibleName('后台：2 个子代理、任务或工作流在运行，1 个待答复');
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText(['看登录超时的改动运行中', '手机宽度跑测试待答复']);
  await expect(work(page).locator('[data-state="awaiting"]')).toHaveCount(1);
  for (const width of [700, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    await expect(page.locator('.session-running-started')).toHaveCount(2);
    for (const title of await page.locator('.session-running-name').all()) {
      expect(await title.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
    }
  }
  await settle(page, review);
  await expect(button(page)).toHaveText('后台 1 · 1 个待答复', afterListPoll);
  await expect(work(page).getByRole('listitem')).toHaveText(['手机宽度跑测试待答复']);
  await expect(page.locator('.session-running-popover')).not.toContainText('看登录超时的改动');
  await page.keyboard.press('Escape');
  await expect(rowActivity(page)).toHaveAttribute('data-activity', 'awaiting');
  await expect(startedTag(page)).toHaveAttribute('data-tone', 'amber');
  await expect(startedTag(page)).toHaveAttribute('aria-label', '子代理 2 · 1 待答复');
  await menu(page, '修登录超时', '归档');
  await expect(asked(page)).toHaveText([along]);
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
  await settle(page, tests);
  await expect(button(page)).toHaveCount(0, afterListPoll);
  await expect(startedTag(page)).toHaveText('子代理 2');
  await expect(startedTag(page)).not.toHaveAttribute('data-tone');
  await expect(rowActivity(page)).toHaveCount(0);
});

test('one that has only background work left still runs, and is asked about before it is archived', async ({ page }) => {
  await open(page, { testing: 'done' });
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveCount(0);
  await background(page, tests, { taskId: 'late', kind: 'bash', label: 'npm run lint', startedAt: Date.now() - 5_000 });
  await background(page, tests, { taskId: 'job', kind: 'bash', label: 'npm test', startedAt: Date.now() - 75_000 });
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText([/^手机宽度跑测试运行中1 分 \d+ 秒$/], { timeout: 15_000 });
  await expect(rowActivity(page)).toHaveAttribute('data-activity', 'background');
  await page.keyboard.press('Escape');
  await menu(page, '修登录超时', '归档');
  await expect(asked(page)).toHaveText([along]);
});

test('from a host that does not say since when, a started session only says that it runs', async ({ page }) => {
  await page.route('**/api/sessions', async route => {
    const response = await route.fetch(), { workingSince, ...list } = await response.json();
    expect(workingSince).toHaveProperty(tests);
    await route.fulfill({ response, json: list });
  });
  expect((await page.request.post('/__fixture/reset', { data: eachHarnessWorld() })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText(['看登录超时的改动运行中', '手机宽度跑测试运行中', /核对一遍使用说明运行中$/, '选发布渠道待答复']);
  await expect(work(page).locator('.session-running-time')).toHaveCount(0);
});

test('in 后台 each started session is one line: the mark of its Harness, and how long its turn runs or that it waits', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: eachHarnessWorld() })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  const item = (name: string) => work(page).getByRole('listitem').filter({ hasText: name });
  for (const [name, harness, says, title] of [
    ['看登录超时的改动', 'pi', /^看登录超时的改动运行中\d+ 秒$/, '代码审查 · 看登录超时的改动 · Pi · 运行中'],
    ['手机宽度跑测试', 'codex', /^手机宽度跑测试运行中3 分 \d+ 秒$/, '普通会话 · 手机宽度跑测试 · Codex · 运行中'],
    ['把这次改动', 'claude', /说明运行中1 小时 2 分 \d+ 秒$/, /^普通会话 · 把这次改动.* · Claude Code · 运行中$/],
    ['选发布渠道', 'antigravity', '选发布渠道待答复', '普通会话 · 选发布渠道 · Antigravity · 待答复'],
  ] as const) {
    await expect(item(name).locator('[data-harness]')).toHaveAttribute('data-harness', harness);
    await expect(item(name)).toHaveText(says);
    await expect(item(name).getByRole('button').first()).toHaveAttribute('title', title);
  }
  const time = item('手机宽度跑测试').locator('.session-running-time'), before = await time.textContent();
  await expect(time).not.toHaveText(before!);
  await background(page, parent, { taskId: 'agent', kind: 'agent', label: '查一下重试', startedAt: Date.now() });

  const middle = (box: { y: number; height: number } | null) => box!.y + box!.height / 2;
  const own = await item('查一下重试').boundingBox(), ownName = await item('查一下重试').locator('.session-running-name').boundingBox();
  const colour = (name: string) => page.locator('.session-view').first().evaluate((view, value) => {
    const probe = view.appendChild(Object.assign(document.createElement('i'), { style: `color:var(${value})` }));
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, name);
  await expect(item('选发布渠道').locator('.session-running-state')).toHaveCSS('color', await colour('--amber'));
  const started = page.locator('.session-running-started');
  await expect(started).toHaveCount(4);
  for (const one of await started.all()) {
    const line = await one.boundingBox(), buttons = one.getByRole('button');
    expect(line!.height).toBe(own!.height);
    for (const part of await one.locator('svg, .session-running-name, .session-running-state').all()) expect(Math.abs(middle(await part.boundingBox()) - middle(line))).toBeLessThan(1.5);
    const name = await one.locator('.session-running-name').boundingBox();
    expect(Math.abs((name!.x - line!.x) - (ownName!.x - own!.x))).toBeLessThan(1);
    await expect(buttons).toHaveCount(1);
  }
});

test('a started session shows its model and effort only after its first reply', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: spawnWorld() })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await expect(panel(page).getByRole('region', { name: '任务' })).toContainText('npm test');
  const model = panel(page).locator('.session-running-detail-model');
  await expect(model).toHaveCount(0);
  const history = { type: 'tool', toolKey: '5b1f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e10', toolName: 'Bash', args: { command: 'npm ci' } };
  const lastReply = { model: { id: 'codex-test' }, effort: 'medium' };
  expect((await page.request.post('/__fixture/emit', { data: { id: tests, history, lastReply } })).ok()).toBe(true);
  await expect(model).toHaveText('codex-test · 中', afterListPoll);
});

test('a started session opens in a panel over the one that started it: task, steps, state and time; it is told more there, and opens whole', async ({ page }) => {
  const world = spawnWorld(), began = { type: 'tool', toolKey: '5b1f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e09', toolName: 'Bash', args: { command: 'npm ci' }, ended: true, isError: false, output: 'added 12 packages' }, ended = began;
  world.sessions.find(({ id }) => id === tests)!.context.push(began, ended);
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('手机宽度跑测试');
  await expect(panel(page).locator('.session-running-detail-kind')).toHaveText('Codex');
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('运行中');
  await expect(panel(page).getByRole('region', { name: '任务' })).toContainText('手机宽度跑测试：npm test -- login --width 390。');
  await expect(panel(page).locator('details.session-tool')).toHaveText([/npm ci/]);
  await expect(panel(page).getByRole('button', { name: /停止/ })).toHaveCount(0);
  await expect(work(page).getByRole('button', { name: /停止/ })).toHaveCount(0);
  await expect(from(page)).toHaveCount(0);
  await expect(row(page, '修登录超时 Claude Code')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('tab', { name: '手机宽度跑测试' })).toHaveCount(0);
  const sent = prompt(page, tests);
  await panel(page).getByRole('textbox', { name: '插话内容' }).fill('先跑登录那几条');
  await panel(page).getByRole('button', { name: '发送' }).click();
  expect(await sent).toMatchObject({ message: '先跑登录那几条', streamingBehavior: 'steer' });
  expect(await sent).not.toHaveProperty('harness');
  await expect(panel(page).getByRole('list', { name: '已发送的插话' })).toContainText('已送达');
  await expect(panel(page).getByRole('region', { name: '过程' })).toContainText('先跑登录那几条');
  await settle(page, tests);
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('已结束', afterListPoll);
  await expect(panel(page).getByRole('region', { name: '结果' })).toContainText('流式回答完成');
  await expect(panel(page).locator('.session-running-detail-time')).toHaveText(/\d/);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  for (const folded of await pane(page).locator('.session-process-toggle[aria-expanded="false"]').all()) await folded.click();
  const testCard = pane(page).locator('details[data-kind="agent"]').filter({ hasText: '手机宽度跑测试' });
  await testCard.locator('summary').click();
  await testCard.getByRole('button', { name: '查看详情' }).click();
  await panel(page).getByRole('button', { name: '打开完整会话' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(from(page)).toContainText('由「修登录超时」派出');
});

test('the panel gives as result what was said since the last words to the session, not what came before them', async ({ page }) => {
  const world = spawnWorld({ testing: 'done' });
  world.sessions[1]!.context.push({ role: 'user', content: [{ type: 'text', text: '再看一遍提示' }], timestamp: Date.now() });
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  for (const folded of await pane(page).locator('.session-process-toggle[aria-expanded="false"]').all()) await folded.click();
  const reviewCard = pane(page).locator('details[data-kind="agent"]').filter({ hasText: '看登录超时的改动' });
  await reviewCard.locator('summary').click();
  await reviewCard.getByRole('button', { name: '查看详情' }).click();
  await expect(panel(page).getByRole('region', { name: '过程' })).toContainText('再看一遍提示');
  await expect(panel(page).getByRole('region', { name: '结果' })).toContainText('没有结果');
});

async function openPanelToTell(page: Page, answer: (route: Route, sends: Request[]) => Promise<void>) {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  const sends: Request[] = [];
  await page.route(`**/api/agent/${tests}`, async route => {
    if (route.request().postDataJSON()?.type !== 'prompt') return route.fallback();
    sends.push(route.request());
    await answer(route, sends);
  });
  return { sends, key: (at: number) => sends[at]!.headers()['idempotency-key'], words: panel(page).getByRole('textbox', { name: '插话内容' }),
    go: panel(page).getByRole('button', { name: '发送' }), sent: panel(page).getByRole('list', { name: '已发送的插话' }) };
}
const refusal = (reason: string) => ({ status: 409, json: { accepted: false, reason, error: 'no' } });

test('words a started session does not take stay in the box with the reason, and go once it takes them', async ({ page }) => {
  let takes = false;
  const { sends, words, go, sent } = await openPanelToTell(page, route => takes ? route.fallback() : route.fulfill(refusal('steer-unsupported')));
  await words.fill('先跑登录那几条');
  await go.click();
  await expect(panel(page).getByRole('alert')).toHaveText('没送到：当前 Harness 不支持在回复中插话。');
  await expect(words).toHaveValue('先跑登录那几条');
  await expect(sent).toHaveCount(0);
  await expect(panel(page)).not.toContainText('自动发送');
  expect(sends).toHaveLength(1);
  takes = true;
  await go.click();
  await expect(sent).toContainText('已送达');
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  await expect(words).toHaveValue('');
});

test('words that reach a started session as its turn ends go to it as its next ones', async ({ page }) => {
  const { sends, key, words, go, sent } = await openPanelToTell(page, async (route, sends) => {
    if (sends.length > 1) return route.fallback();
    await settle(page, tests);
    await route.fulfill(refusal('turn-ended'));
  });
  await words.fill('再跑一遍');
  await go.click();
  await expect(sent).toContainText('已送达');
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  expect(sends.map(request => request.postDataJSON().streamingBehavior)).toEqual(['steer', undefined]);
  expect(key(1)).toBe(key(0));
});

test('words whose answer was lost are delivered only once they are in its history themselves, and go again as the same ones', async ({ page }) => {
  const { key, words, go, sent } = await openPanelToTell(page, (route, sends) => sends.length > 1 ? route.fallback() : route.abort());
  await words.fill('继续');
  await go.click();
  await expect(sent).toContainText('结果未知');
  expect((await page.request.post('/__fixture/emit', { data: { id: tests, history: { role: 'user', content: [{ type: 'text', text: '继续测试' }], timestamp: Date.now() } } })).ok()).toBe(true);
  await expect(panel(page).getByRole('region', { name: '过程' })).toContainText('继续测试');
  await expect(sent).toContainText('结果未知');
  const status = `**/api/agent/${tests}/lease`;
  await page.route(status, route => route.abort());
  await sent.getByRole('button', { name: '重试' }).click();
  await expect(sent).toContainText('结果未知');
  await expect(words).toHaveValue('');
  await page.unroute(status);
  await sent.getByRole('button', { name: '重试' }).click();
  await expect(sent).toContainText('已送达');
  expect(key(1)).toBe(key(0));
});

test('what the panel holds unsent goes along when the session that started it changes its harness', async ({ page }) => {
  const { words, go, sent } = await openPanelToTell(page, route => route.abort());
  await words.fill('先跑登录那几条');
  await go.click();
  await expect(sent).toContainText('结果未知');
  await words.fill('再看一眼手机上');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await pane(page).getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Codex' }).click();
  await box(page).fill('换你接着做');
  await box(page).press('Enter');
  await expect(page.locator('.conversation-pane[data-selected="true"][data-session="switched-1"]')).toBeVisible(afterListPoll);
  await button(page).click();
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await expect(words).toHaveValue('再看一眼手机上');
  await expect(sent).toContainText('先跑登录那几条');
  await expect(sent).toContainText('结果未知');
});

test('what started sessions ask is answered from the session that started them, each on its own card, also after a reload', async ({ page }) => {
  await open(page, { reviewing: true });
  await row(page, '修登录超时 Claude Code').click();
  await asks(page, tests, lint);
  await asks(page, review, channel);
  await expect(card(page, '手机宽度跑测试')).toContainText('npm run lint', afterListPoll);
  await expect(card(page, '看登录超时的改动')).toContainText('选择发布渠道');
  await expect(button(page)).toHaveText('后台 2 · 2 个待答复');
  await expect(pane(page).getByRole('textbox', { name: '消息', exact: true })).toBeEnabled();

  await button(page).click();
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('待答复');
  await expect(panel(page).getByPlaceholder('它在等你答复，答复后再发。')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  const answered = page.waitForRequest(request => request.postDataJSON()?.type === 'extension_ui_response');
  await card(page, '手机宽度跑测试').getByRole('button', { name: '允许一次' }).click();
  expect((await answered).url()).toMatch(new RegExp(`/api/agent/${tests}$`));
  expect((await answered).postDataJSON()).toMatchObject({ id: 'lint', confirmed: true });
  await expect(card(page, '手机宽度跑测试')).toHaveCount(0);
  await expect(card(page, '看登录超时的改动')).toBeVisible();

  await page.reload();
  await expect(card(page, '看登录超时的改动')).toContainText('选择发布渠道');
  const origin = new URL(page.url()).origin;
  expect((await page.request.post(`/api/agent/${review}`, { headers: { origin }, data: { type: 'extension_ui_response', id: 'pick', value: '稳定版' } })).ok()).toBe(true);
  await expect(card(page, '看登录超时的改动')).toHaveCount(0);
  await expect(button(page)).toHaveText('后台 2');
  await expect.poll(async () => JSON.stringify(await (await page.request.get('/__fixture/streams')).json())).not.toContain(review);
});

test('what a started session hands back is one folded line like a sub-agent\'s, opened for the whole of it; other letters stay letters', async ({ page }) => {
  const world = spawnWorld({ testing: 'done' }), long = `要改 **三处**：\n\n${Array.from({ length: 60 }, (_, at) => `- 第 ${at + 1} 条`).join('\n')}\n\n最后一句。`;
  world.sessions[0]!.context.push(letter('result:letter-2', tests, '手机宽度跑测试', '出错停下了：模型报错\n\n停下前写到：\n\n跑到第 3 条'), letter('m-1', tests, '手机宽度跑测试', '跑之前问一句'),
    letter('result:letter-9', 'gone', '删掉的会话', '删掉的会话说的'));
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  const letters = pane(page).locator('.session-message[data-role="user"]');
  await expect(letters).toHaveCount(3);
  await expect(letters.nth(1)).toContainText('跑之前问一句');
  await expect(letters.nth(2)).toContainText('删掉的会话说的');
  const line = (state: string) => pane(page).locator('.session-notice-row').filter({ hasText: state });
  await expect(line('失败')).toContainText('手机宽度跑测试');
  await pane(page).getByRole('button', { name: /已唤醒 1 次/ }).click();
  await expect(line('已完成')).toContainText('看登录超时的改动');
  await expect(line('已完成').getByText('有一个要改的问题')).toHaveCount(0);
  await line('失败').getByRole('button', { name: /失败/ }).click();
  await expect(line('失败')).toContainText('出错停下了：模型报错');
  await expect(line('失败')).toContainText('跑到第 3 条');
  await expect(pane(page).getByRole('navigation', { name: '会话轮次' }).getByRole('button')).toHaveCount(3);

  const emit = (data: object) => page.request.post('/__fixture/emit', { data: { id: parent, ...data } });
  expect((await emit({ history: letter('result:letter-3', review, '看登录超时的改动', long) })).ok()).toBe(true);
  await page.reload();
  const again = pane(page).locator('.session-notice-row').filter({ hasText: '看登录超时的改动' }).last();
  await again.getByRole('button', { name: /已完成/ }).click();
  await expect(again.locator('strong')).toHaveText('三处');
  await again.getByText('最后一句。').scrollIntoViewIfNeeded();
  await expect(again.getByText('最后一句。')).toBeInViewport();
  await again.getByRole('button', { name: /^子代理：/ }).click();
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('看登录超时的改动');
});

test('a conclusion that comes in while the page is open is such a line at once', async ({ page }) => {
  await open(page, { testing: 'done' });
  await row(page, '修登录超时 Claude Code').click();
  await expect(pane(page).getByText('代码审查回来了，我现在改这一处。')).toBeVisible();
  await box(page).fill('接着做');
  await box(page).press('Enter');
  await expect(pane(page).locator('[data-streaming]')).toBeVisible();
  expect((await page.request.post('/__fixture/emit', { data: { id: parent, event: { type: 'message_end', message: letter('result:letter-2', tests, '手机宽度跑测试', '全过了。') } } })).ok()).toBe(true);
  await expect(pane(page).locator('.session-notice-row').filter({ hasText: '手机宽度跑测试' })).toContainText('已完成');
  await expect(pane(page).locator('.session-message[data-role="user"]')).toHaveCount(2);
});

test('a long title of a started session leaves its state in sight, in the list and in the panel', async ({ page }) => {
  const world = spawnWorld(), name = '看登录超时的改动，只挑漏洞，不改任何文件，'.repeat(4);
  Object.assign(world.sessions.find(({ id }) => id === tests)!, { name });
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  const item = work(page).getByRole('button', { name: new RegExp(`^${name}`) });
  await expect(item.locator('.session-running-state')).toBeInViewport({ ratio: 1 });
  await item.click();
  await expect(panel(page).locator('.session-running-detail-status')).toBeInViewport({ ratio: 1 });
  await expect(panel(page).getByRole('button', { name: '打开完整会话' })).toBeInViewport({ ratio: 1 });
});

test('a started session at work leaves 从此处编辑 open, the session\'s own task does not', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveText('后台 1');
  const edit = pane(page).getByRole('button', { name: '从此处编辑' }).first();
  await expect(edit).not.toHaveAttribute('aria-disabled', 'true');
  await background(page, parent, { taskId: 'job', kind: 'bash', label: 'npm test' });
  await expect(edit).toHaveAttribute('aria-disabled', 'true');
});

test('when all are done 后台 disappears, the sidebar tag keeps the count, and a card still opens the detail panel', async ({ page }) => {
  await open(page, { testing: 'done' });
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveCount(0);
  await expect(startedTag(page)).toHaveText('子代理 2');
  for (const folded of await pane(page).locator('.session-process-toggle[aria-expanded="false"]').all()) await folded.click();
  const reviewCard = pane(page).locator('details[data-kind="agent"]').filter({ hasText: '看登录超时的改动' });
  await reviewCard.locator('summary').click();
  await reviewCard.getByRole('button', { name: '查看详情' }).click();
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('已完成');
  await expect(panel(page).getByRole('region', { name: '任务' })).toContainText('看登录超时的改动：git diff main。');
  await expect(panel(page).getByRole('region', { name: '结果' })).toContainText('有一个要改的问题');
  const sent = prompt(page, review);
  await panel(page).getByRole('textbox', { name: '插话内容' }).fill('重试改成两次以后呢？');
  await panel(page).getByRole('button', { name: '发送' }).click();
  expect((await sent).streamingBehavior).toBeUndefined();
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('运行中');
  await expect(panel(page).getByRole('list', { name: '已发送的插话' })).toContainText('已送达');
  await settle(page, review);
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('已结束', afterListPoll);
});

test('when the last running sub-agent finishes while 后台 is open, the popover closes and focus returns to the message box', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveCount(1);
  await work(page).getByRole('button').first().focus();
  await settle(page, tests);
  await expect(button(page)).toHaveCount(0, afterListPoll);
  await expect(work(page)).toHaveCount(0);
  await expect(box(page)).toBeFocused();
});

test('the sidebar tag shows total and live count, opens a grouped popover to the right without opening the parent, and expands past 10 done rows with focus', async ({ page }) => {
  const world = spawnWorld({ reviewing: true });
  const now = Date.now();
  const more = Array.from({ length: 11 }, (_, at) => ({
    ...world.sessions[1]!,
    id: `3e7b2b8a-9c31-4b5a-8f77-2eac419d3a${10 + at}`,
    name: `第 ${at + 1} 份`,
    running: false,
    agent: undefined,
  }));
  const arch = {
    ...world.sessions[1]!,
    id: '3e7b2b8a-9c31-4b5a-8f77-2eac419d3a99',
    name: '已归档子会话',
    running: false,
    agent: undefined,
  };
  world.sessions.push(...more, arch);
  world.archived = [arch.id];
  Object.assign(world.lastMessageAt, Object.fromEntries(more.map(({ id }, at) => [id, now - (at + 4) * 60_000])));
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);

  const tag = startedTag(page);
  await expect(tag).toHaveText('子代理 13 · 2 运行中');
  await expect(tag).toHaveAttribute('data-tone', 'blue');
  await expect(startedTag(page, 'price')).toHaveCount(0);

  await tag.click();
  await expect(row(page, '修登录超时 Claude Code')).not.toHaveAttribute('aria-current', 'true');
  const pop = page.getByRole('dialog', { name: '修登录超时的子代理' });
  await expect(pop).toBeVisible();
  const [tagBox, popBox] = await Promise.all([tag.boundingBox(), pop.boundingBox()]);
  expect(popBox!.x).toBeGreaterThanOrEqual(tagBox!.x + tagBox!.width);

  const liveGroup = pop.getByRole('region', { name: '运行中', exact: true });
  await expect(liveGroup.locator('.shell-session-title')).toHaveText(['手机宽度跑测试', '看登录超时的改动']);
  await expect(liveGroup.locator('[data-rail-started]')).toHaveCount(0);

  const doneGroup = pop.getByRole('region', { name: '已完成', exact: true });
  await expect(doneGroup.locator('.shell-session-title')).toHaveCount(10);
  await expect(doneGroup.locator('.shell-session-title').first()).toHaveText('第 1 份');
  await expect(pop).not.toContainText('已归档子会话');

  const rest = doneGroup.getByRole('button', { name: '再看 1 个' });
  await rest.focus();
  await page.keyboard.press('Enter');
  await expect(rest).toHaveCount(0);
  await expect(doneGroup.locator('.shell-session-title')).toHaveCount(11);
  await expect(doneGroup.getByRole('button', { name: /^第 11 份/ })).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
  await expect(tag).toBeFocused();

  await row(page, '修登录超时 Claude Code').focus();
  await page.keyboard.press('Tab');
  await expect(tag).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pop).toBeVisible();

  await rail(page).locator('[data-rail-agent="review"]').click();
  await expect(pop).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '代码审查的会话' })).toBeVisible();

  await tag.click();
  await expect(page.getByRole('dialog', { name: '代码审查的会话' })).toHaveCount(0);
  await expect(pop).toBeVisible();
  await liveGroup.getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await expect(pop).toHaveCount(0);
  await expect(from(page)).toContainText('由「修登录超时」派出');

  await menu(page, '修登录超时', '重命名');
  await expect(tag).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(tag).toBeVisible();

  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  await rail(page).locator('.shell-fold-strip').getByRole('button', { name: '工作空间', exact: true }).hover();
  const flyout = rail(page).locator('.shell-flyout');
  await expect(flyout).toBeVisible();
  await flyout.locator(`[data-rail-started="${parent}"]`).click();
  await expect(pop).toBeVisible();
  await page.mouse.move(900, 100);
  await page.waitForTimeout(450);
  await expect(flyout).toBeVisible();
  await expect(pop).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
});

test('narrow 176 px rail, large font, compact mode and touch keep 子 agent 6 intact without overlapping pin or menu', async ({ browser, request }) => {
  const world = spawnWorld({ reviewing: true });
  const now = Date.now();
  const extra = Array.from({ length: 4 }, (_, at) => ({
    ...world.sessions[1]!,
    id: `5e7b2b8a-9c31-4b5a-8f77-2eac419d3b${10 + at}`,
    name: `子任务 ${at + 1}`,
    running: false,
    agent: undefined,
  }));
  world.sessions[0] = { ...world.sessions[0]!, pinnedAt: 1 } as never;
  world.sessions.push(...extra);
  Object.assign(world.lastMessageAt, Object.fromEntries(extra.map(({ id }, at) => [id, now - (at + 5) * 60_000])));

  const checkNoOverlap = async (page: Page, mode: string) => {
    const item = rail(page).locator('.shell-session-item').filter({ hasText: '修登录超时' });
    const tag = item.locator('[data-rail-started]');
    await expect(tag, mode).toBeVisible();
    await expect(tag, mode).toHaveAttribute('data-tone', 'blue');
    await expect(tag, mode).toHaveAttribute('title', '子代理 6 · 2 运行中');
    await expect(tag, mode).toHaveAttribute('aria-label', '子代理 6 · 2 运行中');
    expect(await tag.innerText(), mode).toBe('子代理 6');
    expect(await tag.evaluate(el => el.scrollWidth - el.clientWidth), mode).toBeLessThanOrEqual(0);
    const [itemBox, tagBox] = await Promise.all([item.boundingBox(), tag.boundingBox()]);
    expect(tagBox!.x, mode).toBeGreaterThanOrEqual(itemBox!.x);
    expect(tagBox!.x + tagBox!.width, mode).toBeLessThanOrEqual(itemBox!.x + itemBox!.width + 1);
    for (const sel of ['.shell-session-pin', '.shell-group-menu summary']) {
      const other = item.locator(sel);
      if (await other.isVisible()) {
        const box = (await other.boundingBox())!;
        if (box.width > 0 && box.height > 0) {
          const disjoint = tagBox!.x + tagBox!.width <= box.x + 0.5 || box.x + box.width <= tagBox!.x + 0.5
            || tagBox!.y + tagBox!.height <= box.y + 0.5 || box.y + box.height <= tagBox!.y + 0.5;
          expect(disjoint, `${mode} vs ${sel}`).toBe(true);
        }
      }
    }
  };

  for (const variant of [
    { name: 'narrow-176', touch: false, clientState: { leftSidebarWidth: 176 } },
    { name: 'narrow-large-compact', touch: false, clientState: { leftSidebarWidth: 176, uiFontSizeStandard: '18', compactList: true } },
    { name: 'narrow-touch', touch: true, clientState: { leftSidebarWidth: 176, uiFontSizeStandard: '18', compactList: true } },
  ]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, hasTouch: variant.touch });
    const page = await context.newPage();
    expect((await request.post('/__fixture/reset', { data: { ...world, clientState: variant.clientState } })).ok()).toBe(true);
    await signIn(page);
    await checkNoOverlap(page, variant.name);
    await rail(page).locator('.shell-session-item').filter({ hasText: '修登录超时' }).hover();
    await checkNoOverlap(page, `${variant.name}-hover`);
    await context.close();
  }
});

test('the ⋯ menu of a row with a sub-agent tag stays above the rows below it so its last item is clickable', async ({ page }) => {
  const world = spawnWorld();
  const now = Date.now();
  const below = [
    { id: 'below-1', name: '下面第一行', harness: 'codex', cwd: '/fixture/work', context: [] },
    { id: 'below-1-child', name: '下面子任务', harness: 'pi', cwd: '/fixture/work', startedBy: 'below-1', context: [] },
    { id: 'below-2', name: '下面第二行', harness: 'pi', cwd: '/fixture/work', context: [] },
    { id: 'below-3', name: '下面第三行', harness: 'claude', cwd: '/fixture/work', context: [] },
  ];
  world.sessions.push(...below as never[]);
  Object.assign(world.lastMessageAt, {
    'below-1': now - 10 * 60_000,
    'below-2': now - 20 * 60_000,
    'below-3': now - 30 * 60_000,
  });
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);

  await expect(startedTag(page)).toBeVisible();
  await expect(startedTag(page, 'below-1')).toBeVisible();
  const summary = page.locator('summary[aria-label="修登录超时 会话菜单"]');
  await rail(page).locator('.shell-session-item').filter({ has: summary }).hover();
  await summary.click();
  const menuPop = rail(page).getByRole('menu', { name: '修登录超时 会话菜单' });
  await expect(menuPop).toBeVisible();
  await menuPop.getByRole('menuitem', { name: '删除', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '删除会话？' })).toBeVisible();
});

test('the sub-agent popover closes when its anchor group collapses or disappears, and re-aligns when a poll moves the row', async ({ page }) => {
  const world = spawnWorld();
  const now = Date.now();
  world.sessions.push(
    { id: 'below-a', name: '下方会话甲', harness: 'pi', cwd: '/fixture/work', context: [] } as never,
    { id: 'below-b', name: '下方会话乙', harness: 'codex', cwd: '/fixture/work', context: [] } as never,
  );
  Object.assign(world.lastMessageAt, {
    'below-a': now - 10 * 60_000,
    'below-b': now - 20 * 60_000,
  });
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);

  const tag = startedTag(page);
  const pop = page.getByRole('dialog', { name: '修登录超时的子代理' });
  await tag.click();
  await expect(pop).toBeVisible();

  const groupToggle = rail(page).getByRole('button', { name: /^web-app/ });
  await groupToggle.focus();
  await page.keyboard.press('Enter');
  await expect(pop).toHaveCount(0);

  await groupToggle.click();
  await tag.click();
  await expect(pop).toBeVisible();
  const beforeTagY = (await tag.boundingBox())!.y;
  const beforePopY = (await pop.boundingBox())!.y;

  const future = Date.now() + 60_000;
  for (const [id, offset] of [['below-a', 2000], ['below-b', 1000], ['price', 3000]] as const) {
    expect((await page.request.post('/__fixture/row', { data: { id, lastMessageAt: future + offset } })).ok()).toBe(true);
  }
  await expect.poll(async () => (await tag.boundingBox())!.y, afterListPoll).toBeGreaterThan(beforeTagY + 80);
  const afterTagY = (await tag.boundingBox())!.y;
  await expect.poll(async () => (await pop.boundingBox())!.y).toBeGreaterThan(beforePopY + 80);
  const afterPopY = (await pop.boundingBox())!.y;
  expect(Math.abs((afterPopY - beforePopY) - (afterTagY - beforeTagY))).toBeLessThanOrEqual(4);

  expect((await page.request.post('/__fixture/row', { data: { id: tests, running: false } })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/row', { data: { id: parent, modified: 1 } })).ok()).toBe(true);
  await expect(pop).toHaveCount(0, afterListPoll);
});

test('a sub-agent of the Harness itself is in 后台 while it runs, not once it is done', async ({ page }) => {
  await open(page, { testing: 'done' });
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveCount(0);
  const task = { taskId: 'own', kind: 'agent', label: '查一下重试', startedAt: Date.now() };
  await background(page, parent, task);
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText([/^查一下重试运行中/]);
  await background(page, parent, { ...task, status: 'completed' });
  await expect(button(page)).toHaveCount(0);
  await expect(work(page)).toHaveCount(0);
});

test('a sub-agent of the Harness itself has the four-pointed star wherever it is shown, a started one the mark of its Harness', async ({ page }) => {
  const world = spawnWorld({ testing: 'done' }), agentId = 'a0f1e2d3c4b5a6978';
  const say = (role: string, words: string, more: object = {}) => ({ role, content: [{ type: 'text', text: words }], timestamp: Date.now(), ...more });
  world.sessions[0]!.context.push(
    { type: 'tool', toolKey: '9a1f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e13', toolName: 'Agent', ended: true, isError: false, output: '看过了',
      args: { description: '查一下重试', prompt: '看一遍', subagent_type: 'explore' }, agent: { status: 'completed', toolCount: 0, tools: [], agentId } },
    say('notice', `Background agent \`${agentId}\` completed: 查一下重试`, { source: 'subagent' }),
    say('assistant', '重试也看过了。'),
  );
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await expect(pane(page).getByText('重试也看过了。')).toBeVisible();
  for (const folded of await pane(page).locator('.session-process-toggle[aria-expanded="false"]').all()) await folded.click();

  const own = async (place: Locator) => {
    await expect(star(place)).toHaveCount(1);
    await expect(place.locator('[data-harness]')).toHaveCount(0);
  };
  const started = async (place: Locator, harness: string) => {
    await expect(place.locator('[data-harness]')).toHaveAttribute('data-harness', harness);
    await expect(star(place)).toHaveCount(0);
  };
  const kind = panel(page).locator('.session-running-detail-kind');
  const cardOf = (title: string) => pane(page).locator('details[data-kind="agent"]').filter({ hasText: title });
  const noticeOf = (title: string) => pane(page).locator('.session-notice-row').filter({ hasText: title });
  await own(noticeOf('查一下重试'));
  await started(noticeOf('看登录超时的改动'), 'pi');
  for (const [title, check] of [['查一下重试', own], ['看登录超时的改动', (place: Locator) => started(place, 'pi')]] as const) {
    const summary = cardOf(title).locator('summary'), detail = cardOf(title).getByRole('button', { name: '查看详情' });
    await check(summary);
    await summary.click();
    await check(detail);
    await detail.click();
    await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText(title);
    await check(kind);
    await page.keyboard.press('Escape');
  }

  await background(page, parent, { taskId: 'own', kind: 'agent', label: '再查一处', startedAt: Date.now(), detail: 'transcript' });
  await button(page).click();
  await own(work(page).getByRole('listitem'));
  await work(page).getByRole('button').click();
  await expect(kind).toHaveText('子代理');
  await own(kind);
});

test('archiving asks when a started session runs, says that all go along, and one is restored by itself', async ({ page }) => {
  await open(page);
  await menu(page, '修登录超时', '归档');
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await expect(confirm.locator('p')).toHaveText([along]);
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  expect((await page.request.post('/__fixture/background', { data: { id: parent, task: { taskId: 'job', kind: 'bash', label: 'npm test', status: 'running' } } })).ok()).toBe(true);
  await expect(row(page, '修登录超时 Claude Code').locator('[data-activity="background"]')).toBeVisible();
  await menu(page, '修登录超时', '归档');
  await expect(confirm.locator('p')).toHaveText(['归档「修登录超时」会停掉：1 个后台任务。', '它派发的 2 个子代理也会归档，运行中的会停止。']);
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(items(page)).toHaveText(['价格表支持多币种']);
  await rail(page).getByRole('button', { name: '已归档 3', exact: true }).click();
  await rail(page).getByRole('button', { name: '恢复会话 修登录超时', exact: true }).click();
  await expect(rail(page).getByRole('heading', { name: '已归档 2', exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: '返回', exact: true }).click();
  await expect(row(page, '修登录超时 Claude Code')).toBeVisible();
});

test('when a started session does not stop, the host says which, the others are archived, and it stays in the list', async ({ page }) => {
  await open(page, { reviewing: true, stuck: true });
  await menu(page, '修登录超时', '归档');
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(page.locator('.desktop-toast')).toHaveText('会话已归档，但它派出去的「看登录超时的改动」没停下、没有归档，可以在列表里单独归档。');
  await expect(confirm).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: '已归档 2', exact: true })).toBeVisible();
  await expect(items(page)).toHaveText(['价格表支持多币种']);
  await rail(page).locator('[data-rail-agent="review"]').click();
  await expect(page.getByRole('dialog', { name: '代码审查的会话' }).locator('.shell-session-title')).toHaveText(['看登录超时的改动']);
});

test('archiving asks nothing when no started session runs', async ({ page }) => {
  await open(page, { testing: 'done' });
  await menu(page, '修登录超时', '归档');
  await expect(rail(page).getByRole('button', { name: '已归档 3', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '归档会话？' })).toHaveCount(0);
});

test('in a low window the messages of a started session keep a line above the question', async ({ page }) => {
  await open(page);
  await openStarted(page, '手机宽度跑测试');
  const dialog = { id: 'pick', method: 'select', title: '选择发布渠道', options: ['稳定版', '候选版', '开发版', '内部版', '夜间版', '回退版'] };
  expect((await page.request.post('/__fixture/dialog', { data: { id: tests, dialog } })).ok()).toBe(true);
  await expect(pane(page).getByText('选择发布渠道')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 300 });
  await expect.poll(async () => (await pane(page).locator('.session-transcript-frame').boundingBox())!.height).toBeGreaterThanOrEqual(36);
});

test('a started session input dialog re-enables with its draft text after a lost answer and stream reconnect', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  const inputDialog = { id: 'spawn-input', method: 'input', title: '输入测试参数', placeholder: '测试参数值' };
  await asks(page, tests, inputDialog);
  const dialogCard = card(page, '手机宽度跑测试');
  const input = dialogCard.getByPlaceholder('测试参数值');
  await expect(input).toBeVisible(afterListPoll);
  let failedOnce = false;
  await page.route(`**/api/agent/${tests}`, async route => {
    if (!failedOnce && route.request().postDataJSON()?.type === 'extension_ui_response') {
      failedOnce = true;
      await route.abort('connectionreset');
      return;
    }
    await route.fallback();
  });
  await input.fill('重试参数');
  await dialogCard.getByRole('button', { name: '提交答复' }).click();
  await expect(dialogCard.getByText(/命令结果未知/)).toBeVisible();
  await expect(dialogCard.getByRole('button', { name: '提交答复' })).toBeDisabled();
  expect((await page.request.post('/__fixture/drop', { data: { id: tests, failures: 0 } })).ok()).toBe(true);
  await expect(dialogCard.getByRole('button', { name: '提交答复' })).toBeEnabled({ timeout: 10_000 });
  await expect(dialogCard.getByText(/此请求已答复过/)).toHaveCount(0);
  await expect(input).toHaveValue('重试参数');
  await dialogCard.getByRole('button', { name: '提交答复' }).click();
  await expect(dialogCard).toHaveCount(0);
});

test('a started session input dialog disappears after reconnect when the host already processed the lost-response answer', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  const inputDialog = { id: 'spawn-closed', method: 'input', title: '输入测试参数', placeholder: '测试参数值' };
  await asks(page, tests, inputDialog);
  const dialogCard = card(page, '手机宽度跑测试');
  const input = dialogCard.getByPlaceholder('测试参数值');
  await expect(input).toBeVisible(afterListPoll);
  let intercepted = false;
  const held = Promise.withResolvers<Route>();
  await page.route(`**/api/agent/${tests}`, async route => {
    if (!intercepted && route.request().postDataJSON()?.type === 'extension_ui_response') {
      intercepted = true;
      held.resolve(route);
      return;
    }
    await route.fallback();
  });
  await input.fill('已处理参数');
  await dialogCard.getByRole('button', { name: '提交答复' }).click();
  const first = await held.promise;
  expect((await page.request.post('/__fixture/drop', { data: { id: tests, failures: 1 } })).ok()).toBe(true);
  await expect.poll(async () => JSON.stringify(await (await page.request.get('/__fixture/streams')).json())).not.toContain(tests);
  const response = await first.fetch();
  expect(response.ok()).toBe(true);
  await first.abort('connectionreset');
  await expect(button(page)).toHaveText('后台 1', afterListPoll);
  await expect(dialogCard).toHaveCount(0);
  const trace = (await (await page.request.get('/__fixture/trace')).json()) as { type?: string }[];
  expect(trace.filter(entry => entry.type === 'extension_ui_response')).toHaveLength(1);
});
