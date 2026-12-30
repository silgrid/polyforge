// carries: packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/model/session-groups.ts, packages/ui/src/session/list/index.ts, packages/ui/src/session/session-view.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page, Request, Route } from '@playwright/test';
import { eachHarnessWorld, letter, parent, review, spawnWorld, tests } from './agent-spawn-fixture.ts';
import { signIn } from './page-fixture.ts';
import { factProblems } from './row-facts.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const row = (page: Page, name: string) => rail(page).getByRole('button', { name, exact: true });
const items = (page: Page) => rail(page).locator('.shell-session-title');
const fold = (page: Page) => rail(page).getByRole('button', { name: /^派出 / });
const pane = (page: Page) => page.getByRole('main', { name: '当前会话' });
const button = (page: Page) => page.locator('.session-meta .session-background');
const work = (page: Page) => page.getByRole('list', { name: '运行中的子 Agent 和任务' });
const background = async (page: Page, id: string, task: object) =>
  expect((await page.request.post('/__fixture/background', { data: { id, task: { status: 'running', ...task } } })).ok()).toBe(true);
const asked = (page: Page) => page.getByRole('dialog', { name: '归档会话？' }).locator('p');
const along = '归档「修登录超时」，它派出去的 2 个会话也会归档，在跑的会停下。';
const from = (page: Page) => page.locator('.session-started-by');

const box = (page: Page) => pane(page).getByRole('textbox', { name: '消息', exact: true });
const panel = (page: Page) => page.getByRole('dialog', { name: '派出的会话详情' });
const card = (page: Page, title: string) => pane(page).locator('.session-dialog').filter({ hasText: `派出的会话「${title}」` });
/** The page reads the list of sessions every 5 seconds. */
const soon = { timeout: 15_000 };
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

test('started sessions are one line below the one that started them, and open to say what each runs on', async ({ page }) => {
  await open(page);
  await expect(fold(page)).toHaveText('派出 2 个 · 1 个在跑');
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
  await expect(rail(page).getByRole('button', { name: /智能体的会话都在这里/ })).toContainText('0');
  await fold(page).click();
  await expect(items(page)).toHaveText(['修登录超时', '手机宽度跑测试', '看登录超时的改动', '价格表支持多币种']);
  await expect(row(page, '看登录超时的改动 Pi').locator('.shell-session-meta')).toHaveText(/^代码审查\d分钟前pi$/);
  await expect(row(page, '手机宽度跑测试 Codex').locator('.shell-session-meta')).toHaveText(/^普通会话\d分钟前Codex$/);
  await fold(page).click();
  await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
});

test('a started session shows its agent, the time and its Harness', async ({ page }) => {
  test.setTimeout(90_000);
  const minute = 60_000, long = '按来信审查合并请求的代审智能体', title = '看登录超时的改动，再把重试和提示一起看完，写清楚哪里要改', started = page.locator('.shell-started .shell-session-item');
  const show = async (width: number, font: string, agent: string, group?: { id: string; name: string }) => {
    const world = spawnWorld({ reviewing: true }), now = Date.now();
    const [from, reviewing, testing] = world.sessions as (typeof world.sessions[number] & { agent?: object; pinnedAt?: number; harness: string })[];
    Object.assign(from!, { agent: group });
    Object.assign(reviewing!, { agent: { id: 'review', name: agent }, pinnedAt: 1, ...(agent === long && { name: title }) });
    testing!.harness = 'claude';
    Object.assign(world.lastMessageAt, { [review]: now - 13 * minute, [tests]: now - 58 * minute });
    expect((await page.request.post('/__fixture/reset', { data: { ...world, clientState: { leftSidebarWidth: width, uiFontSizeStandard: font } } })).ok()).toBe(true);
    await signIn(page);
    await fold(page).click();
    await expect(started).toHaveCount(2);
  };
  for (const font of ['13', '18']) for (const width of [176, 224, 340]) for (const name of ['代码审查', long]) {
    await show(width, font, name);
    const at = `${width} wide, font ${font}, ${name}`, ends = name === long ? /^按来信/ : /^$/;
    await expect(started.first().locator('.session-facts')).toHaveText(new RegExp(`^${name}13分钟前pi$`));
    await expect(started.last().locator('.session-facts')).toHaveText('普通会话58分钟前Claude Code');
    expect(await factProblems(started, ends), at).toEqual([]);
    expect(await fold(page).evaluate(element => [element.scrollWidth - element.clientWidth, element.lastElementChild!.scrollWidth - element.lastElementChild!.clientWidth]), at).toEqual([0, 0]);
    for (const one of await started.all()) {
      const { height } = (await one.boundingBox())!;
      await one.hover();
      expect(await factProblems(started, ends), `${at}, pointed at`).toEqual([]);
      expect((await one.boundingBox())!.height, `${at}, pointed at`).toBe(height);
    }
    await page.mouse.move(700, 400);
  }
  await expect(row(page, `${title} Pi`)).toHaveAccessibleDescription(`智能体 ${long} · 13分钟前 · 2 条消息 · pi · 运行中 · 已固定`);
  await expect(row(page, '手机宽度跑测试 Claude Code')).toHaveAccessibleDescription('普通会话 · 58分钟前 · 1 条消息 · Claude Code · 运行中');

  await show(224, '13', '代码审查', { id: 'docs', name: '写文档' });
  await expect(rail(page).getByRole('region', { name: '智能体', exact: true })).toHaveCount(0);
  await expect(started.locator('.session-facts')).toHaveText(['代码审查13分钟前pi', '普通会话58分钟前Claude Code']);
  expect(await factProblems(started, /^$/)).toEqual([]);

  await show(224, '18', '代码审查');
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  const listed = page.locator('.session-running-started');
  for (const width of [1280, 700]) {
    await page.setViewportSize({ width, height: 860 });
    await expect(listed).toHaveCount(2);
    for (const title of await listed.locator('.session-running-name').all()) {
      expect(await title.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
    }
  }
});

test('the time of a started session goes on by itself', async ({ page }) => {
  await page.clock.install();
  await open(page);
  await fold(page).click();
  const time = row(page, '手机宽度跑测试 Codex').locator('time');
  await expect(time).toHaveText('1分钟前');
  await page.clock.runFor(3 * 60_000);
  await expect(time).toHaveText('4分钟前');
});

test('an open started session keeps its line and its workspace unfolded, over a reload too', async ({ page }) => {
  await open(page);
  await fold(page).click();
  const kept = page.waitForResponse(response => response.url().endsWith('/api/client-state') && response.request().method() === 'PATCH'
    && Boolean(response.request().postData()?.includes(review)));
  await row(page, '看登录超时的改动 Pi').click();
  await kept;
  for (const again of [false, true]) {
    if (again) await page.reload();
    await expect(row(page, '看登录超时的改动 Pi')).toHaveAttribute('aria-current', 'true');
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(rail(page).locator('.shell-directory-toggle[data-current="true"]')).toContainText('web-app');
  }
});

test('the line folds while one of them is open, and stays as it was set', async ({ page }) => {
  await open(page);
  await fold(page).click();
  await row(page, '看登录超时的改动 Pi').click();
  await expect(from(page)).toBeVisible();
  await row(page, '修登录超时 Claude Code').click();
  await expect(from(page)).toHaveCount(0);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  await row(page, '看登录超时的改动 Pi').click();
  await fold(page).click();
  await expect(items(page)).toHaveText(['修登录超时', '价格表支持多币种']);
  await fold(page).click();
  await row(page, '修登录超时 Claude Code').click();
  await expect(from(page)).toHaveCount(0);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
});

test('a search lists started sessions by themselves', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await rail(page).getByRole('button', { name: '筛选会话' }).click();
  await rail(page).getByRole('textbox', { name: '筛选会话' }).fill('登录超时');
  await expect(items(page)).toHaveText(['看登录超时的改动', '修登录超时']);
  await expect(row(page, '看登录超时的改动 Pi').locator('.shell-session-meta')).toHaveText('代码审查 · web-app');
  await expect(fold(page)).toHaveCount(0);
  await expect(button(page)).toHaveText('后台 1');
});

test('without the session that started them they are listed at their own place, and say it is archived', async ({ page }) => {
  await open(page, { archived: [parent], testing: 'done' });
  await expect(fold(page)).toHaveCount(0);
  await expect(items(page)).toHaveText(['看登录超时的改动', '手机宽度跑测试', '价格表支持多币种']);
  await row(page, '看登录超时的改动 Pi').click();
  await expect(row(page, '看登录超时的改动 Pi').locator('.shell-session-meta')).toHaveText('代码审查 · web-app');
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
  await expect(button(page)).toHaveAccessibleName('后台：3 个子 Agent、任务或派出的会话在运行');
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText(['手机宽度跑测试运行中', /npm test/, /看时间/, '看登录超时的改动已结束']);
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
  await open(page, { testing: 'awaiting', reviewing: true });
  await row(page, '修登录超时 Claude Code').click();
  await expect(fold(page)).toHaveText('派出 2 个 · 1 个待确认');
  await expect(button(page)).toHaveText('后台 2 · 1 个待确认');
  await expect(button(page)).toHaveAccessibleName('后台：2 个子 Agent、任务或派出的会话在运行，1 个待确认');
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText(['看登录超时的改动运行中', '手机宽度跑测试待确认']);
  await expect(work(page).locator('[data-activity="awaiting"]')).toHaveCount(1);
  await settle(page, review);
  await expect(button(page)).toHaveText('后台 1 · 1 个待确认', soon);
  await expect(work(page).getByRole('listitem')).toHaveText(['手机宽度跑测试待确认', '看登录超时的改动已结束']);
  await page.keyboard.press('Escape');
  await fold(page).click();
  await expect(row(page, '手机宽度跑测试 Codex').locator('[data-activity="awaiting"]')).toBeVisible();
  await menu(page, '修登录超时', '归档');
  await expect(asked(page)).toHaveText([along]);
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
  await settle(page, tests);
  await expect(button(page)).toHaveText('派出 2', soon);
  await expect(fold(page)).toHaveText('派出 2 个');
});

test('one that has only background work left still runs, and is asked about before it is archived', async ({ page }) => {
  await open(page, { testing: 'done' });
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveText('派出 2');
  await background(page, tests, { taskId: 'late', kind: 'bash', label: 'npm run lint', startedAt: Date.now() - 5_000 });
  await background(page, tests, { taskId: 'job', kind: 'bash', label: 'npm test', startedAt: Date.now() - 75_000 });
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText([/^手机宽度跑测试运行中1 分 \d+ 秒$/, '看登录超时的改动已结束'], { timeout: 15_000 });
  await expect(fold(page)).toHaveText('派出 2 个 · 1 个在跑');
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
  await expect(work(page).getByRole('listitem')).toHaveText(['看登录超时的改动运行中', '手机宽度跑测试运行中', /核对一遍使用说明运行中$/, '选发布渠道待确认']);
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
    ['选发布渠道', 'antigravity', '选发布渠道待确认', '普通会话 · 选发布渠道 · Antigravity · 待确认'],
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

test('a started session opens in a panel over the one that started it: task, steps, state and time; it is told more there, and opens whole', async ({ page }) => {
  const world = spawnWorld(), call = { type: 'tool', toolKey: '5b1f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e09', toolName: 'Bash', args: { command: 'npm ci' }, ended: true, isError: false, output: 'added 12 packages' };
  world.sessions.find(({ id }) => id === tests)!.context.push(call, call); // The host keeps where a tool began and where it ended.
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
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('已结束', soon);
  await expect(panel(page).getByRole('region', { name: '结果' })).toContainText('流式回答完成');
  await expect(panel(page).locator('.session-running-detail-time')).toHaveText(/\d/);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await panel(page).getByRole('button', { name: '打开完整会话' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(from(page)).toContainText('由「修登录超时」派出');
});

/** The panel of the one that runs, and what goes to it as the host sees it. */
async function telling(page: Page, answer: (route: Route, sends: Request[]) => Promise<void>) {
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
  const { sends, words, go, sent } = await telling(page, route => takes ? route.fallback() : route.fulfill(refusal('steer-unsupported')));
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
  const { sends, key, words, go, sent } = await telling(page, async (route, sends) => {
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
  const { key, words, go, sent } = await telling(page, (route, sends) => sends.length > 1 ? route.fallback() : route.abort());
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
  const { words, go, sent } = await telling(page, route => route.abort());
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
  await expect(page.locator('.conversation-pane[data-selected="true"][data-session="switched-1"]')).toBeVisible(soon);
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
  await expect(card(page, '手机宽度跑测试')).toContainText('npm run lint', soon);
  await expect(card(page, '看登录超时的改动')).toContainText('选择发布渠道');
  await expect(button(page)).toHaveText('后台 2 · 2 个待确认');
  await expect(pane(page).getByRole('textbox', { name: '消息', exact: true })).toBeEnabled();

  await button(page).click();
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('待确认');
  await expect(panel(page)).toContainText('它在等你答复，答复后再发。');
  await expect(panel(page).getByRole('textbox', { name: '插话内容' })).toBeDisabled();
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
  await expect(pane(page).getByText('有一个要改的问题')).toHaveCount(0);
  await line('失败').getByRole('button', { name: /失败/ }).click();
  await expect(line('失败')).toContainText('出错停下了：模型报错');
  await expect(line('失败')).toContainText('跑到第 3 条');
  await expect(pane(page).getByRole('button', { name: '定位' })).toHaveCount(0);
  await expect(pane(page).getByRole('navigation', { name: '会话轮次' }).getByRole('button')).toHaveCount(3);

  const emit = (data: object) => page.request.post('/__fixture/emit', { data: { id: parent, ...data } });
  expect((await emit({ history: letter('result:letter-3', review, '看登录超时的改动', long) })).ok()).toBe(true);
  await page.reload();
  const again = pane(page).locator('.session-notice-row').filter({ hasText: '看登录超时的改动' }).last();
  await again.getByRole('button', { name: /已完成/ }).click();
  await expect(again.locator('strong')).toHaveText('三处');
  await again.getByText('最后一句。').scrollIntoViewIfNeeded();
  await expect(again.getByText('最后一句。')).toBeInViewport();
  await again.getByRole('button', { name: /^派出的会话/ }).click();
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('看登录超时的改动');
});

test('a conclusion that comes in while the page is open is such a line at once', async ({ page }) => {
  await open(page, { testing: 'done' });
  await row(page, '修登录超时 Claude Code').click();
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

test('when all are done their number is said, and each still opens', async ({ page }) => {
  await open(page, { testing: 'done' });
  await expect(fold(page)).toHaveText('派出 2 个');
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveText('派出 2');
  await expect(button(page)).toHaveAccessibleName('派出的会话：2 个，都已结束');
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText(['看登录超时的改动已结束', '手机宽度跑测试已结束']);
  await work(page).getByRole('button', { name: /^看登录超时的改动/ }).click();
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('已结束');
  await expect(panel(page).getByRole('region', { name: '任务' })).toContainText('看登录超时的改动：git diff main。');
  await expect(panel(page).getByRole('region', { name: '结果' })).toContainText('有一个要改的问题');
  const sent = prompt(page, review);
  await panel(page).getByRole('textbox', { name: '插话内容' }).fill('重试改成两次以后呢？');
  await panel(page).getByRole('button', { name: '发送' }).click();
  expect((await sent).streamingBehavior).toBeUndefined();
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('运行中');
  await expect(panel(page).getByRole('list', { name: '已发送的插话' })).toContainText('已送达');
  await settle(page, review);
  await expect(panel(page).locator('.session-running-detail-status')).toHaveText('已结束', soon);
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
  await expect(confirm.locator('p')).toHaveText(['归档「修登录超时」会停掉：1 个后台任务。', '它派出去的 2 个会话也会归档，在跑的会停下。']);
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(items(page)).toHaveText(['价格表支持多币种']);
  await rail(page).getByRole('button', { name: '已归档 3', exact: true }).click();
  await rail(page).getByRole('button', { name: '恢复会话 修登录超时', exact: true }).click();
  await expect(rail(page).getByRole('heading', { name: '已归档 2', exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: '返回', exact: true }).click();
  await expect(row(page, '修登录超时 Claude Code')).toBeVisible();
  await expect(fold(page)).toHaveCount(0);
});

test('when a started session does not stop, the host says which, the others are archived, and it stays in the list', async ({ page }) => {
  await open(page, { reviewing: true, stuck: true });
  await menu(page, '修登录超时', '归档');
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(page.locator('.desktop-toast')).toHaveText('会话已归档，但它派出去的「看登录超时的改动」没停下、没有归档，可以在列表里单独归档。');
  await expect(confirm).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: '已归档 2', exact: true })).toBeVisible();
  await expect(items(page)).toHaveText(['看登录超时的改动', '价格表支持多币种']);
});

test('archiving asks nothing when no started session runs', async ({ page }) => {
  await open(page, { testing: 'done' });
  await menu(page, '修登录超时', '归档');
  await expect(rail(page).getByRole('button', { name: '已归档 3', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '归档会话？' })).toHaveCount(0);
});

test('in a low window the messages of a started session keep a line above the question', async ({ page }) => {
  await open(page);
  await fold(page).click();
  await row(page, '手机宽度跑测试 Codex').click();
  const dialog = { id: 'pick', method: 'select', title: '选择发布渠道', options: ['稳定版', '候选版', '开发版', '内部版', '夜间版', '回退版'] };
  expect((await page.request.post('/__fixture/dialog', { data: { id: tests, dialog } })).ok()).toBe(true);
  await expect(pane(page).getByText('选择发布渠道')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 300 });
  await expect.poll(async () => (await pane(page).locator('.session-transcript-frame').boundingBox())!.height).toBeGreaterThanOrEqual(36);
});
