// carries: apps/desktop/src/renderer/SessionMessage.tsx, apps/desktop/src/renderer/SessionModelControls.tsx, apps/desktop/src/renderer/session-view.css, apps/desktop/src/renderer/session-model-controls.css
// On a phone (actions-chips.ts), picker geometry, quiet row height and hidden button hit position run at each width, in the browser and
// in the Android and iPhone apps' shells: a message's actions are hidden as on the desktop; a tap on the message shows
// them, a second tap or a tap elsewhere hides them, keyboard focus still shows them. A time within ten minutes of the
// last one shown is quiet: its row takes no line at rest and the tap shows it (polyforge#318). The pickers carry no chevron.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { actions, body, buttons, checkPicker, expectKeyboardReach, expectShown, expectTimes, openNewSession, openThread, phoneApp,
  shot } from './actions-chips.ts';

// The meta row's start, clear of its buttons (the state, 总结).
const elsewhere = (page: Page) => ({ tap: () => page.locator('.session-meta').tap({ position: { x: 4, y: 4 } }) });
const touch = { height: 30, width: 44 };

for (const shell of ['browser', 'android', 'ios'] as const) {
  test(`${shell}: a tap on a message shows its actions, a second tap or a tap elsewhere hides them @phone-390-only`, async ({ page, request }, info) => {
    const forks: unknown[] = [];
    await page.route(/\/api\/agent\/seed-pi$/, route => {
      if (route.request().postDataJSON()?.type === 'fork') forks.push(route.request().postDataJSON());
      return route.fallback();
    });
    if (shell !== 'browser') await phoneApp(page, shell);
    await openThread(page, request);
    if (shell !== 'browser') await expect(page.locator('html')).toHaveAttribute('data-shell', shell);
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches), 'a phone has no hover').toBe(true);
    if (shell === 'android') await shot(page, info, 'actions-idle');

    // Hidden at first, as on the desktop, and a hidden button takes no tap; the first time stays, the others are quiet.
    for (const value of ['第一问', '先查一下', '查完了', '第二问', '第二答']) await expectShown(page, value, false, true);
    await expectTimes(page, true);

    // A tap on the prompt shows its row only, its time too; a second tap hides it.
    await body(page, '第二问').tap();
    await expectShown(page, '第二问', true);
    await expect(actions(page, '第二问').locator('time')).toBeVisible();
    for (const value of ['第一问', '查完了', '第二答']) await expectShown(page, value, false, true);
    if (shell === 'android') await shot(page, info, 'actions-tapped');
    await body(page, '第二问').tap();
    await expectShown(page, '第二问', false, true);

    // A tap on another message moves the row there; a tap elsewhere hides it.
    await body(page, '第二问').tap();
    await body(page, '第二答').tap();
    await expectShown(page, '第二答', true);
    await expectShown(page, '第二问', false, true);
    await elsewhere(page).tap();
    await expectShown(page, '第二答', false, true);

    // The reply before a turn's answer: its floating 复制 the same way.
    await body(page, '先查一下').tap();
    await expectShown(page, '先查一下', true);
    await elsewhere(page).tap();
    await expectShown(page, '先查一下', false, true);

    // A tap where the hidden 新会话 sits shows its row and presses nothing; the shown buttons work on the next tap.
    const fork = actions(page, '第一问').getByRole('button', { name: '新会话', exact: true });
    const at = (await fork.boundingBox())!;
    await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
    await expectShown(page, '第一问', true);
    expect(forks).toEqual([]);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await actions(page, '第一问').getByRole('button', { name: '复制', exact: true }).tap();
    await expect(actions(page, '第一问').getByRole('button', { name: '已复制', exact: true })).toBeVisible();
    await expectShown(page, '第一问', true);
    await elsewhere(page).tap();
    await expect(actions(page, '第一问').getByRole('button', { name: '复制', exact: true })).toBeAttached();
    await expectShown(page, '第一问', false, true);

    // Keyboard focus (a phone with a keyboard) shows the focused button's row, and Tab reaches every button.
    await expectKeyboardReach(page);
    await elsewhere(page).tap();
    await expect.poll(() => buttons(page, '第二问').first().evaluate(el => el === document.activeElement)).toBe(false);
    await expectShown(page, '第二问', false, true);
  });

  test(`${shell}: the hidden action's position takes a finger, not a tap on its button`, async ({ page, request }) => {
    const forks: unknown[] = [];
    await page.route(/\/api\/agent\/seed-pi$/, route => {
      if (route.request().postDataJSON()?.type === 'fork') forks.push(route.request().postDataJSON());
      return route.fallback();
    });
    if (shell !== 'browser') await phoneApp(page, shell);
    await openThread(page, request);
    await expectTimes(page, true);
    const fork = actions(page, '第一问').getByRole('button', { name: '新会话', exact: true });
    const at = (await fork.boundingBox())!;
    await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
    await expectShown(page, '第一问', true);
    expect(forks).toEqual([]);
  });

  test(`${shell}: the Harness, model and Effort pickers are text without a chevron`, async ({ page, request }, info) => {
    if (shell !== 'browser') await phoneApp(page, shell);
    await openThread(page, request);
    if (shell === 'android') await shot(page, info, 'composer');
    const tap = (chip: Locator) => chip.tap();
    await checkPicker(page, '选择模型', touch, tap);
    await checkPicker(page, '选择 Effort', touch, tap);
    await expect(page.locator('.session-composer-bar .session-permission svg')).toHaveCount(1);
    await openNewSession(page);
    await checkPicker(page, '选择 Harness', touch, tap);
    if (shell === 'android') await shot(page, info, 'composer-new');
  });
}
