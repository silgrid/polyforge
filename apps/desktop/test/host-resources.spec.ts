// carries: packages/ui/src/host/debug/*, apps/desktop/src/renderer/App.tsx, packages/host/src/host-resources*
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { hide, recorder } from './page-requests.ts';
import type { PageRequest } from './page-requests.ts';

test.describe.configure({ timeout: 60_000 });
const shots = process.env.DEBUG_PANEL_SHOTS;
test.use({ viewport: { width: 1440, height: 900 } });

const panel = (page: Page) => page.getByRole('complementary', { name: '调试', exact: true });
const card = (page: Page) => panel(page).getByRole('region', { name: '主机资源', exact: true });
const tile = (page: Page, name: string) => card(page).getByRole('region', { name, exact: true });
const resourceReads = (seen: PageRequest[]) => seen.filter(({ path }) => path === '/api/workstation/resources');

async function signedIn(page: Page, resources: string, more: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { resources, ...more } })).ok()).toBe(true);
  await signIn(page);
}

async function assertNoHorizontalScroll(page: Page) {
  const overflow = await panel(page).evaluate(root => {
    const body = root.querySelector('.debug-body');
    const resources = root.querySelector('.debug-resources');
    return {
      panel: root.scrollWidth > root.clientWidth,
      body: body ? body.scrollWidth > body.clientWidth : false,
      resources: resources ? resources.scrollWidth > resources.clientWidth : false,
    };
  });
  expect(overflow).toEqual({ panel: false, body: false, resources: false });
}

test('container host with limits: whole-machine axis, ring and totals stay whole-machine even when usage exceeds the host cap', async ({ page }) => {
  await page.clock.install();
  await signedIn(page, 'linux');
  const log = recorder(page);
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toContainText('共 16 核');
  await expect(tile(page, 'CPU')).toContainText('主机最多能用 4 核');
  await expect(tile(page, 'CPU')).not.toContainText('未设上限');
  await expect(tile(page, 'CPU').getByRole('img')).toHaveAccessibleName(/^CPU，最近 5 分钟，纵轴 0 到 16 核：/);
  await expect(tile(page, '内存')).toContainText('共 64 GB');
  await expect(tile(page, '内存')).toContainText('主机最多能用 6 GB');
  await expect(tile(page, '内存')).toContainText('累计因内存不足结束 1 次进程');
  await expect(tile(page, '内存').locator('.debug-tile-head > span')).toHaveText('已用 24 GB');
  await expect(tile(page, '内存').getByRole('img')).toHaveAccessibleName(/^内存：已用 24 GB，可回收 12 GB，空闲 28 GB$/);
  const usedArc = await tile(page, '内存').locator('.debug-ring circle').nth(1).evaluate(arc =>
    -Number(arc.getAttribute('stroke-dashoffset')) / Number(arc.getAttribute('pathLength')));
  expect(usedArc, 'the used arc is a share of the whole machine').toBeCloseTo(24 / 64, 3);
  await expect(tile(page, '网络（只算主机自己）')).toContainText('eth0、tailscale0');
  const disks = tile(page, '磁盘');
  await expect(disks).toContainText('/data');
  await expect(disks).toContainText('还有 /root/.pi');
  await expect(disks.getByRole('listitem').filter({ hasText: '/mnt/backup' })).toContainText('读取失败');
  await expect(tile(page, '读写')).toContainText('整台机器合计');
  const tiles = await Promise.all(['CPU', '内存', '网络（只算主机自己）', '磁盘', '读写'].map(name => tile(page, name).boundingBox()));
  for (let i = 1; i < tiles.length; i++) expect(tiles[i]!.y, 'one column').toBeGreaterThan(tiles[i - 1]!.y + tiles[i - 1]!.height - 1);
  const cpuValue = tile(page, 'CPU').locator('.debug-tile-head > span');
  await expect(cpuValue).toHaveText(/核$/, { timeout: 12_000 });
  const cores = Number((await cpuValue.textContent())?.replace(/\s*核$/, ''));
  expect(cores, 'whole-machine CPU usage exceeds the 4-core host limit').toBeGreaterThan(4);
  await expect(tile(page, '网络（只算主机自己）')).toContainText(/接收 [\d.]+ [KM]B\/s/);
  await expect(tile(page, '网络（只算主机自己）').getByRole('img')).toHaveAccessibleName(/^网络（只算主机自己），最近 5 分钟/);
  await assertNoHorizontalScroll(page);
  if (shots) {
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await panel(page).screenshot({ path: `${shots}/resources-limited-light.png` });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await panel(page).screenshot({ path: `${shots}/resources-limited-dark.png` });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  }
  const from = resourceReads(log.seen).length;
  await page.clock.runFor(10_500);
  const reads = resourceReads(log.seen).length - from;
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(reads).toBeLessThanOrEqual(3);
  await page.setViewportSize({ width: 960, height: 900 });
  await assertNoHorizontalScroll(page);
  log.stop();
});

test('host directly on the machine without limits: no host-cap note, plain 网络 title, no horizontal scroll in a narrow sidebar', async ({ page }) => {
  await signedIn(page, 'bare');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toContainText('共 16 核');
  await expect(tile(page, 'CPU')).not.toContainText('主机最多能用');
  await expect(tile(page, '内存')).toContainText('共 64 GB');
  await expect(tile(page, '内存')).not.toContainText('主机最多能用');
  await expect(tile(page, '网络')).toContainText('eth0');
  await expect(tile(page, '网络（只算主机自己）')).toHaveCount(0);
  await expect(tile(page, '读写')).toContainText('整台机器合计');
  await assertNoHorizontalScroll(page);
  if (shots) {
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await panel(page).screenshot({ path: `${shots}/resources-unlimited-light.png` });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await panel(page).screenshot({ path: `${shots}/resources-unlimited-dark.png` });
  }
  await page.setViewportSize({ width: 960, height: 900 });
  await assertNoHorizontalScroll(page);
});

test('nothing readable: CPU, memory and disk all say 读不到, no network or I/O, no curve; the rest of the panel stays', async ({ page }) => {
  await signedIn(page, 'none');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(tile(page, 'CPU')).toContainText('读取失败');
  await expect(tile(page, '内存')).toContainText('读取失败');
  await expect(tile(page, '磁盘')).toContainText('读取失败');
  await expect(tile(page, '网络')).toHaveCount(0);
  await expect(tile(page, '网络（只算主机自己）')).toHaveCount(0);
  await expect(tile(page, '读写')).toHaveCount(0);
  await expect(card(page).locator('.debug-chart, .debug-ring')).toHaveCount(0);
  await expect(panel(page).getByRole('region', { name: '本页面', exact: true })).toContainText('浏览器');
});

test('resources that cannot be read say so, the snapshot sections still shown', async ({ page }) => {
  await page.route('**/api/workstation/resources**', route => route.fulfill({ status: 500, json: { error: 'x' } }));
  await signedIn(page, 'linux');
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(card(page).getByRole('status')).toContainText('无法读取主机资源');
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
  await page.getByRole('button', { name: '运行中的工作流', exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  const switchedAt = log.seen.length;
  await page.clock.runFor(6_000);
  expect(resourceReads(log.seen.slice(switchedAt)), 'another panel: no read').toEqual([]);
  log.stop();
});

const noon = new Date(2026, 0, 15, 12).getTime();
const windowChoice = (page: Page) => card(page).getByRole('combobox', { name: '时间范围', exact: true });
const windowAsked = (request: Request) => new URL(request.url()).pathname === '/api/workstation/resources'
  ? new URL(request.url()).searchParams.get('window') : null;

test('the time choice: history at once, each of the six windows asked for and drawn, the note before the host started, kept for the host', async ({ page }) => {
  await signedIn(page, 'linux', { resourcesNow: noon });
  const asked: string[] = [];
  page.on('request', request => { const window = windowAsked(request); if (window) asked.push(window); });
  await page.getByRole('button', { name: '调试', exact: true }).click();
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
    await expect(tile(page, '网络（只算主机自己）').getByRole('img')).toHaveAccessibleName(new RegExp(`^网络（只算主机自己），${name}`));
    const note = card(page).getByText(/^自主机启动起记录/);
    if (window === '24h') {
      await expect(note).toHaveText('自主机启动起记录（04:00），更早的部分留空');
      const first = Number(/^M([\d.]+)/.exec(await tile(page, 'CPU').locator('path').getAttribute('d') ?? '')?.[1]);
      expect(first, 'the curve starts about a third along').toBeGreaterThan(240 * 0.6);
    } else await expect(note).toHaveCount(0);
    await expect(tile(page, '内存').locator('.debug-tile-head > span')).toHaveText('已用 24 GB');
  }
  expect(asked).toEqual(['5m', '10m', '15m', '1h', '6h', '24h', '5m']);
  await page.waitForRequest(request => new URL(request.url()).pathname === '/api/workstation/resources' && !new URL(request.url()).search,
    { timeout: 8_000 });
  await windowChoice(page).selectOption('24h');
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (!await panel(page).count()) await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(windowChoice(page)).toHaveValue('24h');
  await expect(card(page).getByText(/^自主机启动起记录/)).toBeVisible();
  expect(asked.at(-1)).toBe('24h');
});

test('a host started 2 minutes ago: even 5 minutes says the curves begin at its start', async ({ page }) => {
  await signedIn(page, 'linux', { resourcesNow: noon, resourcesUptimeMs: 120_000 });
  await page.getByRole('button', { name: '调试', exact: true }).click();
  await expect(card(page).getByText('自主机启动起记录（11:58），更早的部分留空', { exact: true })).toBeVisible();
  const first = Number(/^M([\d.]+)/.exec(await tile(page, 'CPU').locator('path').getAttribute('d') ?? '')?.[1]);
  expect(first, 'the empty part before the start').toBeGreaterThan(240 * 0.5);
});
