// carries: apps/desktop/src/renderer/ConnectionBar.tsx, apps/desktop/src/renderer/connection-bar.css, apps/desktop/src/renderer/connection-bar-state.ts, packages/ui/src/kit/connection-status.ts, apps/desktop/src/shared/client-app-bridge.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx
// The Android shell's own 「正在恢复连接」 (its Tailscale node, the host unreachable) reaches the page through the bridge
// (window.polyforgeClient.onConnection) and shows in the page's one bar, not in a native banner.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fakeAndroidApp } from './fake-bridges.ts';
import { signIn } from './page-fixture.ts';

const shots = process.env.CONN_BAR_SHOTS;
const barText = '网络断开，正在重连…';
const bar = (page: Page) => page.locator('.connection-bar');
/** What any other place would say of a lost connection. */
const oldNotices = /连接已断开|正在恢复连接/;

type Shell = Window & { __pfConn?: (down: boolean) => void; __pfRetries?: number; __pfBarSeen?: number };

test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.addInitScript(() => {
    const w = window as Shell;
    new MutationObserver(() => {
      if (w.__pfBarSeen === undefined && document.querySelector('.connection-bar')) w.__pfBarSeen = performance.now();
    }).observe(document, { subtree: true, childList: true });
  });
});

/** The bridge as its shim offers it (ShellPolicy.kt Bridge.shim): the last state is replayed to a new listener. */
const androidShell = (page: Page) => fakeAndroidApp(page, () => {
  const w = window as Shell;
  let down: boolean | undefined;
  let listener: ((down: boolean) => void) | undefined;
  w.__pfRetries = 0;
  w.__pfConn = value => { down = value; listener?.(value); };
  return {
    onConnection(next: (down: boolean) => void) {
      listener = next;
      if (down !== undefined) next(down);
      return () => { if (listener === next) listener = undefined; };
    },
    retryConnection() { w.__pfRetries = (w.__pfRetries ?? 0) + 1; },
  };
});

async function openSession(page: Page) {
  await signIn(page);
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
}

test('in the Android app the shell reports its reconnecting to the page: a short one shows nothing, a long one the one bar', async ({ page }) => {
  await androidShell(page);
  await page.clock.install();
  await openSession(page);
  const width = page.viewportSize()!.width;
  const shell = (down: boolean) => page.evaluate(value => (window as Shell).__pfConn!(value), down);

  await shell(true);
  await page.clock.runFor(1_000);
  await shell(false);
  await page.clock.runFor(2_500);
  expect(await page.evaluate(() => (window as Shell).__pfBarSeen ?? null), 'a 1 s outage shows nothing').toBeNull();

  const started = await page.evaluate(() => performance.now());
  await shell(true);
  await page.clock.runFor(2_000);
  await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));
  expect(await page.evaluate(() => (window as Shell).__pfBarSeen!) - started).toBeGreaterThanOrEqual(1_900);
  await expect(bar(page)).toHaveAttribute('data-sources', 'shell');
  await expect(page.getByText(barText)).toHaveCount(1);
  await expect(page.getByText(oldNotices)).toHaveCount(0);
  const box = (await bar(page).boundingBox())!;
  expect(box.y, 'at the top of the page').toBeLessThan(80);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, 'inside the screen').toBeLessThanOrEqual(width);
  await expect(bar(page).getByRole('button', { name: '检查', exact: true })).toHaveCount(0);
  await expect(bar(page).getByRole('button'), 'nothing to press').toHaveCount(0);
  if (shots && width === 360) await page.screenshot({ path: `${shots}/after-phone-360-android-down.png` });

  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  expect(await page.evaluate(() => (window as Shell).__pfRetries), 'the system back online asks the shell to probe now').toBeGreaterThan(0);
  await shell(false);
  await expect(bar(page)).toHaveText('已重新连接');
  if (shots && width === 360) await page.screenshot({ path: `${shots}/after-phone-360-android-restored.png` });
  await page.clock.runFor(3_000);
  await expect(bar(page)).toHaveCount(0, { timeout: 4_000 });
});

test('the HTTP/1.1 hint on a phone: on the same surface, inside the screen, its ✕ a touch target; closed, it stays closed', async ({ page, request }) => {
  // The host counts this login's streams on every page stream's first frame; the fixture serves plain HTTP.
  expect((await request.post('/__fixture/reset', { data: { loginStreams: 5 } })).ok()).toBe(true);
  await openSession(page);
  await page.getByLabel('消息', { exact: true }).fill('打开事件流');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const hint = page.locator('.connection-bar[data-phase="pool"]');
  await expect(hint).toHaveText('本浏览器已开 5 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口');
  const width = page.viewportSize()!.width;
  const box = (await hint.boundingBox())!;
  expect(box.y, 'at the top of the page').toBeLessThan(80);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, 'inside the screen').toBeLessThanOrEqual(width);
  const close = hint.getByRole('button', { name: '关闭提示', exact: true });
  const target = (await close.boundingBox())!;
  expect(Math.min(target.width, target.height), 'a touch target').toBeGreaterThanOrEqual(32);
  if (shots && width === 360) await page.screenshot({ path: `${shots}/after-phone-360-pool-hint.png` });
  await close.click();
  await expect(hint).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(page.locator('.connection-bar')).toHaveCount(0);
});
