// carries: packages/ui/src/kit/mobile-shell.ts, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningDetail.tsx, packages/ui/src/session/session-running-detail.css, packages/ui/src/session/session-view.css, packages/ui/src/kit/SessionIcon.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { button, expectFinger, expectTaps, iconButton } from './finger-target.ts';
import { emit, open } from './session-quiet.ts';
import { runningButton, runningList } from './running-popover.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

async function twoInBackground(page: Page, request: APIRequestContext) {
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const task = (taskId: string, kind: string, label: string) => ({ taskId, kind, label, status: 'running', startedAt: Date.now() - 5_000 });
  for (const item of [task('lane-a', 'agent', '核对 R3 lane A 的交接与门禁记录'), task('build', 'bash', 'npm run build -- --filter client')]) {
    expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: item } })).ok()).toBe(true);
  }
}

const pressArea = (page: Page) => runningButton(page).evaluate(node => {
  const box = node.getBoundingClientRect();
  const x = box.left + box.width / 2;
  return [box.top - 15, box.bottom + 7].map(y => node.contains(document.elementFromPoint(x, y)));
});

async function popoverFits(page: Page) {
  const list = await runningList(page);
  const width = page.viewportSize()!.width;
  const popover = (await page.locator('.session-running-popover').boundingBox())!;
  expect(popover.x).toBeGreaterThanOrEqual(0);
  expect(popover.x + popover.width).toBeLessThanOrEqual(width);
  for (const row of await list.getByRole('button').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  return list;
}

test('on a phone an idle session with two background tasks shows 空闲 and 后台 2, the 后台 button takes a finger', async ({ page, request }) => {
  await twoInBackground(page, request);
  await expect(runningButton(page)).toHaveText('后台 2');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(runningButton(page)).toHaveText('后台 2');
  await expect(page.getByRole('button', { name: '后台：2 个子 agent、任务或工作流在运行', exact: true })).toBeVisible();
  await expect.poll(() => pressArea(page)).toEqual([true, true]);
  const list = await popoverFits(page);
  await expect(list.getByRole('listitem')).toHaveCount(2);
});

test('on a phone a long timer keeps the list inside the screen', async ({ page, request }) => {
  await twoInBackground(page, request);
  const task = { taskId: 'cron-1', kind: 'cron', label: `看一下发布结果，再把 https://example.invalid/${'very-long-'.repeat(12)} 里的数字抄下来`, status: 'running',
    nextAt: Date.now() + 3 * 86_400_000 };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task } })).ok()).toBe(true);
  await expect(runningButton(page)).toHaveText('后台 3');
  const list = await popoverFits(page);
  const timer = list.getByRole('listitem').last();
  await expect(timer).toContainText('等待中');
  const box = (await timer.boundingBox())!;
  for (const part of ['kind', 'state', 'time']) {
    const inner = (await timer.locator(`.session-running-${part}`).boundingBox())!;
    expect(inner.x, part).toBeGreaterThanOrEqual(box.x);
    expect(inner.x + inner.width, part).toBeLessThanOrEqual(box.x + box.width);
  }
  const popover = page.locator('.session-running-popover');
  expect(await popover.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test('on a phone the list is as wide as the message box, one row a line; a detail closed leads back to its row, and another opens', async ({ page, request }) => {
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await open(page, /^Pi 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-pi');
  for (const n of [1, 2, 3, 4]) {
    const task = { taskId: `job-${n}`, kind: 'bash', label: `npm run job-${n}`, status: 'running', startedAt: Date.now() - 9_000 + n * 1_000, detail: 'output' };
    expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task, log: 'line\n'.repeat(200) } })).ok()).toBe(true);
  }
  await expect(runningButton(page)).toHaveText('后台 4');
  const list = await popoverFits(page);
  const popover = page.locator('.session-running-popover');
  const [box, message] = [(await popover.boundingBox())!, (await page.locator('.session-composer-box').last().boundingBox())!];
  expect(Math.abs(box.x - message.x)).toBeLessThan(1);
  expect(Math.abs(box.width - message.width)).toBeLessThan(1);
  expect(await popover.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  const rows = list.getByRole('button');
  const tops = await Promise.all((await rows.all()).map(async row => (await row.boundingBox())!.y));
  expect(new Set(tops).size).toBe(4);

  const drawer = page.getByRole('dialog', { name: '后台任务详情' });
  await rows.nth(0).tap();
  await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('npm run job-1');
  await drawer.getByRole('button', { name: '关闭详情' }).tap();
  await expect(rows.nth(0)).toBeFocused();
  await rows.nth(3).tap();
  await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('npm run job-4');
  await drawer.getByRole('button', { name: '关闭详情' }).tap();
  await expect(drawer).toHaveCount(0);
  await expect(rows.nth(3)).toBeFocused();
  await runningButton(page).tap();
  await expect(list).toHaveCount(0);
});

const details = [
  { name: '子 agent 详情', task: { taskId: 'helper', kind: 'agent', label: '核对交接记录', detail: 'transcript', steerable: true },
    transcript: { messages: [{ role: 'user', content: '核对三处说明' }, { role: 'assistant', content: '看完第一处。' }] } },
  { name: '后台任务详情', task: { taskId: 'build', kind: 'bash', label: 'npm run build', detail: 'output' }, log: 'line\n'.repeat(200) },
];

async function openDetails(page: Page, request: APIRequestContext) {
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await open(page, /^Pi 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-pi');
  for (const { task, transcript, log } of details) {
    const data = { id: 'seed-pi', task: { ...task, status: 'running', startedAt: Date.now() - 9_000 }, transcript, log };
    expect((await request.post('/__fixture/background', { data })).ok()).toBe(true);
  }
  await expect(runningButton(page)).toHaveText('后台 2');
}

const edges = (part: Locator) => part.evaluate(node => {
  const { top, right, bottom, left } = node.getBoundingClientRect();
  return { top: Math.round(top), right: Math.round(right), bottom: Math.round(bottom), left: Math.round(left) };
});
const onTop = (part: Locator) => part.evaluate(node => {
  const { x, y, width, height } = node.getBoundingClientRect();
  return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
});
const below = async (page: Page) => (await edges(page.locator('.pane-tabbar'))).bottom;
const asks = async (request: APIRequestContext) => {
  const dialog = { id: 'ask-1', method: 'confirm', title: '要删除旧构建目录吗？', message: '会删 3 个目录' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog } })).ok()).toBe(true);
};

for (const tag of ['', ' @phone-390-only']) test(`a detail covers all below the session tabs, list and message box too, and gives them back closed${tag}`, async ({ page, request }) => {
  await openDetails(page, request);
  const { width, height } = page.viewportSize()!;
  for (const { name, task } of details) {
    const item = (await runningList(page)).getByRole('button', { name: task.label });
    await item.tap();
    const drawer = page.getByRole('dialog', { name });
    await expect.poll(() => edges(drawer)).toEqual({ top: await below(page), right: width, bottom: height, left: 0 });
    const message = page.getByLabel('消息', { exact: true });
    for (const covered of [item, message]) expect(await onTop(covered)).toBe(false);
    await drawer.getByRole('button', { name: '关闭详情' }).tap();
    await expect(drawer).toHaveCount(0);
    await expect(item).toBeFocused();
    for (const back of [item, message]) expect(await onTop(back)).toBe(true);
  }
});

const raiseKeyboard = (page: Page, cover: number) => page.evaluate(cover => {
  Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => innerHeight - cover });
  visualViewport!.dispatchEvent(new Event('resize'));
}, cover);

for (const tag of ['', ' @phone-390-only']) test(`over the keyboard the detail ends above it with its message box in sight${tag}`, async ({ page, request }) => {
  await openDetails(page, request);
  await (await runningList(page)).getByRole('button', { name: '核对交接记录' }).tap();
  const drawer = page.getByRole('dialog', { name: '子 agent 详情' });
  const field = drawer.getByRole('textbox', { name: '插话内容' });
  await field.tap();
  const { height } = page.viewportSize()!, top = await below(page);
  for (const cover of [300, 0]) {
    await raiseKeyboard(page, cover);
    await expect.poll(async () => (await edges(drawer)).bottom).toBe(height - cover);
    expect((await edges(drawer)).top).toBe(top);
    expect((await edges(field)).bottom).toBeLessThan(height - cover);
    await expect(field).toBeFocused();
  }
});

for (const tag of ['', ' @phone-390-only']) test(`a question stays in reach below an open detail, and below one opened after it${tag}`, async ({ page, request }) => {
  await openDetails(page, request);
  const row = async () => (await runningList(page)).getByRole('button', { name: '核对交接记录' });
  await (await row()).tap();
  const drawer = page.getByRole('dialog', { name: '子 agent 详情' }), question = page.locator('.session-dialog');
  const allow = question.getByRole('button', { name: '允许一次', exact: true });
  await asks(request);
  await expect(question).toBeVisible();
  const reached = async () => {
    await expect.poll(async () => (await edges(drawer)).bottom <= (await edges(question)).top).toBe(true);
    expect((await edges(drawer)).top).toBe(await below(page));
    expect(await onTop(allow)).toBe(true);
  };
  await reached();
  await drawer.getByRole('button', { name: '关闭详情' }).tap();
  await (await row()).tap();
  await reached();
  await drawer.getByRole('textbox', { name: '插话内容' }).tap();
  await raiseKeyboard(page, 300);
  await expect.poll(async () => (await edges(question)).bottom).toBeLessThan(page.viewportSize()!.height - 300);
  await reached();
  await allow.tap();
  await expect(question).toHaveCount(0);
});

test('in the app the detail makes room as the keyboard starts to rise, its message box in sight @phone-390-only', async ({ page, request }) => {
  await fakeAndroidApp(page, () => ({
    onKeyboard(listener: (px: number) => void) {
      Object.assign(window, { testKeyboard: listener });
    },
  }));
  await openDetails(page, request);
  await (await runningList(page)).getByRole('button', { name: '核对交接记录' }).tap();
  const drawer = page.getByRole('dialog', { name: '子 agent 详情' });
  const field = drawer.getByRole('textbox', { name: '插话内容' });
  await field.tap();
  const { height } = page.viewportSize()!;
  for (const cover of [300, 0]) {
    await page.evaluate(async cover => {
      (window as unknown as { testKeyboard: (px: number) => void }).testKeyboard(cover);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, cover);
    expect((await edges(drawer)).bottom).toBe(height - cover);
    expect((await edges(field)).bottom).toBeLessThan(height - cover);
    await expect(field).toBeFocused();
  }
});

test('above the bar at the foot of the screen the detail ends where the message box does, the bar in its colour @phone-390-only', async ({ page, request }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34, bottomMax: 34 } });
  await openDetails(page, request);
  await (await runningList(page)).getByRole('button', { name: '核对交接记录' }).tap();
  const drawer = page.getByRole('dialog', { name: '子 agent 详情' });
  await expect.poll(async () => (await edges(drawer)).bottom).toBe(page.viewportSize()!.height - 34);
  const bar = await page.locator('.app-shell').evaluate(shell => getComputedStyle(shell, '::after').backgroundColor);
  await expect(drawer).toHaveCSS('background-color', bar);
});

for (const tag of ['', ' @phone-390-only']) test(`the phone detail fits the model and keeps 关闭 over 定位${tag}`, async ({ page, request }) => {
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const cases = [
    { taskId: 'agent-short', kind: 'agent', label: '查手机上更新主机的可行性', profile: 'general-purpose', startedAt: Date.now() - 199_000 },
    { taskId: 'agent-long', kind: 'agent', label: '对照以前的决定逐条核实手机上更新主机的做法，再写成一页说明', profile: 'a-very-long-custom-profile-name-of-this-project', startedAt: Date.now() - 45_240_000 },
    { taskId: 'task-short', kind: 'bash', label: 'npm run build', startedAt: Date.now() - 5_000 },
    { taskId: 'task-long', kind: 'bash', label: `bash tools/gate/gate.sh --profile dev --out /srv/${'scratch/'.repeat(24)}`, startedAt: Date.now() - 45_240_000 },
  ];
  for (const [n, { profile, ...item }] of cases.entries()) {
    const toolKey = `00000000-0000-4000-8000-${String(700 + n).padStart(12, '0')}`;
    if (profile) await emit(request, 'seed-claude', { type: 'tool_execution_start', toolCallId: item.taskId, toolName: 'Agent', toolKey,
      args: { description: item.label, subagent_type: profile } });
    const lastReply = { model: { id: 'a-long-model-name-for-the-mobile-panel' }, effort: 'high' };
    const transcript = profile ? { lastReply, messages: [{ role: 'assistant', content: '完成' }] } : undefined;
    expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', transcript,
      log: 'ok\n',
      task: { ...item, status: 'running', toolKey, detail: item.kind === 'agent' ? 'transcript' : 'output' } } })).ok()).toBe(true);
  }
  await expect(runningButton(page)).toHaveText('后台 4');
  for (const { label, kind } of cases) {
    await (await runningList(page)).getByRole('button', { name: label }).tap();
    const drawer = page.getByRole('dialog', { name: kind === 'agent' ? '子 agent 详情' : '后台任务详情' });
    const head = drawer.locator('.session-running-detail-head');
    const [name, close, jump] = [head.getByRole('heading', { level: 2 }), head.getByRole('button', { name: '关闭详情' }), head.getByRole('button', { name: '定位' })];
    const stop = head.getByRole('button', { name: '停止' });
    if (kind === 'agent') {
      const model = head.locator('.session-running-detail-model');
      await expect(model).toBeInViewport({ ratio: 1 });
      await expect(model).toHaveText('a-long-model-name-for-the-mobile-panel · 高');
      expect(await head.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await expect(name).toHaveText(label);
    await expect(stop).toHaveCount(kind === 'agent' ? 0 : 1);
    const buttons = kind === 'agent' ? [close, jump] : [close, stop, jump];
    const box = async (part: typeof name) => (await part.boundingBox())!;
    const [heading, x, there] = [await box(name), await box(close), await box(jump)];
    const middle = (part: typeof x) => part.y + part.height / 2;
    expect(heading.y).toBeLessThan(middle(x));
    expect(heading.y + heading.height).toBeGreaterThan(middle(x));
    expect(heading.x + heading.width).toBeLessThanOrEqual(x.x);
    for (const part of ['kind', 'status', 'time']) expect(Math.abs(middle(await box(head.locator(`.session-running-detail-${part}`))) - middle(there)), part).toBeLessThan(2);
    expect(there.y).toBeGreaterThanOrEqual(Math.max(x.y + x.height, heading.y + heading.height));
    expect(Math.abs(x.x + x.width - there.x - there.width)).toBeLessThan(1);
    if (kind !== 'agent') {
      expect(Math.abs(middle(await box(stop)) - middle(there))).toBeLessThan(1);
      expect((await box(stop)).x + (await box(stop)).width).toBeLessThanOrEqual(there.x);
    }
    expect(await head.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await expectFinger(close, iconButton);
    for (const action of buttons.slice(1)) await expectFinger(action, button);
    await expectTaps(buttons, 44);
    await close.tap();
    await expect(drawer).toHaveCount(0);
  }
});

test('in the app a back press closes the detail first, then the list, then opens the drawer @phone-390-only', async ({ page, request }) => {
  await fakeAndroidApp(page);
  await twoInBackground(page, request);
  const task = { taskId: 'serve', kind: 'bash', label: 'npm run serve', status: 'running', startedAt: Date.now(), detail: 'output' };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task, log: 'ok\n' } })).ok()).toBe(true);
  const list = await runningList(page);
  await list.getByRole('button', { name: /npm run serve/ }).tap();
  const drawer = page.getByRole('dialog', { name: '后台任务详情' });
  await expect(drawer).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(drawer).toHaveCount(0);
  await expect(list).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(list).toHaveCount(0);
  await expect(page.locator('.shell-rail.is-open')).toHaveCount(0);
  expect(await pressBack(page)).toBe(true);
  await expect(page.locator('.shell-rail.is-open')).toHaveCount(1);
});
