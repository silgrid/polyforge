// carries: apps/client/src/renderer/dashboard/*, apps/client/src/renderer/App.tsx
// The AIHub page in the Android app (design v2 §11, §15 B9; v1 §11 A8), once per phone width (playwright.config.ts
// phone-*): the sub-pages are one row of tabs on top, the lens takes a whole row, tables become cards, a detail
// replaces its list and the back button returns to it; a phone has no 设置, so a jump says where to go.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dashState, routeDashboard } from './aihub-dashboard-fixture.ts';

declare global {
  interface Window { __pfBack?: () => boolean }
}

const dash = (page: Page) => page.getByRole('main', { name: 'AIHub', exact: true });
const tabs = (page: Page) => dash(page).getByRole('navigation', { name: 'AIHub 子页' });

async function fakeBridge(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.1.0-test',
      onBack(listener: () => boolean) {
        window.__pfBack = listener;
        return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
      },
    }) });
  });
}

/** Nothing reaches past the window's right edge: not the document, not the page's own scroller, not the tab row. */
async function noOverflow(page: Page) {
  const widths = await page.evaluate(() => {
    const scroller = document.querySelector('.dash')!;
    const row = document.querySelector('.dash-tabs')!;
    return { page: document.documentElement.scrollWidth, window: innerWidth, dash: scroller.scrollWidth - scroller.clientWidth,
      tabs: row.scrollWidth - row.clientWidth };
  });
  expect(widths.page).toBeLessThanOrEqual(widths.window);
  expect(widths.dash).toBeLessThanOrEqual(0);
  expect(widths.tabs).toBeLessThanOrEqual(0);
}

test('one row of four tabs, the lens a whole row, cards, a detail instead of its list, and no 设置 on a phone (B9, A8)', async ({ page }, info) => {
  await fakeBridge(page);
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } } })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboard(page, dashState());
  await page.goto('/');
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(dash(page).getByRole('region', { name: '运行中', exact: true })).toBeVisible();
  const width = page.viewportSize()!.width;
  // The four tabs share one row.
  const tops = await tabs(page).getByRole('button').evaluateAll(buttons => buttons.map(button => Math.round(button.getBoundingClientRect().top)));
  expect(tops).toHaveLength(4);
  expect(new Set(tops).size).toBe(1);
  // The lens: a row of its own, two equal halves.
  const lens = dash(page).getByRole('group', { name: '视角' });
  const [ops, mine] = await lens.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect()));
  expect(Math.abs(ops.width - mine.width)).toBeLessThanOrEqual(1);
  expect(Math.round(ops.top)).toBe(Math.round(mine.top));
  const bar = await dash(page).locator('.dash-bar').evaluate(element => {
    const style = getComputedStyle(element);
    return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  });
  expect(Math.abs((await lens.evaluate(element => element.getBoundingClientRect().width)) - bar)).toBeLessThanOrEqual(1);
  // A phone has no 设置: the jump is a sentence.
  await expect(dash(page).getByText('请在电脑上打开 设置 › 工作空间').first()).toBeVisible();
  await expect(dash(page).getByRole('button', { name: /^去设置/ })).toHaveCount(0);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-${width}.png`), fullPage: true });
  // 执行: cards, each value under its column's name.
  await tabs(page).getByRole('button', { name: '执行', exact: true }).click();
  const table = dash(page).getByRole('table', { name: '执行列表' });
  await expect(table.locator('tbody tr')).toHaveCount(25);
  await expect(table.locator('thead')).toBeHidden();
  expect(await table.locator('tbody td[data-label="机器"]').first().evaluate(cell => getComputedStyle(cell, '::before').content)).toBe('"机器"');
  await noOverflow(page);
  // A detail replaces the list; the back button returns to it.
  await table.getByRole('row', { name: /#286/ }).getByRole('button').click();
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  await expect(detail.getByRole('button', { name: '返回列表' })).toBeVisible();
  await expect(table).toBeHidden();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-detail-${width}.png`), fullPage: true });
  expect(await page.evaluate(() => window.__pfBack!())).toBe(true);
  await expect(table).toBeVisible();
  await expect(detail).toHaveCount(0);
  await tabs(page).getByRole('button', { name: '执行池', exact: true }).click();
  await expect(dash(page).getByRole('table', { name: '机器' })).toBeVisible();
  await noOverflow(page);
  await tabs(page).getByRole('button', { name: '项目', exact: true }).click();
  await dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button', { name: /^polyforge/ }).click();
  await expect(dash(page).getByRole('region', { name: '项目详情' })).toContainText('请在电脑上打开 设置 › AIHub › 项目');
  await noOverflow(page);
  expect(await page.evaluate(() => window.__pfBack!())).toBe(true);
  await expect(dash(page).getByRole('navigation', { name: '项目列表' })).toBeVisible();
});
