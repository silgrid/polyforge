// carries: packages/ui/src/host/debug/*, apps/desktop/src/renderer/App.tsx (its wiring), apps/desktop/src/shared/page-debug*, packages/host/src/debug-snapshot*
// The panel only reads: one GET /api/workstation/debug every 2 s while it shows and the page is visible, and no write
// but the side panel's choice (client README「调试面板」). 主机资源's own read is host-resources.spec.ts's.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { hide, recorder } from './page-requests.ts';
import type { PageRequest } from './page-requests.ts';

test.describe.configure({ timeout: 60_000 });
const shots = process.env.DEBUG_PANEL_SHOTS;
test.use({ viewport: { width: 1280, height: 800 } });

const panel = (page: Page) => page.getByRole('complementary', { name: '调试', exact: true });
const icon = (page: Page) => page.getByRole('button', { name: '调试', exact: true });
const verdict = (page: Page) => panel(page).locator('.debug-head').getByRole('status');

async function reset(page: Page, options: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
}

async function opened(page: Page, name = 'Pi 历史') {
  await signIn(page);
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
}

/** An idle session is not watched, so this one runs. */
async function watching(page: Page, name = 'Pi 历史') {
  await opened(page, name);
  await page.getByLabel('消息', { exact: true }).fill('调试面板');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(page.getByText(/实时事件已连接/)).toBeAttached();
}

const debugReads = (seen: PageRequest[]) => seen.filter(item => item.path === '/api/workstation/debug');

test('opening only reads: GET /api/workstation/debug every 2 s, no write but the panel choice, no lease; the layout stays; closed, nothing', async ({ page }) => {
  await reset(page);
  // Settled first: a running turn's own lease renewals and read marks would blur what the panel does.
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
  // Only the side panel's choice is kept, in client state like the other panels'.
  expect(open.filter(item => item.method !== 'GET' && item.path !== '/api/client-state'), 'no write while open').toEqual([]);
  expect(open.filter(item => /\/lease$|^\/api\/agent\//.test(item.path)), 'no lease, no session call').toEqual([]);
  const reads = debugReads(open).length;
  expect(reads).toBeGreaterThanOrEqual(3);
  expect(reads).toBeLessThanOrEqual(5);
  // Closes the side panel with it, as the other panels' icons do.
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
  // A connection that is fine has no row of its own.
  await expect(page_).not.toContainText('连接状态');
  // One column, in this order.
  const boxes = await Promise.all(['主机资源', '本页面', '事件流', '主机'].map(name => panel(page).getByRole('region', { name, exact: true }).boundingBox()));
  for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.y, 'one column').toBeGreaterThan(boxes[i - 1]!.y);
  await expect(page_).toContainText('http/1.1');
  const stream = panel(page).getByRole('region', { name: '事件流', exact: true });
  await expect(stream).toContainText('已连接');
  await expect(stream).toContainText('会话 1/16');
  await expect(stream).toContainText(/本页的流在主机上在/);
  const host = panel(page).getByRole('region', { name: '主机', exact: true });
  await expect(host.getByRole('article', { name: 'Pi 历史' })).toContainText('本页');
  // The session runs a turn, which would hold off a host update.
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
  // On screen the title may show: it comes from the page's own list. Only the copy leaves it out.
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
