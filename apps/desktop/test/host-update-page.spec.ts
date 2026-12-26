// carries: apps/desktop/src/renderer/host-update-http.ts, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/App.tsx
// The host page's own update card: the host's update routes in a browser and in the Mac app at a remote host, the
// app's bridge at the Mac's own host.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { candidate, fakeHostUpdate, followUpdate, interrupted, offer, openHostPage, progress, summary, unfold, updating } from './host-update-fixture.ts';

const slow = { timeout: 20_000 };
const shots = process.env.HOST_UPDATE_CARD_SHOTS;
test.use({ viewport: { width: 1440, height: 900 } });

test('the page offers the new version, follows the update through the host\'s restart and refreshes once', async ({ page }) => {
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await followUpdate(page, host, unfold(page), () => page.getByRole('button', { name: '收起侧栏', exact: true }).click());
});

test('an interrupted update shows when the page is opened, each time', async ({ page }) => {
  await fakeHostUpdate(page, { candidate, progress: interrupted() });
  await openHostPage(page);
  await expect(summary(page)).toHaveText('更新中断，请用电脑到主机管理续跑。', slow);
  if (shots) await page.screenshot({ path: `${shots}/interrupted-1440.png`, animations: 'disabled' });
  await page.reload();
  await expect(summary(page)).toHaveText('更新中断，请用电脑到主机管理续跑。', slow);
  await expect(offer(page)).toHaveCount(0);
});

for (const status of ['failed', 'rolled-back', 'committed'] as const) {
  test(`an update that ended ${status} before the page opened is not shown; the candidate is`, async ({ page }) => {
    await fakeHostUpdate(page, { candidate, progress: progress(status, status === 'failed' ? { reason: '主机包下载失败。' } : {}) });
    await openHostPage(page);
    await expect(offer(page)).toBeVisible(slow);
    await expect(updating(page)).toHaveCount(0);
  });
}

test('a host with nothing to update to shows no card', async ({ page }) => {
  const host = await fakeHostUpdate(page);
  await openHostPage(page);
  await expect.poll(() => host.calls, slow).toEqual(['GET /api/host/update', 'GET /api/host/update/candidate']);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
});

test('a refused click and a failed download each say why, and the version can be updated to again', async ({ page }) => {
  const host = await fakeHostUpdate(page, { candidate, refusal: '主机上有别的操作在进行。' });
  await openHostPage(page);
  await offer(page).getByRole('button', { name: '更新', exact: true }).click(slow);
  await expect(offer(page).getByRole('status')).toHaveText('主机上有别的操作在进行。', slow);
  host.refusal = undefined;
  await offer(page).getByRole('button', { name: '更新', exact: true }).click();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  if (shots) await page.screenshot({ path: `${shots}/downloading-1440.png`, animations: 'disabled' });
  host.progress = progress('failed', { reason: '主机包下载失败。' });
  await expect(summary(page)).toHaveText('主机包下载失败。', slow);
  await updating(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(updating(page)).toHaveCount(0);
  await page.reload();
  await expect(offer(page)).toBeVisible(slow);
  if (shots) await page.screenshot({ path: `${shots}/offer-1440.png`, animations: 'disabled' });
});

test('a progress read without an answer runs out, and the page goes on to the update\'s end and refreshes once', async ({ page }) => {
  await page.clock.install();
  // The page's clock does not drive the browser's own AbortSignal.timeout; a timer does the same on it.
  await page.addInitScript(() => {
    AbortSignal.timeout = ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    };
  });
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  await offer(page).getByRole('button', { name: '更新', exact: true }).click(slow);
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  host.silent = true;
  const asked = host.calls.length;
  await expect.poll(() => host.calls.length, slow).toBe(asked + 1);
  host.silent = false;
  host.candidate = null;
  host.progress = progress('committed');
  await page.clock.fastForward(31_000);
  await expect.poll(() => loads, slow).toBe(1);
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible(slow);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  expect(loads).toBe(1);
});

test('an update that goes back while the page follows it says so and does not refresh', async ({ page }) => {
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  await offer(page).getByRole('button', { name: '更新', exact: true }).click(slow);
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  host.progress = progress('rolled-back');
  await expect(summary(page)).toHaveText('更新未完成，已回到原版本。', slow);
  await updating(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  expect(loads).toBe(0);
});

/** The Mac app's bridge: its host list (sent by `__sendHosts`) and its own update card's calls. */
async function macApp(page: Page, local: boolean) {
  await page.addInitScript(local => {
    const calls: string[] = [];
    const listed = Promise.withResolvers<void>();
    const rows = [{ id: local ? 'local' : 'r-0123456789abcdef', local, name: '主机', origin: location.origin, current: true, status: 'online' }];
    const none = async () => ({ ok: true });
    Object.assign(window, { __updateCalls: calls, __sendHosts: listed.resolve, polyforgeClient: {
      workstations: { list: () => listed.promise.then(() => rows), refresh: async () => rows, onChange: () => () => {}, generateKey: none, test: none,
        add: none, open: none, update: none, remove: none, signInAgain: none },
      nativeRemote: { available: async () => true, action: none, check: none, onCheckProgress: () => () => {}, onUpdateChange: () => () => {},
        update: async (action: string) => {
          calls.push(action);
          return action === 'check' ? { ok: true, prepared: { version: '0.3.0-rc.7', source: { type: 'channel', channel: 'rc' } } } : { ok: true, progress: null };
        } },
    } });
  }, local);
}
const bridgeCalls = (page: Page) => page.evaluate(() => (window as unknown as { __updateCalls: string[] }).__updateCalls);
const sendHosts = (page: Page) => page.evaluate(() => (window as unknown as { __sendHosts(): void }).__sendHosts());

test('in the Mac app a remote host\'s card asks the host, and only once the host list is there', async ({ page }) => {
  await macApp(page, false);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await page.waitForTimeout(500);
  expect(host.calls).toEqual([]);
  await sendHosts(page);
  await expect(summary(page)).toHaveText('新版本：0.3.0-rc.6', slow);
  expect(await bridgeCalls(page)).toEqual([]);
});

test('in the Mac app the Mac\'s own host keeps the app\'s update', async ({ page }) => {
  await macApp(page, true);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await page.waitForTimeout(500);
  expect(await bridgeCalls(page)).toEqual([]);
  await sendHosts(page);
  await expect(summary(page)).toHaveText('新版本：0.3.0-rc.7', slow);
  expect(await bridgeCalls(page)).toEqual(['poll', 'check']);
  expect(host.calls).toEqual([]);
});
