// carries: apps/client/src/renderer/debug/*, apps/workstation/service/host-resources*
// The 调试 panel's 主机资源 card on a desktop (client README「调试面板」, polyforge#315): on top of the side panel, one
// GET /api/workstation/resources every 5 s while it shows and the page is visible; a Linux host's own limits, a Mac's
// virtual machine's, nothing readable, a host without the route; the sentence that this is not the machine under the
// host, with 「去设置」 in the Mac app (设置 › 此主机 › 资源与安装) and the docker update command in a browser.
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

test.describe.configure({ timeout: 60_000 });
/** A directory for the card's screenshots (review only). */
const shots = process.env.DEBUG_PANEL_SHOTS;
test.use({ viewport: { width: 1440, height: 900 } });

const panel = (page: Page) => page.getByRole('complementary', { name: '调试', exact: true });
const card = (page: Page) => panel(page).getByRole('region', { name: '主机资源', exact: true });
const tile = (page: Page, name: string) => card(page).getByRole('region', { name, exact: true });
const resourceReads = (seen: string[]) => seen.filter(path => path === '/api/workstation/resources');

/** A page in the Mac app showing this Mac's own host (its host list: that one row, current and local). */
async function macApp(page: Page) {
  await page.addInitScript(() => {
    const rows = [{ id: 'local', local: true, name: '本机', origin: location.origin, current: true, status: 'online' }];
    Object.assign(window, { polyforgeClient: { setThemeSource() {}, workstations: {
      list: async () => rows, refresh: async () => rows, onChange: () => () => {}, generateKey: async () => 'k', test: async () => ({ ok: true }),
      add: async () => ({ ok: true }), open: async () => ({ ok: true }), update: async () => ({ ok: true }), remove: async () => ({ ok: true }),
      signInAgain: async () => ({ ok: true }), installerSource: async () => null,
    } } });
  });
}

async function signedIn(page: Page, resources: string) {
  expect((await page.request.post('/__fixture/reset', { data: { resources } })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

function recorder(page: Page) {
  const seen: string[] = [];
  const listener = (request: Request) => { seen.push(new URL(request.url()).pathname); };
  page.on('request', listener);
  return { seen, stop: () => page.off('request', listener) };
}

async function hide(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test("a Linux host in a browser: its own limits, curves after two reads, each disk once, and the server's command", async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await signedIn(page, 'linux');
  const log = recorder(page);
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toContainText('上限 2.8 核');
  // Counts since the container started say so.
  await expect(tile(page, 'CPU')).toContainText(/累计被限流 \d+ 次/);
  await expect(tile(page, '内存')).toContainText('上限 6 GB');
  await expect(tile(page, '内存')).toContainText('累计因内存不足结束 1 次进程');
  // The value is the ring's 已用 (anon and kernel), not memory.current with its cache.
  await expect(tile(page, '内存').locator('.debug-tile-head > span')).toHaveText('已用 2.3 GB');
  await expect(tile(page, '内存').getByRole('img')).toHaveAccessibleName(/^内存：已用 2\.3 GB，缓存 1\.1 GB，可用 2\.6 GB$/);
  await expect(tile(page, '网络')).toContainText('eth0、tailscale0');
  const disks = tile(page, '磁盘');
  await expect(disks).toContainText('/data');
  await expect(disks).toContainText('还有 /root/.pi');
  await expect(disks.getByRole('listitem').filter({ hasText: '/mnt/backup' })).toContainText('读不到');
  await expect(tile(page, '读写')).toContainText('整个容器合计');
  // One column, as the whole panel (owner 12-06「上下排列」, the 13.png reference): each tile under the one before.
  const tiles = await Promise.all(['CPU', '内存', '网络', '磁盘', '读写'].map(name => tile(page, name).boundingBox()));
  for (let i = 1; i < tiles.length; i++) expect(tiles[i]!.y, 'one column').toBeGreaterThan(tiles[i - 1]!.y + tiles[i - 1]!.height - 1);
  // The second read makes the first point: rates and curves.
  await expect(tile(page, 'CPU').locator('.debug-tile-head > span')).toHaveText(/核$/, { timeout: 12_000 });
  await expect(tile(page, '网络')).toContainText(/接收 [\d.]+ [KM]B\/s/);
  await expect(tile(page, '网络').getByRole('img')).toHaveAccessibleName(/^网络，最近 5 分钟/);
  // Not the machine under the host: in a browser, the command for the server, with the limits it has now.
  const hint = card(page).locator('.debug-resources-hint');
  await expect(hint).toContainText('不代表宿主机的资源，如要调整可在 Mac 应用的设置里调整，或在服务器上执行：');
  await expect(hint.locator('pre')).toContainText('docker update --cpus 2.8 --memory 6144m --memory-swap 6144m "$station"');
  await expect(card(page).getByRole('button', { name: '去设置' })).toHaveCount(0);
  await hint.getByRole('button', { name: /复制/ }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('label=com.docker.compose.service=station');
  // About one read in 5 s.
  const from = resourceReads(log.seen).length;
  await page.waitForTimeout(10_500);
  const reads = resourceReads(log.seen).length - from;
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(reads).toBeLessThanOrEqual(3);
  if (shots) await page.screenshot({ path: `${shots}/desktop-1440-resources-linux.png` });
  log.stop();
});

test("a Mac's own host in the Mac app: the virtual machine's limits, 「去设置」 opens 此主机 on 资源与安装", async ({ page }) => {
  await macApp(page);
  await signedIn(page, 'mac');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toContainText('上限 4 核（虚拟机上限）');
  await expect(tile(page, '内存')).toContainText('上限 8 GB（虚拟机上限）');
  await expect(card(page)).toContainText('不代表宿主机的资源，如要调整可去设置里调整');
  await expect(card(page).locator('pre')).toHaveCount(0);
  await expect(tile(page, 'CPU')).toContainText(/核$/, { timeout: 12_000 });
  if (shots) await page.screenshot({ path: `${shots}/desktop-1440-resources-mac.png` });
  await card(page).getByRole('button', { name: '去设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings.getByRole('heading', { name: '此主机' })).toBeVisible();
  await expect(settings.getByRole('tablist', { name: '主机页签', exact: true }).getByRole('tab', { name: '资源与安装', exact: true }))
    .toHaveAttribute('aria-selected', 'true');
});

test('nothing readable: 读不到 CPU 上限, 读不到内存上限, no network, no curve; the rest of the panel stays', async ({ page }) => {
  await signedIn(page, 'none');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toContainText('读不到 CPU 上限');
  await expect(tile(page, '内存')).toContainText('读不到内存上限');
  await expect(tile(page, '磁盘')).toContainText('读不到');
  await expect(tile(page, '网络')).toHaveCount(0);
  await expect(tile(page, '读写')).toHaveCount(0);
  await expect(card(page).locator('.debug-chart, .debug-ring')).toHaveCount(0);
  await expect(card(page).locator('pre')).toContainText('docker update --cpus 4 --memory 8192m');
  await expect(panel(page).getByRole('region', { name: '本页面', exact: true })).toContainText('浏览器');
  if (shots) await page.screenshot({ path: `${shots}/desktop-1440-resources-none.png` });
});

test('a host without the route: 「此主机版本不提供资源数据」, the snapshot sections still shown', async ({ page }) => {
  await signedIn(page, 'absent');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(card(page).getByRole('status')).toHaveText('此主机版本不提供资源数据');
  await expect(panel(page).getByRole('region', { name: '本页面', exact: true })).toContainText('浏览器');
});

test('a hidden page reads nothing; another side panel stops the reads', async ({ page }) => {
  await signedIn(page, 'linux');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toBeVisible();
  const log = recorder(page);
  await hide(page, true);
  await page.waitForTimeout(6_000);
  expect(resourceReads(log.seen), 'hidden: no read').toEqual([]);
  const read = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workstation/resources', { timeout: 2_000 });
  await hide(page, false);
  await read;
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  const switchedAt = log.seen.length;
  await page.waitForTimeout(6_000);
  expect(resourceReads(log.seen.slice(switchedAt)), 'another panel: no read').toEqual([]);
  log.stop();
});
