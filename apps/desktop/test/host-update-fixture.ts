import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { HostUpdateCandidate, HostUpdateProgress } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { advanceClock, stepUntil } from './page-requests.ts';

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

export type HeadingCheckOptions = { requireWarning?: boolean; requireStatus?: boolean };

export async function expectCenteredCardHeading(view: Locator, label: string, options: HeadingCheckOptions = {}) {
  const layout = await view.evaluate(node => {
    const box = (part: Element) => {
      const { left, right, top, bottom } = part.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    const inkLines = (part: Element) => {
      const range = document.createRange();
      const texts = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
      const rects: DOMRect[] = [];
      while (texts.nextNode()) {
        range.selectNodeContents(texts.currentNode);
        rects.push(...[...range.getClientRects()].filter(({ width }) => width > 0));
      }
      const grouped = new Map<number, { left: number; right: number }>();
      for (const rect of rects) {
        const key = Math.round(rect.top);
        const cur = grouped.get(key);
        if (cur) {
          cur.left = Math.min(cur.left, rect.left);
          cur.right = Math.max(cur.right, rect.right);
        } else {
          grouped.set(key, { left: rect.left, right: rect.right });
        }
      }
      return [...grouped.values()].map(line => ({ ...line, center: (line.left + line.right) / 2 }));
    };
    const style = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    const innerLeft = rect.left + node.clientLeft + parseFloat(style.paddingLeft);
    const innerRight = rect.left + node.clientLeft + node.clientWidth - parseFloat(style.paddingRight);
    const h2 = node.querySelector('h2')!;
    const h2Box = box(h2);
    return {
      inner: { left: innerLeft, right: innerRight, center: (innerLeft + innerRight) / 2 },
      heading: { ...h2Box, overflow: h2.scrollWidth > h2.clientWidth + 0.5, lines: inkLines(h2) },
      words: [...node.querySelectorAll('p, [role="progressbar"]')].map(box),
      copy: [...node.querySelectorAll('.native-host-update-summary, .native-host-update-warning, .native-host-update-status')].map(part => ({
        className: part.className,
        top: part.getBoundingClientRect().top,
        textAlign: getComputedStyle(part).textAlign,
        lines: inkLines(part),
      })),
      bar: [...node.querySelectorAll('[role="progressbar"]')].map(box)[0],
      buttons: [...node.querySelectorAll('button')].map(box),
    };
  });
  const { inner, heading, words, copy, buttons } = layout;
  expect(Math.abs(heading.left - inner.left), `${label} h2 left`).toBeLessThanOrEqual(1);
  expect(Math.abs(heading.right - inner.right), `${label} h2 right`).toBeLessThanOrEqual(1);
  expect(heading.overflow, `${label} h2 overflow`).toBe(false);
  expect(heading.lines.length, `${label} h2 lines`).toBeGreaterThan(0);
  for (const line of heading.lines) {
    expect(Math.abs(line.center - inner.center), `${label} h2 center`).toBeLessThanOrEqual(1);
    expect(line.left, `${label} h2 ink left`).toBeGreaterThanOrEqual(inner.left - 0.5);
    expect(line.right, `${label} h2 ink right`).toBeLessThanOrEqual(inner.right + 0.5);
  }
  expect(words.length, `${label} words count`).toBeGreaterThan(0);
  const wordsTop = Math.min(...words.map(({ top }) => top));
  const wordsBottom = Math.max(...words.map(({ bottom }) => bottom));
  expect(heading.bottom, `${label} h2 above words`).toBeLessThan(wordsTop);
  expect(copy.length, `${label} copy count`).toBeGreaterThan(0);
  if (options.requireWarning) {
    expect(copy.some(part => part.className.includes('native-host-update-warning')), `${label} has warning`).toBe(true);
  }
  if (options.requireStatus) {
    expect(copy.some(part => part.className.includes('native-host-update-status')), `${label} has status`).toBe(true);
  }
  for (const part of copy) {
    expect(heading.bottom, `${label} h2 above ${part.className}`).toBeLessThan(part.top);
    expect(part.textAlign, `${label} ${part.className} text-align`).not.toBe('center');
    const first = part.lines[0]!;
    expect(Math.abs(first.left - inner.left), `${label} ${part.className} left`).toBeLessThanOrEqual(1);
    if (first.right < inner.right - 4) {
      expect(Math.abs(first.center - inner.center), `${label} ${part.className} not centered`).toBeGreaterThan(1);
    }
  }
  for (const button of buttons) {
    expect(heading.bottom, `${label} h2 above button`).toBeLessThan(button.top);
    expect(button.left, `${label} button left`).toBeGreaterThanOrEqual(inner.left - 0.5);
    expect(button.right, `${label} button right`).toBeLessThanOrEqual(inner.right + 0.5);
  }
  if (buttons.length && buttons[0]!.top > wordsBottom) {
    expect(Math.abs(buttons[0]!.left - inner.left), `${label} wrapped buttons left`).toBeLessThanOrEqual(1);
  }
  return layout;
}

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

export async function restartHost(page: Page, change: () => void = () => {}) {
  const down = page.locator('.connection-bar[data-phase="down"]');
  await outage(page, true);
  expect((await page.request.post('/__fixture/drop', { data: {} })).ok()).toBe(true);
  await advanceClock(page, 2_500, { heartbeat: null, stepMs: 500 });
  await expect(down).toBeVisible({ timeout: 20_000 });
  change();
  await outage(page, false);
  let loaded = false;
  const onLoad = () => { loaded = true; };
  page.on('load', onLoad);
  try {
    await stepUntil(page, async () => loaded || await down.count() === 0, { ignoreNavigation: true });
  } finally {
    page.off('load', onLoad);
  }
  await expect(down).toHaveCount(0, { timeout: 20_000 });
}

export async function followUpdate(page: Page, host: FakeHostUpdate, button: Locator, close: () => Promise<void>) {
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
  await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('停止服务…', slow);
  await outage(page, true);
  host.down = true;
  const asked = host.calls.length;
  await stepUntil(page, () => host.calls.length > asked + 1, { stepMs: 2_100, maxSteps: 10 });
  await expect.poll(() => host.calls.length, slow).toBeGreaterThan(asked + 1);
  await expect(summary(page)).toHaveText('停止服务…');
  await close();
  await expectMark(button, '主机更新中');
  host.candidate = null;
  host.progress = at('verify');
  host.down = false;
  await outage(page, false);
  await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('正在确认新版本运行正常…', slow);
  expect(loads).toBe(0);
  const read = host.calls.length;
  host.progress = progress('committed');
  await page.clock.runFor(2_100).catch(() => undefined);
  await expect.poll(() => loads, slow).toBe(1);
  await expect.poll(() => host.calls.slice(read), slow).toContain('GET /api/host/update/candidate');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible(slow);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  await expectMark(button);
  expect(loads).toBe(1);
  expect(host.calls.filter(call => call.startsWith('POST'))).toEqual(['POST /api/host/update']);
}
