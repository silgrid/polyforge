// carries: packages/ui/src/kit/mobile-shell.ts, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningDetail.tsx, packages/ui/src/session/session-running-detail.css, packages/ui/src/session/session-view.css, packages/ui/src/kit/SessionIcon.tsx
// On a phone, once per phone width: the 「后台 N」 button beside the state above the composer, shown while sub-agents or
// tasks run, takes a finger; its popover, as wide as the message box, stays on the screen, its rows one under another and
// a finger high, and under a row's detail, whose head puts the name and 关闭 over the state and 定位.
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { button, expectFinger, expectTaps, iconButton } from './finger-target.ts';
import { emit, open } from './session-quiet.ts';
import { runningButton, runningList } from './running-popover.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

/** seed-claude running, with a sub-agent and a task in the background. */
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

/** Whether presses 15 px above and 7 px below the 后台 pill reach it: its press area is 44 px high (the pill keeps its look). */
const pressArea = (page: Page) => runningButton(page).evaluate(node => {
  const box = node.getBoundingClientRect();
  const x = box.left + box.width / 2;
  return [box.top - 15, box.bottom + 7].map(y => node.contains(document.elementFromPoint(x, y)));
});

/** The popover inside the screen, each of its rows a finger high. */
async function popoverFits(page: Page) {
  const list = await runningList(page);
  const width = page.viewportSize()!.width;
  const popover = (await page.locator('.session-running-popover').boundingBox())!;
  expect(popover.x).toBeGreaterThanOrEqual(0);
  expect(popover.x + popover.width).toBeLessThanOrEqual(width);
  for (const row of await list.getByRole('button').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  return list;
}

test('on a phone the 后台 button and its rows take a finger, its popover inside the screen', async ({ page, request }) => {
  await twoInBackground(page, request);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(runningButton(page)).toHaveText('后台 2');
  await expect.poll(() => pressArea(page)).toEqual([true, true]);
  await popoverFits(page);
  await page.screenshot({ path: test.info().outputPath(`running-popover-${page.viewportSize()!.width}.png`) });
});

test('on a phone an idle session with two background tasks shows 空闲 and 后台 2, the 后台 button takes a finger', async ({ page, request }) => {
  await twoInBackground(page, request);
  await expect(runningButton(page)).toHaveText('后台 2');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(runningButton(page)).toHaveText('后台 2');
  await expect(page.getByRole('button', { name: '后台：2 个子 Agent 或任务在运行', exact: true })).toBeVisible();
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

test('on a phone the list is as wide as the message box, one row a line; a detail opens over it, another row switches it', async ({ page, request }) => {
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
  await rows.nth(3).tap();
  await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('npm run job-4');
  await drawer.getByRole('button', { name: '关闭详情' }).tap();
  await expect(drawer).toHaveCount(0);
  await expect(rows.nth(3)).toBeFocused();
  await runningButton(page).tap();
  await expect(list).toHaveCount(0);
});

test('on a phone a detail\'s head is two lines, 关闭 over 定位, a finger tells them apart', async ({ page, request }) => {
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
    expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', log: 'ok\n',
      task: { ...item, status: 'running', toolKey, detail: item.kind === 'agent' ? 'transcript' : 'output' } } })).ok()).toBe(true);
  }
  await expect(runningButton(page)).toHaveText('后台 4');
  for (const { label, kind } of cases) {
    await (await runningList(page)).getByRole('button', { name: label }).tap();
    const drawer = page.getByRole('dialog', { name: kind === 'agent' ? '子 Agent 详情' : '后台任务详情' });
    const head = drawer.locator('.session-running-detail-head');
    const [name, close, jump] = [head.getByRole('heading', { level: 2 }), head.getByRole('button', { name: '关闭详情' }), head.getByRole('button', { name: '定位' })];
    const stop = head.getByRole('button', { name: '停止' });
    await expect(name).toHaveText(label);
    await expect(stop).toHaveCount(kind === 'agent' ? 0 : 1);
    const buttons = kind === 'agent' ? [close, jump] : [close, stop, jump];
    const box = async (part: typeof name) => (await part.boundingBox())!;
    const [heading, x, there] = [await box(name), await box(close), await box(jump)];
    const middle = (part: typeof x) => part.y + part.height / 2;
    // The first line: the name (a command's first of up to three), 关闭 at its right.
    expect(heading.y).toBeLessThan(middle(x));
    expect(heading.y + heading.height).toBeGreaterThan(middle(x));
    expect(heading.x + heading.width).toBeLessThanOrEqual(x.x);
    // The second: kind, state, time and the buttons, 定位 under 关闭, 停止 before it.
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
  await page.addInitScript(() => {
    const own = window as unknown as { back: () => boolean };
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({ platform: 'android', version: '0.1.0-test',
      onBack(listener: () => boolean) { own.back = listener; return () => undefined; } }) });
  });
  await twoInBackground(page, request);
  const task = { taskId: 'serve', kind: 'bash', label: 'npm run serve', status: 'running', startedAt: Date.now(), detail: 'output' };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task, log: 'ok\n' } })).ok()).toBe(true);
  const back = () => page.evaluate(() => (window as unknown as { back: () => boolean }).back());
  const list = await runningList(page);
  await list.getByRole('button', { name: /npm run serve/ }).tap();
  const drawer = page.getByRole('dialog', { name: '后台任务详情' });
  await expect(drawer).toBeVisible();
  expect(await back()).toBe(true);
  await expect(drawer).toHaveCount(0);
  await expect(list).toBeVisible();
  expect(await back()).toBe(true);
  await expect(list).toHaveCount(0);
  await expect(page.locator('.shell-rail.is-open')).toHaveCount(0);
  expect(await back()).toBe(true);
  await expect(page.locator('.shell-rail.is-open')).toHaveCount(1);
});
