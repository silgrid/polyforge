// carries: packages/ui/src/host/debug/*, apps/desktop/src/renderer/App.tsx (its wiring), apps/desktop/src/shared/page-debug*, packages/host/src/debug-snapshot*
// The host page's 调试 panel on a desktop (client README「调试面板」): the top bar's icon opens it as the right side
// panel's fifth panel, one column, and it only reads — one GET /api/workstation/debug every 2 s while it shows and the
// page is visible (主机资源's own read: host-resources.spec.ts), no write but the side panel's choice — says 正常 on a
// quiet page (and no 「连接状态 正常」 row under it), notices the page's stream missing on the host, copies a JSON without
// titles or stream ids, survives a host without the route, and closes with Escape from inside it, focus back on the icon.
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

test.describe.configure({ timeout: 60_000 });
/** A directory for the panel's screenshots (review only). */
const shots = process.env.DEBUG_PANEL_SHOTS;
test.use({ viewport: { width: 1280, height: 800 } });

const panel = (page: Page) => page.getByRole('complementary', { name: '调试', exact: true });
const icon = (page: Page) => page.getByRole('button', { name: '调试', exact: true });
const verdict = (page: Page) => panel(page).locator('.debug-head').getByRole('status');

async function reset(page: Page, options: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
}

/** Signed in, with session `name` open (idle: not watched). */
async function opened(page: Page, name = 'Pi 历史') {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
}

/** Session `name` open and running (an idle one is not watched): the page's stream watches it. */
async function watching(page: Page, name = 'Pi 历史') {
  await opened(page, name);
  await page.getByLabel('消息', { exact: true }).fill('调试面板');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(page.getByText(/实时事件已连接/)).toBeAttached();
}

/** The page's own requests to the host from now on. */
function recorder(page: Page) {
  const seen: { method: string; path: string }[] = [];
  const listener = (request: Request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) seen.push({ method: request.method(), path: url.pathname });
  };
  page.on('request', listener);
  return { seen, stop: () => page.off('request', listener) };
}
const debugReads = (seen: { method: string; path: string }[]) => seen.filter(item => item.path === '/api/workstation/debug');

async function hide(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('opening only reads: GET /api/workstation/debug every 2 s, no write but the panel choice, no lease; the layout stays; closed, nothing', async ({ page }) => {
  // The real page heartbeat must advance with the debug reads.
  await reset(page);
  // A quiet page (a running turn's own lease renewals and read marks would blur what the panel does): settled first.
  await opened(page);
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await page.waitForTimeout(2_000);
  const conversations = page.locator('.shell-conversations');
  const before = await conversations.boundingBox();
  const log = recorder(page);
  await icon(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(icon(page)).toHaveAttribute('aria-expanded', 'true');
  await page.waitForTimeout(7_000);
  const open = [...log.seen];
  expect(await conversations.boundingBox()).toEqual(before);
  // The side panel's choice is kept like the other four's (client state); nothing else is written.
  expect(open.filter(item => item.method !== 'GET' && item.path !== '/api/client-state'), 'no write while open').toEqual([]);
  expect(open.filter(item => /\/lease$|^\/api\/agent\//.test(item.path)), 'no lease, no session call').toEqual([]);
  const reads = debugReads(open).length;
  expect(reads).toBeGreaterThanOrEqual(3);
  expect(reads).toBeLessThanOrEqual(5);
  // The icon again closes it (the side panel with it, as the other four's icons do).
  await icon(page).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toHaveAttribute('aria-expanded', 'false');
  const closedAt = log.seen.length;
  await page.waitForTimeout(5_000);
  expect(debugReads(log.seen.slice(closedAt)), 'closed: no read').toEqual([]);
  log.stop();
});

test('a hidden page pauses: no read and 已暂停; shown again, it reads at once', async ({ page }) => {
  await page.clock.install();
  await reset(page);
  await watching(page);
  await icon(page).click();
  await expect(verdict(page)).toHaveText('正常');
  const log = recorder(page);
  await hide(page, true);
  await expect(verdict(page)).toHaveText('已暂停（页面隐藏）');
  const hiddenAt = log.seen.length;
  await page.clock.runFor(4_500);
  expect(debugReads(log.seen.slice(hiddenAt))).toEqual([]);
  const read = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workstation/debug', { timeout: 1_500 });
  await hide(page, false);
  await read;
  await expect(verdict(page)).toHaveText('正常');
  log.stop();
});

test('a quiet page says 正常 with its three sections and no issue list; the page stream is on the host', async ({ page }) => {
  await reset(page);
  await watching(page);
  await icon(page).click();
  await expect(verdict(page)).toHaveText('正常');
  await expect(panel(page).getByRole('list', { name: '问题' })).toHaveCount(0);
  for (const name of ['本页面', '事件流', '主机']) await expect(panel(page).getByRole('region', { name, exact: true })).toBeVisible();
  const page_ = panel(page).getByRole('region', { name: '本页面', exact: true });
  await expect(page_).toContainText('浏览器');
  // 正常 is said once, in the header: a connection that is fine has no row of its own (UI audit D-A1).
  await expect(page_).not.toContainText('连接状态');
  // One column: 主机资源 on top, then the three sections, each under the one before.
  const boxes = await Promise.all(['主机资源', '本页面', '事件流', '主机'].map(name => panel(page).getByRole('region', { name, exact: true }).boundingBox()));
  for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.y, 'one column').toBeGreaterThan(boxes[i - 1]!.y);
  await expect(page_).toContainText('http/1.1');
  const stream = panel(page).getByRole('region', { name: '事件流', exact: true });
  await expect(stream).toContainText('已连接');
  await expect(stream).toContainText('会话 1/16');
  await expect(stream).toContainText(/本页的流在主机上在/);
  // The session row: its sidebar title on the screen, marked as this page's.
  const host = panel(page).getByRole('region', { name: '主机', exact: true });
  await expect(host.getByRole('article', { name: 'Pi 历史' })).toContainText('本页');
  // The session runs a turn: it would hold off a host update, by its title.
  await expect(host).toContainText('维护阻挡1 项（这时主机更新会被拒绝）会话「Pi 历史」');
  await expect(host.getByRole('article', { name: 'Pi 历史' })).toContainText('锁定运行时报告忙');
  if (shots) await page.screenshot({ path: `${shots}/desktop-1280-quiet.png` });
});

test('what would hold off a host update is listed: the write requests in flight, the jobs under way, then the locked sessions', async ({ page }) => {
  await reset(page, { debug: { holds: { github: true, writes: { count: 2, oldestAgeMs: 65_000 } } } });
  await watching(page);
  await icon(page).click();
  const host = panel(page).getByRole('region', { name: '主机', exact: true });
  await expect(host).toContainText('维护阻挡3 项（这时主机更新会被拒绝）有请求正在写入（2 个，最久 1 分 5 秒，/api/agent/:id）' +
    'GitHub 操作在进行会话「Pi 历史」');
  await expect(verdict(page)).toHaveText('正常');
});

test("the page's stream missing on the host: 「主机上没有本页的事件流」", async ({ page }) => {
  await reset(page, { debug: { dropSelf: true } });
  await watching(page);
  await icon(page).click();
  const issues = panel(page).getByRole('list', { name: '问题' });
  await expect(issues).toContainText('主机上没有本页的事件流');
  await expect(verdict(page)).toHaveText('问题：1');
});

test('「复制 JSON」: kind polyforge-debug/1, the session by id, no title, no stream id', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await reset(page, { sessions: [{ id: 'canary-session', name: 'CANARY-title', cwd: '/fixture/work' }] });
  await watching(page, 'CANARY-title');
  await icon(page).click();
  await expect(verdict(page)).toHaveText('正常');
  await panel(page).getByRole('button', { name: '复制 JSON', exact: true }).click();
  await expect(panel(page).getByRole('button', { name: '已复制', exact: true })).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  const copied = JSON.parse(text) as { kind: string; server: { sessions: { rows: { id: string }[] } } };
  expect(copied.kind).toBe('polyforge-debug/1');
  expect(copied.server.sessions.rows.map(row => row.id)).toContain('canary-session');
  expect(text).not.toContain('CANARY');
  expect(text).not.toMatch(/page-\d+/);
  // The screen may name it: the title comes from the page's own list.
  await expect(panel(page).getByRole('article', { name: 'CANARY-title' })).toBeVisible();
});

test('a host without the route: 「主机返回 HTTP 404」, the page sections still shown', async ({ page }) => {
  await reset(page, { debug: { absent: true } });
  await watching(page);
  await icon(page).click();
  await expect(panel(page).getByRole('list', { name: '问题' })).toContainText('主机返回 HTTP 404（主机版本不提供调试快照）');
  await expect(verdict(page)).toHaveText('问题：1');
  await expect(panel(page).getByRole('region', { name: '本页面', exact: true })).toContainText('浏览器');
  await expect(panel(page).getByRole('region', { name: '事件流', exact: true })).toContainText('已连接');
});

test('opening focuses its ✕; Escape inside the panel closes it, focus back on the icon; Escape in the composer leaves it', async ({ page }) => {
  await reset(page);
  await watching(page);
  await icon(page).click();
  await expect(panel(page).getByRole('button', { name: '关闭调试栏', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toBeFocused();

  await icon(page).click();
  await expect(panel(page)).toBeVisible();
  await page.getByLabel('消息', { exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeVisible();
});
