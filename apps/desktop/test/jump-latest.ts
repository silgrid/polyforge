// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css
// Read more than a quarter of a screen back from the newest message and the round 「↓」 shows; a reply streaming in
// meanwhile marks it with a dot, said as 「有新消息」.
import { expect } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { longThread } from './turn-rail.ts';

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const jump = (page: Page) => page.getByRole('button', { name: '回到最新消息', exact: true });
const fromEnd = (page: Page) => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
/** Until the button shows: a render before the scroll event lands follows the tail again. */
async function readBack(page: Page) {
  await expect(async () => {
    await thread(page).evaluate(el => el.scrollTo({ top: 0 }));
    await expect(jump(page)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

/** Its newest answer is 「第 30 答」. */
export async function openLongSession(page: Page, request: APIRequestContext, phone: boolean) {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  const history = longThread(30);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: history, entryIds: history.map((_, index) => `row-${index}`), hasMore: false } } }));
  await signIn(page);
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByTitle('Pi 历史', { exact: true }).click();
  await expect(thread(page).getByText('第 30 答')).toBeVisible();
}

export async function checkJumpLatest(page: Page, request: APIRequestContext, info: TestInfo, phone: boolean) {
  const width = page.viewportSize()!.width;
  // At, or within a quarter of a screen of, the newest message.
  expect(await fromEnd(page)).toBeLessThan(80);
  await expect(jump(page)).toHaveCount(0);
  await readBack(page);
  await expect(jump(page)).not.toHaveAccessibleDescription('有新消息');
  // Measured once its rise is over.
  await expect(jump(page)).toHaveCSS('opacity', '0.28');
  await expect(jump(page)).toHaveCSS('transform', /^matrix\(1, 0, 0, 1, -16, 0\)$/);
  const button = (await jump(page).boundingBox())!;
  const frame = (await thread(page).boundingBox())!;
  const composer = (await page.locator('.session-dock').boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(composer.y);
  expect(Math.abs(button.x + button.width / 2 - (frame.x + frame.width / 2))).toBeLessThanOrEqual(12);
  expect(Math.round(button.width)).toBe(32);
  expect(Math.round(button.height)).toBe(32);
  if (phone) {
    // Its press area: 44 px across, the circle in its middle.
    const hit = await jump(page).evaluate(node => {
      const box = node.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      return [[x - 21, y], [x + 21, y], [x, y - 21], [x, y + 21]].map(([px, py]) => document.elementFromPoint(px, py) === node);
    });
    expect(hit).toEqual([true, true, true, true]);
  } else {
    await jump(page).hover();
    await expect(jump(page)).toHaveCSS('opacity', '1');
    await page.mouse.move(1, 1);
    await expect(jump(page)).toHaveCSS('opacity', '0.28');
  }
  await page.screenshot({ path: info.outputPath(`jump-latest-${phone ? 'phone' : 'desktop'}-${width}.png`) });
  if (phone) await jump(page).tap();
  else {
    await page.keyboard.press('Shift');
    await jump(page).focus();
    // Reached by the keyboard it reads clearly too.
    await expect(jump(page)).toHaveCSS('opacity', '1');
    await page.keyboard.press('Enter');
  }
  await expect.poll(() => fromEnd(page)).toBeLessThan(2);
  await expect(jump(page)).toHaveCount(0);

  // A reply starts at the newest end; read back, then more of it streams in.
  await page.getByLabel('消息', { exact: true }).fill('继续');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread(page).locator('article[data-streaming]')).toContainText('流式');
  await readBack(page);
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '（又一段）' } } } })).ok()).toBe(true);
  await expect(jump(page)).toHaveAccessibleDescription('有新消息');
  await expect(jump(page).locator('.session-jump-unseen')).toBeVisible();
  await page.screenshot({ path: info.outputPath(`jump-latest-unseen-${phone ? 'phone' : 'desktop'}-${width}.png`) });
  await jump(page).click();
  await expect.poll(() => fromEnd(page)).toBeLessThan(2);
  await expect(jump(page)).toHaveCount(0);
  await expect(thread(page).locator('article[data-streaming]')).toContainText('（又一段）');
}
