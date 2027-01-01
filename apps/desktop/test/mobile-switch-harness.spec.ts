// carries: packages/ui/src/session/Composer.tsx, packages/ui/src/models/model-controls.tsx, packages/ui/src/models/model-controls.css, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { drawer, openPhoneApp } from './phone-fixture.ts';
import { box, chip, cron, heads, hint, line, main, option, post, release, said, say, send, shell, status, stop, switched, talk, title, words, world } from './switch-harness-fixture.ts';

test.describe.configure({ timeout: 60_000 });
const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .session-view, .session-thread, .session-message-status, .session-composer, .session-composer-hint')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
const tappable = async (target: Locator) => {
  await target.scrollIntoViewIfNeeded();
  await expect.poll(() => target.evaluate(element => {
    const { left, top, bottom, width } = element.getBoundingClientRect();
    let reach = 0;
    for (let y = top - 20; y < bottom + 20; y++) if (element.contains(document.elementFromPoint(left + width / 2, y))) reach++;
    return reach;
  })).toBeGreaterThanOrEqual(40);
};
async function open(page: Page, scene?: Parameters<typeof world>[0]) {
  await openPhoneApp(page, world(scene));
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: new RegExp(`^${title} `) }).first().click();
  await expect(chip(page)).toBeEnabled();
}

test('on a phone the harness is chosen, what would stop is asked about, and it changes @phone-390-only', async ({ page }) => {
  await open(page, { timers: [cron.label] });
  await post(page, 'row', { hold: true, tasks: [shell, { ...cron, label: `${cron.label}，${'有失败就告诉我，'.repeat(12)}` }] });
  await tappable(chip(page));
  await chip(page).tap();
  await tappable(option(page, 'Codex'));
  await option(page, 'Codex').tap();
  await expect(hint(page)).toHaveText(/^下一句起用 Codex/);
  await fits(page);
  await box(page).fill(words);
  await send(page).tap();
  for (const name of ['停掉并换', '暂不切换']) await tappable(status(page).getByRole('button', { name }));
  await fits(page);
  await status(page).getByRole('button', { name: '停掉并换' }).tap();
  await expect(status(page)).toHaveText('正在换到 Codex…');
  await tappable(stop(page));
  await fits(page);
  await post(page, 'switch-go', {});
  await switched(page, 'switched-1');
  await release(page, 'switched-1');
  await expect(said(page)).toHaveCount(1);
  await fits(page);
});

test('on a phone what was not changed can be tried again, and reading back goes past the line @phone-390-only', async ({ page }) => {
  await open(page, { context: Array.from({ length: 40 }, (_, at) => [say('user', `第 ${at + 1} 问`), { ...talk[1] }]).flat() });
  await post(page, 'row', { switchFails: 'Codex 没接上：还没登录。' });
  await chip(page).tap();
  await option(page, 'Codex').tap();
  await box(page).fill(words);
  await send(page).tap();
  await expect(status(page)).toContainText('没换成：Codex 没接上：还没登录。');
  for (const name of ['重试', '改后重发']) await tappable(status(page).getByRole('button', { name }));
  await fits(page);
  await post(page, 'row', { switchFails: '' });
  await status(page).getByRole('button', { name: '重试' }).tap();
  await switched(page, 'switched-1');
  await release(page, 'switched-1');
  await expect(async () => {
    await main(page).locator('.session-thread').evaluate(element => { element.scrollTop = 0; });
    await expect(main(page).getByText('第 1 问', { exact: true })).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 20_000 });
  await expect(main(page).locator('.session-message[data-role="user"]')).toHaveCount(41);
  await expect(line(page, 'Codex')).toHaveCount(1);
  await expect(heads(page).first()).toHaveText(/^Claude Code/);
  await fits(page);
});
