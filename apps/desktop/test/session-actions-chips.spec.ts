// carries: apps/desktop/src/renderer/SessionMessage.tsx, apps/desktop/src/renderer/SessionModelControls.tsx, apps/desktop/src/renderer/session-view.css, apps/desktop/src/renderer/session-model-controls.css
// On the desktop (owner 2026-12-04, actions-chips.ts): a message's actions show on hover or keyboard focus, as before;
// the composer's Harness, model and Effort pickers carry no chevron.
import { expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { body, checkPicker, expectKeyboardReach, expectShown, expectTimes, openNewSession, openThread, shot } from './actions-chips.ts';

const desktop = { height: 28, width: 0 };

for (const width of [1280, 1440]) {
  test(`at ${width}px a message's actions show on hover or keyboard focus, the time always`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 860 });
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

  test(`at ${width}px the Harness, model and Effort pickers are text without a chevron`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 860 });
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
}
