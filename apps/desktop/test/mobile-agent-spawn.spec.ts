// carries: packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/AgentSessions.tsx, packages/ui/src/session/session-view.css, packages/ui/src/session/session-tools.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { eachHarnessWorld, letter, openStarted, parent, review, spawnWorld, tests } from './agent-spawn-fixture.ts';
import { button, expectFinger } from './finger-target.ts';
import { drawer, openPhoneApp } from './phone-fixture.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .shell-rail, .session-view, .session-meta, .session-started-by')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
const tappable = async (target: Locator) => expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(36);

for (const tag of ['', ' @phone-390-only']) test(`the started session panel fits the entire model and effort on a phone${tag}`, async ({ page }) => {
  const world = spawnWorld();
  const child = world.sessions.find(row => row.id === tests)!;
  Object.assign(child, { lastReply: { model: { id: 'codex-mobile-test' }, effort: 'medium' } });
  await openPhoneApp(page, world);
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByText('修登录超时', { exact: true }).click();
  await page.locator('.session-meta').getByRole('button', { name: /^后台：1 个/ }).tap();
  await page.getByRole('list', { name: '运行中的子 agent 和任务' }).getByRole('button').tap();
  const head = page.locator('.session-running-detail-head');
  const model = head.locator('.session-running-detail-model');
  await expect(model).toBeInViewport({ ratio: 1 });
  await expect(model).toHaveText('codex-mobile-test · 中');
  expect(await head.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('on a phone the started sessions open from a search in the drawer and from above the message box, and lead back @phone-390-only', async ({ page }) => {
  await openPhoneApp(page, spawnWorld());
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await expect(drawer(page).locator('.shell-session-title')).toHaveText(['修登录超时', '价格表支持多币种']);
  await fits(page);
  await openStarted(page, '看登录超时的改动');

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
  const started = page.getByRole('list', { name: '运行中的子 agent 和任务' }).getByRole('button');
  await expect(started).toHaveText(['手机宽度跑测试运行中']);
  for (const target of await started.all()) await tappable(target);
  await fits(page);
  await started.first().tap();
  const panel = page.getByRole('dialog', { name: '子 agent 详情' });
  await expect(panel.getByRole('region', { name: '任务' })).toContainText('手机宽度跑测试：npm test');
  expect(await panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await panel.getByRole('textbox', { name: '插话内容' }).fill('先跑登录那几条');
  await panel.getByRole('button', { name: '发送' }).tap();
  await expect(panel.getByRole('list', { name: '已发送的插话' })).toContainText('已送达');
  const whole = panel.getByRole('button', { name: '打开完整会话' });
  await expect(whole).toBeInViewport({ ratio: 1 });
  await expectFinger(whole, button);
  await whole.tap();
  await expect(from).toBeVisible();
});

test('on a phone what two started sessions ask is answered from the one that started them @phone-390-only', async ({ page }) => {
  await openPhoneApp(page, spawnWorld({ reviewing: true }));
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: '修登录超时 Claude Code' }).click();
  for (const [id, title] of [[tests, '运行这条命令？'], [review, '改这个文件？']]) {
    expect((await page.request.post('/__fixture/dialog', { data: { id, dialog: { id: `ask-${id}`, method: 'confirm', title, message: 'npm run lint' } } })).ok()).toBe(true);
  }
  const card = (title: string) => page.locator('.session-dialog').filter({ hasText: `子 agent「${title}」` });
  await expect(page.locator('.session-dialog')).toHaveCount(2, { timeout: 15_000 });
  await fits(page);
  for (const title of ['看登录超时的改动', '手机宽度跑测试']) {
    const allow = card(title).getByRole('button', { name: '允许一次' });
    await allow.scrollIntoViewIfNeeded();
    await expectFinger(allow, button);
    await allow.tap();
    await expect(card(title)).toHaveCount(0);
  }
  await expect(page.locator('.session-dialog')).toHaveCount(0);
});

test('on a phone each started session is one line @phone-390-only', async ({ page }) => {
  await openPhoneApp(page, eachHarnessWorld());
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: '修登录超时 Claude Code' }).click();
  await page.locator('.session-meta').getByRole('button', { name: /^后台：4 个/ }).click();
  const started = page.locator('.session-running-started');
  await expect(started).toHaveCount(4);
  for (const one of await started.all()) {
    expect((await one.boundingBox())!.height).toBe(44);
    expect((await one.locator('.session-running-name').boundingBox())!.width).toBeGreaterThan(60);
    await expect(one.getByRole('button')).toHaveCount(1);
  }
  expect(await page.locator('.session-running-popover').evaluate(list => list.scrollWidth - list.clientWidth)).toBe(0);
  await fits(page);
});

test('on a phone a long title of a started session leaves its state in sight @phone-390-only', async ({ page }) => {
  const world = spawnWorld(), name = '看登录超时的改动，只挑漏洞，不改任何文件，'.repeat(3);
  Object.assign(world.sessions.find(({ id }) => id === tests)!, { name });
  await openPhoneApp(page, world);
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await drawer(page).getByRole('button', { name: '修登录超时 Claude Code' }).click();
  await page.locator('.session-meta').getByRole('button', { name: /^后台：1 个/ }).click();
  await expect(page.locator('.session-running-started').first().locator('.session-running-state')).toBeInViewport({ ratio: 1 });
});

test('on a phone a started card, the line of its conclusion, 后台 and the drawer sub-agent sheet stay legible and tappable @phone-390-only', async ({ page }) => {
  const world = spawnWorld({ reviewing: true }), long = '看登录超时的改动，只挑漏洞，不改任何文件，'.repeat(3);
  const [from, reviewing, ...more] = world.sessions;
  Object.assign(from!, { pinnedAt: 1 });
  Object.assign(reviewing!, { name: long, running: false });
  Object.assign(more[0]!, { name: `手机宽度${long}`, awaiting: true });
  const finished = Array.from({ length: 12 }, (_, at) => ({ ...reviewing!, id: `7b2b8a3e-9c31-4b5a-8f77-2eac419d3b${10 + at}`, name: `第 ${at + 1} 份 ${long}` }));
  const archivedChild = { ...reviewing!, id: '7b2b8a3e-9c31-4b5a-8f77-2eac419d3b99', name: '已归档子任务' };
  from!.context.push(letter('result:letter-7', finished[0]!.id, finished[0]!.name, '出错停下了：额度用完了', 0));
  world.sessions.push(...finished, archivedChild);
  world.archived = [archivedChild.id];
  await openPhoneApp(page, world);
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await expect(drawer(page).locator('.shell-session-title')).toHaveText(['修登录超时', '价格表支持多币种']);

  const item = drawer(page).locator('.shell-session-item').filter({ hasText: '修登录超时' });
  const tag = item.locator(`[data-rail-started="${parent}"]`);
  await expect(tag).toBeVisible();
  await expect(tag).toHaveAttribute('data-tone', 'amber');
  await expect(tag).toHaveAttribute('aria-label', '子 agent 14 · 1 待答复');
  const [tagBox, titleBox, pinBox, menuBox] = await Promise.all([
    tag.boundingBox(),
    item.locator('.shell-session-title').boundingBox(),
    item.locator('.shell-session-pin').boundingBox(),
    item.locator('.shell-group-menu summary').boundingBox(),
  ]);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(pinBox!.x + 0.5);
  expect(pinBox!.x + pinBox!.width).toBeLessThanOrEqual(menuBox!.x + 0.5);
  expect(tagBox!.y).toBeGreaterThan(titleBox!.y + titleBox!.height);

  const sheetLayer = page.getByRole('dialog', { name: '修登录超时的子 agent' });
  const sheet = sheetLayer.locator('.rail-agent-sheet');
  for (const [edge, y] of [
    ['top-edge', tagBox!.y - 2],
    ['bottom-edge', tagBox!.y + tagBox!.height + 3],
  ] as const) {
    await page.touchscreen.tap(tagBox!.x + tagBox!.width / 2, y);
    await expect(sheetLayer, edge).toBeVisible();
    await sheet.getByRole('button', { name: '关闭', exact: true }).tap();
    await expect(sheetLayer, edge).toHaveCount(0);
    await expect(drawer(page), edge).toBeVisible();
  }

  await tag.tap();
  await expect(sheetLayer).toBeVisible();
  const sheetBox = (await sheet.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(Math.abs(sheetBox.y + sheetBox.height - vp.height)).toBeLessThanOrEqual(2);
  await expect(sheet.getByRole('region', { name: '运行中', exact: true }).locator('.shell-session-item')).toHaveCount(1);
  const doneGroup = sheet.getByRole('region', { name: '已完成', exact: true });
  await expect(doneGroup.locator('.shell-session-item')).toHaveCount(10);
  await expect(sheet).not.toContainText('已归档子任务');
  const rest = doneGroup.getByRole('button', { name: '再看 3 个' });
  await rest.tap();
  await expect(rest).toHaveCount(0);
  await expect(doneGroup.locator('.shell-session-item')).toHaveCount(13);
  await sheet.getByRole('button', { name: '关闭', exact: true }).tap();
  await expect(sheetLayer).toHaveCount(0);
  await expect(drawer(page)).toBeVisible();

  await drawer(page).getByRole('button', { name: '修登录超时 Claude Code' }).click();
  const cards = page.locator('details[data-kind="agent"]');
  await expect(cards).toHaveCount(15);
  await expect(cards.locator('.session-tool-status').filter({ hasText: '失败' })).toHaveCount(1);
  const whole = async (states: Locator) => {
    for (const state of await states.all()) {
      const { x, width } = (await state.boundingBox())!, cut = await state.evaluate(element => element.scrollWidth - element.clientWidth);
      expect([x >= 0, x + width <= 390, cut]).toEqual([true, true, 0]);
    }
  };
  await whole(cards.locator('.session-tool-status'));
  await cards.first().locator('summary').tap();
  await expectFinger(cards.first().getByRole('button', { name: '查看详情' }), { box: 26, reach: 44 });
  await whole(page.locator('.session-notice-row .session-notice-state'));
  await fits(page);

  await page.locator('.session-meta').getByRole('button', { name: /^后台：1 个.*1 个待答复$/ }).tap();
  await expect(page.locator('.session-running-part')).toHaveCount(0);
  await expect(page.locator('.session-running-started')).toHaveCount(1);
  await whole(page.locator('.session-running-state'));
  await fits(page);

  await page.getByRole('button', { name: /^会话导航/ }).tap();
  await drawer(page).locator(`[data-rail-started="${parent}"]`).tap();
  await expect(sheetLayer).toBeVisible();
  await sheet.getByRole('region', { name: '在跑', exact: true }).locator('.shell-session-row').first().tap();
  await expect(sheetLayer).toHaveCount(0);
  await expect(drawer(page)).toBeHidden();
  await expect(page.locator('.session-started-by')).toContainText('由「修登录超时」派出');
});
