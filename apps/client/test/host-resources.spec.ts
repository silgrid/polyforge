// carries: apps/client/src/renderer/debug/*, apps/workstation/service/host-resources*
// The 调试 panel's 主机资源 card on a desktop (client README「调试面板」, polyforge#315): on top of the side panel, one
// GET /api/workstation/resources every 5 s while it shows and the page is visible; a Linux host's own limits, a Mac's
// virtual machine's, nothing readable, a host without the route; the sentence that this is not the machine under the
// host, with 「去设置」 in the Mac app (设置 › 此主机 › 资源与安装) and the docker update command in a browser; the time
// choice beside the title, its history from the host on opening and on each switch, remembered for the host, and the
// note when the window reaches back before the host started.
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

async function signedIn(page: Page, resources: string, more: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { resources, ...more } })).ok()).toBe(true);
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
  await page.clock.install();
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
  await page.clock.runFor(10_500);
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
  await expect(tile(page, 'CPU').locator('.debug-tile-head > span')).toHaveText(/核$/, { timeout: 12_000 });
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
  await page.clock.install();
  await signedIn(page, 'linux');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toBeVisible();
  const log = recorder(page);
  await hide(page, true);
  await page.clock.runFor(6_000);
  expect(resourceReads(log.seen), 'hidden: no read').toEqual([]);
  const read = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workstation/resources', { timeout: 2_000 });
  await hide(page, false);
  await read;
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  const switchedAt = log.seen.length;
  await page.clock.runFor(6_000);
  expect(resourceReads(log.seen.slice(switchedAt)), 'another panel: no read').toEqual([]);
  log.stop();
});

const windowChoice = (page: Page) => card(page).getByRole('combobox', { name: '时间范围', exact: true });
const windowAsked = (request: Request) => new URL(request.url()).pathname === '/api/workstation/resources'
  ? new URL(request.url()).searchParams.get('window') : null;

test('the time choice: history at once, each of the six windows asked for and drawn, the note before the host started, kept for the host', async ({ page }) => {
  await signedIn(page, 'linux');
  const asked: string[] = [];
  page.on('request', request => { const window = windowAsked(request); if (window) asked.push(window); });
  await page.getByRole('button', { name: '调试', exact: true }).click();
  // Default 5 minutes: the first read brings the history, so the curve is there before a second read.
  await expect(windowChoice(page)).toHaveValue('5m');
  await expect(tile(page, 'CPU').getByRole('img')).toHaveAccessibleName(/^CPU，最近 5 分钟/);
  expect(await tile(page, 'CPU').locator('path').getAttribute('d')).toMatch(/^M[\d.]+ [\d.]+(L[\d.]+ [\d.]+){50,}/);
  expect(asked).toEqual(['5m']);
  await expect(tile(page, 'CPU').locator('.debug-chart-axis span')).toHaveText([/^\d\d:\d\d$/, /^\d\d:\d\d$/]);
  await expect(card(page)).not.toContainText('自主机启动起');
  const names = { '5m': '最近 5 分钟', '10m': '最近 10 分钟', '15m': '最近 15 分钟', '1h': '最近 60 分钟', '6h': '最近 6 小时', '24h': '最近 24 小时' };
  await expect(windowChoice(page).locator('option')).toHaveText(Object.values(names));
  for (const window of ['10m', '15m', '1h', '6h', '24h', '5m'] as const) {
    const name = names[window];
    const read = page.waitForRequest(request => windowAsked(request) === window, { timeout: 5_000 });
    await windowChoice(page).selectOption(window);
    await read;
    await expect(tile(page, 'CPU').getByRole('img')).toHaveAccessibleName(new RegExp(`^CPU，${name}`));
    await expect(tile(page, '网络').getByRole('img')).toHaveAccessibleName(new RegExp(`^网络，${name}`));
    // The fixture's host started 8 hours ago: only the 24-hour window reaches back before it, its left part empty.
    const note = card(page).getByText(/^自主机启动起记录（[^）]+），更早的部分留空$/);
    if (window === '24h') {
      await expect(note).toBeVisible();
      const first = Number(/^M([\d.]+)/.exec(await tile(page, 'CPU').locator('path').getAttribute('d') ?? '')?.[1]);
      expect(first, 'the curve starts about a third along').toBeGreaterThan(240 * 0.6);
    } else await expect(note).toHaveCount(0);
    // The disks and the memory ring are now values: the window changes none of them.
    await expect(tile(page, '内存').locator('.debug-tile-head > span')).toHaveText('已用 2.3 GB');
    if (shots) await page.screenshot({ path: `${shots}/desktop-1440-resources-window-${window}.png` });
  }
  expect(asked).toEqual(['5m', '10m', '15m', '1h', '6h', '24h', '5m']);
  // Then the reads go on without a window, one point each.
  await page.waitForRequest(request => new URL(request.url()).pathname === '/api/workstation/resources' && !new URL(request.url()).search,
    { timeout: 8_000 });
  // Kept for this host: the page again starts on the last choice.
  await windowChoice(page).selectOption('24h');
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (!await panel(page).count()) await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(windowChoice(page)).toHaveValue('24h');
  await expect(card(page).getByText(/^自主机启动起记录/)).toBeVisible();
  expect(asked.at(-1)).toBe('24h');
});

test('a host started 2 minutes ago: even 5 minutes says the curves begin at its start', async ({ page }) => {
  await signedIn(page, 'linux', { resourcesUptimeMs: 120_000 });
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(card(page).getByText(/^自主机启动起记录（\d\d:\d\d），更早的部分留空$/)).toBeVisible();
  const first = Number(/^M([\d.]+)/.exec(await tile(page, 'CPU').locator('path').getAttribute('d') ?? '')?.[1]);
  expect(first, 'the empty part before the start').toBeGreaterThan(240 * 0.5);
});
