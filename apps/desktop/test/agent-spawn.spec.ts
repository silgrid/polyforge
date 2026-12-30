// carries: packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/model/session-groups.ts, packages/ui/src/session/list/index.ts, packages/ui/src/session/session-view.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { eachHarnessWorld, parent, review, spawnWorld, tests } from './agent-spawn-fixture.ts';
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
    await expect(work(page).getByRole('button', { name: '停止「手机宽度跑测试」' })).toBeInViewport({ ratio: 1 });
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
  await expect(work(page).getByRole('listitem')).toHaveText(['手机宽度跑测试运行中', /npm test/, /看时间/]);
  await work(page).getByRole('button', { name: /^手机宽度跑测试/ }).click();
  await expect(from(page)).toHaveText('由「修登录超时」派出，做完把结论交回去回到那个会话');
  expect((await from(page).boundingBox())!.height).toBeLessThanOrEqual(44);
  await expect(button(page)).toHaveCount(0);
  await from(page).getByRole('button', { name: '回到那个会话' }).click();
  await expect(from(page)).toHaveCount(0);
  await expect(row(page, '修登录超时 Claude Code')).toHaveAttribute('aria-current', 'true');
  await expect(pane(page).getByText('代码审查回来了，我现在改这一处。')).toBeVisible();
});

test('one that waits for an answer is said before one that runs, is stopped from the list as well, and is asked about before it is archived', async ({ page }) => {
  await open(page, { testing: 'awaiting', reviewing: true });
  await row(page, '修登录超时 Claude Code').click();
  await expect(fold(page)).toHaveText('派出 2 个 · 1 个待确认');
  await expect(button(page)).toHaveText('后台 2 · 1 个待确认');
  await expect(button(page)).toHaveAccessibleName('后台：2 个子 Agent、任务或派出的会话在运行，1 个待确认');
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText(['看登录超时的改动运行中', '手机宽度跑测试待确认']);
  await expect(work(page).locator('[data-activity="awaiting"]')).toHaveCount(1);
  await work(page).getByRole('button', { name: '停止「看登录超时的改动」' }).click();
  await expect(button(page)).toHaveText('后台 1 · 1 个待确认');
  await page.keyboard.press('Escape');
  await fold(page).click();
  await expect(row(page, '手机宽度跑测试 Codex').locator('[data-activity="awaiting"]')).toBeVisible();
  await menu(page, '修登录超时', '归档');
  await expect(asked(page)).toHaveText([along]);
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
  await button(page).click();
  await work(page).getByRole('button', { name: '停止「手机宽度跑测试」' }).click();
  await expect(button(page)).toHaveCount(0);
  await expect(fold(page)).toHaveText('派出 2 个');
});

test('one that has only background work left still runs, with nothing to stop, and is asked about before it is archived', async ({ page }) => {
  await open(page, { testing: 'done' });
  await row(page, '修登录超时 Claude Code').click();
  await expect(button(page)).toHaveCount(0);
  await background(page, tests, { taskId: 'late', kind: 'bash', label: 'npm run lint', startedAt: Date.now() - 5_000 });
  await background(page, tests, { taskId: 'job', kind: 'bash', label: 'npm test', startedAt: Date.now() - 75_000 });
  await button(page).click();
  await expect(work(page).getByRole('listitem')).toHaveText([/^手机宽度跑测试运行中1 分 \d+ 秒$/], { timeout: 15_000 });
  await expect(work(page).getByRole('button', { name: /^停止/ })).toHaveCount(0);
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

test('in 后台 each started session is one line: the mark of its Harness, how long its turn runs or that it waits, and a red stop', async ({ page }) => {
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
    const line = await one.boundingBox(), mark = await one.locator('svg').first().boundingBox(), stop = one.getByRole('button', { name: /^停止「/ });
    expect(line!.height).toBe(own!.height);
    for (const part of await one.locator('svg, .session-running-name, .session-running-state').all()) expect(Math.abs(middle(await part.boundingBox()) - middle(line))).toBeLessThan(1.5);
    const name = await one.locator('.session-running-name').boundingBox();
    expect(Math.abs((name!.x - line!.x) - (ownName!.x - own!.x))).toBeLessThan(1);
    await expect(stop).toHaveText('');
    await expect(stop).toHaveAttribute('title', '停止');
    await expect(stop).toHaveCSS('color', await colour('--red'));
    expect((await stop.locator('svg').boundingBox())!.height).toBe(mark!.height);
  }

  await item('选发布渠道').getByRole('button', { name: '停止「选发布渠道」' }).click();
  await expect(item('选发布渠道')).toHaveCount(0);
  await expect(started.locator('.session-running-name')).toHaveText(['看登录超时的改动', '手机宽度跑测试', /^把这次改动/]);
  await expect(from(page)).toHaveCount(0);
  await expect(row(page, '修登录超时 Claude Code')).toHaveAttribute('aria-current', 'true');
});

test('stopping a started session from the list says when it fails, then ends it, and the button goes', async ({ page }) => {
  await open(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  const stop = work(page).getByRole('button', { name: '停止「手机宽度跑测试」' });
  const refuse = (route: Route) => route.request().postDataJSON()?.type === 'abort'
    ? route.fulfill({ status: 502, json: { error: 'Runtime did not confirm abort.' } }) : route.fallback();
  await page.route(`**/api/agent/${tests}`, refuse);
  await stop.click();
  await expect(page.locator('.desktop-toast')).toContainText('没能停止「手机宽度跑测试」：');
  await expect(stop).toBeEnabled();
  await page.unroute(`**/api/agent/${tests}`, refuse);
  await stop.click();
  await expect(button(page)).toHaveCount(0, { timeout: 3_000 });
  await expect(fold(page)).toHaveText('派出 2 个');
});

test('a long title of a started session leaves its stop in sight', async ({ page }) => {
  const world = spawnWorld(), name = '看登录超时的改动，只挑漏洞，不改任何文件，'.repeat(4);
  Object.assign(world.sessions.find(({ id }) => id === tests)!, { name });
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await signIn(page);
  await row(page, '修登录超时 Claude Code').click();
  await button(page).click();
  const stop = work(page).getByRole('button', { name: `停止「${name}」` });
  await expect(stop).toBeInViewport({ ratio: 1 });
  await stop.click();
  await expect(button(page)).toHaveCount(0);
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

test('when all are done only their number is said', async ({ page }) => {
  await open(page, { testing: 'done' });
  await expect(fold(page)).toHaveText('派出 2 个');
  await row(page, '修登录超时 Claude Code').click();
  await expect(pane(page).getByText('代码审查回来了，我现在改这一处。')).toBeVisible();
  await expect(button(page)).toHaveCount(0);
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
