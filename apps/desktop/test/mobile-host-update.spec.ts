// carries: apps/desktop/src/renderer/native-host-update-card.css, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/host-update-http.ts, apps/desktop/src/renderer/host-version.ts, apps/desktop/src/renderer/refresh-ask.tsx, apps/desktop/src/renderer/refresh-check.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { candidate, expectAtRailFoot, expectMark, fakeHostUpdate, followUpdate, interrupted, navButton, offer, openHostPage, replaceableHost, restartHost, summary, updating } from './host-update-fixture.ts';
import { advanceClock, installFakeClock } from './page-requests.ts';
import { fromDrawer, phoneReset, realHeight } from './phone-fixture.ts';

const slow = { timeout: 20_000 };
const shots = process.env.HOST_UPDATE_CARD_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}-${page.viewportSize()!.width}.png`, animations: 'disabled' });
};

const closeDrawer = (page: Page) => page.getByRole('button', { name: '关闭会话导航', exact: true }).click({ position: { x: page.viewportSize()!.width - 10, y: 300 } });

async function expectCenteredCardHeading(page: Page, state: string, hasWarning = false) {
  const { inner, h2, copy, firstButtonTop } = await page.locator('.native-host-update-card').evaluate(node => {
    const style = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    const innerLeft = rect.left + node.clientLeft + parseFloat(style.paddingLeft);
    const innerRight = rect.left + node.clientLeft + node.clientWidth - parseFloat(style.paddingRight);
    const inkLines = (part: Element) => {
      const range = document.createRange();
      const texts = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
      const rects: DOMRect[] = [];
      while (texts.nextNode()) {
        range.selectNodeContents(texts.currentNode);
        rects.push(...[...range.getClientRects()].filter(({ width }) => width > 0));
      }
      const grouped = new Map<number, { left: number; right: number }>();
      for (const box of rects) {
        const key = Math.round(box.top);
        const cur = grouped.get(key);
        if (cur) {
          cur.left = Math.min(cur.left, box.left);
          cur.right = Math.max(cur.right, box.right);
        } else {
          grouped.set(key, { left: box.left, right: box.right });
        }
      }
      return [...grouped.values()].map(line => ({ ...line, center: (line.left + line.right) / 2 }));
    };
    const h2Node = node.querySelector('h2')!;
    const h2Rect = h2Node.getBoundingClientRect();
    const button = node.querySelector('button');
    return {
      inner: { left: innerLeft, right: innerRight, center: (innerLeft + innerRight) / 2 },
      h2: {
        left: h2Rect.left,
        right: h2Rect.right,
        bottom: h2Rect.bottom,
        overflow: h2Node.scrollWidth > h2Node.clientWidth + 0.5,
        lines: inkLines(h2Node),
      },
      copy: [...node.querySelectorAll('.native-host-update-summary, .native-host-update-warning')].map(part => ({
        className: part.className,
        top: part.getBoundingClientRect().top,
        lines: inkLines(part),
      })),
      firstButtonTop: button ? button.getBoundingClientRect().top : null,
    };
  });
  expect(Math.abs(h2.left - inner.left), `${state} h2 left`).toBeLessThanOrEqual(1);
  expect(Math.abs(h2.right - inner.right), `${state} h2 right`).toBeLessThanOrEqual(1);
  expect(h2.overflow, `${state} h2 overflow`).toBe(false);
  expect(h2.lines.length, `${state} h2 lines`).toBeGreaterThan(0);
  for (const line of h2.lines) {
    expect(Math.abs(line.center - inner.center), `${state} h2 center`).toBeLessThanOrEqual(1);
    expect(line.left, `${state} h2 ink left`).toBeGreaterThanOrEqual(inner.left - 0.5);
    expect(line.right, `${state} h2 ink right`).toBeLessThanOrEqual(inner.right + 0.5);
  }
  expect(copy.length, `${state} copy count`).toBe(hasWarning ? 2 : 1);
  for (const part of copy) {
    expect(h2.bottom, `${state} h2 above ${part.className}`).toBeLessThan(part.top);
    const first = part.lines[0]!;
    expect(Math.abs(first.left - inner.left), `${state} ${part.className} left`).toBeLessThanOrEqual(1);
    if (first.right < inner.right - 4) {
      expect(Math.abs(first.center - inner.center), `${state} ${part.className} not centered`).toBeGreaterThan(1);
    }
  }
  if (firstButtonTop !== null) expect(h2.bottom, `${state} h2 above buttons`).toBeLessThan(firstButtonTop);
}

test.beforeEach(async ({ page }, info) => { await realHeight(page, info); });

test('a phone updates the host from the drawer: download, steps, the host\'s restart with the drawer closed, one refresh', async ({ page }) => {
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await expectMark(navButton(page), '主机可更新');
  await navButton(page).tap();
  await followUpdate(page, host, navButton(page), () => closeDrawer(page));
});

test('the card is in the drawer only, over its foot, and a dot on the closed drawer\'s button tells of it', async ({ page }) => {
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page, { ...phoneReset, sessions: Array.from({ length: 16 }, (_, n) => ({ id: `more-${n}`, name: `会话 ${n}`, cwd: '/fixture/work' })) });
  await expectMark(navButton(page), '主机可更新');
  await expect(offer(page)).toBeHidden();
  await shot(page, 'dot');
  await navButton(page).tap();
  await expect(offer(page)).toBeVisible(slow);
  await expect(navButton(page).locator('.host-update-dot')).toHaveCount(0);
  await expectAtRailFoot(page);
  await expectCenteredCardHeading(page, 'offer', true);
  await shot(page, 'offer');
  await offer(page).getByRole('button', { name: '更新', exact: true }).tap();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  await expectAtRailFoot(page);
  await expectCenteredCardHeading(page, 'downloading');
  await shot(page, 'downloading');
  host.progress = interrupted();
  await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('更新中断，请在电脑上续跑。', slow);
  await expectAtRailFoot(page);
  await expectCenteredCardHeading(page, 'interrupted');
  await shot(page, 'interrupted');
  await page.reload();
  await expectMark(navButton(page), '主机更新中断', true);
  await navButton(page).tap();
  await updating(page).getByRole('button', { name: '关闭', exact: true }).tap();
  await expect(updating(page)).toHaveCount(0);
  await fromDrawer(page, 'Pi 历史', true);
  await expectMark(navButton(page));
});

test('newer host: the phone keeps an unsent message, and the closed drawer\'s button says to refresh, 仍要刷新 lets it go', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  await fakeHostUpdate(page);
  const host = await replaceableHost(page);
  await openHostPage(page);
  const saved = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await fromDrawer(page, 'Pi 历史', true);
  await advanceClock(page, 600);
  await saved;
  const box = page.getByRole('textbox', { name: '消息', exact: true });
  await box.fill('没发出的一句');
  const { loads } = host;
  await restartHost(page, () => { host.version = '0.3.0-rc.6'; });
  await expectMark(navButton(page), '主机已更新，请手动刷新');
  await expect(box).toHaveValue('没发出的一句');
  expect(host.loads).toBe(loads);
  await box.fill('');
  await navButton(page).tap();
  await updating(page).getByRole('button', { name: '手动刷新', exact: true }).tap();
  await expect.poll(() => host.loads, slow).toBe(loads + 1);

  await box.fill('又写了一句');
  await restartHost(page, () => { host.version = '0.3.0-rc.7'; });
  await expectMark(navButton(page), '主机已更新，请手动刷新');
  await navButton(page).tap();
  await updating(page).getByRole('button', { name: '手动刷新', exact: true }).tap();
  const ask = page.getByRole('dialog', { name: '刷新页面？', exact: true });
  await expect(ask).toContainText('还没发出或保存，刷新后会丢：会话输入。');
  await shot(page, 'refresh-ask');
  expect(host.loads).toBe(loads + 1);
  await ask.getByRole('button', { name: '仍要刷新', exact: true }).tap();
  await expect.poll(() => host.loads, slow).toBe(loads + 2);
  await expect(box).toHaveValue('', slow);
});
