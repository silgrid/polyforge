// carries: packages/ui/src/session/SessionQuestions.tsx, packages/ui/src/session/session-questions.css, packages/ui/src/session/session-view.css, packages/ui/src/kit/mobile-shell.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fakeAndroidApp } from './fake-bridges.ts';
import { button as finger, expectFinger, expectTaps } from './finger-target.ts';
import { openPhoneApp } from './phone-fixture.ts';
import { ask, boxOf, button, card, expectLastRow, long, one, openTurn, option, other, own, send, startTurn, three } from './session-questions-fixture.ts';

const box = (page: Page) => page.locator('.session-composer-box');
const whole = (page: Page) => card(page).evaluate(node => node.parentElement!.scrollHeight - node.parentElement!.clientHeight);

test('a card of three questions is seen whole over the composer; every choice is 38px to the touch, the buttons beside the last', async ({ page, request }) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 800 });
  await openTurn(page, request);
  for (const questions of [three, one]) {
    await ask(page, request, questions);
    expect(await whole(page)).toBe(0);
    await expect(card(page)).toBeInViewport({ ratio: 1 });
    await expect(box(page)).toBeInViewport({ ratio: 1 });
    const choices = await card(page).locator('.session-dialog-option:visible').all();
    expect(choices).toHaveLength(4);
    for (const choice of choices) await expectFinger(choice, { box: 38 });
    await expectTaps(choices, 38);
    await expectFinger(button(page, '取消答复'), finger);
    await expectTaps([button(page, '取消答复')], 38);
    await expectLastRow(page, other(page));
  }
  await page.route(/\/api\/agent\/seed-claude$/, route => route.request().postDataJSON()?.type === 'extension_ui_response'
    ? route.fulfill({ json: { success: true, data: null } }) : route.fallback());
  await option(page, '跑完整检查').tap();
  await expect(card(page).getByText('已提交答复，等待主机确认。')).toBeVisible();
  await expectLastRow(page, other(page), '已提交答复，等待主机确认。');
});

test('「其他…」 opens a field at least 200px wide, the buttons on the next line when there is no room beside it', async ({ page, request }) => {
  await openTurn(page, request);
  await ask(page, request, three);
  await other(page).tap();
  const [field, cancel] = [await boxOf(own(page)), await boxOf(button(page, '取消答复'))];
  expect(field.width).toBeGreaterThanOrEqual(200);
  expect(cancel.y).toBeGreaterThanOrEqual(field.y + field.height);
});

test('turned sideways every choice is still 38px to the touch @phone-390-only', async ({ page, request }) => {
  await fakeAndroidApp(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await openTurn(page, request);
  await ask(page, request, three);
  const choices = await card(page).locator('.session-dialog-option:visible').all();
  expect(choices).toHaveLength(4);
  for (const choice of choices) {
    await choice.evaluate(node => node.scrollIntoView({ block: 'center' }));
    await expectFinger(choice, { box: 38 });
    await expectTaps([choice], 38);
  }
  await expectLastRow(page, other(page));
});

test('with four long names, the tab of the question reached scrolls into view', async ({ page, request }) => {
  await openTurn(page, request);
  await ask(page, request, long);
  const last = card(page).getByRole('tab').last();
  await expect(last).not.toBeInViewport({ ratio: 1 });
  for (let n = 0; n < 3; n++) await option(page, '第 1 种做法').tap();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 1 });
});

for (const height of [800, 700]) test(`over the keyboard the tabs, the field and the buttons are all in reach (${height} high) @phone-390-only`, async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height });
  await openPhoneApp(page);
  await startTurn(page);
  const keyboard = async (size: number) => {
    await page.evaluate(value => (window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } }).polyforgeAndroid
      .onmessage({ data: JSON.stringify({ t: 'keyboard', height: value }) }), size);
    await expect.poll(async () => (await boxOf(page.locator('.session-composer-bar'))).y).toBeLessThan(height - size);
    await page.waitForTimeout(600);
  };
  for (const questions of [three, one]) {
    await ask(page, request, questions);
    if (questions === three) await card(page).getByRole('tab', { name: '检查' }).tap();
    await other(page).tap();
    await keyboard(300);
    await own(page).fill('真手机上看');
    const seen = [...questions === three ? [card(page).getByRole('tab', { selected: true })] : [], own(page), send(page)];
    const boxes = await Promise.all(seen.map(boxOf));
    for (const [index, target] of seen.entries()) {
      const { y, height: tall } = boxes[index]!;
      expect(y + tall, `${target}`).toBeLessThanOrEqual(height - 300);
      if (index) expect(y).toBeGreaterThanOrEqual(boxes[index - 1]!.y + boxes[index - 1]!.height);
      expect(await target.evaluate(node => {
        const { left, top, width, height } = node.getBoundingClientRect();
        return [2, height - 2].every(down => node.contains(document.elementFromPoint(left + width / 2, top + down)));
      }), `${target} is not covered`).toBe(true);
    }
    expect(await box(page).evaluate(node => node.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height - 300);
    await keyboard(0);
  }
});

test('a phone on its side still reaches the field and the button over the keyboard @phone-390-only', async ({ page, request }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await openPhoneApp(page);
  await startTurn(page);
  await ask(page, request, one);
  await other(page).tap();
  await page.evaluate(() => (window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } }).polyforgeAndroid
    .onmessage({ data: JSON.stringify({ t: 'keyboard', height: 200 }) }));
  for (const target of [own(page), send(page)]) await expect.poll(() => target.evaluate(node => {
    const { left, top, width, height, bottom } = node.getBoundingClientRect();
    return bottom <= innerHeight - 200 && node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }), `${target}`).toBe(true);
});
