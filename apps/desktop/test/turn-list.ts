// carries: packages/ui/src/session/TurnRail.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-history.ts, packages/ui/src/session/session-view.css, packages/ui/src/session/connection/index.ts, packages/contract/src/wire/client/page-client.ts
// Shared by session-turn-list.spec.ts (desktop) and mobile-session-turn-list.spec.ts (phones): a session of 40 turns of 12
// rows, of which the page reads the latest 20 rows first. The host lists every turn, so the rail (「会话轮次」) has them all
// from the start, the same on both, and a marker of a turn not loaded reads back to it.
import { expect as quick } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { emit, open } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';
import { rail } from './turn-rail.ts';

const expect = quick.configure({ timeout: 20_000 });
export const id = 'seed-pi';
export const count = 40;
const perTurn = 12;
/** The history row of turn `n`'s message. */
export const rowOf = (n: number) => `row-${(n - 1) * perTurn}`;

const words = (value: string) => [{ type: 'text', text: value }];
const picture = { type: 'image', omitted: 'too-large' };
const long = '第 5 问很长：'.padEnd(400, '把每一处都查一遍');
const asked = (n: number) => n === 5 ? words(long) : n === 7 ? [picture] : words(`第 ${n} 问，查第 ${n} 处`);
/** What each marker says, from what was asked. */
export const labels = Array.from({ length: count }, (_, index) => {
  const n = index + 1;
  return n === 5 ? `第 5 轮：${long.slice(0, 71)}…` : n === 7 ? '第 7 轮' : `第 ${n} 轮：第 ${n} 问，查第 ${n} 处`;
});

const call = (n: number, k: number) => ({ type: 'tool', toolKey: `00000000-0000-4000-8000-${String(n * 100 + k).padStart(12, '0')}`,
  toolName: 'Read', args: { file_path: `part-${n}-${k}.md` }, ended: true, isError: false, output: 'ok' });
/** A turn's rows: its message, ten calls and an answer taller than the screen (`short`: of one line), `thinking` before it. */
const turn = (n: number, short: boolean, thinking: boolean): Row[] => [{ role: 'user', content: asked(n) }, ...Array.from({ length: perTurn - 2 }, (_, k) => call(n, k)),
  { role: 'assistant', content: [...thinking ? [{ type: 'thinking', thinking: '想一想' }] : [],
    ...words(short ? `第 ${n} 答` : Array.from({ length: 40 }, (_, k) => `第 ${n} 答第 ${k + 1} 段`).join('\n\n'))] }]
  .map((row, index) => [`row-${(n - 1) * perTurn + index}`, row]);

/** The host: `rows` as its history now, `mode` how it answers an earlier page, `requests` the earlier pages asked for. */
export async function host(page: Page, { shortEnd = 0, thinking = false } = {}) {
  const state = { rows: Array.from({ length: count }, (_, n) => turn(n + 1, n >= count - shortEnd, thinking)).flat(),
    mode: 'answer' as 'answer' | 'hold' | 'fail', requests: [] as string[], held: [] as Route[], reads: 0 };
  const answer = (route: Route) => {
    const { searchParams: query } = new URL(route.request().url());
    const { rows } = state, before = query.get('before'), from = query.get('from');
    const end = before ? rows.findIndex(([entry]) => entry === before) : rows.length;
    const start = from ? rows.findIndex(([entry]) => entry === from) : Math.max(0, end - Number(query.get('tail')));
    const page = rows.slice(start, end);
    if (!before) state.reads++;
    return route.fulfill({ json: { sessionId: id, ...(before ? { before } : {}),
      context: { messages: page.map(([, row]) => row), entryIds: page.map(([entry]) => entry), hasMore: start > 0, oldestEntryId: page[0]?.[0] },
      ...(before ? {} : { turns: rows.flatMap(([entryId, row]) => row.role !== 'user' ? []
        : [{ entryId, text: (row.content as { text?: string }[]).map(block => block.text ?? '').join('\n').slice(0, 300) }]) }) } });
  };
  await page.route(new RegExp(`/api/sessions/${id}(?:/context)?\\?`), route => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith('/context')) return answer(route);
    state.requests.push(url.search);
    if (state.mode === 'hold') return void state.held.push(route);
    if (state.mode === 'fail') return route.fulfill({ status: 500, json: { error: '历史文件读不出来' } });
    return answer(route);
  });
  return { state, async release() {
    state.mode = 'answer';
    for (const route of state.held.splice(0)) await answer(route);
  } };
}

export const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
export const markers = (page: Page) => rail(page).getByRole('button');
export const marker = (page: Page, n: number) => markers(page).nth(n - 1);
export const message = (page: Page, n: number) => thread(page).locator(`[data-message-key="entry-${rowOf(n)}"]`);

/** Opens the session on a host of its own (`running`: with a turn at work), its latest turn's answer shown. */
export async function openList(page: Page, request: APIRequestContext, { running = false, shortEnd = 0, thinking = false } = {}) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const history = await host(page, { shortEnd, thinking });
  if (running) await emit(request, id, { type: 'agent_start' });
  await open(page, /^Pi 历史/);
  await expect(message(page, count)).toBeAttached();
  return history;
}

/** The rail has `all` in order, turn `n`'s marker the only big one. */
export async function expectRail(page: Page, n: number, all: readonly string[] = labels) {
  await expect.poll(() => markers(page).evaluateAll(items => items.map(item => item.getAttribute('aria-label')))).toEqual(all);
  await expectBig(page, n);
  expect(await markers(page).evaluateAll(items => items.map(item => item.getAttribute('title')))).toEqual(all);
}
async function expectBig(page: Page, n: number) {
  await expect.poll(() => markers(page).evaluateAll(items => items.flatMap((item, index) => item.hasAttribute('aria-current') ? [index + 1] : [])),
    { message: `turn ${n} is the big one` }).toEqual([n]);
}
/** Turn `n`'s marker is the only big one, and in view. */
export async function expectCurrent(page: Page, n: number) {
  await expectBig(page, n);
  const [box, frame] = [(await marker(page, n).boundingBox())!, (await rail(page).boundingBox())!];
  expect(box.y).toBeGreaterThanOrEqual(frame.y - 0.5);
  expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height + 0.5);
}
/** How far turn `n`'s message starts under the thread's top. */
export const under = (page: Page, n: number) => message(page, n).evaluate(el =>
  Math.round(el.getBoundingClientRect().top - el.closest('.session-thread')!.getBoundingClientRect().top) + 0);
/** Turn `n`'s message stands at the thread's top, the 2 px frame around it whole. */
export const atTop = (page: Page, n: number) => expect.poll(async () => Math.abs(await under(page, n) - 4), { message: `turn ${n} at the top` }).toBeLessThanOrEqual(1);
/** The thread shows turn `n` as a click on its marker leaves it: at the top, focused, marked, its marker the big one. */
export async function expectJumped(page: Page, n: number) {
  await expect(message(page, n)).toBeFocused();
  await atTop(page, n);
  await expect(thread(page).locator('[data-selected]')).toHaveCount(1);
  await expect(message(page, n)).toHaveAttribute('data-selected', 'true');
  await expectCurrent(page, n);
}
export const settle = (page: Page) => page.evaluate(() => new Promise<void>(done => {
  let frames = 5;
  const next = () => frames-- ? requestAnimationFrame(next) : done();
  next();
}));

/** A press on the marker of a turn not loaded: the marker says it is read, one request goes, and the thread ends at the turn. */
export async function jumpToUnloaded(page: Page, { state, release }: Awaited<ReturnType<typeof openList>>) {
  state.mode = 'hold';
  await marker(page, 3).click();
  await expect(marker(page, 3)).toHaveAttribute('aria-busy', 'true');
  for (const name of ['aria-label', 'title']) await expect(marker(page, 3)).toHaveAttribute(name, `${labels[2]}（正在读取…）`);
  await marker(page, 3).click();
  await expect.poll(() => state.requests).toEqual([`?tail=50&before=row-460&from=${rowOf(3)}`]);
  await release();
  await expectJumped(page, 3);
  await expectRail(page, 3);
  expect(state.requests.filter(search => search.includes('from='))).toHaveLength(1);
}

/** Shows another session, then this one again. */
export async function leaveAndReturn(page: Page) {
  if (page.viewportSize()!.width < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(message(page, count)).toHaveCount(0);
  await page.getByRole('tablist', { name: '会话标签' }).getByRole('tab', { name: /^Pi 历史/ }).click();
  await expect(message(page, count)).toBeAttached();
  await settle(page);
}
const drawn = (page: Page) => thread(page).locator('[data-message-key]').count();

/** After the whole session was read back to turn 3: the end is drawn anew alone, a turn read further up from that turn on. */
export async function returnDrawsWhatIsRead(page: Page, history: Awaited<ReturnType<typeof openList>>) {
  await jumpToUnloaded(page, history);
  expect(await drawn(page)).toBeGreaterThan(70);
  await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
  const gap = () => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(gap).toBeLessThan(2);
  await leaveAndReturn(page);
  expect(await gap()).toBeLessThan(2);
  expect(await drawn(page)).toBeLessThan(25);
  await expectRail(page, count);
  // The turns not drawn are read again when asked for.
  await marker(page, 3).click();
  await expectJumped(page, 3);
  await marker(page, 20).click();
  await expectJumped(page, 20);
  await leaveAndReturn(page);
  await atTop(page, 20);
  await expect(message(page, 3)).toHaveCount(0);
  await expectRail(page, 20);
}

/** Turn 20 ends on calls after its answer: a reader among them is given their place back, not the turn after them. */
export async function returnKeepsATurnsEnd(page: Page, history: Awaited<ReturnType<typeof openList>>) {
  const { rows } = history.state;
  rows.splice(rows.findIndex(([entry]) => entry === rowOf(21)), 0, ...Array.from({ length: 25 }, (_, k): Row => [`end-${k}`, call(20, 50 + k)]));
  await jumpToUnloaded(page, history);
  await marker(page, 21).click();
  await expectJumped(page, 21);
  await thread(page).evaluate(el => { el.scrollTop -= 200; });
  await settle(page);
  // What stands at the thread's top, and where.
  const place = () => thread(page).evaluate(el => {
    const { top } = el.getBoundingClientRect();
    const card = [...el.querySelectorAll<HTMLElement>('details[data-tool-key]')].find(item => item.getBoundingClientRect().bottom > top)!;
    return { card: card.dataset.toolKey, under: Math.round(card.getBoundingClientRect().top - top) };
  });
  const before = { ...await place(), next: await under(page, 21) };
  expect(before.next).toBeGreaterThan(150);
  await leaveAndReturn(page);
  const after = { ...await place(), next: await under(page, 21) };
  expect(after.card).toBe(before.card);
  expect(Math.abs(after.under - before.under)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.next - before.next)).toBeLessThanOrEqual(1);
  await expect(message(page, 3)).toHaveCount(0);
}

/** Turn 25 is read again while newer rows came: the latest rows and the page before them, drawn at once, leave it in place. */
export async function returnKeepsThePlaceAsRowsCome(page: Page, history: Awaited<ReturnType<typeof openList>>) {
  await marker(page, 3).click();
  await expectJumped(page, 3);
  await marker(page, 25).click();
  await expectJumped(page, 25);
  history.state.rows.push(['new-0', { role: 'user', content: words('又问一处') }],
    ['new-1', { role: 'assistant', content: words(Array.from({ length: 12 }, (_, k) => `又答第 ${k + 1} 段`).join('\n\n')) }]);
  const gate = Promise.withResolvers<void>();
  let held = 0;
  await page.route(new RegExp(`/api/sessions/${id}(?:/context)?\\?`), async route => {
    held++;
    await gate.promise;
    await route.fallback();
  });
  await leaveAndReturn(page);
  await expect.poll(() => held).toBe(2);
  const before = await under(page, 25);
  gate.resolve();
  await expect(thread(page).locator('[data-message-key="entry-new-1"]')).toBeAttached();
  await expect(message(page, 21)).toBeAttached();
  await settle(page);
  expect(Math.abs(await under(page, 25) - before)).toBeLessThanOrEqual(1);
}

/** Among an opened process's calls: the thinking that ends it is a row of no entry, and no place to come back to. */
export async function returnKeepsAnOpenedProcess(page: Page) {
  await marker(page, 3).click();
  await expectJumped(page, 3);
  await marker(page, 25).click();
  await expectJumped(page, 25);
  await message(page, 25).locator('xpath=following::button[contains(@class,"session-process-toggle")][1]').click();
  const card = thread(page).locator(`details[data-tool-key="${call(25, 5).toolKey}"]`);
  const place = () => card.evaluate(el => Math.round(el.getBoundingClientRect().top - el.closest('.session-thread')!.getBoundingClientRect().top));
  await expect(card).toBeVisible();
  const top = await place();
  await thread(page).evaluate((el, by) => { el.scrollTop += by; }, top);
  await settle(page);
  const before = await place();
  expect(Math.abs(before)).toBeLessThanOrEqual(1);
  await leaveAndReturn(page);
  await expect(card).toBeVisible();
  expect(Math.abs(await place() - before)).toBeLessThanOrEqual(1);
}
