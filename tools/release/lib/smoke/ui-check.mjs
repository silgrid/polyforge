// Web UI part of the release kit's online-upgrade smoke (lib/smoke/ui-check.mjs), on a host
// just upgraded online: sign in with the saved dark theme; the brand's version and its popover; the brand row 48px beside
// the 42px toolbar; the sidebar's 工作空间/对话 level and fold; the seeded session and 复制; a file as a tab; terminals;
// the add-workspace dialog; one event stream; without an AIHub · 项目 linked the 工单 panel's neutral empty state; Settings → Harness: Pi ready with 「子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）」, the npm registry npmmirror in the
// install line (its address in the tooltip).
// Feature checks: update them here when a feature changes.
// Keep-going (RELFLOW C): every check section runs through section() (keepgoing.mjs); with SMOKE_KEEP_GOING=1 a failed
// section leaves failed-<N>.png (an INFO line names it) and the next sections still run; the run then fails once, naming them.
// Usage: SMOKE_CLIENT_DIR=<client dir with node_modules> node ui-check.mjs <origin> <screenshot dir> <session id>
//        <bundle version> < password. Last stdout line: JSON.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { checklist } from './keepgoing.mjs';

assert.ok(process.env.PLAYWRIGHT_BROWSERS_PATH, 'PLAYWRIGHT_BROWSERS_PATH (lib/common.sh exports the kit deps/ copy) is required');
assert.ok(process.env.SMOKE_CLIENT_DIR, 'SMOKE_CLIENT_DIR (the client directory with node_modules) is required');
const require = createRequire(join(process.env.SMOKE_CLIENT_DIR, 'package.json'));
const { chromium } = require('playwright');
const [origin, shots, session, bundleVersion] = process.argv.slice(2);
assert.ok(shots && session && bundleVersion);
// The release's own client helpers (client/test; its README「失败证据」「页面启动标记」): the page's boot marker, and on a
// failure <screenshot dir>/evidence/ui-check/ with failure.txt, log.txt (console, page errors), a screenshot per open page.
const clientHelper = file => import(pathToFileURL(join(process.env.SMOKE_CLIENT_DIR, 'test', file)).href);
const { expectBooted } = await clientHelper('boot-marker.mjs');
const { smokeEvidence } = await clientHelper('smoke-evidence.mjs');
const evidence = smokeEvidence('ui-check', { root: shots });
const password = readFileSync(0, 'utf8').trim();
// The image's workspace root (PF_STATION_WORKSPACE, kiri/base/Containerfile), where a terminal without a session starts.
const WORKSPACE = '/workspace';

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = evidence.watchPage(await context.newPage(), 'host');
  page.setDefaultTimeout(60_000);
  const streams = [];
  const legacy = [];
  const terminalRequests = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/stream' && request.method() === 'GET') streams.push(request.url());
    if (/^\/api\/agent\/[^/]+\/events$/.test(path)) legacy.push(path);
    if (path === '/api/workstation/terminals') terminalRequests.push(request.method());
  });
  const response = (path, method) => page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method,
    { timeout: 180_000 });

  // Shared locators (lazy: they find their element when used). Each check section below runs through section(): with
  // SMOKE_KEEP_GOING=1 (dev-release.sh --keep-going) a failed section is recorded and the next ones still run.
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const brand = rail.locator('.shell-brand');
  const brandButton = brand.getByRole('button', { name: `Bundle 版本 ${bundleVersion}`, exact: true });
  const panel = page.getByRole('dialog', { name: 'Polyforge', exact: true });
  const tools = page.getByRole('group', { name: '工作区工具' });
  // The Shell tool and panel are called 终端.
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  const tab = n => shell.getByRole('tab', { name: new RegExp(`^终端 ${n}\\b`) });
  const current = shell.locator('.workspace-shell-run:not([hidden])');
  const type = async command => {
    await current.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  };
  let failedShots = 0;
  const { section, finish } = checklist({ onFail: async name => {
    const shot = `failed-${++failedShots}.png`;
    console.log(`INFO ${name}: ${shot}`);
    await page.screenshot({ path: join(shots, shot) }).catch(() => {});
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape').catch(() => {});
  } });

  await section('登录（其余各段都要它）', async () => {
    await page.goto(`${origin}/app/`);
    await expectBooted(page);
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密钥').fill(password);
    const signed = response('/api/web-auth', 'POST');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    assert.equal((await signed).status(), 200);
    await page.getByRole('heading', { name: '选择会话', exact: true }).waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    console.log(`PASS UI login on ${bundleVersion}; saved theme dark applied to <html>`);
  }, { required: true });

  await section('品牌与 Bundle 版本弹层', async () => {
    // The brand names the host's Bundle, 「Bundle 版本 X」 (desktop/src/renderer/App.tsx, the brand's trigger label), and
    // its popover is titled 「Polyforge」 (settings/SettingsVersionPopover.tsx, the panel's <h2>).
    await brand.locator('small').filter({ hasText: bundleVersion }).waitFor();
    await brandButton.click();
    await panel.getByText('当前主机版本', { exact: true }).waitFor();
    await page.screenshot({ path: join(shots, 'brand-version.png') });
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    // The brand row is 48px (the Mac traffic lights centre in it, y 16), the toolbar beside it 42px.
    const height = selector => page.locator(selector).first().evaluate(node => node.getBoundingClientRect().height);
    assert.equal(await height('.shell-brand'), 48);
    assert.equal(await height('.shell-topbar'), 42);
    console.log(`PASS brand shows ${bundleVersion}; its popover opens with the host version row; brand row 48px, toolbar 42px`);
  });

  await section('侧栏 工作空间 / 对话', async () => {
    // 工作空间 and 对话: one level, 12px/700 in one colour, aligned; 工作空间 folds every workspace group.
    const spaces = rail.getByRole('button', { name: '工作空间', exact: true });
    const general = rail.getByRole('button', { name: '对话', exact: true });
    const look = locator => locator.evaluate(node => {
      const style = getComputedStyle(node);
      return { size: style.fontSize, weight: style.fontWeight, color: style.color, x: node.querySelector('svg').getBoundingClientRect().left };
    });
    const [spacesLook, generalLook] = [await look(spaces), await look(general)];
    assert.deepEqual(spacesLook, generalLook);
    assert.equal(spacesLook.size, '12px');
    assert.equal(spacesLook.weight, '700');
    await spaces.click();
    assert.equal(await spaces.getAttribute('aria-expanded'), 'false');
    assert.equal(await rail.getByRole('region', { name: '工作空间', exact: true }).count(), 0);
    await page.screenshot({ path: join(shots, 'sidebar-folded.png') });
    await spaces.click();
    await rail.getByRole('region', { name: '工作空间', exact: true }).waitFor();
    console.log(`PASS sidebar: 工作空间 and 对话 both ${spacesLook.size}/${spacesLook.weight}, one colour and column; 工作空间 folds and unfolds`);
  });

  await section('种子会话与 复制', async () => {
    // The seeded session: its prompt and reply; 复制 copies the reply.
    await rail.getByRole('button', { name: /^冒烟提问/ }).first().click();
    const pane = page.locator('.conversation-pane[data-selected="true"]');
    const thread = pane.getByRole('region', { name: '会话历史' });
    await thread.locator('article[data-role="user"]').filter({ hasText: '冒烟提问' }).waitFor();
    const reply = thread.locator('article[data-role="assistant"]').filter({ hasText: '冒烟回答' });
    await reply.waitFor();
    await reply.hover();
    await reply.getByRole('group', { name: '消息操作' }).getByRole('button', { name: '复制', exact: true }).click();
    await reply.getByRole('group', { name: '消息操作' }).getByRole('button', { name: '已复制', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '冒烟回答');
    console.log(`PASS session ${session} opens with its prompt and reply; 复制 put 「冒烟回答」 on the clipboard`);
  });

  await section('文件栏', async () => {
    // The right sidebar: the file tree, a file opened as a tab and rendered.
    await tools.getByRole('button', { name: '文件', exact: true }).click();
    const files = page.getByRole('complementary', { name: '文件', exact: true });
    await files.getByRole('button', { name: 'smoke-file.md', exact: true }).click();
    const fileTab = files.getByRole('tab', { name: 'smoke-file.md', exact: true });
    await fileTab.waitFor();
    assert.equal(await fileTab.getAttribute('aria-selected'), 'true');
    await files.locator('.file-view').filter({ hasText: '文件标签里的内容。' }).waitFor();
    await page.screenshot({ path: join(shots, 'files-tab.png') });
    await files.getByRole('button', { name: '关闭文件栏', exact: true }).click();
    console.log('PASS the files panel opens smoke-file.md as a tab and renders it');
  });

  await section('终端', async () => {
    // Terminals: 「终端 1」 starts by itself in the workspace root; 「+」 adds 「终端 2」.
    const shellCommand = page.waitForRequest(r => r.method() === 'POST' && /^\/api\/stream\/[^/]+\/shell$/.test(new URL(r.url()).pathname));
    await tools.getByRole('button', { name: '终端', exact: true }).click();
    await shellCommand;
    await current.getByRole('status').filter({ hasText: '已连接' }).waitFor();
    assert.equal(await tab(1).getAttribute('aria-selected'), 'true');
    await type("printf 'PWD=%s\\n' \"$PWD\"");
    await current.locator('.xterm-rows').filter({ hasText: `PWD=${WORKSPACE}` }).waitFor();
    await shell.getByRole('button', { name: '新建终端', exact: true }).click();
    await tab(2).waitFor();
    assert.equal(await tab(2).getAttribute('aria-selected'), 'true');
    await current.getByRole('status').filter({ hasText: '已连接' }).waitFor();
    await type("printf 'SECOND_%s\\n' TAB");
    await current.locator('.xterm-rows').filter({ hasText: 'SECOND_TAB' }).waitFor();
    await page.screenshot({ path: join(shots, 'terminals.png') });
    assert.equal(await shell.getByRole('tab').count(), 2);
    console.log(`PASS 终端 panel: 终端 1 started by itself in ${WORKSPACE}; 终端 2 added with 「新建终端」, both 已连接`);
  });

  await section('工单栏与 设置 → Harness', async () => {
    // The 工单 panel without an AIHub · 项目 linked: a neutral empty state, its button opens Settings → AIHub.
    const jobs = page.getByRole('complementary', { name: '工单', exact: true });
    if (!(await jobs.isVisible())) await page.getByRole('button', { name: '工单', exact: true }).click();
    await jobs.locator('.jobs-note').filter({ hasText: '尚未关联 AIHub · 项目' }).waitFor();
    assert.equal(await jobs.getByRole('alert').count(), 0);
    assert.equal(await jobs.getByText('无法读取', { exact: false }).count(), 0);
    await page.screenshot({ path: join(shots, 'jobs-unconfigured.png') });
    await jobs.getByRole('button', { name: '打开 设置 → AIHub', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    // The desktop menu's AIHub row (the group itself with no AIHub) is the page shown (aria-current).
    const menu = settings.getByRole('navigation', { name: '设置分类' });
    await menu.locator('[data-settings-page="cells"][aria-current="page"]').waitFor();
    // Settings → Harness: Pi installed on dev.22, its extensions not checked yet (no native Pi session ran), the npm
    // registry npmmirror (the page has one 刷新 and no 「检查安装状态」 at all; its first
    // tab, 安装与登录, shows first).
    const harness = menu.getByRole('group', { name: 'Harness', exact: true });
    await harness.getByRole('button', { name: 'Harness', exact: true }).click();
    await harness.getByRole('button', { name: 'Pi', exact: true }).click();
    const install = settings.getByRole('region', { name: '安装状态', exact: true });
    await install.getByRole('status').filter({ hasText: /^已安装 · 1\./ }).waitFor();
    await install.locator('.pf-settings-pi-extensions').filter({ hasText: '子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）' }).waitFor();
    // The registry select sits in the install line, the address in use in its tooltip; no row of its own.
    const registry = install.locator('.pf-settings-harness-actions').getByRole('combobox', { name: 'npm 源', exact: true });
    assert.equal(await registry.inputValue(), 'npmmirror');
    assert.match(await registry.getAttribute('title'), /^当前：https:\/\/registry\.npmmirror\.com\/。两个 Harness 共用/);
    assert.equal(await install.getByText('当前：', { exact: false }).count(), 0);
    await page.screenshot({ path: join(shots, 'settings-harness.png') });
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    console.log('PASS 工单 panel: neutral 「尚未关联 AIHub · 项目」 leading to Settings → AIHub; Harness: Pi 尚未检测, npm 源 npmmirror in the install line');
  });

  await section('添加工作空间', async () => {
    // The add-workspace dialog registers an existing host directory; the smoke seed creates /workspace/smoke-ws.
    await rail.getByRole('button', { name: '添加工作空间', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '添加工作空间' });
    await dialog.waitFor();
    await dialog.getByRole('textbox', { name: '目录路径', exact: true }).fill('/workspace/smoke-ws');
    const browsed = response('/api/workspaces/browse', 'GET');
    await dialog.getByRole('button', { name: '转到', exact: true }).click();
    await browsed;
    await dialog.getByText('/workspace/smoke-ws', { exact: true }).first().waitFor({ timeout: 60_000 });
    const added = response('/api/workspaces/register', 'POST');
    await dialog.getByRole('option').filter({ has: page.locator('.workspace-add-dir-name', { hasText: /^\.$/ }) })
      .getByRole('button', { name: '固定', exact: true }).click();
    const addedResponse = await added;
    assert.equal(addedResponse.status(), 200, await addedResponse.text());
    await dialog.getByRole('status').filter({ hasText: '已登记工作空间' }).first().waitFor({ timeout: 180_000 });
    await dialog.getByRole('button', { name: '完成', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await rail.getByTitle('/workspace/smoke-ws', { exact: true }).waitFor();
    await page.screenshot({ path: join(shots, 'workspace-added.png') });
    console.log('PASS add-workspace dialog: registered /workspace/smoke-ws, listed in the sidebar');
  });

  await section('只有一条事件流', async () => {
    await page.waitForTimeout(1500);
    assert.equal(streams.length, 1, JSON.stringify(streams));
    assert.equal(legacy.length, 0, JSON.stringify(legacy));
    console.log('PASS the page opened exactly one GET /api/stream and no /api/agent/<id>/events');
  });

  finish();
  console.log(JSON.stringify({ session, bundleVersion, streams: streams.length, legacyEvents: legacy.length, terminals: terminalRequests }));
} catch (error) {
  await evidence.fail(error);
  throw error;
} finally {
  await browser.close();
}
