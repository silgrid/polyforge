// carries: apps/desktop/src/renderer/ConnectionBar.tsx, apps/desktop/src/renderer/connection-bar.css, apps/desktop/src/renderer/connection-bar-state.ts, packages/ui/src/kit/connection-status.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/main.tsx
// The page's one connection bar: a drop that recovers within 2 s shows nothing, a longer one shows 「网络断开，正在重连…」
// with 「立即重试」 at the top of the page and nowhere else, and 「已重新连接」 for a moment once the host answers again.
// The session area no longer speaks of the network.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const shots = process.env.CONN_BAR_SHOTS;
const barText = '网络断开，正在重连…';
const bar = (page: Page) => page.locator('.connection-bar');
/** Any sentence of the former per-place notices (SessionView's 「连接已断开…」, the terminal panel's 「与主机的连接已断开…」). */
const oldNotices = /连接已断开/;
// The page at a name that is not loopback (Chromium maps it to the fixture's port): only there does the system going
// offline speak of the host; a page on 127.0.0.1 (the Mac app's local host) still reaches it without a network.
const remoteName = 'conn-bar.test';
const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866);

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: { args: [`--host-resolver-rules=MAP ${remoteName} 127.0.0.1`] } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  // When the bar first appeared (page clock), however briefly.
  await page.addInitScript(() => {
    const seen = window as Window & { __pfBarSeen?: number };
    new MutationObserver(() => {
      if (seen.__pfBarSeen === undefined && document.querySelector('.connection-bar')) seen.__pfBarSeen = performance.now();
    }).observe(document, { subtree: true, childList: true });
  });
});

async function runningSession(page: Page, url = '/') {
  await page.goto(url);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('断线前的消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(page.getByText(/实时事件已连接/)).toBeAttached();
}

const now = (page: Page) => page.evaluate(() => performance.now());
const firstSeen = (page: Page) => page.evaluate(() => (window as Window & { __pfBarSeen?: number }).__pfBarSeen ?? null);

test('a dropped stream that is back within 2 s shows no bar and no notice in the session', async ({ page, request }) => {
  await runningSession(page);
  // One refused watch: the session is back on its second try, about a second later.
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 1, missedText: '断线期间完成的消息' } });
  await expect(page.getByText('断线期间完成的消息', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/实时事件已连接/)).toBeAttached();
  await page.waitForTimeout(3_500);
  expect(await firstSeen(page), 'the bar never showed').toBeNull();
  await expect(page.getByText(oldNotices)).toHaveCount(0);
});

test('a long drop shows the one bar at the top after 2 s; 「立即重试」 brings the session back and 「已重新连接」 goes by itself', async ({ page, request }) => {
  await runningSession(page);
  const dropped = await now(page);
  // Three refused watches: the session's own tries run out and it waits (SessionView retryDelays).
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 3 } });
  await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));
  expect((await firstSeen(page))! - dropped, 'not before 2 s').toBeGreaterThanOrEqual(1_900);
  await expect(bar(page)).toHaveAttribute('data-sources', /\bsession\b/);
  // One place: the bar; the session area says nothing of the network.
  await expect(page.getByText(barText)).toHaveCount(1);
  await expect(page.getByText(oldNotices)).toHaveCount(0);
  await expect(page.locator('.session-notices')).not.toContainText('连接');
  const box = (await bar(page).boundingBox())!;
  expect(box.y, 'at the top of the page').toBeLessThan(100);
  expect(Math.abs(box.x + box.width / 2 - 640), 'centred').toBeLessThanOrEqual(2);
  await expect(bar(page).getByText(/条消息待发送/)).toHaveCount(0);
  if (shots) await page.screenshot({ path: `${shots}/after-desktop-1280-down.png` });

  await bar(page).getByRole('button', { name: '立即重试', exact: true }).click();
  await expect(bar(page)).toHaveText('已重新连接');
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  if (shots) await page.screenshot({ path: `${shots}/after-desktop-1280-restored.png` });
  await expect(bar(page)).toHaveCount(0, { timeout: 4_000 });
  const trace = await (await request.get('/__fixture/trace')).json() as { pathname: string; type?: string }[];
  expect(trace.filter(entry => entry.type === 'prompt'), 'no message sent twice').toHaveLength(1);
});

test('the system going offline shows the bar; coming back online reconnects without a click', async ({ page, context, request }) => {
  await runningSession(page, `http://${remoteName}:${port}/`);
  // The browser's own offline / online events, also where it has no network to lose (the suite's network namespace
  // has only loopback: navigator.onLine is false from the start and setOffline fires neither event).
  const system = (type: 'offline' | 'online') => page.evaluate(name => { window.dispatchEvent(new Event(name)); }, type);
  await context.setOffline(true);
  await system('offline');
  await request.post('/__fixture/drop', { data: { id: 'seed-pi' } });
  await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));
  await expect(bar(page)).toHaveAttribute('data-sources', /\bbrowser\b/);
  await expect(page.getByText(oldNotices)).toHaveCount(0);
  await page.waitForTimeout(1_000);
  await context.setOffline(false);
  await system('online');
  await expect(bar(page)).toHaveText('已重新连接');
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(bar(page)).toHaveCount(0, { timeout: 4_000 });
});
