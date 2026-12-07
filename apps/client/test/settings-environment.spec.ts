// carries: apps/client/src/renderer/settings/SettingsEnvironment.tsx, apps/client/src/renderer/settings/settings-environment.css, apps/client/src/renderer/SettingsView.tsx, apps/workstation/service/host-env.ts, apps/client/src/renderer/settings/InstallJobPanel.tsx
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';
import { createHostEnv } from '../../workstation/service/host-env.ts';
import type { HostEnvOptions } from '../../workstation/service/host-env.ts';
import { HttpError } from '../../workstation/service/http.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

// 设置 → 主机 → 开发环境 against the real route (workstation/service/host-env.ts) with a scripted mise
// (workstation/service/test/fixtures/mise-fake.mjs) steered through files in the test HOME's .fake-mise.
const fakeMise = resolve('../workstation/service/test/fixtures/mise-fake.mjs');
const shots = process.env.PF_ENV_SHOTS;
let server: Server;
let origin: string;
let root: string;
let home: string;
let hostEnv: ReturnType<typeof createHostEnv>;

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const region = (page: Page) => settings(page).getByRole('region', { name: '开发环境', exact: true });
const tool = (page: Page, name: string) => region(page).getByRole('group', { name, exact: true });
const progress = (page: Page) => region(page).getByRole('group', { name: '操作进度', exact: true });
/** A language's state badge (its row also holds the operation's own status once one ran there). */
const badge = (page: Page, name: string) => tool(page, name).locator('.pf-settings-env-tool-head').getByRole('status');
const control = (name: string, value = '') => writeFileSync(join(home, '.fake-mise', name), value);

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function start(options: Partial<HostEnvOptions> & { noMise?: boolean } = {}) {
  const mise = join(root, 'bin', 'mise');
  if (!options.noMise) {
    // host-env runs mise under a sanitized PATH: the fake names this Node, not whichever `env node` would find.
    writeFileSync(mise, `#!${process.execPath}\n${readFileSync(fakeMise, 'utf8').replace(/^#!.*\n/, '')}`, { mode: 0o755 });
  }
  hostEnv = createHostEnv({ state: join(root, 'state'), home, env: {}, mise, platform: 'linux', arch: 'x64', ...options });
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

async function shoot(page: Page, name: string, focus?: ReturnType<Page['locator']>) {
  if (!shots) return;
  if (focus) await focus.evaluate(element => element.scrollIntoView({ block: 'center' }));
  mkdirSync(shots, { recursive: true });
  await settings(page).screenshot({ path: join(shots, `${name}.png`) });
}

async function openEnvironment(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '开发环境');
  await expect(region(page)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true });
test.beforeAll(async ({}, info) => {
  const work = join(info.project.outputDir, 'environment-fixture');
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
    if (url.pathname !== '/api/host/env') return fallback.call(server, request, response);
    const verify = () => {
      if (!/(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '')) throw new HttpError(401, 'Fixture login required.');
    };
    try {
      verify();
      await hostEnv.handle(request, response, url, { token: 'fixture', verify, origin: new URL(origin) });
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
  root = mkdtempSync(join(tmpdir(), 'pf-env-page-'));
  home = join(root, 'home');
  for (const dir of ['home/.fake-mise', 'state', 'bin']) mkdirSync(join(root, dir), { recursive: true });
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test.afterEach(async () => {
  if (existsSync(join(home, '.fake-mise'))) writeFileSync(join(home, '.fake-mise', 'release'), '');
  await hostEnv?.close();
  rmSync(root, { recursive: true, force: true });
});

test('lists the languages with recommended versions and installs one with a live log @host30', async ({ page }) => {
  start();
  await openEnvironment(page);
  // The paths are under 「了解更多」 (§2.2 rule 2); the page says one line.
  await expect(region(page)).toContainText('用 mise 在此主机安装语言工具链，更新镜像后仍在。');
  await expect(region(page)).toContainText('默认版本写在 ~/.config/mise/config.toml，终端和 agent 通过 ~/.local/share/mise/shims 使用；mise 2026.12.0。');
  // Every button of a language is small (K23); 删除 is plain, apart from 设为默认.
  await expect(tool(page, 'Node.js').getByRole('button', { name: '安装 Node.js' })).toHaveAttribute('data-size', 'small');
  for (const [name, recommended] of [['Node.js', '26（LTS） · 推荐'], ['Python', '3.15 · 推荐'], ['Go', '1.27 · 推荐'],
    ['Java', '25（LTS，Temurin） · 推荐'], ['Rust', 'stable · 推荐']]) {
    await expect(badge(page, name)).toHaveText('未安装');
    await expect(tool(page, name).getByRole('combobox', { name: `${name} 版本` }).locator('option:checked')).toHaveText(recommended);
  }
  await expect(tool(page, 'Java')).toContainText('没有国内镜像，从 Adoptium（GitHub）下载。');
  await expect(region(page).getByRole('radio', { name: '国内镜像' })).toBeChecked();
  await expect(region(page)).toContainText('mise 2026.12.0');
  await shoot(page, '01-initial');
  await expectFits(page, 'the initial page');

  control('hold');
  await tool(page, 'Node.js').getByRole('button', { name: '安装 Node.js' }).click();
  await expect(badge(page, 'Node.js')).toHaveText('正在安装');
  await expect(progress(page).getByRole('status')).toHaveText(/^正在安装 Node\.js 26… · 国内镜像 · 用时 \d+ 秒$/);
  const log = progress(page).getByRole('log', { name: '操作日志' });
  await expect(log).toContainText('$ mise use --global --pin node@26');
  await expect(log).toContainText(/downloading\s+3 MB/);
  // Everything else waits for it.
  await expect(tool(page, 'Go').getByRole('button', { name: '安装 Go' })).toBeDisabled();
  await expect(region(page).getByRole('radio', { name: '官方源' })).toBeEnabled();
  await shoot(page, '02-installing', progress(page));
  await expectFits(page, 'an install in progress');

  control('release');
  await expect(badge(page, 'Node.js')).toHaveText('默认 26.14.0');
  await expect(progress(page).getByRole('status')).toHaveText(/^已安装 Node\.js 26。 · 国内镜像 · 用时 \d+ 秒$/);
  // A job that went through folds to its one line; 「日志 ▸」 opens its log again (owner 12-06).
  await expect(log).toHaveCount(0);
  await progress(page).getByRole('button', { name: '日志 ▸', exact: true }).click();
  await expect(log).toContainText('完成。');
  await expect(tool(page, 'Node.js').getByRole('list', { name: 'Node.js 已安装的版本' })).toContainText('26.14.0默认');
  await expect(progress(page).getByRole('button', { name: '取消' })).toHaveCount(0);
  await expect(tool(page, 'Go').getByRole('button', { name: '安装 Go' })).toBeEnabled();
  await shoot(page, '03-installed', progress(page));
});

test('cancels an install, says why one failed with a copyable detail @host30', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  start();
  await openEnvironment(page);
  control('hold');
  await tool(page, 'Java').getByRole('button', { name: '安装 Java' }).click();
  await expect(progress(page).getByRole('log')).toContainText(/downloading\s+2 MB/);
  await progress(page).getByRole('button', { name: '取消' }).click();
  await expect(progress(page).getByRole('status')).toHaveText(/^已取消安装 Java 25。/);
  await expect(progress(page).getByRole('log')).toContainText('已取消。');
  await expect(badge(page, 'Java')).toHaveText('未安装');

  rmSync(join(home, '.fake-mise', 'hold'));
  control('fail-go', 'HTTP status client error (404 Not Found) for url (https://mirrors.example/go1.27.4.linux-amd64.tar.gz.sha256)');
  await tool(page, 'Go').getByRole('button', { name: '安装 Go' }).click();
  await expect(progress(page).getByRole('status')).toHaveText(/^安装 Go 1\.27 失败。/);
  const reason = '安装 Go 1.27 失败（mise 退出码 1）：HTTP status client error (404 Not Found) for url (https://mirrors.example/go1.27.4.linux-amd64.tar.gz.sha256)。';
  await expect(progress(page).getByRole('alert').locator('p')).toHaveText(reason);
  // A failure stays open with its log, and can be closed.
  await expect(progress(page).getByRole('log', { name: '操作日志' })).toBeVisible();
  await expect(progress(page).getByRole('button', { name: '日志 ▸' })).toHaveCount(0);
  await expect(progress(page).getByRole('button', { name: '关闭', exact: true })).toBeVisible();
  await shoot(page, '04-failed', progress(page));
  await expectFits(page, 'a failure');
  // mise's output under 「详情」, with 「复制」 (C5).
  await progress(page).getByRole('alert').getByText('详情', { exact: true }).click();
  await progress(page).getByRole('button', { name: '复制', exact: true }).click();
  await expect(progress(page).getByText('已复制')).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain(`${reason}\n命令：mise use --global --pin go@1.27\n镜像：国内镜像\n--- 输出末尾 ---\n`);
  expect(copied).toContain('mise ERROR HTTP status client error (404 Not Found)');
  await expect(badge(page, 'Go')).toHaveText('未安装');
});

test('sets a default, removes after asking, switches the mirror, installs a custom version @host30', async ({ page }) => {
  start();
  await openEnvironment(page);
  const node = tool(page, 'Node.js');
  const nodeBadge = badge(page, 'Node.js');
  await node.getByRole('combobox', { name: 'Node.js 版本' }).selectOption('24');
  await node.getByRole('button', { name: '安装 Node.js' }).click();
  await expect(nodeBadge).toHaveText('默认 24.15.1');
  await node.getByRole('combobox', { name: 'Node.js 版本' }).selectOption('26');
  await node.getByRole('button', { name: '安装 Node.js' }).click();
  await expect(nodeBadge).toHaveText('默认 26.14.0');
  await node.getByRole('button', { name: '将 Node.js 24.15.1 设为默认' }).click();
  await expect(nodeBadge).toHaveText('默认 24.15.1');
  expect(readFileSync(join(home, '.config', 'mise', 'config.toml'), 'utf8')).toContain('node = "24.15.1"');
  await shoot(page, '05-two-versions', tool(page, 'Node.js'));

  await expect(node.getByRole('button', { name: '删除 Node.js 24.15.1' })).toHaveAttribute('data-kind', 'plain');
  await node.getByRole('button', { name: '删除 Node.js 24.15.1' }).click();
  const confirm = page.getByRole('dialog', { name: '删除 Node.js 24.15.1？' });
  await expect(confirm).toContainText('这是默认版本，删除后终端和 agent 将用不到它。');
  await expect(confirm.getByRole('button', { name: '删除' })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await node.getByRole('button', { name: '删除 Node.js 24.15.1' }).click();
  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(nodeBadge).toHaveText('已安装');
  await expect(node.getByRole('list', { name: 'Node.js 已安装的版本' }).getByRole('listitem')).toHaveCount(1);
  await expect(progress(page).getByRole('status')).toHaveText(/^已删除 Node\.js 24\.15\.1。/);

  await region(page).getByRole('radio', { name: '官方源' }).click();
  // The help says how the chosen source differs (§2.2 rule 5); each mirror under 「了解更多」.
  await expect(region(page).getByRole('group', { name: /^下载源/ })).toContainText('官方源：各语言官网与 GitHub。');
  expect(JSON.parse(readFileSync(join(root, 'state', 'host-env.json'), 'utf8'))).toEqual({ mirror: 'official' });

  const python = tool(page, 'Python');
  const pythonBadge = badge(page, 'Python');
  await python.getByRole('combobox', { name: 'Python 版本' }).selectOption({ label: '自定义版本…' });
  const custom = python.getByRole('textbox', { name: 'Python 自定义版本' });
  await custom.fill('3.12 rc');
  await expect(python.getByText('版本只能含字母、数字和 . + - _。')).toBeVisible();
  await expect(python.getByRole('button', { name: '安装 Python' })).toBeDisabled();
  await custom.fill('3.12.8');
  await python.getByRole('button', { name: '安装 Python' }).click();
  await expect(pythonBadge).toHaveText('默认 3.12.8');
  await expect(progress(page).getByRole('status')).toHaveText(/^已安装 Python 3\.12\.8。 · 官方源/);
  await expectFits(page, 'installed versions');
});

// SETFIX C3 (polyforge#286): a mirror the host refuses is not shown as saved; the choice goes back to the host's value and
// the reason shows under it.
test('a mirror the host refuses goes back to the host\'s value and says why under it @host30', async ({ page }) => {
  start();
  const refusal = '主机正在关闭，请稍后再试。';
  await page.route(`${origin}/api/host/env`, route => route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'mirror'
    ? route.fulfill({ status: 503, json: { error: refusal } }) : route.continue());
  await openEnvironment(page);
  const mirror = region(page).getByRole('group', { name: /^下载源/ });
  await expect(mirror.getByRole('radio', { name: '国内镜像' })).toBeChecked();
  await mirror.getByRole('radio', { name: '官方源' }).click();
  await expect(mirror.getByRole('alert')).toHaveText(refusal);
  await expect(mirror.getByRole('radio', { name: '国内镜像' })).toBeChecked();
  await expect(mirror.getByRole('radio', { name: '官方源' })).not.toBeChecked();
  await expect(mirror.getByRole('status', { name: '已保存' })).toHaveCount(0);
  await expect(mirror).toContainText('国内镜像加速 Node、Python、Go、Rust；Java 走官方源。');
  expect(existsSync(join(root, 'state', 'host-env.json'))).toBe(false);
});

test('a host image without mise shows 需要更新主机镜像 and stays read-only', async ({ page }) => {
  start({ noMise: true });
  await openEnvironment(page);
  await expect(region(page).getByRole('note')).toHaveText(/^需要更新主机镜像：当前主机镜像没有内置 mise，这里只能查看。/);
  for (const name of ['Node.js', 'Python', 'Go', 'Java', 'Rust']) {
    await expect(tool(page, name).getByRole('button', { name: `安装 ${name}` })).toBeDisabled();
    await expect(tool(page, name).getByRole('combobox')).toBeDisabled();
  }
  await expect(region(page)).toContainText('Mac 请更新 Polyforge 应用，Linux 主机请重新运行安装命令。');
  await expect(region(page).getByRole('radio')).toHaveCount(0);
  await expect(region(page)).not.toContainText('mise 2026');
  await shoot(page, '06-old-image');
  await expectFits(page, 'an old image');
});

test('the log streams in on the page\'s event stream (host-env frames) without reading the status', async ({ page }) => {
  // The host's broadcast reaches the page through the fixture's page streams, in order.
  let queue = Promise.resolve();
  start({ broadcast: frame => {
    queue = queue.then(() => new Promise<void>(done => {
      const body = JSON.stringify(frame);
      const req = httpsRequest(`${origin}/__fixture/broadcast`, { method: 'POST', rejectUnauthorized: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => { res.resume(); res.on('end', done); });
      req.on('error', () => done());
      req.end(body);
    }));
  } });
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // A terminal opens the page's event stream.
  await page.getByRole('button', { name: '终端', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '终端', exact: true }).getByRole('status')).toHaveText('已连接');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '开发环境');
  await expect(badge(page, 'Go')).toHaveText('未安装');
  // From here on the page cannot read the status: what it shows comes from the frames.
  await page.route('**/api/host/env', route => route.request().method() === 'GET' ? route.abort('connectionrefused') : route.fallback());
  control('hold');
  await tool(page, 'Go').getByRole('button', { name: '安装 Go' }).click();
  const log = progress(page).getByRole('log', { name: '操作日志' });
  await expect(log).toContainText(/downloading\s+5 MB/);
  control('release');
  await expect(progress(page).getByRole('status')).toHaveText(/^已安装 Go 1\.27。 · 国内镜像/);
  await progress(page).getByRole('button', { name: '日志 ▸', exact: true }).click();
  await expect(log).toContainText('mise ✓ go@1.27.4  installed');
  await expect(log).toContainText('完成。');
  const shown = (await log.textContent())!.split('\n');
  expect(shown).toEqual((await hostEnv.status()).job!.log);
});

test('× closes a finished job\'s panel in every window until the next job; a running one has no ×', async ({ page }) => {
  start();
  await openEnvironment(page);
  control('hold');
  await tool(page, 'Node.js').getByRole('button', { name: '安装 Node.js' }).click();
  await expect(progress(page).getByRole('log', { name: '操作日志' })).toContainText(/downloading\s+3 MB/);
  await expect(progress(page).getByRole('button', { name: '关闭' })).toHaveCount(0);
  control('release');
  await expect(progress(page).getByRole('status')).toHaveText(/^已安装 Node\.js 26。/);
  const id = (await hostEnv.status()).job!.id;
  await progress(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(progress(page)).toHaveCount(0);
  // Kept on the host (its saved UI state), so another window, or this one opened again, keeps it closed.
  await expect.poll(async () => (await (await page.request.get(`${origin}/api/client-state`)).json()).state.installLogDismissed)
    .toEqual({ toolchain: id });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '开发环境');
  await expect(badge(page, 'Node.js')).toHaveText('默认 26.14.0');
  await expect(progress(page)).toHaveCount(0);
  // The next job shows again.
  await tool(page, 'Go').getByRole('button', { name: '安装 Go' }).click();
  await expect(progress(page).getByRole('status')).toHaveText(/^已安装 Go 1\.27。/);
});

test('a read the host never answers is the connection bar\'s to say; the page keeps reading and shows once it answers', async ({ page }) => {
  start();
  await page.route('**/api/host/env', route => route.abort('connectionrefused'));
  await openEnvironment(page);
  await expect(region(page).getByText('正在读取开发环境…')).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(region(page).getByRole('alert')).toHaveCount(0);
  await expect(region(page)).not.toContainText('无法连接主机');
  await expect(region(page)).not.toContainText('Failed to fetch');
  // The host answers again: the page asks it by itself and reads the environment.
  await page.unroute('**/api/host/env');
  await expect(badge(page, 'Node.js')).toBeVisible({ timeout: 20_000 });
});
