// carries: apps/client/src/renderer/SessionRunningList.tsx, apps/client/src/renderer/session-running-detail.css
// On a phone, once per phone width: the state above the composer, a button counting the running sub-agents and tasks,
// takes a finger; its popover stays on the screen and its rows take a finger too.
import { expect, test } from '@playwright/test';
import { emit, open } from './session-quiet.ts';
import { runningButton, runningList } from './running-popover.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('on a phone the state button and its rows take a finger, its popover inside the screen', async ({ page, request }) => {
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const task = (taskId: string, kind: string, label: string) => ({ taskId, kind, label, status: 'running', startedAt: Date.now() - 5_000 });
  for (const item of [task('lane-a', 'agent', '核对 R3 lane A 的交接与门禁记录'), task('build', 'bash', 'npm run build -- --filter client')]) {
    expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: item } })).ok()).toBe(true);
  }
  const toggle = runningButton(page);
  await expect(toggle).toHaveText('运行中 · 2');
  // Its press area: 44 px high (the pill keeps its look).
  const hit = await toggle.evaluate(node => {
    const box = node.getBoundingClientRect();
    const x = box.left + box.width / 2;
    return [box.top - 15, box.bottom + 7].map(y => node.contains(document.elementFromPoint(x, y)));
  });
  expect(hit).toEqual([true, true]);
  const list = await runningList(page);
  const width = page.viewportSize()!.width;
  const popover = (await page.locator('.session-running-popover').boundingBox())!;
  expect(popover.x).toBeGreaterThanOrEqual(0);
  expect(popover.x + popover.width).toBeLessThanOrEqual(width);
  for (const row of await list.getByRole('button').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: test.info().outputPath(`running-popover-${width}.png`) });
});
