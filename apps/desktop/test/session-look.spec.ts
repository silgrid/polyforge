// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-markdown.css, packages/ui/src/session/session-tools.css
// The session reads as pi-web does (owner 2026-12-03, final): messages across the whole session width, the prompt a
// round light teal bubble on the right, the reply without an avatar under a small 「harness/模型」 line, the process a plain
// summary line, each tool call one grey line, pi-web's tables, and 复制 / 从此处编辑 / 新会话 on
// hover while the time stays. Values: pi-web 0.2.4 measured; the bubble, the steps and the composer this design's own.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fontSize, fontWeight, screens } from './screens.ts';
import { openLookSession, outcomes, scrollThread } from './session-look-fixture.ts';
import { chooseTheme } from './theme-mist-fixture.ts';

const style = (locator: Locator, property: string) => locator.evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property);
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });

test.use({ viewport: { width: 1440, height: 900 } });

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('the prompt is a round light teal bubble on the right, the reply runs the whole column under a small harness/model line', async ({ page, request }) => {
    await openLookSession(page, request);
    await scrollThread(page, 'top');
    const prompt = thread(page).locator('.session-message[data-role="user"] .session-message-body').first();
    expect(await style(prompt, 'background-color')).toBe('rgb(228, 239, 236)');
    expect(await style(prompt, 'border-top-width')).toBe('0px');
    expect(await style(prompt, 'border-radius')).toBe('20px');
    expect(await style(prompt, 'padding')).toBe('10px 16px');
    expect(await style(prompt, 'max-width')).toBe('70%');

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
    expect(await style(toggle, 'font-size')).toBe(fontSize(screen, 13));
    // pi-web's order and spacing: the prompt, 16px, the process line, 16px, the head, 4px, the answer it heads.
    const user = (await thread(page).locator('article.session-message[data-role="user"]').first().boundingBox())!;
    const fold = (await toggle.boundingBox())!;
    const headBox = (await thread(page).locator('.session-turn-head').first().boundingBox())!;
    expect(Math.round(fold.y - (user.y + user.height))).toBe(16);
    expect(Math.round(headBox.y - (fold.y + fold.height))).toBe(16);
    expect(Math.round(answer.y - (headBox.y + headBox.height))).toBe(4);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await style(prompt, 'background-color')).toBe('rgb(38, 53, 47)');
  });
});

// On a 普通屏, the design's values through ./screens.ts (it shows them at 13/12).
test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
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
  test('a tool call is one grey line without a box, and tables take pi-web\'s rows', async ({ page, request }) => {
    await openLookSession(page, request);
    await scrollThread(page, 'top');
    await thread(page).locator('.session-process-toggle').first().click();
    const card = thread(page).locator('details.session-tool').first();
    expect(await style(card, 'border-top-width')).toBe('0px');
    expect(await style(card, 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(await style(card, 'font-size')).toBe(fontSize(screen, 13));
    expect(await style(card.locator('summary'), 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(Math.round((await card.locator('summary').boundingBox())!.height)).toBeLessThanOrEqual(32 * screen.scale);
    await thread(page).locator('.session-process-toggle').first().click();

    const table = thread(page).locator('.session-markdown-table').first();
    expect(await style(table.locator('th').first(), 'background-color')).toBe('rgb(245, 245, 246)');
    expect(await style(table.locator('th').first(), 'font-weight')).toBe('600');
    const cell = table.locator('td').first();
    expect(await style(cell, 'padding')).toBe('6px 10px');
    expect(await style(cell, 'border-right-width')).toBe('0px');
    expect(await style(cell, 'font-size')).toBe('13px');
    expect(await style(table.locator('tbody tr').nth(1).locator('td').first(), 'background-color')).toBe('rgba(0, 0, 0, 0.03)');
  });
});

const step = (page: Page, key: number) => thread(page).locator(`details.session-tool[data-tool-key$="7${key}"]`);
const width = async (locator: Locator) => (await locator.boundingBox())!.width;
const left = async (locator: Locator) => Math.round((await locator.boundingBox())!.x);
/** A text's contrast with the nearest painted ground behind it (these grounds are opaque). */
const contrast = (locator: Locator) => locator.evaluate(node => {
  const canvas = document.createElement('canvas').getContext('2d')!;
  const rgb = (color: string) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data]; };
  const light = (color: string) => rgb(color).slice(0, 3).map(part => part / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
    .reduce((sum, part, index) => sum + part * [.2126, .7152, .0722][index]!, 0);
  const behind = (element: Element): string => { const color = getComputedStyle(element).backgroundColor; return rgb(color)[3] ? color : behind(element.parentElement!); };
  const [a, b] = [light(getComputedStyle(node).color), light(behind(node))].sort((x, y) => y - x);
  return (a! + .05) / (b! + .05);
});

test.describe('the steps and the composer', () => {
  test.use({ deviceScaleFactor: 2 });
  test('a step reads chevron, name, state; a done one shows no state, a failed, unknown, running or sub-agent one does', async ({ page, request }) => {
    await openLookSession(page, request, outcomes);
    await thread(page).locator('.session-process-toggle').last().click();
    const [done, failed, edit, agent, unknown] = [21, 22, 23, 24, 25].map(key => step(page, key));
    for (const [row, state] of [[done, '已完成'], [failed, '失败'], [edit, '已完成'], [agent, '已完成'], [unknown, '结果未知']] as const) {
      await expect(row!.locator('.session-tool-status')).toHaveText(state);
      expect(await left(row!.locator('summary > .session-icon')), 'the chevron first').toBeLessThan(await left(row!.locator('.session-tool-label')));
    }
    for (const row of [done!, edit!]) expect(await width(row.locator('.session-tool-status'))).toBe(1);
    for (const row of [failed!, agent!, unknown!]) expect(await width(row.locator('.session-tool-status'))).toBeGreaterThan(20);
    // The state right after the name, a sub-agent's count of calls after it.
    const name = (await agent!.locator('.session-tool-label').boundingBox())!;
    const state = await left(agent!.locator('.session-tool-status'));
    expect(state - (name.x + name.width)).toBeLessThanOrEqual(8);
    expect(await left(agent!.locator('.session-tool-preview'))).toBeGreaterThan(state);

    // Steps in a row sit 4px apart, 24px tall each.
    const [first, second] = [(await done!.boundingBox())!, (await failed!.boundingBox())!];
    expect(first.height).toBe(24);
    expect(second.y - first.y - first.height).toBe(4);

    // Open, its content is one light sheet under the name.
    await failed!.locator('summary').click();
    const body = failed!.locator('.session-tool-body');
    await expect(body).toContainText('11 通过，1 失败');
    expect(await style(body, 'border-radius')).toBe('12px');
    expect(await style(body, 'background-color')).toBe('rgb(245, 245, 246)');
    expect(await style(body.locator('pre'), 'border-top-width')).toBe('0px');
    expect(Math.abs(await left(body) - await left(failed!.locator('.session-tool-label')))).toBeLessThanOrEqual(1);

    for (const theme of ['浅色', '深色', '雾青'] as const) {
      await chooseTheme(page, theme);
      for (const row of [failed!, unknown!]) {
        expect(await style(row.locator('.session-tool-status'), 'background-color'), theme).not.toBe('rgba(0, 0, 0, 0)');
        expect(await contrast(row.locator('.session-tool-status')), theme).toBeGreaterThanOrEqual(4.5);
      }
      expect(await contrast(failed!.locator('.session-tool-preview')), theme).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('the composer is round without a border; its outline turns blue while typing and amber while a turn runs, whose step shows 运行中', async ({ page, request }) => {
    await openLookSession(page, request);
    const box = page.locator('.session-composer-box');
    const input = page.getByRole('textbox', { name: '消息', exact: true });
    const outline = async () => (await style(box, 'box-shadow')).split(/,(?![^(]*\))/)[0];
    expect(await style(box, 'border-radius')).toBe('20px');
    expect(await style(box, 'border-top-width')).toBe('0px');
    await input.blur();
    await expect.poll(outline).toBe('rgba(20, 22, 30, 0.2) 0px 0px 0px 0.5px');
    await input.focus();
    await expect.poll(outline).toBe('rgb(36, 91, 206) 0px 0px 0px 1px');
    await input.fill('继续');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.session-state')).toHaveText('运行中');
    await input.blur();
    await expect.poll(outline).toBe('rgb(138, 75, 7) 0px 0px 0px 1px');
    await input.focus();
    await expect.poll(outline).toBe('rgb(36, 91, 206) 0px 0px 0px 1px');
    expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'tool_execution_start', toolCallId: 'live', toolName: 'Bash',
      toolKey: '00000000-0000-4000-8000-000000000731', args: { command: 'npm test' } } } })).ok()).toBe(true);
    const state = step(page, 31).locator('.session-tool-status');
    await expect(state).toHaveText('运行中');
    expect(await width(state)).toBeGreaterThan(20);
    expect(await style(state, 'color')).toBe('rgb(36, 91, 206)');
  });
});
