// carries: packages/ui/src/execution/**, packages/ui/src/session/SessionPopover.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/test/butler-fixture.mjs
// The work page's run view at 390 wide: its step settings are read only, the running-step row is touch-size,
// and the step popover stays inside the screen without horizontal overflow.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { expectFinger, iconButton } from './finger-target.ts';
import { cardOf, openPane, routeHistory, shot, stepCell, stepFlyout, wake, world } from './run-world.ts';

const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};
const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
test.describe.configure({ timeout: 90_000 });

test('390 宽的运行视图没有横向溢出，运行行 44 像素、步骤设置只读，步骤浮框不出屏 @phone-390-only', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
      cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] },
    settings: { cells: [], harnessCatalogs: catalogs }, butler: true,
  } })).ok()).toBe(true);
  await routeHistory(page, 'ticket-butler-473', [{ role: 'user', text: wake('step.stalled', { step: 'review' }) }, { role: 'assistant', text: '票管家正在推进。' }]);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(tool(page)).toBeVisible({ timeout: 15_000 });
  const row = { id: 'wi_run473', slug: 'polyforge#473', project: 'polyforge', profile: 'default', status: 'running', goal: '车道改到本地', bundle_name: 'develop', updatedAt: new Date().toISOString() };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 工单' } } }));
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#473/ }).click();
  const { width, height } = page.viewportSize()!;
  const detail = page.getByRole('region', { name: '执行步骤', exact: true });
  await expect(detail.getByRole('tablist', { name: '步骤', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  // The step's 「下一轮」 button and its panel stay inside the card's width; on a phone they only say what is set.
  const review = detail.locator('[data-step="review"]');
  const next = review.getByRole('button', { name: /^下一轮/ });
  await expect(next).toHaveText('下一轮 Opus 5.5 · 思考 高 备用 1');
  await expectFinger(next, { box: 36 });
  await next.tap();
  const panel = review.getByRole('dialog', { name: '下一轮怎么跑' });
  const cardBox = (await detail.locator('.run-step-card').boundingBox())!, panelBox = (await panel.boundingBox())!;
  expect(panelBox.x).toBeGreaterThanOrEqual(cardBox.x);
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
  await expect(panel.locator('.pf-settings-candidates > li')).toHaveCount(2);
  await expect(panel).toContainText('Opus 5.5');
  await expect(panel).toContainText('GLM 5.3');
  await expect(panel).toContainText('手机上的工单页只能看');
  await expect(panel.getByRole('button')).toHaveCount(0);
  await expect(panel.getByRole('switch', { name: '跳过 审查' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(next).toBeFocused();
  const ticket = detail.getByRole('region', { name: '票管家', exact: true });
  const input = ticket.locator('.session-message[data-from="system"]').first();
  await expect(input).toContainText('审查太久没有动静。');
  const more = input.getByRole('button', { name: '看原文' });
  await more.scrollIntoViewIfNeeded();
  expect((await more.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await more.click();
  const copy = input.getByRole('button', { name: '复制', exact: true });
  await expect(copy).toBeVisible();
  await expect(copy).toHaveCSS('opacity', '1');
  expect((await copy.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const running = detail.getByRole('button', { name: /正在运行的步骤/ });
  await running.scrollIntoViewIfNeeded();
  expect((await running.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await running.click();
  const popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  const box = (await popover.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
  expect(await popover.locator('textarea').count()).toBe(0);
  const popClose = popover.getByRole('button', { name: '关闭步骤会话' });
  await expectFinger(popClose, iconButton);
  if (process.env.RUN_VIEW_SHOTS) await page.screenshot({ path: `${process.env.RUN_VIEW_SHOTS}/phone-run-view-popover.png` });
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(detail).toBeVisible();
  await expect(running).toBeFocused();
});

/** Where a part's text starts and ends, and whether it takes one line. */
const textOf = (part: Locator) => part.evaluate(node => {
  const range = document.createRange();
  range.selectNodeContents(node);
  const rects = [...range.getClientRects()].filter(({ width }) => width > 0);
  return { left: rects[0]!.left, top: rects[0]!.top, right: node.getBoundingClientRect().right, lines: new Set(rects.map(({ top }) => Math.round(top))).size };
});

test('on a phone this round and the next one line up', async ({ page }) => {
  const { width } = page.viewportSize()!, box = stepFlyout(page);
  const used = box.locator('.step-flyout-used'), next = box.getByRole('button', { name: /^下一轮/ });
  const started = (session: string, model: string) => ({ kind: 'step.started', step: 'build', session, model });
  const open = async (models: string[], changes: Record<string, unknown>[], status = 'active') => {
    const state = world({ wi: 'wi_a', changes });
    state.dispatch.wi_a!.steps[0]!.effective = models;
    state.runs.wi_a!.run.status = status;
    await openPane(page, state);
    await cardOf(page, 'polyforge#500').tap();
    await stepCell(page, '构建').tap();
    await expect(used).toBeVisible();
  };
  /** Two columns, each with one left edge, and nothing past the screen or on a second line. */
  const linedUp = async () => {
    await expect(next).toBeVisible();
    const usedLabel = await used.evaluate(node => {
      const range = document.createRange();
      range.selectNode(node.firstChild!);
      return range.getBoundingClientRect().left;
    });
    const [usedModel, nextLabel, nextModel] = [await textOf(used.locator('b')), await textOf(next.locator('em').first()), await textOf(next.locator('span'))];
    expect(Math.abs(usedLabel - nextLabel.left), 'the labels').toBeLessThanOrEqual(.5);
    expect(Math.abs(usedModel.left - nextModel.left), 'the models').toBeLessThanOrEqual(.5);
    expect(nextLabel.top).toBeGreaterThan(usedModel.top + 12);
    for (const part of [usedModel, nextLabel, nextModel]) expect(part.lines).toBe(1);
    for (const part of [used, next]) {
      const { x, width: wide } = (await part.boundingBox())!;
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x + wide).toBeLessThanOrEqual(width - 12);
    }
    await expectFinger(next, { box: 36 });
  };

  const opus = 'claude:claude-opus-5-5:high', long = 'pi:zai/a-model-with-a-name-far-too-long-for-the-screen-of-any-phone:high';
  await open([opus, 'pi:zai/glm-5.3:medium', 'pi:zai/glm-5.3:low'], [started('step-review', opus)]);
  await linedUp();
  // The only round is named at the end of its line.
  const round = box.getByText('第 1 轮', { exact: true });
  const [roundText, usedText] = [await textOf(round), await textOf(used.locator('b'))];
  expect(Math.abs(roundText.top - usedText.top)).toBeLessThanOrEqual(1);
  expect(roundText.left).toBeGreaterThan(usedText.right);
  await shot(page, 'RUN_SHOTS', `phone-${width}-one-round`);
  await next.tap();
  await expect(box.getByRole('dialog', { name: '下一轮怎么跑' })).toBeVisible();

  await open([long, opus, opus], [started('step-review', long)]);
  await linedUp();
  for (const name of [used.locator('b'), next.locator('span')]) expect(await name.evaluate(node => node.scrollWidth - node.clientWidth), 'cut with an ellipsis').toBeGreaterThan(0);
  for (const kept of [round, next.locator('em').last(), next.locator('svg')]) {
    const { x, width: wide } = (await kept.boundingBox())!;
    expect(x + wide).toBeLessThanOrEqual(width - 12);
  }
  await expect(next.locator('em').last()).toHaveText('备用 2');
  await shot(page, 'RUN_SHOTS', `phone-${width}-long-name`);

  const again = [{ kind: 'step.handed_off', session: 'step-build-1' }, { kind: 'decision', action: 'next', target: 'review', why: '进入审查' }, { kind: 'step.started', step: 'review', session: 'step-r-1' },
    { kind: 'step.handed_off', session: 'step-r-1' }, { kind: 'decision', action: 'rework', target: 'build', why: '有阻断问题' }, started('step-review', opus)];
  await open([opus], [started('step-build-1', opus), ...again]);
  await linedUp();
  const rounds = (await box.getByRole('group', { name: '看哪一轮' }).boundingBox())!;
  expect(rounds.y + rounds.height).toBeLessThanOrEqual((await used.boundingBox())!.y + 6);
  await shot(page, 'RUN_SHOTS', `phone-${width}-two-rounds`);

  await open([opus], [started('step-review', opus), { kind: 'step.handed_off', session: 'step-review' }], 'done');
  await expect(next).toHaveCount(0);
  expect((await box.locator('.step-flyout-model').boundingBox())!.height, 'one line is left').toBeLessThanOrEqual(24);
  await shot(page, 'RUN_SHOTS', `phone-${width}-no-next`);
});
