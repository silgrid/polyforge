// Web UI part of the release kit's online-upgrade smoke (lib/smoke/ui-check.mjs; from dev.22's ui-check22.mjs), on a host
// just upgraded online: sign in with the saved dark theme; the brand's version and its popover; the brand row 48px beside
// the 42px toolbar; the sidebar's 工作空间/普通对话 level and fold; the seeded session and 复制; a file as a tab; terminals
// and the confirmation before an update (the Mac app's bridge); a page without that bridge updating its host through the
// host's route (POST /api/host/update, to a version the channel does not serve: the host keeps its version and the
// popover says why); the add-workspace dialog; one event stream; without an AIHub · 项目 linked the 工单 panel's neutral
// empty state; Settings → Harness: Pi ready with 「子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）」, the npm registry npmmirror in the
// install line (its address in the tooltip).
// Feature checks are dev.24's (the brand's names dev.27's, IMGUPD): update them here when a feature changes.
// Keep-going (RELFLOW C): every check section runs through section() (keepgoing.mjs); with SMOKE_KEEP_GOING=1 a failed
// section leaves failed-<N>.png (an INFO line names it) and the next sections still run; the run then fails once, naming them.
// Usage: SMOKE_CLIENT_DIR=<client dir with node_modules> node ui-check.mjs <origin> <screenshot dir> <session id>
//        <bundle version> < password. Last stdout line: JSON (hostUpdate: the version the route was asked for).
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
// The route update's target: newer than any release, never served by the staging channel (the bootstrap refuses it).
const hostUpdateTo = '0.3.0-dev.9999';

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  // The Mac app's preload bridge, reduced to update(): it notes how many terminals still ran when the update began.
  await context.addInitScript(() => {
    const updates = [];
    Object.assign(window, { smokeUpdates: updates, polyforgeLocalWorkstation: { async update() {
      const response = await fetch('/api/workstation/terminals');
      updates.push((await response.json()).running);
    } } });
  });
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
  const panel = page.getByRole('dialog', { name: 'Bundle 版本', exact: true });
  const tools = page.getByRole('group', { name: '工作区工具' });
  // dev.30 (M-TERM): the Shell tool and panel are called 终端.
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
    await page.getByLabel('主机密码').fill(password);
    const signed = response('/api/web-auth', 'POST');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    assert.equal((await signed).status(), 200);
    await page.getByRole('heading', { name: '选择会话', exact: true }).waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    console.log(`PASS UI login on ${bundleVersion}; saved theme dark applied to <html>`);
  }, { required: true });

  await section('品牌与 Bundle 版本弹层', async () => {
    // The brand and its popover against the staging channel. dev.27 (IMGUPD, the two-layer update): the brand names the
    // host's Bundle, 「Bundle 版本 X」, and its popover is titled 「Bundle 版本」 (client/src/renderer/App.tsx, the brand's
    // trigger label; settings/SettingsVersionPopover.tsx, the panel's <h2>).
    await brand.locator('small').filter({ hasText: bundleVersion }).waitFor();
    const checked = response('/api/settings/components', 'GET');
    await brandButton.click();
    assert.equal((await checked).status(), 200);
    await panel.getByRole('status').filter({ hasText: '已是最新版本' }).waitFor();
    await page.screenshot({ path: join(shots, 'brand-version.png') });
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    // dev.24 (D24-brand): the brand row is 48px (the Mac traffic lights centre in it, y 16), the toolbar beside it 42px.
    const height = selector => page.locator(selector).first().evaluate(node => node.getBoundingClientRect().height);
    assert.equal(await height('.shell-brand'), 48);
    assert.equal(await height('.shell-topbar'), 42);
    console.log(`PASS brand shows ${bundleVersion}; its popover checked the channel: 已是最新版本; brand row 48px, toolbar 42px`);
  });

  await section('侧栏 工作空间 / 普通对话', async () => {
    // 工作空间 and 普通对话: one level, 12px/700 in one colour, aligned; 工作空间 folds every workspace group.
    const spaces = rail.getByRole('button', { name: '工作空间', exact: true });
    const general = rail.getByRole('button', { name: '普通对话', exact: true });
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
    console.log(`PASS sidebar: 工作空间 and 普通对话 both ${spacesLook.size}/${spacesLook.weight}, one colour and column; 工作空间 folds and unfolds`);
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

  await section('更新前确认运行中的终端', async () => {
    // The update in the version popover asks about the running terminals first (the page path of the Mac app).
    await page.route(`${origin}/api/settings/components`, route => route.fulfill({ json: {
      kind: 'bundle', current: bundleVersion, latest: '0.3.0-dev.99', previous: '0.3.0-dev.20', upgradable: true } }));
    await brandButton.click();
    await panel.getByRole('status').filter({ hasText: '可更新到 0.3.0-dev.99' }).waitFor();
    await panel.getByRole('button', { name: '更新', exact: true }).click();
    await panel.getByRole('alert').filter({ hasText: '有 2 个终端在运行，更新会关闭它们。' }).waitFor();
    await page.screenshot({ path: join(shots, 'update-confirm.png') });
    await panel.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await panel.getByRole('alert').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.smokeUpdates), []);
    assert.ok(!terminalRequests.includes('DELETE'), JSON.stringify(terminalRequests));
    await current.getByRole('status').filter({ hasText: '已连接' }).waitFor();
    await panel.getByRole('button', { name: '更新', exact: true }).click();
    await panel.getByRole('button', { name: '关闭终端并更新', exact: true }).click();
    for (let i = 0; i < 100 && !(await page.evaluate(() => window.smokeUpdates.length)); i++) await page.waitForTimeout(200);
    assert.deepEqual(await page.evaluate(() => window.smokeUpdates), [0]);
    assert.ok(terminalRequests.includes('DELETE'), JSON.stringify(terminalRequests));
    await current.getByRole('status').filter({ hasText: '主机更新前已关闭终端。' }).waitFor();
    await page.keyboard.press('Escape');
    await page.unroute(`${origin}/api/settings/components`);
    await shell.getByRole('button', { name: '关闭终端栏', exact: true }).click();
    console.log(`PASS 更新 asked 「有 2 个终端在运行，更新会关闭它们。」; 取消 kept them; 「关闭终端并更新」 closed them (requests ${terminalRequests.join(',')}) before the bridge update began with 0 running`);
  });

  await section('无桥页面经主机路由更新', async () => {
    // dev.24 (D24-N7): a page without the Mac app's bridge (a browser, or a remote host in the app) updates its host through
    // the host's own route. Asked for a version the channel does not serve, the host's bootstrap runs for real, keeps the
    // version, and the popover says why in one line. A context of its own: no bridge, its own login.
    const plain = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const other = evidence.watchPage(await plain.newPage(), 'bridgeless');
      other.setDefaultTimeout(60_000);
      await other.goto(`${origin}/app/`);
      await other.getByRole('button', { name: '设置主机', exact: true }).click();
      await other.getByLabel('主机密码').fill(password);
      await other.getByRole('button', { name: '连接', exact: true }).click();
      const otherBrand = other.getByRole('complementary', { name: '会话导航' }).locator('.shell-brand')
        .getByRole('button', { name: `Bundle 版本 ${bundleVersion}`, exact: true });
      await otherBrand.waitFor();
      assert.equal(await other.evaluate(() => typeof window.polyforgeLocalWorkstation), 'undefined');
      await other.route(`${origin}/api/settings/components`, route => route.fulfill({ json: {
        kind: 'bundle', current: bundleVersion, latest: hostUpdateTo, previous: '0.3.0-dev.20', upgradable: true } }));
      await otherBrand.click();
      const otherPanel = other.getByRole('dialog', { name: 'Bundle 版本', exact: true });
      await otherPanel.getByRole('status').filter({ hasText: `可更新到 ${hostUpdateTo}` }).waitFor();
      assert.equal(await otherPanel.getByRole('button', { name: '复制命令', exact: true }).count(), 0);
      // This page may have started a terminal of its own (the saved layout reopens 终端): the host then asks first (409 with
      // their count) and 「关闭终端并更新」 sends closeTerminals; without one the update starts at once. Either way: 202.
      const started = other.waitForResponse(r => new URL(r.url()).pathname === '/api/host/update' && r.request().method() === 'POST' &&
        r.status() === 202, { timeout: 120_000 });
      const closeAndUpdate = otherPanel.getByRole('button', { name: '关闭终端并更新', exact: true });
      await otherPanel.getByRole('button', { name: '更新', exact: true }).click();
      // Both racers settle (the loser's timeout is no unhandled rejection); `await started` below reports a failed start.
      const path = await Promise.race([started.then(() => 'direct', () => 'failed'),
        closeAndUpdate.waitFor({ timeout: 120_000 }).then(() => 'confirm', () => 'failed')]);
      if (path === 'confirm') {
        await otherPanel.getByRole('alert').filter({ hasText: /^有 \d+ 个终端在运行，更新会关闭它们。$/ }).waitFor();
        await closeAndUpdate.click();
      }
      const post = await started;
      assert.deepEqual(post.request().postDataJSON(), path === 'confirm' ? { version: hostUpdateTo, closeTerminals: true } : { version: hostUpdateTo });
      await otherPanel.getByRole('alert').filter({ hasText: '主机未更新：更新频道的版本刚刚变化，请重新检查更新。' })
        .waitFor({ timeout: 180_000 });
      await other.screenshot({ path: join(shots, 'host-update-route.png') });
      console.log(`PASS a page without the bridge: 更新 to ${hostUpdateTo} POSTed /api/host/update (202, ${path === 'confirm' ? 'after 「关闭终端并更新」 for its running terminals' : 'no terminal running'}); the host kept ${bundleVersion} and the popover said 「主机未更新：更新频道的版本刚刚变化，请重新检查更新。」`);
    } finally {
      await plain.close();
    }
  });

  await section('工单栏与 设置 → Harness', async () => {
    // dev.22: the 工单 panel without an AIHub · 项目 linked: a neutral empty state, its button opens Settings → AIHub.
    const jobs = page.getByRole('complementary', { name: '工单', exact: true });
    if (!(await jobs.isVisible())) await page.getByRole('button', { name: '工单', exact: true }).click();
    await jobs.locator('.jobs-note').filter({ hasText: '尚未关联 AIHub · 项目' }).waitFor();
    assert.equal(await jobs.getByRole('alert').count(), 0);
    assert.equal(await jobs.getByText('无法读取', { exact: false }).count(), 0);
    await page.screenshot({ path: join(shots, 'jobs-unconfigured.png') });
    await jobs.getByRole('button', { name: '打开 设置 → AIHub', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    // dev.31 (SETLAYOUT): the first column's 「AIHub」 row is the page shown (aria-current), on its 详情 tab.
    const aihubRow = settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'AIHub', exact: true });
    await aihubRow.waitFor();
    assert.equal(await aihubRow.getAttribute('aria-current'), 'page');
    // Settings → Harness: Pi installed on dev.22, its extensions not checked yet (no native Pi session ran), the npm
    // registry npmmirror (dev.30 SETPAGE-HARNESS: the page has one 刷新 and no 「检查安装状态」 at all; dev.31: its first
    // tab, 安装与登录, shows first).
    await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Harness', exact: true }).click();
    const install = settings.getByRole('region', { name: '安装状态', exact: true });
    await install.getByRole('status').filter({ hasText: /^已安装 · 1\./ }).waitFor();
    await install.locator('.pf-settings-pi-extensions').filter({ hasText: '子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）' }).waitFor();
    // dev.24 (D24-npm-row): the registry select sits in the install line, the address in use in its tooltip; no row of its own.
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
    // The add-workspace dialog: a new folder.
    await rail.getByRole('button', { name: '添加工作空间', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '添加工作空间' });
    await dialog.waitFor();
    const location = dialog.locator('.workspace-add-location');
    await dialog.getByRole('button', { name: '新建文件夹', exact: true }).click();
    await dialog.getByRole('textbox', { name: '名称', exact: true }).fill('smoke-ws');
    await location.filter({ hasText: '主机位置：/workspace/smoke-ws' }).waitFor();
    const added = response('/api/workspaces', 'POST');
    await dialog.getByRole('button', { name: '添加', exact: true }).click();
    const addedResponse = await added;
    assert.equal(addedResponse.status(), 200, await addedResponse.text());
    await dialog.getByRole('status').filter({ hasText: '已添加工作空间 smoke-ws。' }).first().waitFor({ timeout: 180_000 });
    await dialog.getByRole('button', { name: '完成', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await rail.getByTitle('/workspace/smoke-ws', { exact: true }).waitFor();
    await page.screenshot({ path: join(shots, 'workspace-added.png') });
    console.log('PASS add-workspace dialog: new folder smoke-ws, 主机位置 /workspace/smoke-ws, listed in the sidebar');
  });

  await section('只有一条事件流', async () => {
    await page.waitForTimeout(1500);
    assert.equal(streams.length, 1, JSON.stringify(streams));
    assert.equal(legacy.length, 0, JSON.stringify(legacy));
    console.log('PASS the page opened exactly one GET /api/stream and no /api/agent/<id>/events');
  });

  finish();
  console.log(JSON.stringify({ session, bundleVersion, streams: streams.length, legacyEvents: legacy.length, terminals: terminalRequests,
    hostUpdate: hostUpdateTo }));
} catch (error) {
  await evidence.fail(error);
  throw error;
} finally {
  await browser.close();
}
