// carries: packages/ui/src/session/AwaitedLetters.tsx, packages/ui/src/kit/AgentProgressLine.tsx, packages/ui/src/kit/agent-progress.css, packages/contract/src/agent-index.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { awaiting, command, gateway, lost, packing, queued, routeRounds, working } from './agent-progress-fixture.ts';
import { spawnWorld } from './agent-spawn-fixture.ts';
import { drawer, openPhoneApp } from './phone-fixture.ts';

const awaited = (page: Page) => page.locator('.session-meta .session-awaited');
const background = (page: Page) => page.locator('.session-meta').getByRole('button', { name: /^后台：/ });
const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .session-view, .session-meta, .session-awaited-list')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
const cut = (target: Locator) => target.evaluate(button => {
  const text = document.createRange(), box = button.getBoundingClientRect();
  text.selectNodeContents(button);
  const { left, right } = text.getBoundingClientRect();
  return left < box.left || right > box.right || [...button.children].some(element => element.scrollWidth > element.clientWidth);
});
const tapped = (target: Locator) => target.evaluate(button => {
  const { left, right, top, bottom } = button.getBoundingClientRect(), x = (left + right) / 2;
  return Array.from({ length: 80 }, (_, index) => (top + bottom) / 2 - 40 + index).filter(y => document.elementFromPoint(x, y)?.closest('button') === button).length;
});

test('beside 后台 on a phone, a paired one that is told nothing of this host alone, the awaited letter is written whole, and opens to all that is known @phone-390-only', async ({ page }) => {
  await page.clock.install();
  const rounds = { away: [gateway(working)] };
  await routeRounds(page, rounds);
  await openPhoneApp(page, spawnWorld({ testing: 'awaiting', reviewing: true }));
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: '修登录超时 Claude Code', exact: true }).click();
  await expect(background(page)).toHaveText('后台 2 · 1 个待答复');
  for (const [away, words] of [[[gateway(working)], '对方在做，已 12 分钟'], [[gateway(command)], '对方在做，已 19 分钟'],
    [[gateway(lost)], '失联，已 18 分钟'], [[gateway(awaiting)], '等确认，已 4 分钟'], [[gateway(queued)], '还没轮到，已 9 分钟'], [[gateway(command), packing], '等 2 封回信']] as const) {
    rounds.away = [...away];
    await page.clock.setSystemTime(Date.now());
    await page.clock.fastForward(15_000);
    await expect(awaited(page)).toHaveText(words);
    for (const button of [awaited(page), background(page)]) {
      expect(await cut(button)).toBe(false);
      expect(await tapped(button)).toBeGreaterThanOrEqual(36);
    }
    const [left, right] = [(await awaited(page).boundingBox())!, (await background(page).boundingBox())!];
    expect(left.x + left.width).toBeLessThanOrEqual(right.x);
    await fits(page);
  }
  rounds.away = [gateway(lost)];
  await page.clock.fastForward(15_000);
  await awaited(page).tap();
  await expect(page.getByRole('list', { name: '等回信的信' })).toContainText('对方主机失联，已 18 分钟');
  await page.keyboard.press('Escape');
  rounds.away = [gateway(command), packing];
  await page.clock.fastForward(15_000);
  await expect(awaited(page)).toHaveText('等 2 封回信');
  await awaited(page).tap();
  await expect(page.getByRole('list', { name: '等回信的信' }).getByRole('listitem').first())
    .toContainText('对方在做，已 19 分钟 · 正在运行命令，已 6 分钟 · 用了 31 次工具「测试补好了');
  await fits(page);
});
