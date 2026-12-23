// carries: packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/session-running-detail.css, packages/ui/src/session/session-view.css
// On a phone, once per phone width: the 「后台 N」 button beside the state above the composer, shown while sub-agents or
// tasks run, takes a finger; its popover stays on the screen and its rows take a finger too.
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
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
