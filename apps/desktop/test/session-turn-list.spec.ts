// carries: packages/ui/src/session/TurnRail.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-history.ts, packages/ui/src/session/session-view.css, packages/ui/src/session/connection/index.ts, packages/contract/src/wire/client/page-client.ts
// The turn rail lists the whole session's turns on a desktop (turn-list.ts); mobile-session-turn-list.spec.ts has the phones.
import { expect as quick, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { emit } from './session-quiet.ts';
import { atTop, count, expectCurrent, expectJumped, expectRail, id, jumpToUnloaded, labels, leaveAndReturn, marker, markers, message, openList, returnDrawsWhatIsRead, returnKeepsAnOpenedProcess, returnKeepsATurnsEnd, returnKeepsThePlaceAsRowsCome, rowOf, settle, thread, under } from './turn-list.ts';
import { rail } from './turn-rail.ts';

const expect = quick.configure({ timeout: 20_000 });
test.describe.configure({ timeout: 60_000 });

const words = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text', text }] });
const post = async (request: APIRequestContext, path: string, data: object) => expect((await request.post(`/__fixture/${path}`, { data })).ok()).toBe(true);
/** Sends `text`, whose echo takes history row `row`. */
async function send(page: Page, request: APIRequestContext, text: string, row: string) {
  await post(request, 'prompt-rows', { id, rows: [row] });
  await page.getByLabel('消息', { exact: true }).fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread(page).locator(`[data-message-key="entry-${row}"]`)).toBeVisible();
}
/** The page watches the session's stream. */
const watched = (request: APIRequestContext) =>
  expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain(id);
const scroll = async (page: Page, by: number) => {
  await thread(page).evaluate((el, by) => { el.scrollTop += by; }, by);
  await settle(page);
};

test('the rail lists every turn before they load', async ({ page, request }) => {
  const { state } = await openList(page, request);
  await expectRail(page, count);
  await expectCurrent(page, count);
  // An earlier page: the same turns under the same numbers.
  await thread(page).evaluate(el => { el.scrollTop = 0; });
  await expect(message(page, 36)).toBeAttached();
  expect(state.requests[0]).toBe('?tail=50&before=row-460');
  await expect.poll(() => markers(page).evaluateAll(items => items.map(item => item.getAttribute('aria-label')))).toEqual(labels);
  // A new turn is one more marker before the host lists it, and the same one once a read does.
  await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
  await expect.poll(() => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
  await send(page, request, '再查一处', 'row-480');
  const more = [...labels, '第 41 轮：再查一处'];
  await expectRail(page, 41, more);
  await expectCurrent(page, 41);
  state.rows.push(['row-480', words('user', '再查一处')], ['row-481', words('assistant', '查完了')]);
  const { reads } = state;
  await post(request, 'release', { id, reply: { ...words('assistant', '查完了'), entryId: 'row-481' } });
  await expect.poll(() => state.reads).toBeGreaterThan(reads);
  await settle(page);
  await expectRail(page, 41, more);
});

test('a marker of an unloaded turn reads up to it and jumps', async ({ page, request }) => {
  await jumpToUnloaded(page, await openList(page, request));
});

test('a click while an earlier page is on its way reads up to the turn after it', async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { state, release } = await openList(page, request);
  state.mode = 'hold';
  await thread(page).evaluate(el => { el.scrollTop = 0; });
  await expect.poll(() => state.requests).toEqual(['?tail=50&before=row-460']);
  await marker(page, 3).click();
  await expect(marker(page, 3)).toHaveAttribute('aria-busy', 'true');
  expect(await marker(page, 3).evaluate(el => getComputedStyle(el, '::after').animationName)).toBe('none');
  await release();
  await expectJumped(page, 3);
  expect(state.requests.slice(0, 2)).toEqual(['?tail=50&before=row-460', `?tail=50&before=row-410&from=${rowOf(3)}`]);
});

test('a turn on the page already on its way is not asked for again', async ({ page, request }) => {
  const { state, release } = await openList(page, request);
  state.mode = 'hold';
  await thread(page).evaluate(el => { el.scrollTop = 0; });
  await expect.poll(() => state.requests).toEqual(['?tail=50&before=row-460']);
  await marker(page, 37).click();
  await expect(marker(page, 37)).toHaveAttribute('aria-busy', 'true');
  await release();
  await expectJumped(page, 37);
  await settle(page);
  expect(state.requests.filter(search => search.includes('from='))).toEqual([]);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const [name, act, last] of [
  ['going back to the latest message', async (page: Page) => {
    await scroll(page, -700);
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
  }, count],
  ['sending a message', (page: Page, request: APIRequestContext) => send(page, request, '再查一处', 'row-480'), count + 1],
] as const) test(`${name} calls off the jump`, async ({ page, request }) => {
  const { state, release } = await openList(page, request);
  state.mode = 'hold';
  await marker(page, 3).click();
  await expect.poll(() => state.requests).toHaveLength(1);
  await act(page, request);
  await expect(marker(page, 3)).not.toHaveAttribute('aria-busy', 'true');
  const left = () => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(left).toBeLessThan(2);
  await release();
  // What was read joins above, the reader where they are.
  await expect(message(page, 3)).toBeAttached();
  await settle(page);
  expect(await left()).toBeLessThan(80);
  await expect(message(page, 3)).not.toHaveAttribute('data-selected', 'true');
  await expect(marker(page, last)).toHaveAttribute('aria-current', 'location');
});

test('a jump after a read leaves the message box its focus', async ({ page, request }) => {
  const { state, release } = await openList(page, request);
  state.mode = 'hold';
  await marker(page, 3).click();
  await expect.poll(() => state.requests).toHaveLength(1);
  const box = page.getByLabel('消息', { exact: true });
  await box.click();
  await page.keyboard.type('写到');
  await release();
  await atTop(page, 3);
  await expectCurrent(page, 3);
  await expect(box).toBeFocused();
  await page.keyboard.type('一半');
  await expect(box).toHaveValue('写到一半');
});

test('a failed read puts the marker back', async ({ page, request }) => {
  const { state } = await openList(page, request);
  state.mode = 'fail';
  await marker(page, 3).click();
  await expect(page.getByRole('alert').filter({ hasText: '历史文件读不出来' })).toBeVisible();
  await expectRail(page, count);
  await expect(marker(page, 3)).not.toHaveAttribute('aria-busy', 'true');
  state.mode = 'answer';
  await marker(page, 3).click();
  await expectJumped(page, 3);
});

test('a page that no longer joins puts the marker back', async ({ page, request }) => {
  const { state, release } = await openList(page, request, { running: true });
  await watched(request);
  await settle(page);
  state.mode = 'hold';
  await marker(page, 3).click();
  await expect.poll(() => state.requests).toHaveLength(1);
  // The turn ends far past the rows shown: the read of the latest ones replaces them.
  state.rows.push(...Array.from({ length: 80 }, (_, n): [string, Record<string, unknown>] => [`late-${n}`, words('assistant', `后来的第 ${n} 条`)]));
  await post(request, 'release', { id, reply: { ...words('assistant', '后来的第 79 条'), entryId: 'late-79' } });
  await expect(message(page, count)).toHaveCount(0);
  await expect(marker(page, 3)).toHaveAttribute('aria-busy', 'true');
  await release();
  await expect(marker(page, 3)).not.toHaveAttribute('aria-busy', 'true');
  await expectRail(page, count);
  await expect(message(page, 3)).toHaveCount(0);
  const asked = () => state.requests.filter(search => search.includes('from='));
  expect(asked()).toHaveLength(1);
  await marker(page, 3).click();
  await expectJumped(page, 3);
  expect(asked()).toHaveLength(2);
});

test('a jump during a streamed reply stays', async ({ page, request }) => {
  const { state } = await openList(page, request);
  await send(page, request, '再查一处', 'row-480');
  state.rows.push(['row-480', words('user', '再查一处')]);
  await expect(thread(page).getByText('流式')).toBeVisible();
  const add = (n: number) => emit(request, id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `\n\n片段 ${n}` } });
  await add(0);
  await expect(thread(page).getByText('片段 0', { exact: true })).toBeInViewport();
  await marker(page, 3).click();
  await expectJumped(page, 3);
  for (let n = 1; n <= 5; n++) {
    await add(n);
    await expect(thread(page).getByText(`片段 ${n}`, { exact: true })).toBeAttached();
    await settle(page);
    await atTop(page, 3);
  }
  await expectCurrent(page, 3);
});

test('an edit cuts the rail', async ({ page, request }) => {
  const { state } = await openList(page, request);
  await marker(page, 38).click();
  await expectJumped(page, 38);
  await page.route(new RegExp(`/api/agent/${id}$`), route => {
    const { editOf, ...body } = route.request().postDataJSON();
    if (editOf === undefined) return route.fallback();
    // The host cuts its history with the new turn; the fixture's own rows are not these.
    expect(editOf).toBe(rowOf(38));
    state.rows.splice(37 * 12, Infinity, ['row-edited', words('user', '换个问法')]);
    return route.continue({ postData: JSON.stringify(body) });
  });
  await message(page, 38).hover();
  await message(page, 38).getByRole('button', { name: '从此处编辑' }).click();
  await send(page, request, '换个问法', 'row-edited');
  const cut = [...labels.slice(0, 37), '第 38 轮：换个问法'];
  await expectRail(page, 38, cut);
  state.rows.push(['row-reply', words('assistant', '好')]);
  await post(request, 'release', { id, reply: { ...words('assistant', '好'), entryId: 'row-reply' } });
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await settle(page);
  await expectRail(page, 38, cut);
});

test('the big marker follows the reading', async ({ page, request }) => {
  await openList(page, request);
  await marker(page, 1).click();
  await expectJumped(page, 1);
  await scroll(page, await under(page, 10));
  await expectCurrent(page, 10);
  // Within a turn the rail does not change at all.
  await rail(page).evaluate(el => {
    const seen = Object.assign(window, { railChanges: 0 });
    new MutationObserver(changes => { seen.railChanges += changes.length; }).observe(el, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  for (let n = 0; n < 5; n++) await scroll(page, 60);
  expect(await page.evaluate(() => (window as unknown as { railChanges: number }).railChanges)).toBe(0);
  expect(await under(page, 10)).toBe(-300);
  await scroll(page, await under(page, 11) - 60);
  await expectCurrent(page, 10);
  await scroll(page, 40);
  await expectCurrent(page, 11);
  // Only the clicked message is marked, not the ones scrolled past.
  await expect(thread(page).locator('[data-selected]')).toHaveCount(1);
  await expect(message(page, 1)).toHaveAttribute('data-selected', 'true');
  // Left and come back to, the session is where it was, its marker too.
  const session = (name: RegExp) => page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name });
  await session(/^Claude 历史/).click();
  await expect(message(page, 11)).toHaveCount(0);
  await session(/^Pi 历史/).click();
  await expect.poll(() => under(page, 11)).toBe(20);
  await expectCurrent(page, 11);
  await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
  await expectCurrent(page, count);
});

test('a new turn leaves the big marker with a reader further up', async ({ page, request }) => {
  await openList(page, request, { running: true });
  await watched(request);
  await scroll(page, -700);
  await expectCurrent(page, count);
  await emit(request, id, { type: 'message_end', message: { ...words('user', '别处来的一句'), entryId: 'row-480' } });
  await expect(markers(page)).toHaveCount(count + 1);
  await settle(page);
  await expectCurrent(page, count);
});

test('earlier rows are no new messages', async ({ page, request }) => {
  const { state } = await openList(page, request, { running: true });
  await watched(request);
  const latest = page.getByRole('button', { name: '回到最新消息', exact: true });
  const unseen = latest.locator('.session-jump-unseen');
  await thread(page).evaluate(el => { el.scrollTop = 0; });
  await expect(message(page, 36)).toBeAttached();
  await settle(page);
  await expect(latest).toHaveAttribute('data-shown', 'true');
  await expect(unseen).toHaveCount(0);
  await marker(page, 3).click();
  await expectJumped(page, 3);
  await settle(page);
  await expect(unseen).toHaveCount(0);
  expect(state.requests.length).toBeGreaterThan(1);
  // One that did come is marked as ever.
  await emit(request, id, { type: 'message_end', message: { ...words('assistant', '后来的一句'), entryId: 'row-480' } });
  await expect(unseen).toHaveCount(1);
  await expect(latest).toHaveAttribute('aria-description', '有新消息');
});

test('a clicked turn near the end stays the big one', async ({ page, request }) => {
  await openList(page, request, { shortEnd: 3 });
  await marker(page, 1).click();
  await expectJumped(page, 1);
  await marker(page, 39).click();
  await expect(message(page, 39)).toBeFocused();
  // The thread ends before turn 39 can reach its top.
  expect(await under(page, 39)).toBeGreaterThan(40);
  await settle(page);
  await expectCurrent(page, 39);
  await expect(message(page, 39)).toHaveAttribute('data-selected', 'true');
});

test('a return to the session draws what is being read, not all that was', async ({ page, request }) => {
  await returnDrawsWhatIsRead(page, await openList(page, request));
});

test('a return to the calls that end a turn finds them where they were', async ({ page, request }) => {
  await returnKeepsATurnsEnd(page, await openList(page, request));
});

test('a return finds the message being read where it was as newer and earlier rows come together', async ({ page, request }) => {
  await returnKeepsThePlaceAsRowsCome(page, await openList(page, request, { shortEnd: count }));
});

test('a return during an outage does not ask for the earlier page over and over, and reads it once the host is back', async ({ page, request }) => {
  await openList(page, request, { shortEnd: count });
  await marker(page, 3).click();
  await expectJumped(page, 3);
  await marker(page, 25).click();
  await expectJumped(page, 25);
  let down = true, asked = 0;
  await page.route(new RegExp(`/api/sessions/${id}`), route => {
    if (!down) return route.fallback();
    if (route.request().url().includes('/context?')) asked++;
    return route.abort('connectionrefused');
  });
  await leaveAndReturn(page);
  await page.waitForTimeout(3_000);
  // One or a few before the page knows of the outage, where a loop asked some sixty times a second.
  expect(asked).toBeLessThan(10);
  await expect(message(page, 21)).toHaveCount(0);
  down = false;
  await expect(message(page, 21)).toBeAttached();
});

test('scrolling to words only a screen reader sees leaves the thread in place', async ({ page, request }) => {
  await openList(page, request);
  await marker(page, 3).click();
  await expectJumped(page, 3);
  const top = (await thread(page).boundingBox())!.y;
  const hidden = thread(page).locator('.session-sr-only').last();
  await hidden.evaluate(el => el.scrollIntoView());
  await settle(page);
  expect(await page.locator('.session-transcript-frame').evaluate(el => el.scrollTop)).toBe(0);
  expect((await thread(page).boundingBox())!.y).toBe(top);
  await expect(hidden.locator('..')).toBeInViewport();
});

test('an earlier page the host refuses is not asked for again until the reader scrolls', async ({ page, request }) => {
  const { state } = await openList(page, request);
  state.mode = 'fail';
  await thread(page).evaluate(el => { el.scrollTop = 0; });
  const refusal = page.getByRole('alert').filter({ hasText: '历史文件读不出来' });
  await expect(refusal).toBeVisible();
  await refusal.evaluate(el => {
    const seen = Object.assign(window, { refusalGone: false });
    new MutationObserver(() => { seen.refusalGone ||= !el.isConnected; }).observe(document.body, { subtree: true, childList: true });
  });
  await page.waitForTimeout(2_000);
  expect(state.requests.length).toBeLessThanOrEqual(5);
  await expect(refusal).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { refusalGone: boolean }).refusalGone)).toBe(false);
  state.mode = 'answer';
  await thread(page).hover();
  await page.mouse.wheel(0, 40);
  await expect(message(page, 36)).toBeAttached();
  await expect(refusal).toHaveCount(0);
});

test('a return to the calls of an opened process finds them where they were', async ({ page, request }) => {
  await openList(page, request, { shortEnd: count, thinking: true });
  await returnKeepsAnOpenedProcess(page);
});
