// carries: packages/ui/src/memory/MemoryView.tsx, packages/ui/src/memory/memory-view.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/ScopePicker.tsx, packages/ui/src/kit/ui/EmptyState.tsx, packages/ui/src/workspace/workspace-read.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';
import { expectNoArrows, expectScopeWorkspace, pickScope, scopeButton, scopeChoices } from './scope-picker.ts';
import { viteHarness } from './vite-harness.ts';

const today = new Date().toISOString();
const yesterday = new Date(Date.now() - 86_400_000).toISOString();
const rows = [
  { id: 'review', title: '首期平台评审', project: 'Polyforge', type: 'doc.design', updatedAt: today, text: '本轮评审记录。' },
  { id: 'identity #2', title: '连接名称和标识分开', project: 'Polyforge', type: 'rule.ui', updatedAt: yesterday,
    text: '连接的显示名称可以修改。原有模型引用仍用稳定标识。会话设置与工作机任务认证分别标明作用范围。' },
  { id: 'roadmap', title: '首期路线图', project: 'Polyforge', type: 'fact.plan', updatedAt: yesterday, text: '先完成 Linux Web 闭环。' },
  { id: 'acceptance', title: '干净环境验收清单', project: 'Sandbox', type: 'experience.wrap', updatedAt: yesterday, text: '🧰'.repeat(50_010) },
  { id: 'custom', title: '自定义类型', project: 'Sandbox', type: 'notes.custom', updatedAt: yesterday, text: '原样显示未知类型。' },
  { id: 'web-note', title: '网页端约定', project: 'web', type: 'rule.ui', updatedAt: today, text: '网页端只读。' },
];
// The App's sessions run in /fixture/work; the harness scopes to /workspace/polyforge. Both map the same Pairs.
const workspaceIndex = (session = '/fixture/work') => ({
  root: '/workspace', hostRoot: null,
  workspaces: [
    { path: session, name: 'polyforge', bindings: [{ profile: 'public', projects: ['Polyforge', 'Sandbox'] }] },
    { path: '/workspace/web', name: 'web', bindings: [{ profile: 'lab', projects: ['web'] }] },
  ],
  unregistered: [], cells: [{ profile: 'public', state: 'serving', configHash: 'a' }, { profile: 'lab', state: 'serving', configHash: 'b' }],
});

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** The workstation's memory routes: one Pair per request, named by profile and project. */
function readMemory(url: URL): { body: unknown; status?: number } {
  const { searchParams } = url;
  const project = searchParams.get('project');
  const profile = searchParams.get('profile');
  if (!project || !profile) return { body: { error: '记忆请求需要 profile 与 project。' }, status: 400 };
  if (url.pathname !== '/api/memory') {
    const id = decodeURIComponent(url.pathname.slice('/api/memory/'.length));
    const memory = rows.find(row => row.id === id && row.project === project);
    return memory ? { body: { memory } } : { body: {}, status: 404 };
  }
  const pair = { workspace: searchParams.get('workspace') ?? '/fixture/work', profile, project };
  if (memoryMode === 'unavailable') return { body: { pair, pairs: [pair], items: [], unavailable: 'pf 读取超时' } };
  if (memoryMode === 'empty') return { body: { pair, pairs: [pair], items: [] } };
  const q = searchParams.get('q');
  const matches = rows.filter(row => row.project === project && (!q || `${row.title} ${row.text}`.includes(q)));
  const offset = searchParams.get('cursor') === 'page 2' ? 2 : 0;
  const items = matches.slice(offset, offset + 2).map(({ text, ...item }) => item);
  return { body: { pair, pairs: [pair], items, nextCursor: matches.length > offset + 2 ? 'page 2' : undefined } };
}

let server: Server | undefined;
let origin: string;
let memoryMode: 'ready' | 'unavailable' | 'empty';
let noWorkspaces: boolean;
let memoryRequests: { path: string; search: string; authenticated: boolean }[];
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const memoryNav = (page: Page) => rail(page).getByRole('button', { name: '记忆', exact: true });
const memoryList = (page: Page) => page.getByRole('region', { name: '记忆列表', exact: true });
const memoryDetail = (page: Page) => page.getByRole('region', { name: '记忆详情', exact: true });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const composer = (page: Page, sessionId: string) => page.locator(`.conversation-pane[data-session="${sessionId}"]`)
  .getByRole('textbox', { name: '消息', exact: true });
const insert = (page: Page) => memoryDetail(page).getByRole('button', { name: /^(引用到当前会话|取消引用)$/ });
/** Leaves the page through the sidebar's row of session `name` (no 「返回会话」, owner 2026-12-02). */
const back = (page: Page, name: string) => openSession(page, name);
const query = (values: Record<string, string>) => `?${new URLSearchParams(values)}`;

async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openSession(page: Page, name: string) {
  await rail(page).getByRole('button', { name }).click();
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true });
test.beforeAll(async ({}, testInfo) => {
  const work = join(testInfo.project.outputDir, 'memory-https');
  mkdirSync(work, { recursive: true });
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  const assets = fixtureAssets();
  const https: Server = createFixture({ assets, tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  server = https;
  const fallback = https.listeners('request')[0];
  https.removeListener('request', fallback as (request: IncomingMessage, response: ServerResponse) => void);
  https.on('request', (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    const authenticated = /(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '');
    // The registered workspaces: the fixture sessions' directory is one of them.
    if (url.pathname === '/api/workspaces' && request.method === 'GET') {
      if (!authenticated) return json(response, {}, 401);
      return json(response, noWorkspaces ? { ...workspaceIndex(), workspaces: [] } : workspaceIndex());
    }
    if (url.pathname !== '/api/memory' && !url.pathname.startsWith('/api/memory/')) {
      fallback.call(https, request, response);
      return;
    }
    memoryRequests.push({ path: url.pathname, search: url.search, authenticated });
    if (!authenticated) return json(response, {}, 401);
    if (request.method !== 'GET') return json(response, {}, 405);
    const { body, status } = readMemory(url);
    json(response, body, status);
  });
  https.listen(0, '127.0.0.1');
  await once(https, 'listening');
  const address = https.address();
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
  memoryMode = 'ready';
  noWorkspaces = false;
  memoryRequests = [];
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
  await page.goto(origin);
});

const pair = { workspace: '/fixture/work', profile: 'public', project: 'Polyforge' };

test('authenticated memory columns, labels, search and pagination leave split drafts untouched', async ({ page }, testInfo) => {
  await signIn(page);
  await openSession(page, 'Pi 历史');
  await composer(page, 'seed-pi').fill('左侧草稿');
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await openSession(page, 'Claude 历史');
  await composer(page, 'seed-claude').fill('右侧草稿');

  await memoryNav(page).click();
  await expect(memoryNav(page)).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: '记忆', exact: true })).toBeFocused();
  await expect(page.getByRole('region', { name: '会话分屏区域' })).toHaveCount(0);
  // The session's workspace and its first Cell·项目 are the default scope.
  await expectScopeWorkspace(page, 'polyforge');
  await expect(scopeButton(page)).toHaveText('Polyforge');
  await expectNoArrows(page);
  await expect(page.locator('.shell-station-menu summary svg')).toHaveCount(1);
  expect(await scopeChoices(page)).toEqual({ polyforge: ['public.Polyforge', 'public.Sandbox'], web: ['lab.web'] });
  // Two rows leave the list's end in view: the next page is read by itself, and the end says the list is complete.
  await expect(memoryList(page).getByRole('button', { name: /首期路线图/ })).toBeVisible();
  await expect(memoryList(page).locator('.list-end')).toHaveText('已全部加载');
  // The picker names the one project read: a row says only its type and date (UI-COPY R2).
  await expect(memoryList(page).getByRole('button', { name: /首期平台评审/ }).locator('small')).toHaveText('设计 · 今天');
  await expect(memoryList(page).getByRole('button', { name: /首期路线图/ }).locator('small')).toHaveText('事实 · 昨天');
  await memoryList(page).getByRole('button', { name: /连接名称和标识分开/ }).click();
  await expect(memoryDetail(page).getByText(rows[1].text)).toBeVisible();
  await expect(memoryDetail(page).getByTitle('rule.ui', { exact: true })).toHaveText('规则');
  const [list, detail] = await Promise.all([memoryList(page).boundingBox(), memoryDetail(page).boundingBox()]);
  expect(list!.x + list!.width).toBeLessThan(detail!.x);
  expect(list!.y - detail!.y).toBe(46);
  await page.screenshot({ path: testInfo.outputPath('client-memory-columns-1440x980.png') });
  // The reference goes to the selected session's composer as a pill; the draft text is untouched.
  await insert(page).click();
  await expect(insert(page)).toHaveText('取消引用');
  await expect(memoryDetail(page).getByRole('status')).toHaveText('已引用到「Claude 历史」。');

  const search = page.getByRole('searchbox', { name: '搜索记忆标题或正文' });
  await search.fill('稳定标识');
  await expect(memoryList(page).getByRole('button')).toHaveCount(1);
  await expect(memoryDetail(page).getByText(rows[1].text)).toBeVisible();
  await search.fill('不匹配的内容');
  await expect(memoryList(page).getByText('没有匹配的记忆', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '返回会话' })).toHaveCount(0);
  await back(page, 'Claude 历史');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧草稿');
  await expect(composer(page, 'seed-claude')).toHaveValue('右侧草稿');
  await expect(selected(page).getByRole('list', { name: '已附上的记忆' })).toContainText(`已附上记忆 · ${rows[1].title}`);
  await expect(page.locator('.conversation-pane[data-session="seed-pi"] .session-references')).toHaveCount(0);

  const trace = await (await page.request.get(`${origin}/__fixture/trace`)).json() as { type?: string }[];
  expect(trace.filter(item => item.type === 'prompt')).toEqual([]);
  expect(memoryRequests.every(item => item.authenticated)).toBe(true);
  expect(memoryRequests).toEqual(expect.arrayContaining([
    { path: '/api/memory', search: query(pair), authenticated: true },
    { path: '/api/memory', search: query({ ...pair, cursor: 'page 2' }), authenticated: true },
    { path: '/api/memory', search: query({ ...pair, q: '稳定标识' }), authenticated: true },
    { path: '/api/memory/identity%20%232', search: query(pair), authenticated: true },
  ]));
});

test('a cut reference says so, and referencing another memory replaces it within the message limit', async ({ page }) => {
  await signIn(page);
  await openSession(page, 'Pi 历史');
  const draft = '原有草稿'.repeat(24_980);
  await composer(page, 'seed-pi').fill(draft);
  await memoryNav(page).click();
  await pickScope(page, 'public.Sandbox');
  await expect(memoryDetail(page).getByRole('heading', { name: '干净环境验收清单' })).toBeVisible();
  // One project chosen: a row's line does not name it again (UI-COPY R2), only its type and date.
  await expect(memoryList(page).locator('.memory-row small').first()).toHaveText(/^工单总结 · /);
  await expect(memoryList(page).locator('.memory-row small').filter({ hasText: 'Sandbox' })).toHaveCount(0);
  await insert(page).click();
  await expect(insert(page)).toHaveText('取消引用');
  await expect(memoryDetail(page).getByRole('status')).toHaveText('已引用到「Pi 历史」，正文已截断。');
  await memoryList(page).getByRole('button', { name: /自定义类型/ }).click();
  await expect(memoryDetail(page).getByRole('status')).toHaveText('「Pi 历史」已引用另一条记忆，引用此条将替换它。');
  await insert(page).click();
  await expect(insert(page)).toHaveText('取消引用');
  await expect(memoryDetail(page).getByRole('status')).toHaveText('已引用到「Pi 历史」。');
  await back(page, 'Pi 历史');
  await expect(composer(page, 'seed-pi')).toHaveValue(draft);
  await expect(selected(page).getByRole('list', { name: '已附上的记忆' }).getByRole('listitem')).toHaveText(['已附上记忆 · 自定义类型']);
  const prompt = page.waitForRequest(item => item.method() === 'POST' && item.url().endsWith('/api/agent/seed-pi') && item.postDataJSON()?.type === 'prompt');
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  const message: string = (await prompt).postDataJSON().message;
  expect(message).toBe(`${draft}\n\n［引用记忆］自定义类型\n原样显示未知类型。`);
});

test('disconnected, empty, unreadable and workspace-less memory have distinct states and preserve the side panel', async ({ page }, testInfo) => {
  await memoryNav(page).click();
  await expect(page.getByRole('main', { name: '记忆', exact: true }).getByText('请先登录主机。')).toBeVisible();
  await expect(page.getByRole('button', { name: '登录主机', exact: true })).toBeVisible();
  expect(memoryRequests).toEqual([]);
  // Signed out, the page's own 「登录主机」 signs in and the page stays.
  await page.getByRole('button', { name: '登录主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await memoryNav(page).click();
  await expect(memoryDetail(page).getByRole('heading', { name: rows[0].title })).toBeVisible();
  await back(page, 'Pi 历史');
  await page.getByTitle('团队消息', { exact: true }).click();
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  await expect(team).toBeVisible();
  memoryMode = 'empty';
  await memoryNav(page).click();
  await expect(team).toBeVisible();
  await expect(memoryList(page).getByText('暂无记忆', { exact: true })).toBeVisible();
  await expect(insert(page)).toHaveCount(0);
  await back(page, 'Pi 历史');
  await expect(team).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileNav = page.getByRole('button', { name: '会话导航', exact: true });
  await mobileNav.click();
  await memoryNav(page).click();
  await expect(team).toBeHidden();
  await expect(memoryList(page).getByText('暂无记忆', { exact: true })).toBeVisible();
  // On a phone the sidebar is the drawer the menu button opens.
  await mobileNav.click();
  await back(page, 'Pi 历史');
  await expect(team).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.getByRole('button', { name: '关闭团队消息栏' }).click();
  memoryMode = 'unavailable';
  await memoryNav(page).click();
  const unavailable = memoryList(page).getByRole('alert');
  await expect(unavailable.locator('p')).toHaveText('无法读取此项目的记忆。');
  await expect(unavailable.locator('pre')).toHaveText('pf 读取超时');
  await page.screenshot({ path: testInfo.outputPath('client-memory-unavailable-1440x980.png') });
  await back(page, 'Pi 历史');
  noWorkspaces = true;
  await memoryNav(page).click();
  // No workspace yet: the memory and work pages show the same empty state, whose button opens the add-workspace dialog.
  const memoryPage = page.getByRole('main', { name: '记忆', exact: true });
  await expect(memoryPage.getByText('暂无工作空间', { exact: true })).toBeVisible();
  // Until then the page listed the workspaces it had, so it read once more.
  const reads = memoryRequests.length;
  await memoryPage.getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  const workPage = page.getByRole('main', { name: '工作', exact: true });
  await expect(workPage.getByText('暂无工作空间', { exact: true })).toBeVisible();
  await expect(workPage.getByRole('button', { name: '添加工作空间', exact: true })).toBeVisible();
  expect(memoryRequests).toHaveLength(reads);
});

test('a memory read without an answer is the connection bar\'s alone; one the host answered wrongly says so in Chinese', async ({ page }) => {
  await signIn(page);
  await page.route(url => url.pathname === '/api/memory', route => route.abort('internetdisconnected'));
  await memoryNav(page).click();
  await expect.poll(() => page.evaluate(() => performance.getEntriesByType('resource')
    .filter(entry => new URL(entry.name).pathname === '/api/memory').length)).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  await expect(memoryList(page).getByRole('alert')).toHaveCount(0);
  await expect(memoryList(page)).not.toContainText('Failed to fetch');
  // Once the host answers again (the page asks it by itself while the read waits), the list reads again.
  await page.unroute(url => url.pathname === '/api/memory');
  await page.route(url => url.pathname === '/api/memory', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"items":' }));
  await expect(memoryList(page).getByRole('alert')).toContainText('主机返回了无效的响应。', { timeout: 20_000 });
  // A proxy in front of the host (Caddy, tailscale serve) that cannot reach it answers 502 without the host's JSON: no answer either.
  await page.unroute(url => url.pathname === '/api/memory');
  await page.route(url => url.pathname === '/api/memory', route => route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>502</h1>' }));
  const proxied = page.waitForResponse(response => new URL(response.url()).pathname === '/api/memory' && response.status() === 502);
  await memoryList(page).getByRole('button', { name: '重试', exact: true }).click();
  await proxied;
  await expect(memoryList(page).getByRole('alert')).toHaveCount(0);
  await expect(memoryList(page)).not.toContainText('主机服务暂时连不上');
});

test('workspaces read without an answer: the page waits without a word of its own and lists by itself, one already read lists at once', async ({ page }) => {
  let down = true;
  // Cut before the sign-in: the shell has not read the workspaces once.
  await page.route(url => url.pathname === '/api/workspaces', route => down ? route.abort('connectionrefused') : route.fallback());
  await signIn(page);
  await memoryNav(page).click();
  const main = page.getByRole('main', { name: '记忆', exact: true });
  await expect(main.getByText('正在读取工作空间…', { exact: true })).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(main.getByRole('alert')).toHaveCount(0);
  await expect(main).not.toContainText('无法连接主机');
  await expect(main.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  down = false;
  await expect(memoryList(page).getByRole('button', { name: rows[0].title })).toBeVisible({ timeout: 20_000 });

  await back(page, 'Pi 历史');
  down = true;
  await memoryNav(page).click();
  await expect(memoryList(page).getByRole('button', { name: rows[0].title })).toBeVisible();
  await expect(main.getByRole('alert')).toHaveCount(0);
});

// The harness owns the reference state App.tsx keeps per session, so the toggle contract is tested without the shell.
test.describe('memory references and scope', () => {
  let vite: Awaited<ReturnType<typeof viteHarness>>;
  let harness: string;
  let requests: string[];
  let saved: Record<string, unknown>;
  let patches: unknown[];
  test.beforeAll(async ({}, testInfo) => {
    vite = await viteHarness('test/team-memory-fixture.tsx', join(testInfo.project.outputDir, 'memory-vite-cache'));
    harness = `${vite.origin}/test/team-memory-fixture.html?view=memory`;
  });
  test.afterAll(async () => { await vite?.close(); });
  test.beforeEach(async ({ page }) => {
    requests = [];
    saved = {};
    patches = [];
    await page.route('**/api/memory**', route => {
      const url = new URL(route.request().url());
      requests.push(`${url.pathname}${url.search}`);
      const { body, status = 200 } = readMemory(url);
      return route.fulfill({ json: body, status });
    });
    await page.route('**/api/workspaces', route => route.fulfill({ json: workspaceIndex('/workspace/polyforge') }));
    await page.route('**/api/client-state', route => {
      if (route.request().method() === 'PATCH') {
        patches.push(route.request().postDataJSON());
        return route.fulfill({ json: { state: saved } });
      }
      return route.fulfill({ json: { state: saved } });
    });
  });
  const references = async (page: Page) => JSON.parse(await page.getByRole('status', { name: '已引用的记忆' }).textContent() ?? '[]');
  const harnessPair = { workspace: '/workspace/polyforge', profile: 'public', project: 'Polyforge' };

  test('one reference per session: another memory replaces it, the same one detaches it', async ({ page }) => {
    await page.goto(harness);
    const button = insert(page);
    await expect(button).toHaveText('引用到当前会话');
    await button.click();
    await expect(button).toHaveText('取消引用');
    await expect(memoryDetail(page).getByRole('status')).toHaveText('已引用到「评审会话」。');
    await memoryList(page).getByRole('button', { name: /连接名称和标识分开/ }).click();
    await expect(button).toHaveText('引用到当前会话');
    await expect(memoryDetail(page).getByRole('status')).toHaveText('「评审会话」已引用另一条记忆，引用此条将替换它。');
    await button.click();
    await expect(button).toHaveText('取消引用');
    expect(await references(page)).toEqual([{ id: rows[1].id, title: rows[1].title, text: rows[1].text }]);
    await memoryList(page).getByRole('button', { name: /首期平台评审/ }).click();
    await expect(button).toHaveText('引用到当前会话');
    await memoryList(page).getByRole('button', { name: /连接名称和标识分开/ }).click();
    await button.click();
    await expect(button).toHaveText('引用到当前会话');
    await expect(memoryDetail(page).getByRole('status')).toHaveText('');
    expect(await references(page)).toEqual([]);
    expect(requests).toContain(`/api/memory${query(harnessPair)}`);
    expect(requests).toContain(`/api/memory/identity%20%232${query(harnessPair)}`);
  });

  test('a reference cut to the message limit says so; a full draft keeps the earlier reference', async ({ page }) => {
    await page.goto(`${harness}&draft=99920`);
    await pickScope(page, 'public.Sandbox');
    await expect(memoryDetail(page).getByRole('heading', { name: '干净环境验收清单' })).toBeVisible();
    await insert(page).click();
    await expect(memoryDetail(page).getByRole('status')).toHaveText('已引用到「评审会话」，正文已截断。');
    const [reference, ...others] = await references(page);
    expect(others).toEqual([]);
    expect(reference).toMatchObject({ id: 'acceptance', title: '干净环境验收清单', truncated: true });
    expect(reference.text).toMatch(/^🧰+\n\[记忆正文已截断\]$/u);
    expect(99_920 + '\n\n［引用记忆］干净环境验收清单\n'.length + reference.text.length).toBeLessThanOrEqual(100_000);

    await page.goto(`${harness}&draft=99990`);
    await insert(page).click();
    await expect(memoryDetail(page).getByRole('status')).toHaveText('草稿接近 100,000 字符上限，无法引用此记忆。');
    await expect(insert(page)).toHaveText('引用到当前会话');
    expect(await references(page)).toEqual([]);
  });

  test('only a session of the memory\'s workspace can reference it; general conversations cannot', async ({ page }) => {
    await page.goto(`${harness}&sessionWorkspace=/workspace/web`);
    await expect(memoryDetail(page).getByText(rows[0].text)).toBeVisible();
    await expect(insert(page)).toHaveCount(0);
    await expect(memoryDetail(page).getByRole('status'))
      .toHaveText('此记忆属于工作空间「polyforge」，只能引用到该工作空间的会话。');
    // The memories of the session's own workspace can be referenced.
    await pickScope(page, 'lab.web', { workspace: 'web' });
    await expect(scopeButton(page)).toHaveText('web');
    await expect(memoryDetail(page).getByRole('heading', { name: '网页端约定' })).toBeVisible();
    await insert(page).click();
    expect(await references(page)).toEqual([{ id: 'web-note', title: '网页端约定', text: '网页端只读。' }]);
    expect(requests).toContain(`/api/memory${query({ workspace: '/workspace/web', profile: 'lab', project: 'web' })}`);
    await expect.poll(() => patches).toContainEqual({ dataWorkspace: '/workspace/web' });

    await page.goto(`${harness}&sessionWorkspace=none`);
    await expect(memoryDetail(page).getByText(rows[0].text)).toBeVisible();
    await expect(insert(page)).toHaveCount(0);
    await expect(memoryDetail(page).getByRole('status')).toHaveText('「评审会话」不在工作空间中，不能引用记忆。');
  });

  test('the scope defaults to the session workspace, then the saved data workspace, then the first', async ({ page }) => {
    saved = { dataWorkspace: '/workspace/web' };
    await page.goto(harness);
    await expectScopeWorkspace(page, 'polyforge');
    await expect(memoryList(page).getByRole('button', { name: /首期平台评审/ })).toBeVisible();
    await page.goto(`${harness}&scope=none`);
    await expectScopeWorkspace(page, 'web');
    await expect(memoryList(page).getByRole('button', { name: /网页端约定/ })).toBeVisible();
    saved = { dataWorkspace: '/workspace/removed' };
    await page.goto(`${harness}&scope=none`);
    await expectScopeWorkspace(page, 'polyforge');
    saved = {};
    await page.goto(`${harness}&scope=/workspace/web`);
    await expectScopeWorkspace(page, 'web');
    // No memory request ever left without a single Pair.
    expect(requests.every(path => /[?&]profile=[^&]+/.test(path) && /[?&]project=[^&]+/.test(path))).toBe(true);
    expect(requests.filter(path => path.includes('profile=public') && path.includes('workspace=%2Fworkspace%2Fweb'))).toEqual([]);
    expect(patches).toEqual([]);
  });

  test('without an editable session the button is disabled; the global view reads every workspace without one', async ({ page }) => {
    await page.goto(`${harness}&session=none`);
    await expect(insert(page)).toBeDisabled();
    await expect(memoryDetail(page).getByText('请先打开可编辑的会话。')).toBeVisible();
    // The short list reads its next page by itself: let it finish before counting the global view's reads.
    await expect(memoryList(page).locator('.list-end')).toHaveText('已全部加载');
    requests.length = 0;
    await page.goto(`${harness}&hub=1`);
    await expect(memoryDetail(page).getByText(rows[0].text)).toBeVisible();
    await expect(insert(page)).toHaveCount(0);
    // No workspace to pick: one list without groups.
    expect(await scopeChoices(page)).toEqual({ '': ['public.Polyforge', 'public.Sandbox', 'lab.web'] });
    await pickScope(page, 'public.Sandbox');
    await memoryList(page).getByRole('button', { name: /自定义类型/ }).click();
    await expect(memoryDetail(page).getByTitle('notes.custom', { exact: true })).toHaveText('notes.custom');
    expect(requests).toContain(`/api/memory${query({ profile: 'public', project: 'Sandbox' })}`);
    expect(requests.some(path => path.includes('workspace='))).toBe(false);
  });

  test('a workspace without Cell·项目 offers the Polyforge settings and reads no memory', async ({ page }) => {
    await page.unroute('**/api/workspaces');
    await page.route('**/api/workspaces', route => route.fulfill({ json: { root: '/workspace', hostRoot: null, unregistered: [], cells: [],
      workspaces: [{ path: '/workspace/polyforge', name: 'polyforge', bindings: [] }] } }));
    await page.goto(harness);
    await expect(page.getByText('工作空间「polyforge」未配置 AIHub · 项目')).toBeVisible();
    await expect(scopeButton(page)).toBeDisabled();
    await page.getByRole('button', { name: '设置 Polyforge', exact: true }).click();
    await expect(page.getByRole('status', { name: '打开的设置' })).toHaveText('settings');
    expect(requests).toEqual([]);
  });

  test('typing a search reads its first page once, 180 ms after the last key', async ({ page }) => {
    await page.goto(harness);
    await expect(memoryList(page).locator('.list-end')).toHaveText('已全部加载');
    await page.getByRole('searchbox', { name: '搜索记忆标题或正文' }).pressSequentially('稳定标识', { delay: 40 });
    await expect(memoryList(page).getByRole('button')).toHaveCount(1);
    await expect(memoryDetail(page).getByText(rows[1].text)).toBeVisible();
    expect(requests.filter(path => path.startsWith('/api/memory?') && path.includes('q='))).toEqual([
      `/api/memory${query({ ...harnessPair, q: '稳定标识' })}`,
    ]);
  });

  test('a page that names its own cursor as the next ends the list; a row read again keeps its place', async ({ page }) => {
    const item = ({ text, ...row }: typeof rows[number]) => row;
    await page.route(url => url.pathname === '/api/memory', route => {
      const url = new URL(route.request().url());
      requests.push(`${url.pathname}${url.search}`);
      const cursor = url.searchParams.get('cursor');
      return route.fulfill({ json: cursor
        ? { items: [item(rows[0]), item(rows[2])], nextCursor: cursor }
        : { items: [item(rows[0]), item(rows[1])], nextCursor: 'again' } });
    });
    await page.goto(harness);
    await expect(memoryList(page).locator('.list-end')).toHaveText('已全部加载');
    await expect(memoryList(page).locator('.memory-row strong')).toHaveText([rows[0].title, rows[1].title, rows[2].title]);
    await page.waitForTimeout(300);
    expect(requests.filter(path => path.startsWith('/api/memory?'))).toEqual([
      `/api/memory${query(harnessPair)}`, `/api/memory${query({ ...harnessPair, cursor: 'again' })}`,
    ]);
  });

  test('the workspace signal reads the first page again in place: the rows stay, the end waits, then reads on', async ({ page }) => {
    let gate: Promise<void> | undefined;
    let held = 0;
    await page.route(url => url.pathname === '/api/memory', async route => {
      if (gate && !new URL(route.request().url()).searchParams.has('cursor')) {
        held++;
        await gate;
      }
      return route.fallback();
    });
    await page.goto(harness);
    const memoryRows = memoryList(page).locator('.memory-row');
    await expect(memoryList(page).locator('.list-end')).toHaveText('已全部加载');
    await expect(memoryRows).toHaveCount(3);
    const firstReads = () => requests.filter(path => path === `/api/memory${query(harnessPair)}`).length;
    const pageTwo = () => requests.filter(path => path.includes('cursor=')).length;
    expect([firstReads(), pageTwo()]).toEqual([1, 1]);
    let open!: () => void;
    gate = new Promise(resolve => { open = resolve; });
    await page.getByRole('button', { name: '重读工作空间' }).dispatchEvent('click');
    await expect(memoryList(page).getByRole('status')).toHaveText('正在读取记忆…');
    await expect.poll(() => held).toBe(1);
    await page.waitForTimeout(300);
    await expect(memoryRows).toHaveCount(3);
    await expect(memoryList(page).locator('.list-end')).toHaveCount(0);
    await expect(memoryDetail(page).getByRole('heading', { name: rows[0].title })).toBeVisible();
    open();
    gate = undefined;
    await expect(memoryList(page).locator('.list-end')).toHaveText('已全部加载');
    await expect(memoryRows).toHaveCount(3);
    expect([firstReads(), pageTwo()]).toEqual([2, 2]);
  });
});
