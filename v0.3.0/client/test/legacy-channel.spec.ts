// carries: v0.3.0/client/src/renderer/LegacyChannelBanner.tsx, v0.3.0/client/src/renderer/legacy-channel.css
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';

// A host still on the old update channel (workstation/service/host-update.ts channel.legacy: no stage 1 launcher, the
// dev.22–25 image's channel.json naming the old server): the page says how to move it to the new channel once signed in.

const banner = (page: Page) => page.getByRole('region', { name: '迁移到新的更新频道', exact: true });
const legacy = (platform: 'mac' | 'linux', command: string, dataDir: string | null = null) => ({
  phase: 'idle', channel: { legacy: { origin: 'http://34.84.200.247:30081', home: 'https://polyforge.silgrid.ai', platform, command, dataDir } },
});
const macCommand = 'curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh';
const linuxCommand = './install-workstation.sh --upgrade --data-dir /srv/polyforge/data --key-stdin';

async function signIn(page: Page, answer: unknown) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.route('**/api/host/update?for=channel', route => route.request().method() === 'GET' ? route.fulfill({ json: answer }) : route.fallback());
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function shoot(page: Page, testInfo: TestInfo, name: string) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: testInfo.outputPath(`legacy-channel-${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test('this Mac\'s host on the old channel: install the new app, its command copied in one click; 稍后 hides it for this page', async ({ page }, testInfo) => {
  await signIn(page, legacy('mac', macCommand));
  await expect(banner(page).getByText('这台主机还在用旧的更新频道，之后的版本不再从那里发布。安装新版 Polyforge 应用即可迁移，数据保留。'))
    .toBeVisible();
  await expect(banner(page).getByRole('code')).toHaveText(macCommand);
  await expect(banner(page).getByRole('link', { name: '打开主页', exact: true })).toHaveAttribute('href', 'https://polyforge.silgrid.ai/');
  await shoot(page, testInfo, 'mac');
  await banner(page).getByRole('button', { name: '复制命令', exact: true }).click();
  await expect(banner(page).getByRole('button', { name: '已复制', exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(macCommand);
  await banner(page).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(banner(page)).toHaveCount(0);
  // The same page session keeps it hidden after a reload.
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});

test('a Linux host on the old channel: the new installer package\'s --upgrade, run where it is unpacked', async ({ page }, testInfo) => {
  await signIn(page, legacy('linux', linuxCommand, '/srv/polyforge/data'));
  await expect(banner(page).getByText('这台主机还在用旧的更新频道，之后的版本不再从那里发布。在服务器上从主页下载新的主机安装包并解压，在安装包目录里运行下面的命令即可迁移，数据和密钥保留。'))
    .toBeVisible();
  await expect(banner(page).getByRole('code')).toHaveText(linuxCommand);
  await shoot(page, testInfo, 'linux');
});

test('a host on the new channel, an older host without the field, or an answer that is not one: no banner', async ({ browser }) => {
  for (const answer of [{ phase: 'idle' }, { phase: 'idle', channel: {} },
    { phase: 'idle', channel: { legacy: { platform: 'mac', command: 42, home: 'https://polyforge.silgrid.ai' } } },
    { phase: 'idle', channel: { legacy: { platform: 'mac', command: macCommand, home: 'javascript:alert(1)', origin: 'x', dataDir: null } } }]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    let asked = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/host/update') asked++; });
    await signIn(page, answer);
    await expect.poll(() => asked).toBeGreaterThan(0);
    await page.waitForTimeout(200);
    await expect(banner(page)).toHaveCount(0);
    await context.close();
  }
});
