// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-markdown.css, packages/ui/src/session/session-tools.css
// The session reads as pi-web does (owner 2026-12-03, final): messages across the whole session width, the prompt a
// light teal block on the right, the reply without an avatar under a small 「harness/模型」 line, the process a plain
// summary line, tool cards in pi-web's tone, pi-web's tables, and 复制 / 从此处编辑 / 新会话 on hover while the time
// stays. Values: pi-web 0.2.4 measured (lanes/D26-dist/SESS/piweb-ref/measured.md), mist theme for the prompt block.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fontSize, fontWeight, screens } from './screens.ts';
import { openLookSession, scrollThread } from './session-look-fixture.ts';

const style = (locator: Locator, property: string) => locator.evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property);
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });

test.use({ viewport: { width: 1440, height: 900 } });

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('the prompt is a light teal block on the right, the reply runs the whole column under a small harness/model line', async ({ page, request }) => {
    await openLookSession(page, request);
    await scrollThread(page, 'top');
    const prompt = thread(page).locator('.session-message[data-role="user"] .session-message-body').first();
    expect(await style(prompt, 'background-color')).toBe('rgb(224, 239, 235)');
    expect(await style(prompt, 'border-top-color')).toBe('rgba(59, 130, 246, 0.2)');
    expect(await style(prompt, 'border-top-width')).toBe('1px');
    expect(await style(prompt, 'border-radius')).toBe('12px');
    expect(await style(prompt, 'padding')).toBe('8px 12px');

    // No avatar anywhere; the head is pi-web's 11px muted line.
    await expect(thread(page).locator('.session-avatar')).toHaveCount(0);
    const head = thread(page).locator('.session-turn-head').first().getByRole('heading');
    await expect(head).toHaveText('pi/glm-5.3');
    expect(await style(head, 'font-size')).toBe(fontSize(screen, 11));
    expect(await style(head, 'font-weight')).toBe(fontWeight(screen, 400, 11));

    // The whole session width: the column is the thread less pi-web's 16px gutters, and the reply starts at its edge.
    const area = (await thread(page).evaluate(el => ({ left: el.getBoundingClientRect().left, width: el.clientWidth })));
    const answer = (await thread(page).locator('.session-message[data-role="assistant"] .session-message-body').first().boundingBox())!;
    expect(Math.round(answer.x - area.left)).toBe(16);
    expect(Math.round(answer.width)).toBe(area.width - 32);
    // The prompt block ends where the reply ends.
    const block = (await prompt.boundingBox())!;
    expect(Math.abs(block.x + block.width - (answer.x + answer.width))).toBeLessThanOrEqual(1);
    // The process line starts at the column edge too: plain text, no box.
    const toggle = thread(page).locator('.session-process-toggle').first();
    expect(Math.round((await toggle.boundingBox())!.x - area.left)).toBe(16);
    expect(await style(toggle, 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(await style(toggle, 'font-size')).toBe(fontSize(screen, 12));
    // pi-web's order and spacing: the prompt, 16px, the process line, 16px, the head, 4px, the answer it heads.
    const user = (await thread(page).locator('article.session-message[data-role="user"]').first().boundingBox())!;
    const fold = (await toggle.boundingBox())!;
    const headBox = (await thread(page).locator('.session-turn-head').first().boundingBox())!;
    expect(Math.round(fold.y - (user.y + user.height))).toBe(16);
    expect(Math.round(headBox.y - (fold.y + fold.height))).toBe(16);
    expect(Math.round(answer.y - (headBox.y + headBox.height))).toBe(4);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await style(prompt, 'background-color')).toBe('rgb(37, 56, 47)');
  });
});

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('复制 / 从此处编辑 / 新会话 show on hover, the time always', async ({ page, request }) => {
    await openLookSession(page, request);
    await scrollThread(page, 'top');
    await page.mouse.move(1, 1);
    const message = thread(page).locator('article.session-message[data-role="user"]').first();
    const buttons = message.locator('.session-message-actions button');
    await expect(buttons).toHaveText(['复制', '从此处编辑', '新会话']);
    for (const button of await buttons.all()) await expect.poll(() => style(button, 'opacity')).toBe('0');
    const time = message.locator('.session-message-actions time');
    await expect(time).toHaveText(/^(\d{4}-)?12-03 06:21$/);
    expect(await style(time, 'opacity')).toBe('1');
    expect(await style(time, 'font-size')).toBe(fontSize(screen, 10));
    await message.hover();
    for (const button of await buttons.all()) await expect.poll(() => style(button, 'opacity')).toBe('1');

    // The turn's answer: 复制 on hover, its time always.
    await scrollThread(page, 'bottom');
    await page.mouse.move(1, 1);
    const answer = thread(page).locator('article.session-message[data-role="assistant"]:not([data-intermediate])').last();
    await expect.poll(() => style(answer.locator('.session-message-actions button'), 'opacity')).toBe('0');
    expect(await style(answer.locator('time'), 'opacity')).toBe('1');
    await answer.hover();
    await expect.poll(() => style(answer.locator('.session-message-actions button'), 'opacity')).toBe('1');
  });
});

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('tool cards take pi-web\'s tone and tables pi-web\'s rows', async ({ page, request }) => {
    await openLookSession(page, request);
    await scrollThread(page, 'top');
    await thread(page).locator('.session-process-toggle').first().click();
    const card = thread(page).locator('details.session-tool').first();
    expect(await style(card, 'border-top-color')).toBe('rgba(34, 197, 94, 0.25)');
    expect(await style(card, 'border-radius')).toBe('7px');
    expect(await style(card.locator('summary'), 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(Math.round((await card.locator('summary').boundingBox())!.height)).toBeLessThanOrEqual(32 * screen.scale);
    await thread(page).locator('.session-process-toggle').first().click();

    const table = thread(page).locator('.session-markdown-table').first();
    expect(await style(table.locator('th').first(), 'background-color')).toBe('rgb(245, 245, 246)');
    expect(await style(table.locator('th').first(), 'font-weight')).toBe('650');
    const cell = table.locator('td').first();
    expect(await style(cell, 'padding')).toBe('6px 10px');
    expect(await style(cell, 'border-right-width')).toBe('0px');
    expect(await style(cell, 'font-size')).toBe('13px');
    expect(await style(table.locator('tbody tr').nth(1).locator('td').first(), 'background-color')).toBe('rgba(0, 0, 0, 0.03)');
  });
});
