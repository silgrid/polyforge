// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css
// Shared by session-jump-latest.spec.ts (desktop) and mobile-session-jump-latest.spec.ts (phones): read more than a
// quarter of a screen back from the newest message and a round 「↓」 shows over the thread's foot, centred, above the
// composer; it scrolls to the newest message and goes once there. A reply streaming in meanwhile marks it with a dot,
// said as 「有新消息」. As pi-web's: 32 px and faint, clear under the pointer or the keyboard's focus; a finger presses it
// anywhere within 44 px.
import { expect } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';
import { longThread } from './turn-rail.ts';

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const jump = (page: Page) => page.getByRole('button', { name: '回到最新消息', exact: true });
const fromEnd = (page: Page) => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
/** Scrolls back to the top until the button shows: a render before the scroll event lands follows the tail again. */
async function readBack(page: Page) {
  await expect(async () => {
    await thread(page).evaluate(el => el.scrollTo({ top: 0 }));
    await expect(jump(page)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

/** Signed in through the page, Pi 历史 open with a long thread (its newest answer 「第 30 答」). */
export async function openLongSession(page: Page, request: APIRequestContext, phone: boolean) {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  const history = longThread(30);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: history, entryIds: history.map((_, index) => `row-${index}`), hasMore: false } } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByTitle('Pi 历史', { exact: true }).click();
  await expect(thread(page).getByText('第 30 答')).toBeVisible();
}

export async function checkJumpLatest(page: Page, request: APIRequestContext, info: TestInfo, phone: boolean) {
  const width = page.viewportSize()!.width;
  // At (or within a quarter of a screen of) the newest message: no button.
  expect(await fromEnd(page)).toBeLessThan(80);
  await expect(jump(page)).toHaveCount(0);
  // Read back: the button, centred over the thread's foot, above the composer.
  await readBack(page);
  await expect(jump(page)).not.toHaveAccessibleDescription('有新消息');
  // Faded in: measured once its rise is over.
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
  // A tap (a click, or Enter on a desktop's keyboard) goes to the newest message, and the button goes.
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

  // A reply starts at the newest end; read back, then more of it streams in: the button carries a dot.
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
