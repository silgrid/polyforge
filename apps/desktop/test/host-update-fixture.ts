import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { HostUpdateCandidate, HostUpdateProgress } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { advanceClock, flushPage } from './page-requests.ts';

export type FakeHostUpdate = {
  candidate: HostUpdateCandidate | null;
  progress: HostUpdateProgress | null;
  down?: boolean;
  silent?: boolean;
  refusal?: string;
  calls: string[];
};

export const candidate: HostUpdateCandidate = { version: '0.3.0-rc.6', channel: 'rc' };
export const progress = (status: HostUpdateProgress['status'], rest: Partial<HostUpdateProgress> = {}): HostUpdateProgress =>
  ({ status, op: { id: 'op_page', kind: 'upgrade', to: candidate.version }, events: [], ...rest });
export const at = (step: string) => progress('running', { events: [{ step, ev: 'step' }] });
export const interrupted = () => progress('failed', { interrupted: true, reason: '更新中断，请在电脑上续跑。',
  events: [{ step: 'migrate', ev: 'step' }] });

export async function fakeHostUpdate(page: Page, state: Partial<FakeHostUpdate> = {}): Promise<FakeHostUpdate> {
  const host: FakeHostUpdate = { candidate: null, progress: null, calls: [], ...state };
  await page.route(/\/api\/host\/update(?:\/candidate)?$/, route => {
    const request = route.request();
    const call = `${request.method()} ${new URL(request.url()).pathname}`;
    host.calls.push(call);
    if (host.down) return route.abort('connectionrefused');
    if (call === 'GET /api/host/update/candidate') return route.fulfill({ json: host.candidate });
    if (call === 'GET /api/host/update' && host.silent) return;
    if (call === 'GET /api/host/update') return route.fulfill({ json: host.progress });
    if (host.refusal) return route.fulfill({ status: 409, json: { error: host.refusal } });
    host.progress = progress('running', { download: { received: 45, total: 100 } });
    return route.fulfill({ json: { ok: true } });
  });
  return host;
}

export async function openHostPage(page: Page, reset: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
  await signIn(page);
}

export const offer = (page: Page) => page.getByRole('region', { name: '主机有新版本' });
export const updating = (page: Page) => page.getByRole('region', { name: '主机更新' });
export const summary = (page: Page) => page.locator('.native-host-update-summary');

export const navButton = (page: Page) => page.getByRole('button', { name: /^会话导航/ });
export const unfold = (page: Page) => page.getByRole('button', { name: /^展开侧栏/ });
export async function expectMark(button: Locator, mark?: string, trouble = false) {
  await expect(button).toHaveAccessibleName(mark ? new RegExp(`，${mark}$`) : /^(会话导航|展开侧栏)$/, { timeout: 20_000 });
  const dot = button.locator('.host-update-dot');
  await expect(dot).toHaveCount(mark ? 1 : 0);
  if (!mark) return;
  await expect(dot).toBeVisible();
  const painted = await dot.evaluate(element => {
    const color = (value: string) => { element.style.color = value; return getComputedStyle(element).color; };
    return { dot: getComputedStyle(element).backgroundColor, blue: color('var(--blue)'), red: color('var(--red)') };
  });
  expect(painted.dot).toBe(trouble ? painted.red : painted.blue);
}

export async function expectAtRailFoot(page: Page) {
  const at = (selector: string) => page.locator(selector).evaluate(element => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top, bottom };
  });
  const card = await at('.native-host-update-card'), rail = await at('#session-navigation'), foot = await at('.shell-rail-footer');
  expect(card.left).toBeGreaterThanOrEqual(rail.left);
  expect(card.right).toBeLessThanOrEqual(rail.right);
  expect(card.top).toBeGreaterThanOrEqual(rail.top);
  expect(card.bottom, 'the card ends above the foot').toBeLessThanOrEqual(foot.top);
  expect(foot.top - card.bottom, 'the card is at the foot').toBeLessThan(50);
  const covered = () => page.evaluate(() => {
    const card = document.querySelector('.native-host-update-card')!;
    return [...document.querySelectorAll('#session-navigation button')].filter(button => {
      const { left, top, width, height } = button.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return button.checkVisibility() && width > 0 && !card.contains(button) && hit && card.contains(hit);
    }).map(button => button.getAttribute('aria-label') ?? button.textContent);
  });
  await page.locator('.shell-session-list').evaluate(list => { list.scrollTop = 0; });
  const before = await covered();
  await page.locator('.shell-session-list').evaluate(list => { list.scrollTop = list.scrollHeight; });
  expect(await covered(), 'scrolled to its end the list shows its last row, and no icon is covered').toEqual([]);
  await page.locator('.shell-session-list').evaluate(list => { list.scrollTop = 0; });
  return before;
}

const outage = async (page: Page, offline: boolean) =>
  expect((await page.request.post('/__fixture/outage', { data: { offline } })).ok()).toBe(true);

export async function replaceableHost(page: Page) {
  const host = { version: '0.3.0-rc.5', loads: 0 };
  await page.route('**/api/version', route => route.fulfill({ json: { version: host.version, minClient: host.version } }));
  page.on('load', () => { host.loads++; });
  return host;
}

export async function restartHost(page: Page, change: () => void = () => {}, clocked = false) {
  const down = page.locator('.connection-bar[data-phase="down"]');
  await outage(page, true);
  expect((await page.request.post('/__fixture/drop', { data: {} })).ok()).toBe(true);
  if (clocked) await advanceClock(page, 2_500, { heartbeat: null, stepMs: 500 });
  await expect(down).toBeVisible({ timeout: 20_000 });
  change();
  await outage(page, false);
  if (clocked) {
    let loaded = false;
    const onLoad = () => { loaded = true; };
    page.on('load', onLoad);
    try {
      for (let step = 0; step < 20 && !loaded && await down.count() > 0; step++) {
        await page.clock.runFor(500).catch(() => undefined);
        if (loaded) break;
        await flushPage(page).catch(() => undefined);
      }
    } finally { page.off('load', onLoad); }
  }
  await expect(down).toHaveCount(0, { timeout: 20_000 });
}

export async function followUpdate(page: Page, host: FakeHostUpdate, button: Locator, close: () => Promise<void>, clocked = false) {
  test.setTimeout(90_000);
  const slow = { timeout: 20_000 };
  let loads = 0;
  page.on('load', () => { loads++; });
  await expect(offer(page)).toBeVisible(slow);
  await expect(summary(page)).toHaveText('新版本：0.3.0-rc.6');
  const warning = offer(page).getByText('会重启主机，在做的会接着做', { exact: true });
  await expect(warning).toBeVisible();
  expect(await warning.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); return range.getClientRects().length; }), 'the warning is one line').toBe(1);
  await offer(page).getByRole('button', { name: '更新', exact: true }).click();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  host.progress = at('stop');
  if (clocked) await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('停止服务…', slow);
  await outage(page, true);
  host.down = true;
  const asked = host.calls.length;
  if (clocked) {
    for (let step = 0; step < 10 && host.calls.length <= asked + 1; step++) {
      await page.clock.runFor(2_100);
      await flushPage(page);
    }
  }
  await expect.poll(() => host.calls.length, slow).toBeGreaterThan(asked + 1);
  await expect(summary(page)).toHaveText('停止服务…');
  await close();
  await expectMark(button, '主机更新中');
  host.candidate = null;
  host.progress = at('verify');
  host.down = false;
  await outage(page, false);
  if (clocked) await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('正在确认新版本运行正常…', slow);
  expect(loads).toBe(0);
  const read = host.calls.length;
  host.progress = progress('committed');
  if (clocked) await page.clock.runFor(2_100).catch(() => undefined);
  await expect.poll(() => loads, slow).toBe(1);
  await expect.poll(() => host.calls.slice(read), slow).toContain('GET /api/host/update/candidate');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible(slow);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  await expectMark(button);
  expect(loads).toBe(1);
  expect(host.calls.filter(call => call.startsWith('POST'))).toEqual(['POST /api/host/update']);
}
