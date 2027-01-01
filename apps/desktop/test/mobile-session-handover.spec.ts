// carries: packages/ui/src/session/ModelOut.tsx, packages/ui/src/session/model-out.css, packages/ui/src/session/Handover.tsx, packages/ui/src/session/handover.css, packages/ui/src/session/ContextUsageDetail.tsx, packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/session/agents/page/AgentRuns.tsx, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { drawer, openPhoneApp } from './phone-fixture.ts';
import { age, answered, body, child, chip, dialog, handedOver, handoverWorld, link, modelOut, next, outAll, outLong, outOther, outSame, over, past, pop, ring, started, title } from './session-handover-fixture.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .session-view, .session-meta, .session-started-by, .session-context-detail, .session-handover-pop, .session-notices, .session-model-out, dialog[open], dialog[open] .desktop-dialog-body')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
const tappable = async (target: Locator, height = 36) => {
  await target.scrollIntoViewIfNeeded();
  expect(await target.evaluate((element, reach) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return [-reach, reach].map(off => document.elementFromPoint(left + width / 2, top + height / 2 + off) === element);
  }, height / 2 - .5)).toEqual([true, true]);
};
const whole = async (target: Locator) => expect(await target.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);

async function open(page: Page, scene?: Parameters<typeof handoverWorld>[0], name = title) {
  if (scene) await openPhoneApp(page, handoverWorld(scene));
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: new RegExp(`^${name} `) }).first().click();
  await expect(page.getByRole('main', { name: '当前会话' })).toBeVisible();
}

test('on a phone the facts are whole and the way to hand over can be tapped @phone-390-only', async ({ page }) => {
  await open(page, { more: [started({ running: true })] });
  await ring(page).tap();
  await expect(age(page).locator('dl > div')).toHaveText(['运行3 小时 20 分', '对话46 轮', '记录12 MB']);
  for (const name of ['交接给新会话', '自己写说明']) await tappable(age(page).getByRole('button', { name }));
  await whole(age(page));
  await fits(page);
});

test('on a phone the button and what it opens are whole beside everything else in the row @phone-390-only', async ({ page }) => {
  for (const [going, handover, press] of [[false, past, '交接'], [true, { ...past, step: 'writing', since: Date.now() }, '取消交接'], [false, { ...past, failed: 'API Error: 529' }, '自己写说明']] as const) {
    await open(page, { timers: ['每天 9:00 跑一遍 npm test', '每小时看一眼'], more: [started({ running: true })], first: { handover } });
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      await tappable(chip(page, going), 25);
      const { x, width: wide } = (await chip(page, going).boundingBox())!, row = (await page.locator('.session-meta').boundingBox())!;
      expect(x + wide).toBeGreaterThan(row.x + row.width - 6);
      await fits(page);
      await chip(page, going).tap();
      await tappable(pop(page).getByRole('button', { name: press, exact: true }), 28);
      await fits(page);
      await page.keyboard.press('Escape');
    }
  }
});

test('on a phone a note is written by hand and handed over @phone-390-only', async ({ page }) => {
  await open(page, { timers: ['每天 9:00 跑一遍 npm test', '看一眼线上报错，'.repeat(60)], first: { handover: { ...past, failed: 'API Error: 529' } } });
  await chip(page).tap();
  await pop(page).getByRole('button', { name: '自己写说明' }).tap();
  await fits(page);
  for (const target of [dialog(page).getByRole('combobox'), dialog(page).getByRole('button', { name: '取消' }), dialog(page).getByRole('button', { name: '交接', exact: true })]) {
    await tappable(target);
    await expect(target).toBeInViewport();
  }
  await body(page).fill('改过的说明');
  await dialog(page).getByRole('button', { name: '交接', exact: true }).tap();
  await expect(link(page)).toContainText('从「修登录超时」交接来');
  await fits(page);
});

test('on a phone the line of a session handed over is whole and leads there and back @phone-390-only', async ({ page }) => {
  await open(page, handedOver);
  for (const [text, name] of [['从「修登录超时」交接来', '看原来的'], ['已交接给「修登录超时」，写给它的信也转过去了', '去新会话']] as const) {
    await expect(link(page).locator('span')).toHaveText(text);
    await whole(link(page).locator('span'));
    await fits(page);
    const button = link(page).getByRole('button', { name });
    await tappable(button);
    await button.tap();
  }
  await expect(link(page)).toContainText('交接来');
});

test('the question about the next model fits @phone-390-only', async ({ page }) => {
  const two = { id: next, name: '换一家', harness: 'claude', cwd: '/fixture/work', context: answered, modelOut: outOther };
  await open(page, { first: { modelOut: outSame }, more: [two, { ...two, id: child, name: '都用不了', modelOut: outAll }, { ...two, id: 'long-name', name: '长名字', modelOut: outLong }] });
  for (const [name, out] of [[title, outSame], [two.name, outOther], ['都用不了', outAll], ['长名字', outLong]] as const) {
    if (name !== title) await open(page, undefined, name);
    await expect(modelOut(page).locator('p')).toHaveCount('next' in out ? 2 : 4);
    for (const line of await modelOut(page).locator('p').all()) {
      await expect(line).toBeInViewport({ ratio: 1 });
      await whole(line);
    }
    await fits(page);
    if ('next' in out) await tappable(modelOut(page).getByRole('button', { name: /^换成 / }));
  }
});
