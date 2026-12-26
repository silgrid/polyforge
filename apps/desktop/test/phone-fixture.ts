// carries: packages/ui/src/kit/mobile-shell.ts, apps/desktop/test/mobile-first-screen.spec.ts, apps/desktop/test/mobile-scope.spec.ts
// The host page as the Android app shows it, for the phone scope's specs: the app's shim over a fake
// native side with two saved hosts, a long Pi thread, the host's workflow routes read only and the AIHub dashboard's
// fixture; signed in. Also where a page's first content starts and how many rows of controls stand above it.
import { expect } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { dashState, routeDashboard } from './aihub-dashboard-fixture.ts';
import { androidShim } from './android-shim.ts';
import { longThread } from './turn-rail.ts';

/** A real phone's screen height at each width the phone projects run (playwright.config.ts uses 800 for all). */
export const phoneHeights: Readonly<Record<number, number>> = { 360: 780, 390: 844, 412: 915 };

/** The project's phone width at its real height. */
export async function realHeight(page: Page, info: TestInfo) {
  const width = page.viewportSize()!.width;
  const height = phoneHeights[width];
  if (!height) throw new Error(`no phone height for ${info.project.name}`);
  await page.setViewportSize({ width, height });
}

const cell = (id: string) => ({ id, name: id, state: 'serving', server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8,
  workspaces: [] });
export const phoneReset = {
  jobMode: 'ack',
  settings: { cells: [cell('default'), cell('team')], canAddCells: true, canWriteCells: true },
  workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge', 'web'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'team', state: 'serving', configHash: 'sha-2' }] },
};

/** The Android app's native side: its saved hosts, a clipboard and its navigation bar; then the app's own shim. */
async function androidApp(page: Page) {
  await page.addInitScript(() => {
    const hosts = () => [{ id: 'h1', name: '开发机', origin: location.origin, current: true, status: 'online' },
      { id: 'h2', name: '办公室', origin: location.origin, current: false, status: 'online' }];
    const port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage(message: string | ArrayBuffer) {
        if (typeof message !== 'string') return;
        const m = JSON.parse(message) as { t?: string; id?: number; method?: string };
        const answer = (value: unknown) => setTimeout(() => port.onmessage?.({ data: JSON.stringify({ t: 'reply', id: m.id, value }) }));
        if (m.t === 'call' && m.method === 'clipboard') answer({ text: '', truncated: false });
        if (m.t === 'call' && m.method === 'hosts') answer(hosts());
        if (m.t === 'switch') answer({ ok: true });
        // The page pads its own bottom: the app answers with its navigation bar's height (a spec sets __pfNavInset).
        if (m.t === 'edge') {
          const bottom = (window as unknown as { __pfNavInset?: number }).__pfNavInset ?? 0;
          setTimeout(() => port.onmessage?.({ data: JSON.stringify({ t: 'inset', bottom }) }));
        }
      },
    };
    (window as unknown as Record<string, unknown>).polyforgeAndroid = port;
  });
  await page.addInitScript(androidShim('0.3.0-rc.1'));
}

export async function routeWorkflows(page: Page) {
  const writes: string[] = [];
  await page.route(/\/api\/lanes(\/|\?|$)/, route => {
    const req = route.request();
    if (req.method() !== 'GET') writes.push(req.url());
    const {pathname, searchParams} = new URL(req.url());
    if (pathname === '/api/lanes') return route.fulfill({json:{lanes:[
      {name:'develop',source:'factory',version:1},{name:'epic',source:'factory',version:1},{name:'notes',source:'workspace',version:1},
    ]}});
    if (pathname === '/api/lanes/versions') return route.fulfill({json:{versions:[]}});
    if (pathname === '/api/lanes/copies') return route.fulfill({json:{copies:[]}});
    const lane = searchParams.get('name');
    return route.fulfill({json:{header:{format:1,lane,summary:'起草并核对一篇笔记',steps:[
      {id:'draft',run:'session',brief:'draft.md'},{id:'check',run:'session',brief:'check.md',back:['draft']}]},
      files:{'LANE.md':'---\nformat: 1\n---\n正文','draft.md':'起草','check.md':'核对'}}});
  });
  return writes;
}

/** The Android app at the fixture host (reset to `reset`), signed in, its routes in place; `ready` shows (the session list). */
export async function openPhoneApp(page: Page, reset: Record<string, unknown> = phoneReset,
  ready: (page: Page) => Locator = page => page.getByRole('heading', { name: '选择会话' })) {
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
  await androidApp(page);
  const history = longThread(12);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: history, entryIds: history.map((_, index) => `row-${index}`), hasMore: false } } }));
  await routeWorkflows(page);
  await routeDashboard(page, dashState());
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(ready(page)).toBeVisible({ timeout: 30_000 });
}

export const drawer = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
export const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });

/** Opens the drawer (when closed) and picks its entry `name` (by its title for a session row). */
export async function fromDrawer(page: Page, name: string, title = false) {
  if (!await page.locator('#session-navigation').evaluate(element => element.classList.contains('is-open'))) {
    // The button also names a waiting host update.
    await page.getByRole('button', { name: /^会话导航/ }).click();
  }
  const entry = title ? drawer(page).getByTitle(name, { exact: true }).first() : drawer(page).getByRole('button', { name, exact: true }).first();
  await entry.click();
  await expect(page.locator('#session-navigation')).not.toHaveClass(/is-open/);
}

/**
 * Where the first element matching `anchor` that shows starts, as a share of the screen's height, and how many rows of
 * controls and page titles (those overlapping one another one row) stand between the top bar and it — the page's head. A side panel's
 * own tab header is its top bar and does not count, nor does the inert page a side panel covers (the session tab bar under
 * it); a list's section headings are content, not head.
 */
export async function firstScreen(page: Page, anchor: string) {
  return page.evaluate(anchor => {
    const height = innerHeight;
    const barBottom = document.querySelector('.shell-topbar')?.getBoundingClientRect().bottom ?? 0;
    const shown = (element: Element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      // a closed menu's items still measure (Chromium lays out a closed <details>'s content on demand)
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && box.top < height && box.bottom > barBottom
        && !element.closest('details:not([open]) > :not(summary)');
    };
    const first = [...document.querySelectorAll(anchor)].find(shown);
    const top = first ? first.getBoundingClientRect().top : -1;
    const tops = [...document.querySelectorAll('select, input:not([type=hidden]), button, summary, [role=tab], h1')]
      .filter(element => shown(element) && !element.closest('.shell-topbar, .shell-rail, .shell-sidepanel > header, .shell-visually-hidden, .session-sr-only, [inert]'))
      .map(element => ({ at: element.getBoundingClientRect().top, end: element.getBoundingClientRect().bottom,
        what: element.getAttribute('aria-label') || element.textContent?.trim().slice(0, 12) || element.tagName }))
      .filter(({ at }) => at >= barBottom && at < top - 2).sort((a, b) => a.at - b.at);
    // A row: the controls that overlap it from top to bottom (a select beside a shorter search field is one row).
    const rows: string[] = [];
    let bottom = -Infinity;
    for (const { at, end, what } of tops) {
      if (at >= bottom - 2) rows.push(`${Math.round(at)}:${what}`);
      bottom = at >= bottom - 2 ? end : Math.max(bottom, end);
    }
    return { share: first ? top / height : -1, rows, scrollWidth: document.documentElement.scrollWidth, width: innerWidth };
  }, anchor);
}

/** The page's first content starts in its first 35% and at most two rows of controls stand above it (UI audit R5). */
export async function expectFirstScreen(page: Page, anchor: string, what: string) {
  await expect(page.locator(anchor).first(), what).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await firstScreen(page, anchor)).share, { message: `${what}: the first content's top / the screen's height`, timeout: 5_000 })
    .toBeLessThanOrEqual(0.35);
  const facts = await firstScreen(page, anchor);
  expect(facts.share, `${what}: shown`).toBeGreaterThanOrEqual(0);
  expect(facts.rows.length, `${what}: rows of controls above the first content (${facts.rows.join(' | ')})`).toBeLessThanOrEqual(2);
  expect(facts.scrollWidth, `${what}: fits the width`).toBeLessThanOrEqual(facts.width);
}
