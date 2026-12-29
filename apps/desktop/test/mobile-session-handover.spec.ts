// carries: packages/ui/src/session/Handover.tsx, packages/ui/src/session/ContextUsageDetail.tsx, packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/session/agents/page/AgentRuns.tsx, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { drawer, openPhoneApp } from './phone-fixture.ts';
import { age, answered, asked, body, dialog, handedOver, handoverWorld, link, notices, ring, started, title } from './session-handover-fixture.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .session-view, .session-meta, .session-started-by, .session-notices, .session-context-detail, dialog[open], dialog[open] .desktop-dialog-body')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
const tappable = async (target: Locator, height = 36) => {
  await target.scrollIntoViewIfNeeded();
  expect(await target.evaluate((element, reach) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return [-reach, reach].map(off => document.elementFromPoint(left + width / 2, top + height / 2 + off) === element);
  }, height / 2 - .5)).toEqual([true, true]);
};
const whole = async (target: Locator) => expect(await target.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);

async function open(page: Page, scene: Parameters<typeof handoverWorld>[0]) {
  await openPhoneApp(page, handoverWorld(scene));
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: new RegExp(`^${title} `) }).first().click();
  await expect(page.getByRole('main', { name: '当前会话' })).toBeVisible();
}

test('on a phone the facts and the reason of a locked button are whole, and every button can be tapped @phone-390-only', async ({ page }) => {
  await open(page, { more: [started({ running: true })] });
  await ring(page).tap();
  await expect(age(page).locator('dl > div')).toHaveText(['跑了3 小时 20 分', '对话46 轮', '记录12 MB']);
  const button = age(page).getByRole('button', { name: '交接给新会话' });
  await tappable(button);
  await expect(age(page).locator('p')).toHaveText('派出去的「看登录超时的改动」还没做完，等它交回结论再交接。');
  await whole(age(page));
  await fits(page);
});

test('on a phone the notice is one low line, and its links can be tapped over its whole height @phone-390-only', async ({ page }) => {
  await open(page, { context: asked });
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    for (const name of ['再写一次', '自己写']) await tappable(notices(page).getByRole('button', { name }), 32);
    expect((await notices(page).locator('.session-notice').boundingBox())!.height).toBeLessThanOrEqual(33);
    await fits(page);
  }
});

test('on a phone a note is read, changed and handed over, and both ends say so in full @phone-390-only', async ({ page }) => {
  await open(page, { context: answered, timers: ['每天 9:00 跑一遍 npm test', '看一眼线上报错，'.repeat(60)] });
  const read = notices(page).getByRole('button', { name: '看交接说明' });
  await tappable(read, 32);
  await read.tap();
  await fits(page);
  for (const target of [dialog(page).getByRole('combobox'), dialog(page).getByRole('button', { name: '取消' }), dialog(page).getByRole('button', { name: '交接', exact: true })]) {
    await tappable(target);
    await expect(target).toBeInViewport();
  }
  await expect(dialog(page)).toContainText('这个会话的 2 个定时任务会停掉：每天 9:00 跑一遍 npm test');
  for (const timer of await dialog(page).getByRole('listitem').all()) expect((await timer.boundingBox())!.height).toBeLessThan(30);
  await body(page).fill('改过的说明');
  await dialog(page).getByRole('button', { name: '交接', exact: true }).tap();
  await expect(link(page)).toContainText('从「修登录超时」交接来');
  await fits(page);
});

test('on a phone the line of a session handed over is whole and leads there and back @phone-390-only', async ({ page }) => {
  await open(page, handedOver);
  for (const [text, name] of [['从「修登录超时」交接来', '看原来的会话'], ['已交接给「修登录超时」，写给它的信也转过去了', '去新会话']] as const) {
    await expect(link(page).locator('span')).toHaveText(text);
    await whole(link(page).locator('span'));
    await fits(page);
    const button = link(page).getByRole('button', { name });
    await tappable(button);
    await button.tap();
  }
  await expect(link(page)).toContainText('交接来');
});
