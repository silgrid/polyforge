// carries: packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/session-view.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { eachHarnessWorld, spawnWorld, tests } from './agent-spawn-fixture.ts';
import { drawer, openPhoneApp } from './phone-fixture.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .shell-rail, .session-view, .session-meta, .session-started-by')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
const tappable = async (target: Locator) => expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(36);
const reachable = async (fold: Locator) => expect(await fold.evaluate(element => {
  const { left, top, bottom, width } = element.getBoundingClientRect();
  return [top - 5, bottom + 5].map(y => document.elementFromPoint(left + width / 2, y) === element);
})).toEqual([true, true]);

test('on a phone the started sessions open from the drawer and from above the message box, and lead back @phone-390-only', async ({ page }) => {
  await openPhoneApp(page, spawnWorld());
  await page.getByRole('button', { name: /^会话导航/ }).click();
  const fold = drawer(page).getByRole('button', { name: '派出 2 个 · 1 个在跑' });
  await reachable(fold);
  await fold.click();
  const row = drawer(page).getByRole('button', { name: '看登录超时的改动 Pi' });
  await tappable(row);
  await fits(page);
  await row.click();

  const from = page.locator('.session-started-by');
  await expect(from).toContainText('由「修登录超时」派出，做完把结论交回去');
  expect((await from.boundingBox())!.height).toBeLessThanOrEqual(44);
  expect(await from.locator('span').evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  const back = from.getByRole('button', { name: '回到那个会话' });
  await tappable(back);
  await fits(page);
  await back.click();
  await expect(from).toHaveCount(0);

  await page.locator('.session-meta').getByRole('button', { name: /^后台：1 个/ }).click();
  const started = page.getByRole('list', { name: '运行中的子 Agent 和任务' }).getByRole('button');
  await expect(started).toHaveText(['手机宽度跑测试运行中', '']);
  for (const target of [started.first(), started.last()]) await tappable(target);
  await fits(page);
  await started.first().click();
  await expect(from).toBeVisible();
});

test('on a phone each started session is one line with a stop to tap @phone-390-only', async ({ page }) => {
  await openPhoneApp(page, eachHarnessWorld());
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: '修登录超时 Claude Code' }).click();
  await page.locator('.session-meta').getByRole('button', { name: /^后台：4 个/ }).click();
  const started = page.locator('.session-running-started');
  await expect(started).toHaveCount(4);
  for (const one of await started.all()) {
    expect((await one.boundingBox())!.height).toBe(44);
    expect((await one.locator('.session-running-name').boundingBox())!.width).toBeGreaterThan(60);
    const stop = (await one.getByRole('button', { name: /^停止「/ }).boundingBox())!;
    expect(Math.min(stop.width, stop.height)).toBeGreaterThanOrEqual(40);
  }
  expect(await page.locator('.session-running-popover').evaluate(list => list.scrollWidth - list.clientWidth)).toBe(0);
  await fits(page);
});

test('on a phone a long title of a started session leaves its stop in sight @phone-390-only', async ({ page }) => {
  const world = spawnWorld(), name = '看登录超时的改动，只挑漏洞，不改任何文件，'.repeat(3);
  Object.assign(world.sessions.find(({ id }) => id === tests)!, { name });
  await openPhoneApp(page, world);
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: '修登录超时 Claude Code' }).click();
  await page.locator('.session-meta').getByRole('button', { name: /^后台：1 个/ }).click();
  const stop = page.getByRole('button', { name: `停止「${name}」` });
  await expect(stop).toBeInViewport({ ratio: 1 });
  await stop.click();
  await expect(stop).toHaveCount(0);
});

test('on a phone the row of started sessions is low and belongs to its session @phone-390-only', async ({ page }) => {
  await openPhoneApp(page, spawnWorld());
  await page.getByRole('button', { name: /^会话导航/ }).click();
  const fold = drawer(page).getByRole('button', { name: /^派出 2 个/ });
  await reachable(fold);
  const { above, below, taken, aside } = await fold.evaluate(element => {
    const box = (node: Node) => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect(); };
    const [own, next] = [...element.closest('.shell-rail')!.querySelectorAll('.shell-session-item')];
    const facts = box(own.querySelector('.shell-session-meta')!), words = box(element.lastChild!), title = box(next.querySelector('.shell-session-title')!);
    return { above: words.top - facts.bottom, below: title.top - words.bottom, taken: next.getBoundingClientRect().top - element.getBoundingClientRect().top,
      aside: Math.abs(element.firstElementChild!.getBoundingClientRect().left - facts.left) };
  });
  expect(above).toBeLessThanOrEqual(5);
  expect(below).toBeGreaterThanOrEqual(10);
  expect(taken).toBeLessThanOrEqual(26);
  expect(aside).toBeLessThanOrEqual(2);
});
