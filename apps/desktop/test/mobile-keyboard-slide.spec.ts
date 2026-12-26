// carries: packages/ui/src/kit/mobile-shell.ts, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionPermissions.tsx, packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/execution/run-pane.css, packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/messaging/team-messages.css, apps/desktop/src/renderer/app-shell.css, apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt, apps/desktop/test/render-counts.ts
// The Android app's keyboard: the app says its final height once (the shim's onKeyboard, ShellPolicy.kt), and the page
// slides its composer and messages there by itself, laid out once when it opens and once when it closes. The slide's
// CSS transitions are paused here and set to chosen moments, so what is painted midway is read, not guessed. A page
// that hears no such height (a browser) follows the viewport, renders nothing for it and scrolls the field in once.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { openPhoneApp, fromDrawer, phoneReset, tool } from './phone-fixture.ts';
import { permissionView } from './permission-views.ts';
import { installRenderHook, longHistory } from './render-counts.ts';
import type { Row } from './render-counts.ts';
import { cardOf, composer as ticketComposer, longHistory as longTicket, queueCard, queueWorld, toQueue, world } from './run-world.ts';

test.describe.configure({ timeout: 60_000 });

const keyboard = 300;
const bar = 24;
const moments = [30, 80, 140, 220, 284];
type App = Window & { __pfNavInset: number; polyforgeAndroid: { onmessage(event: { data: string }): void } };

/** The app's word on its keyboard. */
const say = (page: Page, height: number) => page.evaluate(value =>
  (window as unknown as App).polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'keyboard', height: value }) }), height);

/** What is painted: how far the composer's end stands above the screen's, the marked message's top, the list's height and what is left under it. */
type Painted = { foot: number; mark: number; list: number; under: number };
type Parts = { foot: string; list: string; mark: string };
type Slide = { before: Painted; start: Painted; middle: Painted[]; after: Painted; rest: Painted; moves: number };

/**
 * Says `height` and reads the slide at its start, at `moments` and once it is over; with `back`, that height is said
 * midway, and `after` is where the way back ends.
 */
const slide = (page: Page, height: number, parts: Parts, back?: number) => page.evaluate(async ({ height, parts, moments, back }) => {
  const element = (selector: string) => [...document.querySelectorAll(selector)].filter(node => node.checkVisibility()).at(-1)!;
  const foot = element(parts.foot), list = element(parts.list), mark = element(parts.mark);
  const painted = () => new Promise<Painted>(resolve => requestAnimationFrame(() => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve({ foot: innerHeight - foot.getBoundingClientRect().bottom, mark: mark.getBoundingClientRect().top,
      list: list.clientHeight, under: list.scrollHeight - list.scrollTop - list.clientHeight });
    channel.port2.postMessage(0);
  }));
  const post = (value: number) => (window as unknown as App).polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'keyboard', height: value }) });
  const moving = () => document.getAnimations().filter(motion => (motion as CSSTransition).transitionProperty === 'translate');
  const to = (at: number) => { for (const motion of moving()) { motion.pause(); motion.currentTime = at; } };
  const before = await painted();
  post(height);
  const moves = moving().length;
  to(0);
  const start = await painted();
  const middle: Painted[] = [];
  for (const at of moments.slice(0, back === undefined ? undefined : 2)) {
    to(at);
    middle.push(await painted());
  }
  if (back !== undefined) {
    post(back);
    to(0);
    middle.push(await painted());
  }
  for (const motion of moving()) motion.finish();
  const after = await painted();
  // Only now, with nothing moving, does the root say the height, for the dialogs.
  const root = () => document.documentElement.style.getPropertyValue('--pf-keyboard-inset');
  while (root() !== `${back ?? height}px`) await painted();
  return { before, start, middle, after, rest: await painted(), moves };
}, { height, parts, moments, back }) as Promise<Slide>;

/** The composer went all the way without turning back, nothing was laid out on the way, and no frame jumped at either end. */
function smooth({ before, start, middle, after, rest, moves }: Slide, opening: boolean) {
  expect(moves, 'the page slides').toBeGreaterThan(0);
  expect(rest, 'nothing moves after the slide').toEqual(after);
  for (const key of ['foot', 'mark'] as const) {
    expect(Math.abs(start[key] - before[key]), `${key} as the slide starts`).toBeLessThanOrEqual(1);
    expect(Math.abs(after[key] - middle.at(-1)![key]), `${key} as the slide ends`).toBeLessThanOrEqual(1);
  }
  const way = middle.map(({ foot }) => opening ? foot : -foot);
  for (const [n, foot] of way.entries()) expect(foot, `moment ${n}`).toBeGreaterThan(n ? way[n - 1]! : opening ? before.foot : -before.foot);
  expect(way.at(-1)! - way[0]!).toBeGreaterThan(100);
  // Opening is laid out as it ends, closing before it starts.
  expect(new Set([start, ...middle].map(({ list }) => list)), 'one layout').toEqual(new Set([opening ? before.list : after.list]));
  expect(Math.abs(after.list - before.list)).toBeGreaterThan(100);
}

/** The marked message kept to the composer the whole way. */
const together = ({ before, middle, after }: Slide) => {
  for (const at of [...middle, after]) expect(Math.abs((before.mark - at.mark) - (at.foot - before.foot))).toBeLessThanOrEqual(1);
};
const still = ({ before, start, middle, after }: Slide) => {
  for (const at of [start, ...middle, after]) expect(Math.abs(at.mark - before.mark)).toBeLessThanOrEqual(1);
};

const thread = '.session-thread', message = '.session-thread .session-message';
const session = { foot: '.session-composer-bar', list: thread, mark: message };
const field = (page: Page) => page.getByLabel('消息', { exact: true });

/** The Android app with a navigation bar, on the session `rows` make. */
async function openSession(page: Page, rows: Row[]) {
  await page.addInitScript(inset => { (window as unknown as App).__pfNavInset = inset; }, bar);
  await openPhoneApp(page);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: rows.map(([, row]) => row), entryIds: rows.map(([id]) => id), oldestEntryId: rows[0]?.[0], hasMore: false } } }));
  await fromDrawer(page, 'Pi 历史', true);
  await expect(page.locator(message).last()).toBeVisible();
  await field(page).focus();
  // The field's own scroll into view 300 ms after its focus, the lease and the first reads are over.
  await page.waitForTimeout(700);
}
const turns = (count: number) => longHistory().slice(-count);
const settle = (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
/** Scrolls the list to `under` px above its end and marks the first message wholly in view. */
async function readFrom(page: Page, under: number) {
  await page.locator(thread).evaluate((list, under) => { list.scrollTop = list.scrollHeight - list.clientHeight - under; }, under);
  await settle(page);
  await page.locator(thread).evaluate(list => {
    document.querySelector('[data-read]')?.removeAttribute('data-read');
    const top = list.getBoundingClientRect().top;
    [...list.querySelectorAll('.session-message')].find(row => row.getBoundingClientRect().top >= top)!.setAttribute('data-read', '');
  });
  return { ...session, mark: '[data-read]' };
}

test('a long session at its end: composer and messages slide up together and back, laid out once each way, and render nothing @phone-390-only', async ({ page }) => {
  await page.addInitScript(installRenderHook);
  await openSession(page, longHistory());
  await page.evaluate(() => { Object.assign(window.__renderCounts, { commits: 0, completed: 0 }); });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const layouts = async () => (await cdp.send('Performance.getMetrics')).metrics.find(({ name }) => name === 'LayoutCount')!.value;
  const none = await layouts();
  const open = await slide(page, keyboard, session);
  const one = await layouts();
  smooth(open, true);
  together(open);
  expect(one - none, 'layouts to open').toBe(1);
  expect(open.before.foot).toBe(bar);
  expect(open.after.foot).toBe(keyboard);
  for (const at of [open.before, ...open.middle, open.after]) expect(at.under).toBeLessThanOrEqual(1);
  const close = await slide(page, 0, session);
  expect(await layouts() - one, 'layouts to close').toBe(1);
  smooth(close, false);
  together(close);
  for (const at of [close.start, ...close.middle, close.after]) expect(at.under).toBeLessThanOrEqual(1);
  expect(close.after).toEqual(open.before);
  expect(await page.evaluate(() => window.__renderCounts.commits), 'React commits').toBe(0);
});

test('left to run, the slide takes its 285 ms, never turns back and lays the list out once each way @phone-390-only', async ({ page }) => {
  await openSession(page, turns(60));
  const run = (height: number) => page.evaluate(async height => {
    const foot = document.querySelector('.session-composer-bar')!, list = document.querySelector('.session-thread')!;
    const frames: { foot: number; list: number }[] = [];
    const from = performance.now();
    (window as unknown as App).polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'keyboard', height }) });
    do {
      await new Promise(resolve => requestAnimationFrame(resolve));
      frames.push({ foot: innerHeight - foot.getBoundingClientRect().bottom, list: list.clientHeight });
    } while (performance.now() - from < 600);
    return frames;
  }, height);
  for (const [height, sign] of [[keyboard, 1], [0, -1]] as const) {
    const frames = await run(height);
    const way = frames.map(({ foot }) => foot * sign);
    for (const [n, foot] of way.entries()) if (n) expect(foot).toBeGreaterThanOrEqual(way[n - 1]! - 1);
    expect(new Set(way.map(Math.round)).size, 'frames on the way').toBeGreaterThan(5);
    expect(way.at(-1)).toBe(height ? keyboard : -bar);
    expect(new Set(frames.map(({ list }) => list)).size).toBeLessThanOrEqual(2);
  }
  await expect(page.locator('[data-sliding]')).toHaveCount(0);
});

test('the keyboard turns round midway: both go back from where they are, and nothing was laid out @phone-390-only', async ({ page }) => {
  await openSession(page, turns(60));
  const open = await slide(page, keyboard, session, 0);
  const [, there, turned] = open.middle;
  expect(there!.foot).toBeGreaterThan(open.before.foot + 20);
  expect(Math.abs(turned!.foot - there!.foot)).toBeLessThanOrEqual(1);
  expect(Math.abs(turned!.mark - there!.mark)).toBeLessThanOrEqual(1);
  expect(open.after).toEqual(open.before);
  await slide(page, keyboard, session);
  const close = await slide(page, 0, session, keyboard);
  expect(close.middle[1]!.foot).toBeLessThan(close.before.foot - 20);
  expect(Math.abs(close.middle[2]!.foot - close.middle[1]!.foot)).toBeLessThanOrEqual(1);
  expect(close.after).toEqual(close.before);
});

test('a keyboard that grows or shrinks while open slides the difference @phone-390-only', async ({ page }) => {
  await openSession(page, turns(60));
  await slide(page, keyboard, session);
  const taller = await slide(page, keyboard + 160, session);
  smooth(taller, true);
  together(taller);
  expect(taller.after.foot).toBe(keyboard + 160);
  const lower = await slide(page, keyboard, session);
  smooth(lower, false);
  together(lower);
  expect(lower.after.foot).toBe(keyboard);
});

test('read further up than a keyboard\'s height, the message read stays where it is, open and closed @phone-390-only', async ({ page }) => {
  await openSession(page, turns(60));
  const read = await readFrom(page, 900);
  for (const [height, opening] of [[keyboard, true], [0, false]] as const) {
    const moved = await slide(page, height, read);
    smooth(moved, opening);
    still(moved);
  }
});

test('read closer to the end than that, closing starts where it stood and slides to the end @phone-390-only', async ({ page }) => {
  await openSession(page, turns(60));
  await slide(page, keyboard, session);
  const read = await readFrom(page, 150);
  const close = await slide(page, 0, read);
  smooth(close, false);
  expect(close.after.under).toBeLessThanOrEqual(1);
  // The list went down by what its taller box took away: the keyboard over the bar, less what was still under it.
  expect(Math.abs(close.after.mark - close.before.mark - (keyboard - bar - 150))).toBeLessThanOrEqual(1);
});

test('a session shorter than the screen: its first message never moves; one a little taller moves by what it scrolls @phone-390-only', async ({ page }) => {
  await openSession(page, [turns(1)[0]!]);
  for (const [height, opening] of [[keyboard, true], [0, false]] as const) {
    const moved = await slide(page, height, session);
    smooth(moved, opening);
    still(moved);
  }
  // Fits without the keyboard, not over it.
  await page.locator('.session-transcript').evaluate(content => {
    (content as HTMLElement).style.boxSizing = 'border-box';
    (content as HTMLElement).style.height = `${content.parentElement!.clientHeight - 100}px`;
  });
  await settle(page);
  for (const [height, opening] of [[keyboard, true], [0, false]] as const) {
    const moved = await slide(page, height, session);
    smooth(moved, opening);
    expect(moved.after.under).toBeLessThanOrEqual(1);
    expect(Math.abs(Math.abs(moved.after.mark - moved.before.mark) - (keyboard - bar - 100))).toBeLessThanOrEqual(1);
  }
});

test('the permission menu opened over the keyboard stands on its button once the keyboard is gone @phone-390-only', async ({ page }) => {
  await page.route('**/api/sessions/seed-pi/permissions', route => route.fulfill({ json: permissionView() }));
  await openSession(page, turns(60));
  await slide(page, keyboard, session);
  const chip = page.getByRole('button', { name: /^会话权限，/ });
  await chip.click();
  const menu = page.locator('.session-permission-menu:popover-open, [role="menu"]:popover-open');
  await expect(menu).toBeVisible();
  const gap = async () => { const [box, button] = await Promise.all([menu.boundingBox(), chip.boundingBox()]); return button!.y - box!.y - box!.height; };
  const open = await gap();
  await say(page, 0);
  await expect.poll(async () => (await chip.boundingBox())!.y).toBeGreaterThan(page.viewportSize()!.height - bar - 40);
  await expect.poll(gap).toBe(open);
});

/** Above the keyboard and on the screen. */
async function clear(page: Page, element: Locator) {
  const height = page.viewportSize()!.height;
  await expect.poll(async () => { const box = (await element.boundingBox())!; return box.y >= 0 && box.y + box.height <= height - keyboard + 1; }).toBe(true);
}
const covered = async (page: Page, element: Locator) => {
  const box = (await element.boundingBox())!;
  expect(box.y + box.height, 'where the keyboard comes').toBeGreaterThan(page.viewportSize()!.height - keyboard);
};

test('a field low in 设置 comes above the keyboard, again when the keyboard comes back to it @phone-390-only', async ({ page }) => {
  await openPhoneApp(page);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('button', { name: /^外观/ }).click();
  const text = settings.getByLabel('对话字号', { exact: true });
  await page.setViewportSize({ width: 390, height: 640 });
  await text.focus();
  await page.waitForTimeout(400);
  for (let again = 0; again < 2; again++) {
    await settings.locator('.pf-settings-content').evaluate(content => { content.scrollTop = 0; });
    await covered(page, text);
    await say(page, keyboard);
    await clear(page, text);
    // The keyboard goes by the back gesture: the field keeps the focus.
    await say(page, 0);
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--pf-keyboard-inset'))).toBe('0px');
  }
});

test('「答复」 in a run\'s detail comes above the keyboard @phone-390-only', async ({ page }) => {
  const state = queueWorld();
  const asked = { id: 'q1', at: '2026-12-23T10:01:00Z', slug: 'polyforge#611', title: '标题要不要带票号？', body: '说明\n\n'.repeat(12), options: [] };
  await openPhoneApp(page, { ...phoneReset, butler: { ...state, rows: state.rows.map(row => row.project === 'polyforge' ? { ...row, pending: [asked] } : row) } });
  await tool(page, '运行态').click();
  await toQueue(page);
  await queueCard(page, 'polyforge#611').getByRole('button', { name: /^polyforge#611 / }).click();
  const answer = page.getByRole('dialog', { name: '运行详情 polyforge#611' }).getByRole('textbox', { name: '答复' });
  await answer.focus();
  await page.waitForTimeout(400);
  await covered(page, answer);
  await say(page, keyboard);
  await clear(page, answer);
});

test('a ticket\'s conversation with its butler slides the same @phone-390-only', async ({ page }) => {
  await page.addInitScript(inset => { (window as unknown as App).__pfNavInset = inset; }, bar);
  await openPhoneApp(page, { ...phoneReset, butler: world({ wi: 'wi_a', waiting: true }) });
  await longTicket(page, 'butler-wi_a');
  await tool(page, '运行态').click();
  await cardOf(page, 'polyforge#500').click();
  await expect(page.getByText('第 39 条记录', { exact: true })).toBeVisible();
  // The note over the composer goes with it.
  const note = page.locator('.run-conv .run-answer-note');
  await expect(note).toBeVisible();
  await ticketComposer(page).focus();
  await page.waitForTimeout(700);
  const parts = { foot: '.run-conv .session-composer', list: '.run-conv .session-thread', mark: '.run-conv .run-answer-note' };
  for (const [height, opening] of [[keyboard, true], [0, false]] as const) {
    const moved = await slide(page, height, parts);
    smooth(moved, opening);
    together(moved);
  }
  const open = await slide(page, keyboard, { ...parts, mark: '.run-conv .session-message' });
  smooth(open, true);
  together(open);
});

test('团队消息 slides the same, without the navigation bar\'s strip over the keyboard @phone-390-only', async ({ page }) => {
  await page.addInitScript(inset => { (window as unknown as App).__pfNavInset = inset; }, bar);
  const messages = Array.from({ length: 30 }, (_, n) => ({ id: `m${n}`, text: `第 ${n} 条消息`, createdAt: '2026-12-23T10:00:00Z', mine: n % 2 === 0 }));
  await page.route('**/api/team-messages?*', route => route.fulfill({ json: { owner: 'me', contacts: [{ id: 'zhou', name: '周遥' }], projects: [],
    conversations: [{ id: 'c1', kind: 'direct', peer: 'zhou', name: '周遥', unread: 0, last: messages.at(-1) }] } }));
  await page.route('**/api/team-messages/c1?*', route => route.fulfill({ json: { messages, unread: 0, newestSeq: 30 } }));
  await openPhoneApp(page);
  await tool(page, '团队消息').click();
  const panel = page.getByRole('complementary', { name: '团队消息', exact: true });
  await panel.getByRole('button', { name: /^周遥/ }).click();
  await expect(panel.getByRole('listitem').getByText('第 29 条消息', { exact: true })).toBeVisible();
  await panel.getByRole('textbox', { name: '给 周遥 的消息' }).focus();
  await page.waitForTimeout(700);
  const parts = { foot: '.team-messages-send', list: '.team-messages-stream', mark: '.team-messages-bubble' };
  const open = await slide(page, keyboard, parts);
  smooth(open, true);
  together(open);
  expect(open.after.foot).toBe(keyboard + 8);
  const close = await slide(page, 0, parts);
  smooth(close, false);
  together(close);
  expect(close.after).toEqual(open.before);
  // The panel closed with its keyboard: its slide goes with it, and the page still has its bottom back.
  await slide(page, keyboard, parts);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('[aria-label="关闭团队消息栏"]')!.click();
    (window as unknown as App).polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'keyboard', height: 0 }) });
  });
  await expect(panel).toBeHidden();
  const root = (name: string) => page.evaluate(name => document.documentElement.style.getPropertyValue(name), name);
  await expect.poll(() => root('--pf-keyboard-inset')).toBe('0px');
  expect(await root('--pf-app-inset-bottom')).toBe(`${bar}px`);
  await expect(page.locator('.app-shell')).toHaveCSS('padding-bottom', `${bar}px`);
  await expect(page.locator('[data-sliding]')).toHaveCount(0);
});

test('in a browser 18 heights of the keyboard render no message of a 480-message session, and scroll the field in once @phone-390-only', async ({ page }) => {
  await page.addInitScript(installRenderHook);
  const rows = longHistory().slice(-480);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: rows.map(([, row]) => row), entryIds: rows.map(([id]) => id), oldestEntryId: rows[0]![0], hasMore: false } } }));
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await fromDrawer(page, 'Pi 历史', true);
  await expect(page.getByText('模块 239', { exact: true })).toBeVisible();
  await field(page).focus();
  await page.waitForTimeout(700);
  const seen = await page.evaluate(async () => {
    const list = document.querySelector('.session-thread')!, visual = window.visualViewport!;
    let scrolls = 0, cover = 0;
    const scrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (...args) { scrolls++; scrollIntoView.apply(this, args); };
    Object.defineProperty(visual, 'height', { configurable: true, get: () => innerHeight - cover });
    window.__renderCounts.commits = 0;
    const heights = new Set<number>();
    for (let step = 1; step <= 18; step++) {
      cover = 120 + step * 10;
      visual.dispatchEvent(new Event('resize'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      heights.add(list.clientHeight);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    return { heights: heights.size, commits: window.__renderCounts.commits, scrolls };
  });
  expect(seen).toEqual({ heights: 18, commits: 0, scrolls: 1 });
  await expect(field(page)).toBeInViewport();
});
