// carries: apps/desktop/src/renderer/native-host-update-card.css, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/pages/SessionNavigation.tsx
import { expect, test, type Page } from '@playwright/test';
import { at, candidate, expectAtRailFoot, expectMark, fakeHostUpdate, interrupted, navButton, offer, openHostPage, progress, summary, unfold } from './host-update-fixture.ts';

const shots = process.env.HOST_UPDATE_CARD_SHOTS;
const slow = { timeout: 20_000 };
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const width = (page: Page) => page.getByRole('separator', { name: '调整会话导航宽度', exact: true });
const card = (page: Page) => page.locator('.native-host-update-card');
const crowded = { archived: ['more-0'], sessions: Array.from({ length: 24 }, (_, n) => ({ id: `more-${n}`, name: `会话 ${n}`, cwd: '/fixture/work' })) };

test.use({ viewport: { width: 1440, height: 900 } });

test('the update card floats at the foot of a full list and leaves its last row and the icons free', async ({ page }) => {
  await fakeHostUpdate(page, { candidate });
  await openHostPage(page, crowded);
  await expect(offer(page)).toBeVisible(slow);
  await expect(rail(page).getByRole('button', { name: '已归档 1', exact: true })).toBeVisible();
  expect((await expectAtRailFoot(page)).length, 'the list runs on under the card').toBeGreaterThan(0);
  if (shots) await page.screenshot({ path: `${shots}/full-list-1440.png`, animations: 'disabled' });

  await width(page).press('Home');
  await expect(width(page)).toHaveAttribute('aria-valuenow', '176');
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('slider', { name: '界面字号' }).fill('18');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expectAtRailFoot(page);
  const box = (await card(page).boundingBox())!;
  for (const name of ['稍后', '更新']) {
    const button = (await offer(page).getByRole('button', { name, exact: true }).boundingBox())!;
    expect(button.x, `${name} left`).toBeGreaterThanOrEqual(box.x);
    expect(button.x + button.width, `${name} right`).toBeLessThanOrEqual(box.x + box.width);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (shots) await page.screenshot({ path: `${shots}/left-sidebar-176-max-font.png`, animations: 'disabled' });
  const list = page.locator('.shell-session-list');
  const under = (await list.boundingBox())!.height;
  await offer(page).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  expect((await list.boundingBox())!.height, 'the card took nothing of the list').toBe(under);
});

test('with a short list the card is still at the sidebar\'s foot', async ({ page }) => {
  await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await expect(offer(page)).toBeVisible(slow);
  expect(await expectAtRailFoot(page)).toEqual([]);
});

for (const [label, size] of [['the folded sidebar', { width: 1440, height: 900 }], ['a narrow window', { width: 700, height: 800 }]] as const) {
  test(`${label} shows no card but a dot on the button that opens it, until 「稍后」`, async ({ page }) => {
    const host = await fakeHostUpdate(page, { candidate });
    await page.setViewportSize(size);
    await openHostPage(page);
    const folds = size.width === 1440, button = folds ? unfold(page) : navButton(page);
    if (folds) await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await expectMark(button, '主机可更新');
    await expect(card(page)).toBeHidden();
    if (shots) await page.screenshot({ path: `${shots}/closed-${size.width}.png`, animations: 'disabled' });
    await button.click();
    await expect(offer(page)).toBeVisible();
    await expect(page.locator('.host-update-dot:visible')).toHaveCount(0);
    await expectAtRailFoot(page);
    await offer(page).getByRole('button', { name: '稍后', exact: true }).click();
    await expect(card(page)).toHaveCount(0);
    if (folds) await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    else await page.getByRole('button', { name: '关闭会话导航', exact: true }).click({ position: { x: 690, y: 300 } });
    await expectMark(button);
    await page.reload();
    await expectMark(button, '主机可更新');
    host.progress = interrupted();
    await page.reload();
    await expectMark(button, '主机更新中断', true);
    await button.click();
    await expect(summary(page)).toHaveText('更新中断，请在电脑上续跑。');
    host.progress = at('verify');
    await page.reload();
    if (!folds) await button.click();
    await rail(page).getByTitle('Pi 历史', { exact: true }).first().click();
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('还没发的草稿');
    if (folds) await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await expectMark(button, '主机更新中');
    host.progress = progress('committed');
    await expectMark(button, '主机已更新，请手动刷新');
    await button.click();
    await expect(rail(page).getByRole('button', { name: '手动刷新', exact: true })).toBeVisible();
  });
}

test('the buttons stand beside the words where there is room, and fill a line of their own where there is none', async ({ page }) => {
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  const states: [string, () => Promise<void>, string[]][] = [
    ['offer', () => expect(offer(page)).toBeVisible(slow), ['稍后', '更新']],
    ['running', async () => { host.progress = at('verify'); await page.reload(); await expect(summary(page)).toHaveText('正在确认新版本运行正常…', slow); }, []],
    ['blocked', async () => {
      await rail(page).getByTitle('Pi 历史', { exact: true }).first().click();
      await page.getByRole('textbox', { name: '消息', exact: true }).fill('还没发的草稿');
      host.progress = progress('committed');
      await expect(card(page)).toContainText('未刷新，请手动刷新。', slow);
    }, ['手动刷新', '关闭']],
    ['failed', async () => {
      host.progress = progress('failed', { interrupted: true, reason: '更新中断，请在电脑上续跑。' });
      await page.reload();
      await expect(summary(page)).toHaveText('更新中断，请在电脑上续跑。', slow);
    }, ['关闭']],
  ];
  for (const [state, enter, names] of states) {
    await enter();
    await expect(card(page).getByRole('button')).toHaveText(names);
    for (const wide of [225, 320, 420]) {
      await page.locator('.app-shell').evaluate((shell, width) => (shell as HTMLElement).style.setProperty('--shell-rail-width', `${width}px`), wide);
      const said = `${state} at ${wide}`, { heading, words, copy, bar, buttons, inner } = await card(page).evaluate(node => {
        const box = (part: Element) => {
          const { left, right, top, bottom } = part.getBoundingClientRect();
          return { left, right, top, bottom };
        };
        const inkLines = (part: Element) => {
          const range = document.createRange();
          const texts = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
          const rects: DOMRect[] = [];
          while (texts.nextNode()) {
            range.selectNodeContents(texts.currentNode);
            rects.push(...[...range.getClientRects()].filter(({ width }) => width > 0));
          }
          const grouped = new Map<number, { left: number; right: number }>();
          for (const rect of rects) {
            const key = Math.round(rect.top);
            const cur = grouped.get(key);
            if (cur) {
              cur.left = Math.min(cur.left, rect.left);
              cur.right = Math.max(cur.right, rect.right);
            } else {
              grouped.set(key, { left: rect.left, right: rect.right });
            }
          }
          return [...grouped.values()].map(line => ({ ...line, center: (line.left + line.right) / 2 }));
        };
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        const innerLeft = rect.left + node.clientLeft + parseFloat(style.paddingLeft);
        const innerRight = rect.left + node.clientLeft + node.clientWidth - parseFloat(style.paddingRight);
        const h2 = node.querySelector('h2')!;
        const h2Box = box(h2);
        return {
          heading: { ...h2Box, overflow: h2.scrollWidth > h2.clientWidth + 0.5, lines: inkLines(h2) },
          words: [...node.querySelectorAll('p, [role="progressbar"]')].map(box),
          copy: [...node.querySelectorAll('.native-host-update-summary, .native-host-update-warning')].map(part => ({
            className: part.className,
            lines: inkLines(part),
          })),
          bar: [...node.querySelectorAll('[role="progressbar"]')].map(box)[0],
          buttons: [...node.querySelectorAll('button')].map(box),
          inner: { left: innerLeft, right: innerRight, center: (innerLeft + innerRight) / 2 },
        };
      });
      const text = {
        right: Math.max(...words.map(({ right }) => right)),
        top: Math.min(...words.map(({ top }) => top)),
        bottom: Math.max(...words.map(({ bottom }) => bottom)),
      };
      expect(heading.left, `${said} h2 left`).toBeCloseTo(inner.left, 0);
      expect(heading.right, `${said} h2 right`).toBeCloseTo(inner.right, 0);
      expect(heading.overflow, `${said} h2 overflow`).toBe(false);
      expect(heading.bottom, `${said} h2 above words`).toBeLessThan(text.top);
      expect(heading.lines.length, `${said} h2 lines`).toBeGreaterThan(0);
      for (const line of heading.lines) {
        expect(Math.abs(line.center - inner.center), `${said} h2 center`).toBeLessThanOrEqual(1);
        expect(line.left, `${said} h2 ink left`).toBeGreaterThanOrEqual(inner.left - 0.5);
        expect(line.right, `${said} h2 ink right`).toBeLessThanOrEqual(inner.right + 0.5);
      }
      expect(copy.length, `${said} copy count`).toBeGreaterThan(0);
      for (const part of copy) {
        const first = part.lines[0]!;
        expect(Math.abs(first.left - inner.left), `${said} ${part.className} left`).toBeLessThanOrEqual(1);
        if (first.right < inner.right - 4) {
          expect(Math.abs(first.center - inner.center), `${said} ${part.className} not centered`).toBeGreaterThan(1);
        }
      }
      if (!buttons.length) {
        await expect(card(page).getByRole('progressbar'), said).toBeVisible();
        expect(bar!.left, said).toBeCloseTo(inner.left, 0);
        expect(bar!.right, said).toBeCloseTo(inner.right, 0);
        continue;
      }
      const [first, last] = [buttons[0]!, buttons.at(-1)!];
      expect(heading.bottom, `${said} h2 above buttons`).toBeLessThan(first.top);
      expect(last.right, said).toBeCloseTo(inner.right, 0);
      expect(new Set(buttons.map(({ top }) => top)).size, said).toBe(1);
      if (wide > 225) {
        expect(first.left, said).toBeGreaterThan(text.right);
        expect((first.top + first.bottom) / 2, said).toBeCloseTo((text.top + text.bottom) / 2, 0);
      } else {
        expect(first.top, said).toBeGreaterThan(text.bottom);
        expect(first.left, said).toBeCloseTo(inner.left, 0);
        const each = (inner.right - inner.left - 6 * (buttons.length - 1)) / buttons.length;
        for (const { left, right } of buttons) expect(right - left, said).toBeCloseTo(each, 0);
      }
    }
  }
});
