// carries: packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/kit/model-controls.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/model-controls.css
// On the desktop (owner 2026-12-04, actions-chips.ts): a message's actions show on hover or keyboard focus, as before;
// the composer's Harness, model and Effort pickers carry no chevron.
import { expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { body, buttons, checkPicker, expectKeyboardReach, expectShown, expectTimes, layout, message, openButler, openNewSession, openThread, shot } from './actions-chips.ts';
import { conversation } from './run-world.ts';

const desktop = { height: 28, width: 0 };

test('at 1280px a message\'s actions show on hover or keyboard focus, the time always', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await openThread(page, request);
  await page.mouse.move(1, 1);
  await shot(page, info, 'actions-idle');
  for (const value of ['第一问', '先查一下', '查完了', '第二问', '第二答']) await expectShown(page, value, false);
  await expectTimes(page);
  for (const value of ['第二问', '第二答', '先查一下']) {
    await body(page, value).hover();
    await expectShown(page, value, true);
  }
  await shot(page, info, 'actions-hover');
  await page.mouse.move(1, 1);
  await expectShown(page, '第二答', false);
  await expectKeyboardReach(page);
});

test('at 1280px a butler\'s input has its sender over the card and its actions under it', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await openButler(page);
  const butler = conversation(page);
  for (const [value, who] of [['缺一条测试，已退回。', '别的步骤'], ['审查还要多久？', '你']] as const) {
    const item = message(butler, value);
    await body(butler, value).scrollIntoViewIfNeeded();
    await page.mouse.move(1, 1);
    await expectShown(butler, value, false);
    await expect(item.locator('.session-input-who')).toHaveText(new RegExp(`^${who}.*\\d\\d:\\d\\d$`));
    const before = await layout(item);
    expect(before.sender.bottom, 'the sender over the card').toBeLessThanOrEqual(before.card.top);
    expect(before.actions.top, 'the actions under the card').toBeGreaterThanOrEqual(before.card.bottom);
    await body(butler, value).hover();
    await expectShown(butler, value, true);
    expect(await layout(item), 'nothing moves').toEqual(before);
  }
  await expect(buttons(butler, '审查还要多久？')).toHaveText(['复制', '从此处编辑']);
  await shot(page, info, 'butler-hover');
});

test('at 1280px the Harness, model and Effort pickers are text without a chevron', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await openThread(page, request);
  await shot(page, info, 'composer');
  const click = (chip: Locator) => chip.click();
  await checkPicker(page, '选择模型', desktop, click);
  await checkPicker(page, '选择 Effort', desktop, click);
  // 权限档 keeps its shield before the text and has no chevron either.
  await expect(page.locator('.session-composer-bar .session-permission svg')).toHaveCount(1);
  await openNewSession(page);
  await checkPicker(page, '选择 Harness', desktop, click);
  await shot(page, info, 'composer-new');
});
