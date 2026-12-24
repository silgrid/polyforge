// carries: packages/ui/src/host/settings/SettingsGitHub.tsx, packages/ui/src/host/settings/github-client.ts, packages/ui/src/host/settings/settings-github.css, apps/desktop/src/renderer/settings/SettingsGitIdentity.tsx (the page), apps/desktop/src/renderer/SettingsView.tsx, packages/host/src/github.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToSettings, settingsTab } from './settings-nav.ts';
import { createGitHub } from '@polyforge/host/station';
import { githubPages } from '../../station/src/faces/host.ts';
import { signedIn } from '../../station/test/faces/host-pages.ts';
import { HttpError } from '../../station/src/http.ts';
import { ghRelease } from '../../../test/ts/github-fixture.mts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

// 设置 → 主机 → GitHub against the real route (packages/host/src/github.ts): the release is answered in memory and
// gh is fixtures/gh-fake.sh, steered through files in the test HOME's .fake-gh.
const fakeGh = resolve('../station/test/fixtures/gh-fake.sh');
let server: Server;
let origin: string;
let root: string;
let home: string;
let github: ReturnType<typeof createGitHub>;
let release: ReturnType<typeof ghRelease>;

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const region = (page: Page) => settings(page).getByRole('region', { name: 'GitHub 授权', exact: true });
const ghRow = (page: Page) => region(page).getByRole('group', { name: 'gh 命令行', exact: true });
const accountRow = (page: Page) => region(page).getByRole('group', { name: 'GitHub 账号', exact: true });
const control = (name: string, value = '') => writeFileSync(join(home, '.fake-gh', name), value);

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** Nothing on the settings page sticks out sideways or scrolls sideways at the smallest window the settings spec checks. */
async function expectFits(page: Page, name: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    const all = [...content.querySelectorAll('*')];
    return {
      content: content.scrollWidth - content.clientWidth,
      sticking: all.filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(element => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`),
    };
  });
  expect(fit, name).toEqual({ content: 0, sticking: [] });
  await page.setViewportSize({ width: 1440, height: 980 });
}

function preinstall() {
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  copyFileSync(fakeGh, join(home, '.local', 'bin', 'gh'));
  chmodSync(join(home, '.local', 'bin', 'gh'), 0o755);
}

async function openGitHub(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Git 与 GitHub');
  await settingsTab(page, 'GitHub').click();
  await expect(region(page)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true });
test.beforeAll(async ({}, info) => {
  const work = join(info.project.outputDir, 'github-fixture');
  mkdirSync(work, { recursive: true });
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  const assets = fixtureAssets();
  server = createFixture({ assets, tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    if (url.pathname !== '/api/settings/github') return fallback.call(server, request, response);
    const verify = () => {
      if (!/(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '')) throw new HttpError(401, 'Fixture login required.');
    };
    try {
      verify();
      await signedIn(githubPages(github))(request, response, url, { token: 'fixture', verify, origin: new URL(origin) });
    } catch (error) {
      json(response, { error: error instanceof Error ? error.message : 'Fixture failed.', ...(error instanceof HttpError ? error.extra : {}) },
        error instanceof HttpError ? error.status : 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  origin = `https://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

test.beforeEach(async ({ page }) => {
  root = mkdtempSync(join(tmpdir(), 'pf-github-page-'));
  home = join(root, 'home');
  for (const dir of ['home/.fake-gh', 'state', 'workspace']) mkdirSync(join(root, dir), { recursive: true });
  release = ghRelease(fakeGh);
  github = createGitHub({ state: join(root, 'state'), workspace: join(root, 'workspace'), home, env: {}, request: release.request,
    platform: 'linux', arch: 'x64' });
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test.afterEach(async () => {
  await github.close();
  rmSync(root, { recursive: true, force: true });
});

test('installs gh on the host with progress, then offers the login', async ({ page }) => {
  await openGitHub(page);
  await expect(ghRow(page).getByRole('status')).toHaveText('未安装');
  await ghRow(page).getByRole('button', { name: '说明：用到时从 GitHub 官方下载到 ~/.local/bin/gh，并核对校验和。', exact: true }).click();
  await expect(settings(page).locator('[role="tooltip"]:visible')).toHaveText('用到时从 GitHub 官方下载到 ~/.local/bin/gh，并核对校验和。');
  await ghRow(page).getByRole('button', { name: '说明：用到时从 GitHub 官方下载到 ~/.local/bin/gh，并核对校验和。', exact: true }).click();
  await expect(accountRow(page).getByRole('status')).toHaveText('未登录');
  await expect(accountRow(page).getByRole('button', { name: '安装 gh 并登录' })).toBeEnabled();

  release.mode.hold = true;
  await ghRow(page).getByRole('button', { name: '安装 gh', exact: true }).click();
  const progress = region(page).getByRole('group', { name: 'gh 安装进度' });
  await expect(progress.getByRole('status')).toHaveText(/^正在下载 gh 2\.106\.0：[\d.]+ (B|KB|MB) \/ [\d.]+ (B|KB|MB) · 已用 \d+ 秒$/);
  await expect(progress.getByRole('progressbar', { name: '下载进度' })).toBeVisible();
  await expect(ghRow(page).getByRole('status')).toHaveText('正在安装');
  await expect(accountRow(page).getByRole('button', { name: '安装 gh 并登录' })).toHaveCount(0);

  release.mode.hold = false;
  release.release();
  await expect(ghRow(page).getByRole('status')).toHaveText('已安装');
  await ghRow(page).getByRole('button', { name: '说明：gh 2.106.0 · ~/.local/bin/gh', exact: true }).click();
  await expect(settings(page).locator('[role="tooltip"]:visible')).toHaveText('gh 2.106.0 · ~/.local/bin/gh');
  await ghRow(page).getByRole('button', { name: '说明：gh 2.106.0 · ~/.local/bin/gh', exact: true }).click();
  await expect(progress).toHaveCount(0);
  await expect(accountRow(page).getByRole('button', { name: '登录 GitHub' })).toBeEnabled();
});

test('an old gh says to update and a broken gh says why without opening ?', async ({ page }) => {
  preinstall();
  control('version', '2.80.0');
  await openGitHub(page);
  await expect(ghRow(page).getByRole('status')).toHaveText('版本过旧');
  await expect(ghRow(page).getByText('gh 2.80.0 低于所需的 2.81.0，请更新。')).toBeVisible();
  rmSync(join(home, '.local', 'bin', 'gh'));
  mkdirSync(join(home, '.local', 'bin', 'gh'));
  await region(page).getByRole('button', { name: '刷新', exact: true }).click();
  await expect(ghRow(page).getByRole('status')).toHaveText('不可用');
  await expect(ghRow(page).getByRole('alert')).toHaveText('~/.local/bin/gh 不是可执行文件。');
});

test('shows the device code, then the account, and 「退出 GitHub」 signs out after asking @host30', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  preinstall();
  await openGitHub(page);
  await accountRow(page).getByRole('button', { name: '登录 GitHub' }).click();
  const device = region(page).getByRole('group', { name: 'GitHub 设备码登录' });
  await expect(device.getByRole('status', { name: '一次性验证码' })).toHaveText('ABCD-1234');
  const open = device.getByRole('link', { name: '打开 github.com/login/device' });
  await expect(open).toHaveAttribute('href', 'https://github.com/login/device');
  await expect(open).toHaveAttribute('target', '_blank');
  await expect(device.getByText(/验证码还剩 1[45]:\d\d/)).toBeVisible();
  await expect(accountRow(page).getByRole('status')).toHaveText('正在登录');
  await expectFits(page, 'the device code');
  await device.getByRole('button', { name: '复制验证码' }).click();
  await expect(device.getByText('已复制验证码。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('ABCD-1234');

  control('approve', 'octocat');
  await expect(accountRow(page).getByRole('status')).toHaveText('已登录');
  await expect(device).toHaveCount(0);
  const info = accountRow(page);
  await expect(info.locator('strong')).toHaveText('octocat');
  await expect(info.locator('code')).toHaveText(['gist', 'read:org', 'repo', 'workflow', '~/.config/gh']);
  await expect(info).toContainText('已配置：git 的 HTTPS 凭据由 gh 提供');
  // The account is an outside one (C1): its section says so.
  await expect(region(page).getByRole('region', { name: 'GitHub 账号' })).toContainText('外部账号');
  await expect(region(page).getByText('已登录 GitHub，git 推送已配置。')).toBeVisible();
  await expectFits(page, 'the signed-in account');

  // Named for what it signs out of (K10), and it asks first.
  await expect(region(page).getByRole('button', { name: '退出登录' })).toHaveCount(0);
  await accountRow(page).getByRole('button', { name: '退出 GitHub' }).click();
  const confirm = page.getByRole('dialog', { name: '退出 GitHub 账号 octocat？' });
  await expect(confirm).toContainText('此主机上的 git 推送、gh 和工单步骤将不能再用这个账号。');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(accountRow(page).getByRole('status')).toHaveText('已登录');
  await accountRow(page).getByRole('button', { name: '退出 GitHub' }).click();
  await confirm.getByRole('button', { name: '退出 GitHub' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(accountRow(page).getByRole('status')).toHaveText('未登录');
  await expect(accountRow(page).getByRole('button', { name: '登录 GitHub' })).toBeEnabled();
  expect(readFileSync(join(home, '.fake-gh', 'calls'), 'utf8')).toContain('auth logout --hostname github.com --user octocat\n');
});

test('says why an install, a login or a logout failed; a logout GitHub could not revoke stays in its dialog, which offers 「仅在此主机退出」 @host30', async ({ page }) => {
  release.mode.corrupt = true;
  await openGitHub(page);
  await ghRow(page).getByRole('button', { name: '安装 gh', exact: true }).click();
  const installFailure = region(page).getByRole('alert').filter({ hasText: '校验和' });
  await expect(installFailure.locator('p')).toHaveText('gh_2.106.0_linux_amd64.tar.gz 与 GitHub 官方校验和不一致，已拒绝安装。');
  await installFailure.getByText('详情').click();
  await expect(installFailure.locator('pre')).toContainText(`实际 sha256：${release.sha256}`);
  await expect(ghRow(page).getByRole('status')).toHaveText('未安装');

  // The login installs gh first, then GitHub refuses it.
  release.mode.corrupt = false;
  await accountRow(page).getByRole('button', { name: '安装 gh 并登录' }).click();
  await expect(region(page).getByRole('group', { name: 'GitHub 设备码登录' })).toBeVisible();
  control('deny', 'error: access_denied: The user has denied your application access.');
  await expect(region(page).getByRole('alert').locator('p'))
    .toHaveText('GitHub 登录没有完成（gh 退出码 1）：error: access_denied: The user has denied your application access。');
  await expect(accountRow(page).getByRole('status')).toHaveText('未登录');

  // A login cancelled from the page.
  rmSync(join(home, '.fake-gh', 'deny'));
  await accountRow(page).getByRole('button', { name: '登录 GitHub' }).click();
  await region(page).getByRole('group', { name: 'GitHub 设备码登录' }).getByRole('button', { name: '取消登录' }).click();
  await expect(region(page).getByText('已取消登录。')).toBeVisible();

  // GitHub cannot revoke the token: the logout says so and offers to sign out on this host only.
  mkdirSync(join(home, '.config', 'gh'), { recursive: true });
  writeFileSync(join(home, '.config', 'gh', 'fake-login'), 'octocat');
  control('revoke-fails');
  await region(page).getByRole('button', { name: '刷新', exact: true }).click();
  await expect(accountRow(page).getByRole('status')).toHaveText('已登录');
  await accountRow(page).getByRole('button', { name: '退出 GitHub' }).click();
  const confirm = page.getByRole('dialog', { name: '退出 GitHub 账号 octocat？' });
  await confirm.getByRole('button', { name: '退出 GitHub' }).click();
  const logoutFailure = confirm.getByRole('alert').filter({ hasText: '退出登录失败' });
  await expect(logoutFailure.locator('p'))
    .toHaveText('退出登录失败：GitHub 没能吊销这个令牌（failed to revoke GitHub CLI OAuth token: HTTP 404 (Not Found)），此主机上的登录已保留。');
  await expect(accountRow(page).getByRole('status')).toHaveText('已登录');
  await expect(confirm).toContainText('只删此主机上的登录，令牌不吊销。');
  await confirm.getByRole('button', { name: '仅在此主机退出' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(accountRow(page).getByRole('status')).toHaveText('未登录');
  await expect(region(page).getByRole('alert').filter({ hasText: '退出登录失败' })).toHaveCount(0);
});

test('a read the host never answers is the connection bar\'s to say, never the page\'s or the browser\'s own words', async ({ page }) => {
  await page.route('**/api/settings/github', route => route.abort('connectionrefused'));
  await openGitHub(page);
  await expect(region(page).getByText('正在读取GitHub 状态…')).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(region(page)).not.toContainText('无法连接主机');
  await expect(region(page)).not.toContainText('Failed to fetch');
  await page.unroute('**/api/settings/github');
  await expect(region(page).getByText('正在读取GitHub 状态…')).toHaveCount(0, { timeout: 20_000 });
});

test('「无法读取进度，正在重试。」 shows only while the page retries: cancelling the login clears it', async ({ page }) => {
  preinstall();
  await openGitHub(page);
  await accountRow(page).getByRole('button', { name: '登录 GitHub' }).click();
  const device = region(page).getByRole('group', { name: 'GitHub 设备码登录' });
  await expect(device.getByRole('status', { name: '一次性验证码' })).toHaveText('ABCD-1234');
  // The progress reads stop reaching the host; the page's actions still do.
  await page.route('**/api/settings/github', route => route.request().method() === 'GET' ? route.abort('connectionrefused') : route.fallback());
  const retrying = region(page).getByText('无法读取进度，正在重试。', { exact: true });
  await expect(retrying).toBeVisible();
  await device.getByRole('button', { name: '取消登录' }).click();
  await expect(region(page).getByText('已取消登录。')).toBeVisible();
  await expect(retrying).toHaveCount(0);
});
