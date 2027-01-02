// carries: packages/ui/src/session/SessionRunningDetail.tsx, packages/ui/src/session/session-running-detail.css, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/session-running.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/kit/settings/types.ts, apps/desktop/src/renderer/settings-view.css, packages/contract/src/wire/client/contract.ts, packages/contract/src/wire/client/wire.ts, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts, packages/ui/src/kit/markdown-list-continuation.ts, packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/renderer/ThemeMenu.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { pickSettings } from './settings-nav.ts';
import { chooseTheme } from './theme-mist-fixture.ts';
import { runningButton, runningCount, runningList, star } from './running-popover.ts';

const key = (n: number) => `00000000-0000-4000-8000-${String(300 + n).padStart(12, '0')}`;
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const taskDrawer = (page: Page) => page.getByRole('dialog', { name: '后台任务详情' });
const agentDrawer = (page: Page) => page.getByRole('dialog', { name: '子代理详情' });
const head = (drawer: Locator) => drawer.locator('.session-running-detail-head');
const status = (drawer: Locator) => head(drawer).locator('.session-running-detail-status');
const time = (drawer: Locator) => head(drawer).locator('.session-running-detail-time');
const profile = (drawer: Locator) => head(drawer).locator('.session-running-detail-kind');
const oneLine = (drawer: Locator) => head(drawer).evaluate(node => {
  const middles = [...node.children].map(child => { const box = child.getBoundingClientRect(); return box.top + box.height / 2; });
  return Math.max(...middles) - Math.min(...middles) < 6;
});
const emit = (request: APIRequestContext, event: object) => request.post('/__fixture/emit', { data: { id: 'seed-pi', event } });

type Task = { taskId: string; kind: 'bash' | 'agent'; label: string; status: string; startedAt?: number; toolKey?: string; detail?: string;
  steerable?: true };
async function seed(request: APIRequestContext, task: Task, extra: { log?: string; transcript?: object } = {}) {
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task, ...extra } })).ok()).toBe(true);
}

async function trace(request: APIRequestContext) {
  return await (await request.get('/__fixture/trace')).json() as { method: string; pathname: string }[];
}

async function openRunning(page: Page, reload = false, session = 'Pi 历史 Pi') {
  if (reload) await page.reload();
  else {
    await signIn(page);
  }
  if (!reload && (page.viewportSize()?.width ?? 0) <= 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: session, exact: true }).click();
  await page.getByLabel('消息', { exact: true }).fill('跑一下构建');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
}

async function card(request: APIRequestContext, n: number, toolName: string, args: object) {
  const identity = { toolCallId: `call-${n}`, toolName, toolKey: key(n) };
  expect((await emit(request, { type: 'tool_execution_start', ...identity, args })).ok()).toBe(true);
  expect((await emit(request, { type: 'tool_execution_end', ...identity, isError: false,
    result: { content: [{ type: 'text', text: 'started in the background' }] } })).ok()).toBe(true);
}

const colour = (locator: Locator, token: string, property: 'color' | 'backgroundColor' = 'color') => locator.evaluate((node, [name, property]) => {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  node.parentElement!.append(probe);
  const expected = getComputedStyle(probe).color;
  probe.remove();
  return { actual: getComputedStyle(node)[property], expected };
}, [token, property] as const);

const logLines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => `line ${from + at} 构建输出 ${'x'.repeat(20)}\n`).join('');

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('Pi background work lists with the sub-agents first with a four-pointed star and the tasks after with a teal icon, on no colour; a reload rebuilds it', async ({ page, request }) => {
  await openRunning(page);
  const now = Date.now();
  const live = { toolCallId: 'agent-live', toolName: 'Agent', toolKey: key(1) };
  expect((await emit(request, { type: 'tool_execution_start', ...live, args: { description: '前台核对' } })).ok()).toBe(true);
  expect((await emit(request, { type: 'subagent_update', ...live, agent: { status: 'running', toolCount: 0, tools: [], startedAt: now - 30_000 } })).ok()).toBe(true);
  const tasks: Task[] = [
    { taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', startedAt: now - 20_000, detail: 'output' },
    { taskId: 'helper', kind: 'agent', label: '后台核对文档', status: 'running', startedAt: now - 5_000, detail: 'transcript' },
    { taskId: 'test', kind: 'bash', label: 'npm test', status: 'running', startedAt: now - 90_000, detail: 'output' },
  ];
  for (const task of tasks) await seed(request, task);

  const items = (await runningList(page)).getByRole('listitem');
  await expect(items).toHaveText([/前台核对/, /后台核对文档/, /npm test/, /npm run build/]);
  await expect(items.locator('.session-running-kind')).toHaveText(['任务', '任务']);
  await expect(items.nth(1)).toHaveAttribute('data-kind', 'agent');
  await expect(items.nth(2).locator('.session-running-time')).toHaveText(/^1 分 3\d 秒$/);
  await expect(items.nth(0).getByRole('button')).toHaveAttribute('title', /查看卡片$/);
  await expect(items.nth(1).getByRole('button')).toHaveAttribute('title', /查看详情$/);

  await expect(star(items)).toHaveCount(2);
  await expect(items.locator('[data-harness]')).toHaveCount(0);
  const tones = async () => ({
    task: await colour(items.nth(2).locator('.session-icon'), '--session-task'),
    state: await colour(items.nth(2).locator('.session-running-state'), '--muted'),
    badge: await colour(items.nth(2).locator('.session-running-kind'), '--hover', 'backgroundColor'),
  });
  const light = await tones();
  for (const tone of Object.values(light)) expect(tone.actual).toBe(tone.expected);
  await chooseTheme(page, '深色');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await runningList(page);
  const dark = await tones();
  for (const tone of Object.values(dark)) expect(tone.actual).toBe(tone.expected);
  expect(dark.task.actual).not.toBe(light.task.actual);

  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await expect(items).toHaveText([/后台核对文档/, /npm test/, /npm run build/]);
  await openRunning(page, true);
  for (const task of tasks) await seed(request, task);
  await runningList(page);
  await expect(items).toHaveText([/后台核对文档/, /npm test/, /npm run build/]);
  await expect(items.nth(1).locator('.session-running-time')).toHaveText(/^1 分 3\d 秒$/);
  await seed(request, { ...tasks[2], status: 'completed' });
  await expect(items).toHaveText([/后台核对文档/, /npm run build/]);
});

test('a task\'s drawer shows its command, status, time and log; scrolling back reads earlier log; 停止 asks first', async ({ page, request }) => {
  await openRunning(page);
  await card(request, 2, 'bg_run', { command: 'npm run build' });
  const task: Task = { taskId: 'build-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() - 75_000,
    toolKey: key(2), detail: 'output' };
  await seed(request, task, { log: logLines(1, 600) });

  const item = (await runningList(page)).getByRole('button');
  await item.click();
  const drawer = taskDrawer(page);
  await expect(drawer).toBeVisible();
  await expect(drawer).toBeFocused();
  await expect(drawer.getByRole('heading')).toHaveText('npm run build');
  await expect(status(drawer)).toHaveText('运行中');
  await expect(time(drawer)).toHaveText(/^1 分 1\d 秒$/);

  const log = drawer.getByRole('region', { name: '任务日志' });
  await expect(log).toContainText('line 600 构建输出');
  await expect(log).not.toContainText('line 1 构建输出');
  const atEnd = () => log.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight < 2);
  expect(await atEnd()).toBe(true);
  await seed(request, task, { log: 'line 601 新输出\n' });
  await expect(log).toContainText('line 601 新输出', { timeout: 5_000 });
  await expect.poll(atEnd).toBe(true);

  await expect(drawer.getByRole('button', { name: /^加载更早日志/ })).toBeVisible();
  await expect.poll(async () => {
    await log.evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
    return (await log.textContent())?.includes('line 1 构建输出');
  }, { timeout: 10_000 }).toBe(true);
  await expect(drawer.getByRole('button', { name: /^加载更早日志/ })).toHaveCount(0);
  const text = await drawer.locator('.session-running-detail-log').textContent();
  expect(text).toBe(logLines(1, 600) + 'line 601 新输出\n');
  expect(await atEnd()).toBe(false);

  const stops = async () => (await trace(request)).filter(call => call.method === 'POST' && call.pathname.endsWith('/background/build-1/stop'));
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  const confirm = drawer.getByRole('group', { name: '确认停止' });
  await expect(confirm).toContainText('停止这个后台任务？');
  await expect(confirm.getByRole('button', { name: '确认停止' })).toBeFocused();
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(await stops()).toHaveLength(0);
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  await confirm.getByRole('button', { name: '确认停止' }).click();
  await expect(status(drawer)).toHaveText('已停止');
  await expect(drawer.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await expect(runningCount(page)).toHaveCount(0);
  expect(await stops()).toHaveLength(1);
  const frozen = await time(drawer).textContent();
  await page.waitForTimeout(1_200);
  await expect(time(drawer)).toHaveText(frozen!);

  await drawer.getByRole('button', { name: '定位' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(thread(page).locator(`details[data-tool-key="${key(2)}"]`)).toHaveAttribute('open', '');
});

test('a task panel keeps 停止 and 定位 at the right of its status line, its four edges alike', async ({ page, request }) => {
  await openRunning(page);
  await card(request, 2, 'bg_run', { command: 'npm run build' });
  await seed(request, { taskId: 'build-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() - 5_000,
    toolKey: key(2), detail: 'output' }, { log: 'ok\n' });
  await (await runningList(page)).getByRole('button').click();
  const drawer = taskDrawer(page);
  const state = drawer.locator('.session-running-detail-state');
  await expect(state.getByRole('button')).toHaveText(['停止', '定位']);
  const box = async (locator: Locator) => (await locator.boundingBox())!;
  const status = await box(state.locator('.session-running-detail-status'));
  const locate = await box(state.getByRole('button', { name: '定位', exact: true }));
  const stop = await box(state.getByRole('button', { name: '停止', exact: true }));
  const panel = await box(drawer);
  for (const button of [stop, locate]) expect(Math.abs((button.y + button.height / 2) - (status.y + status.height / 2))).toBeLessThan(6);
  expect(panel.x + panel.width - (locate.x + locate.width)).toBeLessThan(24);
  expect(stop.x).toBeLessThan(locate.x);
  const edges = () => drawer.evaluate(node => {
    const style = getComputedStyle(node);
    return ['top', 'right', 'bottom', 'left'].map(side => `${style.getPropertyValue(`border-${side}-width`)} ${style.getPropertyValue(`border-${side}-color`)}`);
  });
  const alike = async () => {
    const [first, ...rest] = await edges();
    expect(first).toMatch(/^1px /);
    expect(rest).toEqual([first, first, first]);
  };
  await alike();
  await chooseTheme(page, '深色');
  await expect(drawer).toHaveCount(0);
  await (await runningList(page)).getByRole('button').click();
  await alike();
});

test('a panel closes on a press outside it or a Tab out of it, not on the running list, a drag, a selection or a pending stop', async ({ page, request }) => {
  await openRunning(page);
  const build: Task = { taskId: 'build-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now(), detail: 'output' };
  const serve: Task = { taskId: 'serve-1', kind: 'bash', label: 'npm run serve', status: 'running', startedAt: Date.now(), detail: 'output' };
  await seed(request, build, { log: logLines(1, 4) });
  await seed(request, serve, { log: 'listening\n' });
  const drawer = taskDrawer(page);
  const heading = drawer.getByRole('heading', { level: 2 });
  const open = async (n = 0) => { await (await runningList(page)).getByRole('button').nth(n).click(); await expect(drawer).toBeVisible(); };

  await open();
  expect((await drawer.boundingBox())!.y).toBeGreaterThan((await thread(page).boundingBox())!.y + 40);
  await thread(page).click({ position: { x: 20, y: 20 } });
  await expect(drawer).toHaveCount(0);
  await open();
  const composer = page.getByLabel('消息', { exact: true });
  await composer.click();
  await expect(drawer).toHaveCount(0);
  await expect(composer).toBeFocused();

  await open(0);
  await expect(heading).toHaveText('npm run build');
  await (await runningList(page)).getByRole('button').nth(1).click();
  await expect(drawer).toBeVisible();
  await expect(heading).toHaveText('npm run serve');

  await open(0);
  const handle = drawer.getByRole('separator', { name: '调整详情高度' });
  const edge = (await handle.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2, edge.y - 60, { steps: 4 });
  await page.mouse.up();
  await expect(drawer).toBeVisible();
  const log = drawer.locator('.session-running-detail-log');
  const text = (await log.boundingBox())!;
  await page.mouse.move(text.x + 4, text.y + 4);
  await page.mouse.down();
  await page.mouse.move(text.x + 120, text.y + 40, { steps: 4 });
  await page.mouse.up();
  await expect(drawer).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.toString().length ?? 0)).toBeGreaterThan(0);
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  await expect(drawer.getByRole('group', { name: '确认停止' })).toBeVisible();
  await thread(page).click({ position: { x: 20, y: 20 } });
  await expect(drawer).toBeVisible();
  await drawer.getByRole('button', { name: '取消', exact: true }).click();

  await drawer.getByRole('button', { name: '关闭详情' }).focus();
  await expect(drawer).toBeVisible();
  for (let n = 0; n < 12 && await drawer.count(); n++) await page.keyboard.press('Tab');
  await expect(drawer).toHaveCount(0);
  await page.evaluate(() => localStorage.removeItem('polyforge.session-detail-height'));
});

const runningPopover = (page: Page) => page.locator('.session-running-popover');
const box = async (locator: Locator) => (await locator.boundingBox())!;
const jobs = (n: number): Task[] => Array.from({ length: n }, (_, at) => ({ taskId: `job-${at + 1}`, kind: 'bash', label: `npm run job-${at + 1}`,
  status: 'running', startedAt: Date.now() - (n - at) * 1_000, detail: 'output' }));

test('at 900 px the 后台 list has the message box\'s edges, sits on the button row and lays its rows side by side, a line between two', async ({ page, request }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await openRunning(page);
  for (const task of jobs(9)) await seed(request, task, { log: 'ok\n' });
  const rows = (await runningList(page)).getByRole('button');
  await expect(rows).toHaveCount(9);
  const list = await box(runningPopover(page));
  const message = await box(page.locator('.session-composer-box').last());
  expect(Math.abs(list.x - message.x)).toBeLessThan(1);
  expect(Math.abs(list.width - message.width)).toBeLessThan(1);
  const gap = (await box(runningButton(page))).y - (list.y + list.height);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(10);
  const boxes = await Promise.all((await rows.all()).map(box));
  const columns = boxes.filter(row => row.y === boxes[0].y).length;
  expect(columns).toBe(Math.floor((list.width - 14 + 9) / 269));
  expect(columns).toBeGreaterThan(1);
  for (const row of boxes) expect(row.width).toBeGreaterThanOrEqual(260);
  expect(await runningPopover(page).evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  const lines = await runningPopover(page).getByRole('listitem').evaluateAll(items => {
    const clip = items[0]!.parentElement!.getBoundingClientRect().left;
    return items.map(item => {
      const { borderInlineStartStyle, insetInlineStart } = getComputedStyle(item, '::before');
      const at = item.getBoundingClientRect().left + parseFloat(insetInlineStart);
      return borderInlineStartStyle === 'solid' && at >= clip;
    });
  });
  expect(lines).toEqual(boxes.map((_, n) => n % columns > 0));
});

test('by mouse: a row\'s detail opens over the list, another row switches it, 关闭 returns to that row, Esc closes the list; a press outside closes both', async ({ page, request }) => {
  await openRunning(page);
  for (const task of jobs(4)) await seed(request, task, { log: logLines(1, 200) });
  const list = await runningList(page);
  const row = (n: number) => list.getByRole('button', { name: new RegExp(`npm run job-${n}`) });
  const drawer = taskDrawer(page);
  const heading = drawer.getByRole('heading', { level: 2 });
  await row(1).click();
  await expect(heading).toHaveText('npm run job-1');
  await expect(drawer).toBeFocused();
  await expect(list).toBeVisible();
  await drawer.locator('.session-running-detail-log').click();
  await expect(list).toBeVisible();
  await row(2).click();
  await expect(heading).toHaveText('npm run job-2');
  await expect(drawer).toHaveCount(1);
  await drawer.getByRole('button', { name: '关闭详情' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(list).toBeVisible();
  await expect(row(2)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(runningButton(page)).toBeFocused();

  await runningList(page);
  await row(3).click();
  await runningPopover(page).click({ position: { x: 3, y: 3 } });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(row(3)).toBeFocused();
  await runningPopover(page).click({ position: { x: 3, y: 3 } });
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);

  await runningList(page);
  await row(1).click();
  await expect(drawer).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(drawer).toHaveCount(0);
  await expect(list).toHaveCount(0);
  await runningList(page);
  await row(1).click();
  await expect(drawer).toBeVisible();
  await runningButton(page).click();
  await expect(drawer).toHaveCount(0);
  await expect(list).toHaveCount(0);
});

test('by keyboard: rows open their details over the list, Esc closes the detail, then the list; the turn goes on', async ({ page, request }) => {
  await openRunning(page);
  for (const task of jobs(3)) await seed(request, task, { log: 'ok\n' });
  const list = page.getByRole('list', { name: '运行中的子代理和任务' });
  const row = (n: number) => list.getByRole('button', { name: new RegExp(`npm run job-${n}`) });
  const drawer = taskDrawer(page);
  await expect(runningButton(page)).toHaveText('后台 3');
  await runningButton(page).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(row(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('npm run job-1');
  await expect(drawer).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(row(1)).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('npm run job-2');
  await seed(request, { ...jobs(3)[1], status: 'completed' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(status(drawer)).toHaveText('已完成');
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(list).toBeVisible();
  await expect(runningButton(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(runningButton(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await row(1).focus();
  await seed(request, { ...jobs(3)[0], status: 'completed' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(runningButton(page)).toBeFocused();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
});

test('the last task\'s end takes the list and its button, not the open detail; 定位 closes the list with the detail', async ({ page, request }) => {
  await openRunning(page);
  await card(request, 2, 'bg_run', { command: 'npm run job-1' });
  const [task] = jobs(1);
  await seed(request, { ...task, toolKey: key(2) }, { log: 'ok\n' });
  const list = await runningList(page);
  const drawer = taskDrawer(page);
  await list.getByRole('button').click();
  await drawer.getByRole('button', { name: '定位' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(list).toHaveCount(0);
  await expect(thread(page).locator(`details[data-tool-key="${key(2)}"] summary`)).toBeFocused();

  await (await runningList(page)).getByRole('button').click();
  await expect(list).toBeVisible();
  await seed(request, { ...task, toolKey: key(2), status: 'completed' });
  await expect(runningCount(page)).toHaveCount(0);
  await expect(list).toHaveCount(0);
  await expect(status(drawer)).toHaveText('已完成');
  await expect(drawer).toBeFocused();
});

test('a question that comes while a detail lies over the list closes the list: its card is in view, the detail stays', async ({ page, request }) => {
  await openRunning(page);
  for (const task of jobs(4)) await seed(request, task, { log: 'ok\n' });
  const list = await runningList(page);
  await list.getByRole('button').first().click();
  const drawer = taskDrawer(page);
  await expect(drawer).toBeFocused();
  const dialog = { id: 'ask-1', method: 'confirm', title: '要删除旧构建目录吗？', message: '会删 3 个目录' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog } })).ok()).toBe(true);
  const title = page.locator('.session-notices').getByText('要删除旧构建目录吗？');
  await expect(title).toBeVisible();
  await expect.poll(() => title.evaluate(node => {
    const at = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2));
  })).toBe(true);
  await expect(list).toHaveCount(0);
  await expect(drawer).toBeFocused();
  await runningList(page);
});

for (const [width, height] of [[1280, 800], [390, 800]] as const) test(`the list opened while a question is on screen ends above its card, both usable, ${width} wide`, async ({ page, request }) => {
  await page.setViewportSize({ width, height });
  await openRunning(page);
  for (const task of jobs(12)) await seed(request, task, { log: 'ok\n' });
  const dialog = { id: 'ask-1', method: 'confirm', title: '要删除旧构建目录吗？', message: '会删 3 个目录' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog } })).ok()).toBe(true);
  const question = page.locator('.session-dialog');
  await expect(question).toBeVisible();
  const list = await runningList(page);
  await page.screenshot({ path: test.info().outputPath(`running-list-over-question-${width}.png`) });
  const [above, card] = [await box(runningPopover(page)), await box(question)];
  expect(above.y + above.height).toBeLessThanOrEqual(card.y);
  expect(above.y).toBeGreaterThanOrEqual(0);
  await list.getByRole('button').first().click();
  await expect(taskDrawer(page)).toBeVisible();
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await question.getByRole('button', { name: '允许一次', exact: true }).click();
  await expect(question).toHaveCount(0);
  await runningList(page);
  await expect.poll(async () => {
    const [popover, button] = [await box(runningPopover(page)), await box(runningButton(page))];
    return Math.round(button.y - popover.y - popover.height);
  }).toBe(6);
});

test('in panes scrolled sideways the list and its detail move with their pane and end where the panes end', async ({ page, request }) => {
  await page.setViewportSize({ width: 1300, height: 800 });
  await openRunning(page);
  for (const task of jobs(4)) await seed(request, task, { log: logLines(1, 200) });
  await page.locator('summary[aria-label="窗格布局"]').first().click();
  await page.getByRole('button', { name: '左右分屏', exact: true }).first().click();
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
  const panes = page.locator('.pane-viewport');
  const scroll = (left: number) => panes.evaluate((node, to) => { node.scrollLeft = to; return node.scrollLeft; }, left);
  await scroll(0);
  await (await runningList(page)).getByRole('button').first().click();
  const drawer = taskDrawer(page);
  await expect(drawer).toBeVisible();
  const before = [await box(drawer), await box(runningPopover(page))];
  const from = await panes.evaluate(node => node.scrollLeft);
  const by = await scroll(200) - from;
  expect(by).toBeGreaterThan(50);
  await expect.poll(async () => [Math.round((await box(drawer)).x), Math.round((await box(runningPopover(page))).x)])
    .toEqual(before.map(at => Math.round(at.x - by)));
  const view = await box(panes);
  for (const layer of [drawer, runningPopover(page)]) {
    const at = await box(layer);
    expect(at.x).toBeLessThan(view.x);
    const hit = (x: number) => layer.evaluate((node, point) => node.contains(document.elementFromPoint(point.x, point.y)), { x, y: at.y + at.height / 2 });
    expect(await hit(view.x - 4)).toBe(false);
    expect(await hit(view.x + 12)).toBe(true);
  }
});

test('in a short window the detail keeps room to read, over the list', async ({ page, request }) => {
  await page.setViewportSize({ width: 1100, height: 420 });
  await openRunning(page);
  for (const task of jobs(4)) await seed(request, task, { log: logLines(1, 200) });
  await (await runningList(page)).getByRole('button').first().click();
  const drawer = taskDrawer(page);
  await expect(drawer.locator('.session-running-detail-log')).toContainText('line 200');
  const frame = await box(page.locator('.session-transcript-frame'));
  expect((await box(drawer)).height).toBeGreaterThanOrEqual(Math.min(228, frame.height - 12) - 1);
  expect((await box(drawer.locator('.session-running-detail-scroll'))).height).toBeGreaterThan(60);
});

test('Tab from the list into the message box closes the list; Esc there leaves the focus in the box', async ({ page, request }) => {
  await openRunning(page);
  for (const task of jobs(2)) await seed(request, task, { log: 'ok\n' });
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  const list = await runningList(page);
  await list.getByRole('button').last().focus();
  const message = page.getByLabel('消息', { exact: true });
  for (let n = 0; n < 8 && !await message.evaluate(node => node === document.activeElement); n++) await page.keyboard.press('Tab');
  await expect(message).toBeFocused();
  await expect(list).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(message).toBeFocused();
});

async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('a running task\'s log is not read while the page is hidden; shown again, it is read again', async ({ page, request }) => {
  await page.clock.install();
  await openRunning(page);
  await card(request, 2, 'bg_run', { command: 'npm run build' });
  const task: Task = { taskId: 'build-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now(), toolKey: key(2),
    detail: 'output' };
  await seed(request, task, { log: 'line 1 开始\n' });
  let reads = 0;
  page.on('request', sent => { if (sent.url().includes('/background/build-1/output')) reads++; });
  await (await runningList(page)).getByRole('button').click();
  const log = taskDrawer(page).getByRole('region', { name: '任务日志' });
  await expect(log).toContainText('line 1 开始');
  await setVisibility(page, 'hidden');
  await page.waitForTimeout(300);
  const before = reads;
  await page.clock.fastForward(8_000);
  await page.waitForTimeout(500);
  expect(reads).toBe(before);
  await seed(request, task, { log: 'line 2 回来\n' });
  await setVisibility(page, 'visible');
  await expect(log).toContainText('line 2 回来');
  expect(reads).toBeGreaterThan(before);
});

test('a stop the host refuses says why and leaves the task running', async ({ page, request }) => {
  await openRunning(page);
  const task: Task = { taskId: 'gone', kind: 'bash', label: 'sleep 600', status: 'running', startedAt: Date.now(), detail: 'output' };
  await seed(request, task, { log: '' });
  await (await runningList(page)).getByRole('button').click();
  const drawer = taskDrawer(page);
  await expect(drawer.getByText('暂无输出。')).toBeVisible();
  await page.route(/\/background\/gone\/stop$/, route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', error: '任务已结束。' } }));
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  await drawer.getByRole('button', { name: '确认停止' }).click();
  await expect(drawer.getByRole('alert')).toHaveText('任务已结束。');
  await expect(status(drawer)).toHaveText('运行中');
  await expect(drawer.getByRole('button', { name: '停止', exact: true })).toBeEnabled();
});

test('the detail follows the latest reply and omits missing effort after a model switch', async ({ page, request }) => {
  await openRunning(page);
  const task: Task = { taskId: 'helper', kind: 'agent', label: '核对文档', status: 'running',
    startedAt: Date.now(), detail: 'transcript' };
  const messages = [{ type: 'tool', toolName: 'Read', args: { file_path: 'README.md' } }];
  await seed(request, task, { transcript: { lastReply: { model: { id: 'claude-opus-5-6' }, effort: 'high' }, messages } });
  await (await runningList(page)).getByRole('button').click();
  const header = head(agentDrawer(page));
  const model = header.locator('.session-running-detail-model');
  await expect(model).toHaveText('Opus 5.6 · 高');
  expect(await header.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

  await seed(request, { ...task, status: 'completed' }, { transcript: { lastReply: { model: { id: 'fallback-model' } }, messages } });
  await expect(model).toHaveText('fallback-model');
});

test('a background sub-agent\'s drawer shows its description, profile, status, tool calls and session; Esc closes it', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await openRunning(page);
  await card(request, 3, 'Agent', { description: '核对文档', prompt: '核对 README 的三处说明', subagent_type: 'explore', run_in_background: true });
  const task: Task = { taskId: '6f1d2c3b-0a9e-4c8d-b7a6-5e4f3d2c1b0a', kind: 'agent', label: '核对文档', status: 'running',
    startedAt: Date.now() - 12_000, toolKey: key(3), detail: 'transcript' };
  const prompt = { role: 'user', content: '核对 README 的三处说明' };
  const read = { type: 'tool', toolKey: key(10), toolName: 'read', args: { path: 'README.md' }, ended: true, isError: false, output: '…' };
  const grep = { type: 'tool', toolKey: key(11), toolName: 'bash', args: { command: 'grep -n 运行中 README.md' } };
  const progress = { role: 'assistant', content: [{ type: 'text', text: '第一处已核对，继续看**第二处**。' }] };
  await seed(request, task, { transcript: { subagentType: 'explore', messages: [prompt, read, grep, progress] } });

  const item = (await runningList(page)).getByRole('button');
  await expect(item).toContainText('核对文档');
  await item.click();
  const drawer = agentDrawer(page);
  await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('核对文档');
  await expect(status(drawer)).toHaveText('运行中');
  await expect(profile(drawer)).toHaveText('explore');
  await expect(time(drawer)).toHaveText(/^1\d 秒$/);
  await expect(head(drawer).getByRole('button')).toHaveText(['定位', '']);
  await expect(head(drawer).getByRole('button').last()).toHaveAccessibleName('关闭详情');
  expect(await oneLine(drawer)).toBe(true);
  await expect(drawer.locator(':scope > dl')).toHaveCount(0);
  await expect(drawer.getByRole('region', { name: '任务' })).toContainText('核对 README 的三处说明');
  const steps = drawer.getByRole('region', { name: '过程' });
  const calls = steps.locator('details.session-tool');
  await expect(calls.locator('summary')).toHaveText([/^读取 README\.md.*已完成$/, /^运行 grep -n 运行中 README\.md.*运行中$/]);
  await expect(steps.getByRole('article')).toHaveText(['第一处已核对，继续看第二处。']);
  await expect(steps.locator('strong')).toHaveText('第二处');
  await calls.first().locator('summary').click();
  await expect(calls.first().getByLabel('调用参数')).toContainText('README.md');
  await expect(drawer.getByRole('region', { name: '结果' })).toHaveCount(0);
  await expect(drawer.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(item).toBeFocused();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');

  await item.click();
  await expect(status(drawer)).toHaveText('运行中');
  const answer = { role: 'assistant', content: [{ type: 'text', text: '三处说明都已核对。' }] };
  await seed(request, { ...task, status: 'completed' }, { transcript: { subagentType: 'explore', messages: [prompt, read, grep, progress, answer] } });
  await expect(status(drawer)).toHaveText('已完成');
  await expect(calls.nth(1).locator('.session-tool-status')).toHaveText('结果未知');
  await expect(steps.getByRole('article').last()).toHaveText('三处说明都已核对。');
  await expect(drawer.getByRole('region', { name: '结果' })).toHaveText('结果没有结果');
  await expect(runningCount(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(page.getByLabel('消息', { exact: true })).toBeFocused();
});

test('a sub-agent\'s process shows its first 25 steps and 「再显示 N 条」 the rest; a failed run\'s panel edge is red', async ({ page, request }) => {
  await openRunning(page);
  await card(request, 3, 'Agent', { description: '批量核对', prompt: '逐个核对 30 个文件', run_in_background: true });
  const task: Task = { taskId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', kind: 'agent', label: '批量核对', status: 'running',
    startedAt: Date.now(), toolKey: key(3), detail: 'transcript' };
  const reads = Array.from({ length: 30 }, (_, n) => ({ type: 'tool', toolKey: key(40 + n), toolName: 'read', args: { path: `docs/${n + 1}.md` },
    ended: true, isError: false, output: 'ok' }));
  const messages = [{ role: 'user', content: '逐个核对 30 个文件' }, ...reads];
  await seed(request, task, { transcript: { messages } });
  await (await runningList(page)).getByRole('button').click();
  const drawer = agentDrawer(page);
  const calls = drawer.getByRole('region', { name: '过程' }).locator('details.session-tool');
  await expect(calls).toHaveCount(25);
  await expect(calls.last().locator('summary')).toContainText('docs/25.md');
  await drawer.getByRole('button', { name: '再显示 5 条' }).click();
  await expect(calls).toHaveCount(30);
  await expect(drawer.getByRole('button', { name: /^再显示/ })).toHaveCount(0);
  const edges = () => drawer.evaluate(node => ['top', 'right', 'bottom', 'left'].map(side => getComputedStyle(node).getPropertyValue(`border-${side}-color`)));
  const running = await edges();
  await seed(request, { ...task, status: 'failed' }, { transcript: { messages } });
  await expect(status(drawer)).toHaveText('失败');
  await expect(drawer).toHaveAttribute('data-status', 'failed');
  const red = await drawer.evaluate(node => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--red)';
    node.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  expect(await edges()).toEqual([red, red, red, red]);
  expect(running).not.toContain(red);
});

test('a turn background work wakes shows its notice row as it starts, before the reply, once', async ({ page, request }) => {
  await openRunning(page);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(thread(page).getByText('流式回答完成')).toBeVisible();
  await expect(page.locator('.session-state [role=status]')).not.toHaveText('运行中');
  const before = (await trace(request)).length;
  const text = '后台任务 build 已结束（退出码 0），输出见 bg_output。';
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' },
    history: { role: 'notice', source: 'background_task', content: [{ type: 'text', text }] } } })).ok()).toBe(true);
  const notice = thread(page).locator('.session-notice-row');
  await expect(page.locator('.session-process[data-wake] .session-process-toggle')).toHaveCount(0);
  await expect(notice).toHaveText(`后台任务：${text}`);
  await expect(notice).toHaveAttribute('data-source', 'background_task');
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  expect((await trace(request)).slice(before).filter(call => call.method === 'GET' && call.pathname === '/api/sessions/seed-pi')).not.toHaveLength(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).not.toHaveText('运行中');
  await thread(page).locator('.session-process-toggle').last().click();
  await expect(notice).toHaveCount(1);
  await expect(thread(page).getByText('流式回答完成')).toHaveCount(2);
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' },
    history: { role: 'notice', source: 'background_task', content: [{ type: 'text', text }] } } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).not.toHaveText('运行中');
  const wake = page.locator('.session-process[data-wake]');
  await expect(wake.locator('.session-process-toggle')).toHaveAccessibleName(
    /^过程详情：\s*后台任务 build 已结束（退出码 0），输出见 bg_output。$/);
  await expect(wake.locator('.session-notice-row')).toHaveCount(0);
  await wake.locator('.session-process-toggle').click();
  await expect(wake.locator('.session-notice-row')).toHaveCount(1);
  await expect(wake.locator('.session-notice-row')).toHaveText(`后台任务：${text}`);
});

test('a page that joins a woken turn already running shows its notice row as it joins, not when the turn ends', async ({ page, request }) => {
  await page.clock.install();
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(thread(page).getByText('Pi 历史回答')).toBeVisible();
  const leases = async () => (await trace(request)).filter(call => call.pathname.endsWith('/lease')).length;
  await expect.poll(leases).toBe(1);
  const text = '后台任务 build 已结束（退出码 0），输出见 bg_output。';
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' },
    history: { role: 'notice', source: 'background_task', content: [{ type: 'text', text }] } } })).ok()).toBe(true);
  await page.clock.fastForward(32_500);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  const notice = thread(page).locator('.session-notice-row');
  await expect(page.locator('.session-process[data-wake] .session-process-toggle')).toHaveCount(0);
  await expect(notice).toHaveText(`后台任务：${text}`);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(thread(page).getByText('流式回答完成')).toBeVisible();
  await expect(page.locator('.session-state [role=status]')).not.toHaveText('运行中');
  await thread(page).locator('.session-process-toggle').last().click();
  await expect(notice).toHaveCount(1);
});

test('Settings → Harness → Pi says the extensions are on, not checked yet, or why they are off, all in plain view', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.7.0' }, claude: 'missing' } } })).ok()).toBe(true);
  let extensions: object | undefined = { state: 'pending' };
  await page.route(/\/api\/harnesses$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), ...extensions && { piExtensions: extensions } } });
  });
  await signIn(page);

  const panel = page.getByRole('region', { name: 'Harness 设置', exact: true });
  const install = panel.getByRole('region', { name: 'Harness 详情', exact: true }).getByRole('region', { name: '安装状态', exact: true });
  const openHarness = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await pickSettings(page, 'Harness', 'Pi');
  };
  const reopen = async (state: object | undefined) => {
    extensions = state;
    await page.reload();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await pickSettings(page, 'Harness', 'Pi');
  };
  await openHarness();
  const line = install.locator('.pf-settings-pi-extensions');
  await expect(line).toHaveText('子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）');
  await expect(line).toHaveClass(/pf-settings-muted/);
  await expect(line).not.toHaveAttribute('title');

  await reopen({ state: 'enabled' });
  await expect(line).toHaveText('子代理、后台任务 · 已启用');
  await expect(line).toHaveClass(/pf-settings-muted/);
  await expect(line).not.toHaveAttribute('title');
  await pickSettings(page, 'Harness', /^Claude Code/);
  await expect(install.locator('.pf-settings-pi-extensions')).toHaveCount(0);

  await reopen(undefined);
  await expect(install.getByRole('status')).toHaveText('已安装 · 1.7.0');
  await expect(line).toHaveCount(0);

  const reason = 'Failed to load extension "pi-extensions/subagents/index.ts": ParseError: Unexpected token in subagents/index.ts at line 12, column 7';
  await reopen({ state: 'degraded', reason });
  await expect(line).toHaveText(`子代理、后台任务 · 降级：${reason}`);
  await expect(line).toHaveClass(/pf-settings-error/);
  await expect(line).not.toHaveAttribute('title');
  expect(await line.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(false);
});

test('the Pi extensions line follows the host without a page reload: entering Settings → Harness reads it again', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.7.0' }, claude: 'missing' } } })).ok()).toBe(true);
  let extensions: object = { state: 'pending' };
  await page.route(/\/api\/harnesses$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), piExtensions: extensions } });
  });
  await signIn(page);
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const line = page.getByRole('region', { name: 'Harness 设置', exact: true }).locator('.pf-settings-pi-extensions');
  const openHarness = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await pickSettings(page, 'Harness', 'Pi');
  };
  await openHarness();
  await expect(line).toHaveText('子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）');
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);

  extensions = { state: 'enabled' };
  await page.evaluate(() => { (window as Window & { sameDocument?: boolean }).sameDocument = true; });
  await openHarness();
  await expect(line).toHaveText('子代理、后台任务 · 已启用');
  const reason = 'Failed to load extension "pi-extensions/subagents/index.ts": fixture';
  extensions = { state: 'degraded', reason };
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await openHarness();
  await expect(line).toHaveText(`子代理、后台任务 · 降级：${reason}`);
  await expect(line).toHaveClass(/pf-settings-error/);
  expect(await page.evaluate(() => (window as Window & { sameDocument?: boolean }).sameDocument)).toBe(true);
});

const steerAgent: Task = { taskId: '7a2b3c4d-5e6f-4a1b-8c9d-0e1f2a3b4c5d', kind: 'agent', label: '整理依赖', status: 'running',
  startedAt: Date.now(), toolKey: key(20), detail: 'transcript', steerable: true };
const steerPrompt = { role: 'user', content: '列出 package.json 里没用到的依赖' };

async function openSteerDrawer(page: Page, request: APIRequestContext, task: Task = steerAgent, messages: object[] = [steerPrompt]) {
  await openRunning(page);
  await card(request, 20, 'Agent', { description: task.label, prompt: '列出 package.json 里没用到的依赖', run_in_background: true });
  await seed(request, task, { transcript: { subagentType: 'general-purpose', messages } });
  await (await runningList(page)).getByRole('button').click();
  const drawer = agentDrawer(page);
  await expect(drawer.getByRole('region', { name: '过程' }).getByRole('article')).toHaveCount(messages.length - 1);
  return drawer;
}

test('a running steerable sub-agent takes a steer: listed at once as 正在发送…, 已排队 once the host queued it, 已送达 once it shows in its session', async ({ page, request }) => {
  const drawer = await openSteerDrawer(page, request);
  const box = drawer.getByRole('form', { name: '插话' });
  const input = box.getByLabel('插话内容');
  const send = box.locator('.session-composer-box .session-input-row').getByRole('button', { name: '发送', exact: true });
  await expect(send).toHaveAttribute('title', '当前这一步（含正在运行的命令）结束后送达，不会打断它');
  await expect(send).toBeDisabled();
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/background\/[^/]+\/steer$/, async route => { await held; await route.continue(); });
  await input.fill('也看看 devDependencies');
  await input.press('Shift+Enter');
  await input.pressSequentially('别删 typescript');
  await expect(input).toHaveValue('也看看 devDependencies\n别删 typescript');
  const posted = page.waitForRequest(req => /\/steer$/.test(req.url()) && req.method() === 'POST');
  await input.press('Enter');
  const request1 = await posted;
  expect(request1.postDataJSON()).toEqual({ message: '也看看 devDependencies\n别删 typescript' });
  const sent = box.getByRole('list', { name: '已发送的插话' }).getByRole('listitem');
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText('也看看 devDependencies');
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  await expect(input).toHaveValue('');
  await expect(input).toBeEnabled();
  await input.fill('下一条');
  await expect(send).toBeDisabled();
  release();
  await expect(sent.getByRole('status')).toHaveText('已排队');
  await expect(send).toBeEnabled();
  await input.fill('');
  await seed(request, steerAgent, { transcript: { subagentType: 'general-purpose',
    messages: [steerPrompt, { role: 'user', content: '也看看 devDependencies\n别删 typescript' }] } });
  await expect(sent.getByRole('status')).toHaveText('已送达', { timeout: 10_000 });
  await expect(drawer.getByRole('region', { name: '任务' })).toContainText('列出 package.json 里没用到的依赖');
  await expect(drawer.getByRole('region', { name: '过程' }).getByRole('article').locator('span')).toHaveText(['插话']);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('刷新页面 asks before it loses an unsent steer', async ({ page, request }) => {
    const input = (await openSteerDrawer(page, request)).getByLabel('插话内容');
    await input.fill('换个思路');
    await page.getByRole('button', { name: '刷新页面', exact: true, includeHidden: true }).dispatchEvent('click');
    await expect(page.getByRole('dialog', { name: '刷新页面？', exact: true, includeHidden: true })).toContainText('刷新后会丢：插话。');
  });
});

test('a steer the host refuses stays listed with why, 重试 and 改后重发; one with an unknown outcome says so', async ({ page, request }) => {
  const drawer = await openSteerDrawer(page, request);
  const box = drawer.getByRole('form', { name: '插话' });
  const input = box.getByLabel('插话内容');
  await page.route(/\/background\/[^/]+\/steer$/, route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', error: '子 agent 已经结束，插话未送达。' } }));
  await input.fill('换个思路');
  await box.getByRole('button', { name: '发送', exact: true }).click();
  const sent = box.getByRole('list', { name: '已发送的插话' }).getByRole('listitem');
  await expect(sent.getByRole('alert')).toHaveText('插话未送达：子 agent 已经结束，插话未送达。');
  await expect(sent.getByRole('status')).toHaveText('未送达');
  await expect(input).toHaveValue('');
  await sent.getByRole('button', { name: '改后重发', exact: true }).click();
  await expect(sent).toHaveCount(0);
  await expect(input).toHaveValue('换个思路');
  await input.press('Enter');
  await expect(sent.getByRole('alert')).toBeVisible();
  await page.unroute(/\/background\/[^/]+\/steer$/);
  await sent.getByRole('button', { name: '重试', exact: true }).click();
  await expect(sent.getByRole('status')).toHaveText('已排队');
  await expect(sent.getByRole('alert')).toHaveCount(0);
  await page.unroute(/\/background\/[^/]+\/steer$/);
  await page.route(/\/background\/[^/]+\/steer$/, route => route.fulfill({ status: 504,
    json: { error: '子 agent 已收到插话但未确认，结果未知，请查看子会话记录。' } }));
  await input.fill('再换个思路');
  await input.press('Enter');
  const unknown = sent.filter({ hasText: '再换个思路' });
  await expect(unknown.getByRole('alert')).toHaveText(/^插话结果未知：/);
  await expect(unknown.getByRole('status')).toHaveText('结果未知');
  await expect(unknown.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await unknown.getByRole('button', { name: '改后重发', exact: true }).click();
  await expect(input).toHaveValue('再换个思路');
  await input.fill('长'.repeat(2731));
  await expect(box).toContainText('插话最长 8 KB。');
  await expect(box.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
});

test('what is typed for a sub-agent, and a steer that did not go, are there again when its detail is opened again', async ({ page, request }) => {
  const drawer = await openSteerDrawer(page, request);
  const input = drawer.getByLabel('插话内容');
  const sent = drawer.getByRole('list', { name: '已发送的插话' }).getByRole('listitem');
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/background\/[^/]+\/steer$/, async route => {
    await held;
    await route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', error: '子 agent 正忙。' } });
  });
  await input.fill('先别删依赖');
  await input.press('Enter');
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  await input.fill('写到一半的话');
  await thread(page).click({ position: { x: 5, y: 5 } });
  await expect(drawer).toHaveCount(0);
  release();
  await (await runningList(page)).getByRole('button').click();
  await expect(input).toHaveValue('写到一半的话');
  await expect(sent).toContainText('先别删依赖');
  await expect(sent.getByRole('status')).toHaveText('未送达');
  await drawer.getByRole('button', { name: '关闭详情' }).click();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: /^Claude 历史/ }).click();
  await rail.getByRole('button', { name: /^Pi 历史/ }).click();
  await (await runningList(page)).getByRole('button').click();
  await expect(input).toHaveValue('写到一半的话');
});

test('the steer box takes text only for a running sub-agent the host marks steerable; otherwise the box itself says why', async ({ page, request }) => {
  const { steerable: _steerable, ...plain } = steerAgent;
  const drawer = await openSteerDrawer(page, request, plain);
  const box = drawer.getByRole('form', { name: '插话' });
  await expect(box.getByPlaceholder('主机不能给这个子代理发消息。')).toBeDisabled();
  await expect(box.locator('p')).toHaveCount(0);
  await seed(request, steerAgent, { transcript: { subagentType: 'general-purpose', messages: [steerPrompt] } });
  await expect(box.getByLabel('插话内容')).toBeEnabled();
  await expect(box.locator('p')).toHaveCount(0);
  await box.getByLabel('插话内容').fill('写到一半');
  await seed(request, { ...steerAgent, status: 'completed' }, { transcript: { subagentType: 'general-purpose', messages: [steerPrompt] } });
  await expect(status(drawer)).toHaveText('已完成');
  await expect(box.getByPlaceholder('本次运行已结束，不能再发送消息。')).toBeDisabled();
  await expect(box.getByLabel('插话内容')).toHaveValue('写到一半');
  await expect(box).toContainText('本次运行已结束，不能再发送消息。');
  expect((await trace(request)).filter(entry => entry.pathname.endsWith('/steer'))).toEqual([]);
});

test('a foreground sub-agent is in the running list while its call runs and its drawer takes steers too', async ({ page, request }) => {
  await openRunning(page);
  const identity = { toolCallId: 'call-21', toolName: 'Agent', toolKey: key(21) };
  expect((await emit(request, { type: 'tool_execution_start', ...identity, args: { description: '前台核对', prompt: '核对 CHANGELOG' } })).ok()).toBe(true);
  expect((await emit(request, { type: 'subagent_update', ...identity, agent: { status: 'running', startedAt: Date.now(), toolCount: 0, tools: [] } })).ok()).toBe(true);
  const task: Task = { taskId: '8b3c4d5e-6f7a-4b2c-9d0e-1f2a3b4c5d6e', kind: 'agent', label: '前台核对', status: 'running', startedAt: Date.now(),
    toolKey: key(21), detail: 'transcript', steerable: true };
  await seed(request, task, { transcript: { subagentType: 'general-purpose', messages: [{ role: 'user', content: '核对 CHANGELOG' }] } });
  const item = (await runningList(page)).getByRole('button');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('前台核对');
  await item.click();
  const box = agentDrawer(page).getByRole('form', { name: '插话' });
  await box.getByLabel('插话内容').fill('只看 1.x 的条目');
  await box.getByRole('button', { name: '发送', exact: true }).click();
  await expect(box.getByRole('list', { name: '已发送的插话' }).getByRole('status')).toHaveText('已排队');
});

test('the steer box continues a Markdown list on Shift+Enter and an empty item ends it', async ({ page, request }) => {
  const drawer = await openSteerDrawer(page, request);
  const input = drawer.getByRole('form', { name: '插话' }).getByLabel('插话内容');
  await input.pressSequentially('1. 先看 devDependencies');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('1. 先看 devDependencies\n2. ');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('1. 先看 devDependencies\n');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  test('Enter in the steer box breaks the line and continues the list; only 发送 sends', async ({ page, request }) => {
    const drawer = await openSteerDrawer(page, request);
    const box = drawer.getByRole('form', { name: '插话' });
    const input = box.getByLabel('插话内容');
    const steers: unknown[] = [];
    page.on('request', item => { if (/\/steer$/.test(item.url()) && item.method() === 'POST') steers.push(item.postDataJSON()); });
    await input.pressSequentially('1. 先看 devDependencies');
    await input.press('Enter');
    await expect(input).toHaveValue('1. 先看 devDependencies\n2. ');
    await input.press('Enter');
    await expect(input).toHaveValue('1. 先看 devDependencies\n');
    expect(steers).toEqual([]);
    const posted = page.waitForRequest(item => /\/steer$/.test(item.url()) && item.method() === 'POST');
    await box.getByRole('button', { name: '发送', exact: true }).click();
    expect((await posted).postDataJSON()).toEqual({ message: '1. 先看 devDependencies' });
  });
});

test('a detail opens as a panel over the foot of the transcript, right above the composer in the message column; its top edge sets its height, kept on reopen', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { clientState: { conversationPanel: 'closed' } } })).ok()).toBe(true);
  await openRunning(page);
  await page.evaluate(() => localStorage.removeItem('polyforge.session-detail-height'));
  await seed(request, { taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() - 5_000, detail: 'output' },
    { log: logLines(1, 200) });
  await (await runningList(page)).getByRole('button').click();
  const panel = taskDrawer(page);
  await expect(panel.locator('.session-running-detail-log')).toContainText('line 200');
  const box = (await panel.boundingBox())!;
  const list = (await page.locator('.session-running-popover').boundingBox())!;
  const frame = (await page.locator('.session-transcript-frame').boundingBox())!;
  const column = (await page.locator('.session-dock-column').boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(frame.y);
  expect(box.y + box.height).toBeLessThanOrEqual(list.y + 1);
  expect(list.y - (box.y + box.height)).toBeLessThan(12);
  expect(Math.abs(box.x - column.x)).toBeLessThan(8);
  expect(Math.abs(box.width - column.width)).toBeLessThan(12);
  await expect(thread(page)).toBeVisible();

  const handle = panel.getByRole('separator', { name: '调整详情高度' });
  const edge = (await handle.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 102, { steps: 5 });
  await page.mouse.up();
  const shorter = (await panel.boundingBox())!;
  expect(Math.abs(shorter.height - (box.height - 100))).toBeLessThan(3);
  expect(Math.abs(shorter.y + shorter.height - (box.y + box.height))).toBeLessThan(2);
  await handle.focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(async () => Math.round((await panel.boundingBox())!.height)).toBe(Math.round(shorter.height) + 32);
  await expect(handle).toHaveAttribute('aria-valuenow', String(Math.round(shorter.height) + 32));

  await panel.getByRole('button', { name: '关闭详情' }).click();
  await expect(panel).toHaveCount(0);
  await (await runningList(page)).getByRole('button').click();
  await expect.poll(async () => Math.round((await panel.boundingBox())!.height)).toBe(Math.round(shorter.height) + 32);
  await page.evaluate(() => localStorage.removeItem('polyforge.session-detail-height'));
});

test('a Claude background sub-agent stays listed after its turn, its card says it runs and opens its session; its end reaches the card, a wake runs it again', async ({ page, request }) => {
  await openRunning(page, false, 'Claude 历史 Claude Code');
  const emitClaude = (event: object) => request.post('/__fixture/emit', { data: { id: 'seed-claude', event } });
  const identity = { toolCallId: 'toolu_late', toolName: 'Agent', toolKey: key(20) };
  const agentId = 'a0f1e2d3c4b5a6978';
  expect((await emitClaude({ type: 'tool_execution_start', ...identity, args: { description: '夜间复核', prompt: 'Review the night build.' } })).ok()).toBe(true);
  const agent = (status: string, more = {}) => ({ type: 'subagent_update', ...identity,
    agent: { status, toolCount: 0, tools: [], background: true, agentId, startedAt: Date.now() - 8_000, ...more } });
  expect((await emitClaude(agent('running'))).ok()).toBe(true);
  expect((await emitClaude({ type: 'tool_execution_end', ...identity, isError: false,
    result: { content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${agentId}` }] } })).ok()).toBe(true);
  const task: Task = { taskId: agentId, kind: 'agent', label: '夜间复核', status: 'running', startedAt: Date.now() - 8_000, toolKey: key(20),
    detail: 'transcript' };
  const prompt = { role: 'user', content: 'Review the night build.' };
  const read = { type: 'tool', toolKey: key(21), toolName: 'Read', args: { file_path: 'build.log' }, ended: true, isError: false };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task, transcript: { subagentType: 'general-purpose', messages: [prompt, read] } } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');

  const items = (await runningList(page)).getByRole('listitem');
  await expect(items).toHaveText([/夜间复核/]);
  await expect(items.first()).toHaveAttribute('data-kind', 'agent');
  const agentCard = thread(page).locator(`[data-tool-key="${key(20)}"]`);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('运行中');

  await agentCard.locator('summary').click();
  await agentCard.getByRole('button', { name: '查看详情' }).click();
  const panel = agentDrawer(page);
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('夜间复核');
  await expect(profile(panel)).toHaveText('general-purpose');
  await expect(panel.getByRole('region', { name: '过程' }).locator('details.session-tool summary')).toHaveText([/^读取 build\.log.*已完成$/]);
  await expect(panel.getByRole('region', { name: '任务' })).toContainText('Review the night build.');
  await expect(panel.getByRole('form', { name: '插话' }).getByLabel('插话内容')).toBeEnabled();
  await expect(panel.getByRole('form', { name: '插话' }).getByRole('button', { name: '发送', exact: true }))
    .toHaveAttribute('title', '交给父会话，由它用 SendMessage 转给这个子代理');

  const ended = agent('completed', { toolCount: 3, result: '复核完成：没有问题' });
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event: ended,
    history: { type: 'tool', toolKey: key(20), toolName: 'Agent', args: { description: '夜间复核', prompt: 'Review the night build.' },
      ended: true, isError: false, agent: ended.agent } } })).ok()).toBe(true);
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: { ...task, status: 'completed' } } })).ok()).toBe(true);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('已完成');
  await expect(status(panel)).toHaveText('已完成');
  await expect(panel.getByRole('region', { name: '结果' })).toContainText('复核完成：没有问题');
  await expect(runningCount(page)).toHaveCount(0);

  await openRunning(page, true, 'Claude 历史 Claude Code');
  await expect(agentCard.locator('.session-tool-status')).toHaveText('已完成');
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: { ...task, startedAt: Date.now() } } })).ok()).toBe(true);
  expect((await emitClaude(agent('running', { toolCount: 3 }))).ok()).toBe(true);
  await runningList(page);
  await expect(items).toHaveText([/夜间复核/]);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('运行中');
  await items.first().getByRole('button').click();
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('夜间复核');
  await expect(status(panel)).toHaveText('运行中');
  expect((await emitClaude(agent('completed', { toolCount: 4, result: '又看了一遍' }))).ok()).toBe(true);
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: { ...task, status: 'completed' } } })).ok()).toBe(true);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('已完成');
  await expect(status(panel)).toHaveText('已完成');
  await expect(runningCount(page)).toHaveCount(0);
});

test('a Claude sub-agent\'s box hands its text to the main session, which passes it on: a steer while a turn runs, else a prompt', async ({ page, request }) => {
  await openRunning(page, false, 'Claude 历史 Claude Code');
  const agentId = 'a7b6c5d4e3f2a1b0c';
  const task: Task = { taskId: agentId, kind: 'agent', label: '跑门禁', status: 'running', startedAt: Date.now() - 8_000, detail: 'transcript' };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task,
    transcript: { subagentType: 'general-purpose', messages: [{ role: 'user', content: 'Run the gates.' }] } } })).ok()).toBe(true);
  await (await runningList(page)).getByRole('button').click();
  const box = agentDrawer(page).getByRole('form', { name: '插话' });
  const input = box.getByLabel('插话内容');
  const relayed = (text: string) => `请用 SendMessage 把下面这段话原样转给 subagent ${agentId}（跑门禁），不要做别的：\n${text}`;
  const sent = () => page.waitForRequest(item => item.method() === 'POST' && JSON.stringify(item.postDataJSON() ?? {}).includes('SendMessage'));
  let posted = sent();
  await input.fill('G3 先别跑了');
  await input.press('Enter');
  expect((await posted).postDataJSON()).toMatchObject({ type: 'prompt', message: relayed('G3 先别跑了'), streamingBehavior: 'steer' });
  await expect(box.getByRole('list', { name: '已发送的插话' }).getByRole('status')).toHaveText('已排队');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  posted = sent();
  await input.fill('只跑 G2');
  await box.getByRole('button', { name: '发送', exact: true }).click();
  const prompt = (await posted).postDataJSON();
  expect(prompt).toMatchObject({ type: 'prompt', message: relayed('只跑 G2') });
  expect(prompt.streamingBehavior).toBeUndefined();
});

test('a Claude sub-agent running in the foreground goes to the background first, then its text is relayed; a refusal keeps the text', async ({ page, request }) => {
  await openRunning(page, false, 'Claude 历史 Claude Code');
  const agentId = 'af0e1d2c3b4a59687';
  const identity = { toolCallId: 'toolu_fg', toolName: 'Agent', toolKey: key(30) };
  const emitClaude = (event: object) => request.post('/__fixture/emit', { data: { id: 'seed-claude', event } });
  const agent = (more = {}) => ({ type: 'subagent_update', ...identity, agent: { status: 'running', toolCount: 0, tools: [], agentId, startedAt: Date.now() - 5_000, ...more } });
  expect((await emitClaude({ type: 'tool_execution_start', ...identity, args: { description: '长任务', prompt: 'Read every file.' } })).ok()).toBe(true);
  expect((await emitClaude(agent())).ok()).toBe(true);
  const agentCard = thread(page).locator(`[data-tool-key="${key(30)}"]`);
  await agentCard.locator('summary').click();
  await agentCard.getByRole('button', { name: '查看详情' }).click();
  const box = agentDrawer(page).getByRole('form', { name: '插话' });
  const input = box.getByLabel('插话内容');
  await expect(input).toBeEnabled();
  await expect(box.getByRole('button', { name: '发送', exact: true }))
    .toHaveAttribute('title', '先把它转到后台（转到后台后父会话不再等它的结果），再交给父会话用 SendMessage 转给它');
  const relays: unknown[] = [];
  page.on('request', item => { if (item.method() === 'POST' && JSON.stringify(item.postDataJSON() ?? {}).includes('SendMessage')) relays.push(item.postDataJSON()); });
  const detached = () => page.waitForRequest(item => item.method() === 'POST' && item.url().endsWith(`/background/${agentId}/detach`));
  const sent = box.getByRole('list', { name: '已发送的插话' }).getByRole('listitem');

  let detach = detached();
  await input.fill('先读 a.md');
  await input.press('Enter');
  await detach;
  await expect(sent.getByRole('alert')).toHaveText('插话未送达：此主机版本不能转话前台运行的子代理，请先升级主机。');
  expect((await request.post('/__fixture/detach', { data: { id: 'seed-claude', agentId, refuse: 'Claude 没有把它转到后台，没有转话。' } })).ok()).toBe(true);
  detach = detached();
  await sent.getByRole('button', { name: '重试' }).click();
  await detach;
  await expect(sent.getByRole('alert')).toHaveText('插话未送达：Claude 没有把它转到后台，没有转话。');
  expect(relays).toEqual([]);

  expect((await request.post('/__fixture/detach', { data: { id: 'seed-claude', agentId, events: [agent({ background: true }),
    { type: 'background_task', taskId: agentId, kind: 'agent', label: '长任务', status: 'running', toolKey: key(30), detail: 'transcript' }] } })).ok()).toBe(true);
  detach = detached();
  const relayed = page.waitForRequest(item => item.method() === 'POST' && JSON.stringify(item.postDataJSON() ?? {}).includes('SendMessage'));
  await sent.getByRole('button', { name: '重试' }).click();
  await detach;
  expect((await relayed).postDataJSON()).toMatchObject({ type: 'prompt', streamingBehavior: 'steer',
    message: `请用 SendMessage 把下面这段话原样转给 subagent ${agentId}（长任务），不要做别的：\n先读 a.md` });
  await expect(sent.getByRole('status')).toHaveText('已排队');
  await expect(box.getByRole('button', { name: '发送', exact: true })).toHaveAttribute('title', '交给父会话，由它用 SendMessage 转给这个子代理');
  let moves = 0;
  page.on('request', item => { if (item.url().endsWith('/detach')) moves++; });
  const next = page.waitForRequest(item => item.method() === 'POST' && JSON.stringify(item.postDataJSON() ?? {}).includes('再读 b.md'));
  await input.fill('再读 b.md');
  await input.press('Enter');
  await next;
  expect(moves).toBe(0);
});

test('with the floating right panel open, the running list and task detail stay inside the visible single-pane band', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { clientState: { conversationPanel: 'jobs' } } })).ok()).toBe(true);
  await openRunning(page);
  await expect(page.locator('#workstation-panels')).toBeVisible();
  await seed(request, { taskId: 'build-float', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() - 5_000, detail: 'output' },
    { log: logLines(1, 40) });

  const list = await runningList(page);
  await list.getByRole('button', { name: /npm run build/ }).click();
  const drawer = taskDrawer(page);
  await expect(drawer.getByRole('heading', { level: 2, name: 'npm run build' })).toBeVisible();

  const vp = (await page.locator('.pane-viewport').boundingBox())!;
  const panel = (await page.locator('#workstation-panels').boundingBox())!;
  for (const layer of [runningPopover(page), drawer]) {
    const rect = (await layer.boundingBox())!;
    expect(rect.x).toBeGreaterThanOrEqual(vp.x - 1);
    expect(rect.x + rect.width).toBeLessThanOrEqual(panel.x + 1);
  }

  const heading = drawer.getByRole('heading', { level: 2, name: 'npm run build' });
  expect(await heading.evaluate(node => {
    const r = node.getBoundingClientRect();
    return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.session-running-detail'));
  })).toBe(true);

  const handle = drawer.getByRole('separator', { name: '调整详情高度' });
  const beforeHeight = (await drawer.boundingBox())!.height;
  const edge = (await handle.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2, edge.y - 60, { steps: 4 });
  await page.mouse.up();
  await expect(drawer).toBeVisible();
  expect((await drawer.boundingBox())!.height).toBeGreaterThan(beforeHeight + 40);
  await page.evaluate(() => localStorage.removeItem('polyforge.session-detail-height'));
});

test('in split panes, a confirmation arriving in an unselected left pane does not scroll the focused right pane away', async ({ page, request }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', clientState: { conversationPanel: 'closed' } } })).ok()).toBe(true);
  await signIn(page);
  await page.locator('.shell-rail').getByRole('button', { name: /Pi 历史/ }).first().click();
  const panes = page.locator('.conversation-pane');
  const left = panes.nth(0);
  const right = panes.nth(1);
  await left.getByRole('textbox', { name: '消息', exact: true }).fill('左侧任务');
  await left.getByRole('button', { name: '发送', exact: true }).click();
  await left.locator('summary[aria-label="窗格布局"]').click();
  await left.getByRole('button', { name: '左右分屏', exact: true }).click();
  await right.getByRole('button', { name: '选择会话', exact: true }).click();
  await page.getByRole('dialog', { name: '在当前窗格打开会话' }).getByRole('button', { name: /Claude 历史/ }).click();
  await right.getByRole('textbox', { name: '消息', exact: true }).fill('右侧正在编辑');
  const send = right.getByRole('button', { name: '发送', exact: true });
  await send.focus();
  const snap = () => send.evaluate(node => {
    const r = node.getBoundingClientRect();
    const vp = document.querySelector<HTMLElement>('.pane-viewport')!;
    return {
      x: Math.round(r.left),
      scroll: Math.round(vp.scrollLeft),
      focused: document.activeElement === node,
      hit: node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
    };
  });
  const before = await snap();
  expect(before.focused).toBe(true);
  expect(before.hit).toBe(true);
  const dialog = { id: 'ask-in-left', method: 'confirm', title: '左侧需要确认', message: '是否继续' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog } })).ok()).toBe(true);
  await expect(left.getByText(dialog.title)).toBeAttached();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const after = await snap();
  expect(after.focused).toBe(true);
  expect(after.hit).toBe(true);
  expect(after.scroll).toBe(before.scroll);
  expect(after.x).toBe(before.x);
});
