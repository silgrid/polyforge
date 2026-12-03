// carries: v0.3.0/client/src/renderer/AIHubView.tsx v0.3.0/client/src/renderer/aihub-view.css v0.3.0/client/src/renderer/App.tsx v0.3.0/client/src/renderer/client-state.ts
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { scopeChoices } from './scope-picker.ts';

// All browser requests are intercepted. Only compiled fixture assets are fetched from loopback.
const origin = 'https://workstation.test';
const at = '2026-11-29T09:39:00Z';
const profile = 'fixture-cell';
const question = '确认首期支持平台？';
// The host's list rows: the AIHub's status, `awaiting` for a job on this host waiting for the owner's answer.
type WorkRow = { id: string; project: string; slug: string; goal: string; status: string; profile: string; bundle_name?: string; awaiting?: true };
const work: WorkRow[] = [
  { id: 'wi_286', project: 'polyforge', slug: 'polyforge#286', goal: '新 App 首期架构与最小闭环', status: 'running', awaiting: true, profile, bundle_name: 'develop' },
  { id: 'wi_280', project: 'polyforge', slug: 'polyforge#280', goal: '自动应用步骤能力档', status: 'running', profile, bundle_name: 'develop' },
  { id: 'wi_285', project: 'polyforge', slug: 'polyforge#285', goal: '统一连接与模型配置', status: 'wrapped', profile },
  { id: 'wi_41', project: 'sandbox', slug: 'sandbox#41', goal: '干净环境部署验证', status: 'queued', profile },
];

// Two registered workspaces: AIHub reads all of them, never one workspace.
const workspaceIndex = { root: '/workspace', hostRoot: null, unregistered: [], cells: [], workspaces: [
  { path: '/workspace/polyforge', name: 'polyforge', bindings: [{ profile, projects: ['polyforge'] }] },
  { path: '/workspace/sandbox', name: 'sandbox', bindings: [{ profile, projects: ['sandbox'] }] },
] };

/** The host's status views (workstation/service/work-items.ts): the unfinished statuses by default. */
const inView = (view: string, row: WorkRow) => view === 'all' || (view === 'active' ? ['queued', 'running', 'paused', 'blocked'].includes(row.status)
  : view === 'awaiting' ? row.awaiting === true : row.status === view);
const pairs = workspaceIndex.workspaces.flatMap(({ path, bindings }) => bindings.flatMap(binding =>
  binding.projects.map(project => ({ workspace: path, profile: binding.profile, project }))));

type Fixture = {
  authenticated: boolean; recorded: boolean; listUnavailable: boolean; partialList: boolean; watchDenied: boolean; wrongDetail: boolean;
  /** This many more wrapped work items of polyforge, listed 50 a page. */
  finished: number;
  /** The host's watch answer in place of the steps (workstation/service/work-items.ts watchRead). */
  watchAnswer?: unknown;
};
async function fixture(context: BrowserContext, assets: string, options: Partial<Fixture> = {}) {
  const state: Fixture = { authenticated: true, recorded: false, listUnavailable: false, partialList: false, watchDenied: false, wrongDetail: false,
    finished: 0, ...options };
  const rows = [...work, ...Array.from({ length: state.finished }, (_, index) => ({ id: `wi_${900 - index}`, project: 'polyforge',
    slug: `polyforge#${900 - index}`, goal: `已结束的工单 ${900 - index}`, status: 'wrapped', profile }))];
  const api: { method: string; path: string; headers: Record<string, string> }[] = [];
  const blocked: string[] = [];
  // The workstation keeps each page's UI state, such as the AIHub theme.
  const clientState: Record<string, unknown> = {};
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (url.origin === origin) {
      if (['/app/', '/app/aihub'].includes(path) || /^\/app\/assets\/[\w.-]+$/.test(path)) {
        const asset = path.startsWith('/app/assets/') ? path.slice(4) : '/';
        return route.fulfill({ response: await route.fetch({ url: new URL(asset, assets).href, maxRedirects: 0 }) });
      }
      // The page registers the host's service worker (pwa.ts); this stand-in host has none, which the page tolerates.
      if (path === '/app/sw.js') return route.fulfill({ status: 404, contentType: 'text/plain', body: '' });
      if (path.startsWith('/api/')) {
        api.push({ method: request.method(), path: `${path}${url.search}`, headers: request.headers() });
        if (path === '/api/client-state' && request.method() === 'PATCH' && state.authenticated) {
          for (const [key, value] of Object.entries(request.postDataJSON() as Record<string, unknown>)) {
            if (value === null) delete clientState[key];
            else clientState[key] = value;
          }
          return send({ state: clientState });
        }
        if (request.method() !== 'GET') return send({}, 405);
        if (path === '/api/web-auth') return send({ enabled: true, authenticated: state.authenticated });
        if (!state.authenticated) return send({}, 401);
        if (path === '/api/client-state') return send({ state: clientState });
        if (path === '/api/sessions') return send({ sessions: [] });
        if (path === '/api/harnesses') return send({ harnesses: [{ id: 'pi', state: 'ready' }, { id: 'claude', state: 'missing' }] });
        // The rail's brand reads the host's version on connecting.
        if (path === '/api/settings') return send({ version: 'v0.3.0-dev.14', bundleVersion: '0.3.0-dev.19' });
        if (path === '/api/polyforge/cards') return send({ pfPresent: true, cards: [{ job: { wi: work[0].id, slug: work[0].slug, profile, status: 'needs_input' } }] });
        // The app's top bar counts running jobs.
        if (path === '/api/polyforge/running') return send({ running: 1 });
        // The app's running-job pane also counts running tasks, across every registered workspace (no query).
        if (path === '/api/polyforge/tasks' && !url.search) return send({ tasks: [], pairs: [] });
        if (path === '/api/workspaces') return send(workspaceIndex);
        // The host's pages of a status view (all registered workspaces, or one project), 50 at a time.
        if (path === '/api/polyforge/work-items') {
          const project = url.searchParams.get('project');
          const listed = rows.filter(row => inView(url.searchParams.get('status') ?? 'active', row) && (!project || row.project === project) &&
            (!state.partialList || row.project === 'polyforge'));
          const from = Number(url.searchParams.get('cursor')?.slice(1) ?? 0);
          const page = { items: listed.slice(from, from + 50), pairs, ...(from + 50 < listed.length ? { nextCursor: `p${from + 50}` } : {}) };
          return send(state.listUnavailable ? { items: [], pairs, unavailable: '无法读取工单。' }
            : state.partialList ? { ...page, unavailable: '无法读取 fixture-cell · sandbox 的工单。' } : page);
        }
        // The workstation's route accepts only these query keys and answers any other with 400 (work-items.ts).
        const keys = [...url.searchParams.keys()];
        if (path === `/api/polyforge/work-items/${work[0].id}`) {
          if (keys.some(key => !['workspace', 'profile'].includes(key)) || url.searchParams.get('profile') !== profile) return send({}, 400);
          return send({ item: { ...(state.wrongDetail ? work[1] : work[0]), content: '当前工单正文。' } });
        }
        if (path === '/api/polyforge/watch') {
          if (keys.some(key => !['workspace', 'profile', 'wi'].includes(key))) return send({}, 400);
          if (state.watchAnswer) return send(state.watchAnswer);
          if (state.watchDenied || url.searchParams.get('wi') !== work[0].id || url.searchParams.get('profile') !== profile) return send({}, 403);
          return send({ status: {
            wi: work[0].id, slug: work[0].slug, profile, workflowStatus: 'running', currentStep: 'review', updatedAt: at,
            declared_steps: [{ id: 'build' }, { id: 'review' }, { id: 'sync' }],
            steps: [{ name: 'build', status: 'done' }, { name: 'review', status: state.recorded ? 'running' : 'needs_input' }],
            ...(state.recorded ? {} : { pendingQuestion: { id: 'q_fixture', step: 'review', question, askedAt: at } }),
            events: state.recorded ? [{ at, kind: 'owner_message', step: 'review' }] : [],
          } });
        }
        // The app's running-job pane reads the next-dispatch view.
        if (path === '/api/polyforge/override') return send({ view: { wi: work[0].id, posture: 'running', steps: [] } });
        if (path === '/api/memory') {
          const pair = { workspace: '/workspace/polyforge', profile: url.searchParams.get('profile'), project: url.searchParams.get('project') };
          return pair.profile && pair.project ? send({ pair, pairs: [pair], items: [] }) : send({ error: '记忆请求需要 profile 与 project。' }, 400);
        }
        if (path === '/api/team-messages') return send({ owner: 'me', contacts: [], conversations: [], projects: [] });
      }
    }
    blocked.push(request.url());
    return route.abort();
  });
  return { state, api, blocked };
}

const queue = (page: Page) => page.getByRole('table', { name: '工单队列' }).locator('tbody');
const nav = (page: Page) => page.getByRole('navigation', { name: '主要导航' });
const noOverflow = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

test('独立入口和跨入口主机读取，展示筛选、待答问题及服务端消息事件', async ({ page, context, baseURL }, testInfo) => {
  const { state, api, blocked } = await fixture(context, baseURL!);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  context.on('page', next => next.on('pageerror', error => errors.push(error.message)));
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.goto(`${origin}/app/`);
  await page.getByRole('link', { name: 'aihub', exact: true }).click();
  const hub = page;
  await expect(hub).toHaveURL(`${origin}/app/aihub`);
  await expect(hub).toHaveTitle('AIHub · 管理控制台');
  await expect(hub.getByRole('heading', { level: 1, name: '管理总览' })).toBeVisible();
  await expect(hub.getByRole('button', { name: '1 正在执行' })).toBeVisible();
  await hub.screenshot({ path: testInfo.outputPath('aihub.png'), fullPage: true });
  await hub.getByRole('button', { name: '查看全部工单' }).click();
  await expect(queue(hub).getByRole('row')).toHaveCount(4);
  await hub.screenshot({ path: testInfo.outputPath('aihub-queue.png'), fullPage: true });
  await hub.getByLabel('按项目筛选工单').selectOption('sandbox');
  await expect(queue(hub).getByRole('row')).toHaveCount(1);
  await hub.getByLabel('按项目筛选工单').selectOption('');
  await hub.getByRole('searchbox').fill('286');
  await expect(queue(hub).getByRole('row')).toHaveCount(1);
  await hub.getByRole('searchbox').fill('');
  await hub.getByRole('group', { name: '工单状态' }).getByRole('button', { name: '等待答复' }).click();
  await expect(queue(hub).getByRole('row')).toHaveCount(1);
  await queue(hub).getByRole('button', { name: /#286/ }).click();
  await expect(hub.getByRole('heading', { level: 1, name: /#286/ })).toBeFocused();
  await expect(hub.getByText('当前工单正文。')).toBeVisible();
  await expect(hub.getByText(question)).toBeVisible();
  await expect(hub.locator('.hub-steps [aria-current="step"]')).toContainText('等待答复');
  const [client] = await Promise.all([context.waitForEvent('page'), hub.getByRole('link', { name: '在 Polyforge 中处理' }).click()]);
  await expect(client).toHaveURL(`${origin}/app/?work-item=wi_286`);
  await expect(client.getByText(question)).toBeVisible();
  // Advance only fixture output. This test never submits an answer.
  state.recorded = true;
  await client.close();
  await hub.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(hub.getByRole('heading', { name: '负责人消息记录' })).toBeVisible();
  await expect(hub.getByText(question)).toHaveCount(0);
  await expect(hub.locator('.hub-steps [aria-current="step"]')).toContainText('运行中');
  await expect(hub.getByRole('heading', { exact: true, name: '答复记录' })).toHaveCount(0);
  expect(api.some(({ path }) => path === '/api/polyforge/watch?wi=wi_286&profile=fixture-cell')).toBe(true);
  expect(api.some(({ path }) => path === '/api/polyforge/work-items/wi_286?profile=fixture-cell')).toBe(true);
  expect(api.every(({ method, headers }) => method === 'GET' && headers.authorization === undefined)).toBe(true);
  // AIHub is the global view: its work-item reads name no workspace. The overview reads the unfinished ones; the queue
  // reads each status filter's own list, a project's alone once one is picked.
  expect(api.filter(({ path }) => path.startsWith('/api/polyforge/work-items')).every(({ path }) => !path.includes('workspace='))).toBe(true);
  expect(api.map(({ path }) => path).filter(path => path.startsWith('/api/polyforge/work-items?') || path === '/api/polyforge/work-items'))
    .toEqual(['/api/polyforge/work-items', '/api/polyforge/work-items?status=all', '/api/polyforge/work-items?status=all&project=sandbox',
      '/api/polyforge/work-items?status=all', '/api/polyforge/work-items?status=awaiting']);
  expect(blocked).toEqual([]);
  expect(errors).toEqual([]);
});

test('先检查会话，区分主机未配置、权限拒绝和会话过期', async ({ page, context, baseURL }) => {
  const { state, api } = await fixture(context, baseURL!, { authenticated: false, listUnavailable: true });
  await page.goto(`${origin}/app/aihub?address=https%3A%2F%2Funrelated.test&token=untrusted`);
  await expect(page.getByRole('link', { name: '打开 Polyforge 登录' })).toHaveAttribute('href', '/app/');
  expect(api.map(({ path }) => path)).toEqual(['/api/web-auth']);
  state.authenticated = true;
  await page.getByRole('button', { name: '重新检查会话' }).click();
  await expect(page.getByRole('alert')).toHaveText('无法读取工单。');
  state.listUnavailable = false;
  state.partialList = true;
  await page.getByRole('button', { name: '重试' }).click();
  // One pair unreadable: the others' work items list, the failure is named.
  await expect(page.getByRole('alert')).toHaveText('无法读取 fixture-cell · sandbox 的工单。');
  await page.getByRole('button', { name: '查看全部工单' }).click();
  await expect(queue(page).getByRole('row')).toHaveCount(3);
  state.partialList = false;
  await page.getByRole('button', { name: '重试' }).click();
  await expect(queue(page).getByRole('row')).toHaveCount(4);
  await page.getByRole('navigation', { name: '主要导航' }).getByRole('button', { name: '管理总览' }).click();
  await page.getByRole('button', { name: '查看全部工单' }).click();
  state.watchDenied = true;
  await queue(page).getByRole('button', { name: /#286/ }).click();
  await expect(page.getByRole('alert')).toHaveText('当前登录无权访问此资源。');
  await expect(page.getByRole('link', { name: '在 Polyforge 中处理' })).toHaveCount(0);
  state.authenticated = false;
  await page.getByRole('button', { name: '刷新执行状态' }).click();
  // A browser holds no key: the page asks for it once (LoginRenewal.tsx, host-login.ts fetchWithLogin); put off, the login stays lost.
  await page.getByRole('dialog', { name: '登录已过期，请重新输入主机密钥' }).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(page.getByRole('link', { name: '打开 Polyforge 登录' })).toBeVisible();
  await expect(page.getByText('当前工单正文。')).toHaveCount(0);
  expect(api.every(({ method, path }) => method === 'GET' && !path.includes('untrusted'))).toBe(true);
});

test('执行步骤读不到时显示主机的说明；读取失败时显示主机的原因并可复制详情', async ({ page, context, baseURL }) => {
  const { state } = await fixture(context, baseURL!, { watchAnswer: { status: null, note: '此工单由其他机器执行，本机看不到它的执行步骤。' } });
  await page.goto(`${origin}/app/aihub`);
  await page.getByRole('button', { name: '查看全部工单' }).click();
  await queue(page).getByRole('button', { name: /#286/ }).click();
  await expect(page.getByText('此工单由其他机器执行，本机看不到它的执行步骤。', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  state.watchAnswer = { status: null, error: '无法读取工单运行状态。', reason: 'fixture-cell：pf 返回 CORE-504：holder m-other is stale。',
    detail: '步骤：读取执行步骤\n命令：pf --profile fixture-cell --json watch wi_286 --once' };
  await page.getByRole('button', { name: '刷新执行状态' }).click();
  await expect(page.getByRole('alert')).toHaveText('无法读取工单运行状态。');
  await expect(page.getByText('fixture-cell：pf 返回 CORE-504：holder m-other is stale。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '复制详情' })).toBeVisible();
});

test('拒绝身份不匹配的详情，移动导航和列表无横向溢出', async ({ page, context, baseURL }, testInfo) => {
  const { state, api } = await fixture(context, baseURL!, { wrongDetail: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/app/aihub`);
  await page.getByRole('button', { name: '打开导航' }).click();
  await nav(page).getByRole('button', { name: '全部工单' }).click();
  await noOverflow(page);
  await queue(page).getByRole('button', { name: /#286/ }).click();
  await expect(page.getByRole('alert')).toHaveText('主机返回的详情与所选工单不符。');
  expect(api.some(({ path }) => path.includes('/watch'))).toBe(false);
  state.wrongDetail = false;
  await page.getByRole('button', { name: '重试' }).click();
  await expect(page.getByText(question)).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('aihub-phone-detail.png'), fullPage: true });
  await page.getByRole('button', { name: '打开导航' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '打开导航' })).toBeFocused();
  await page.getByRole('button', { name: '打开导航' }).click();
  await nav(page).getByRole('button', { name: '团队记忆' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '记忆' })).toBeVisible();
  await expect(page.getByText('暂无记忆', { exact: true })).toBeVisible();
  // The global memory view lists every workspace's Cell·项目 and reads without a workspace.
  expect(await scopeChoices(page)).toEqual({ '': ['fixture-cell.polyforge', 'fixture-cell.sandbox'] });
  expect(api.filter(({ path }) => path.startsWith('/api/memory'))).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: `/api/memory?${new URLSearchParams({ profile, project: 'polyforge' })}` })]));
  expect(api.some(({ path }) => path.startsWith('/api/memory') && path.includes('workspace='))).toBe(false);
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/client-state' && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: '切换深色主题' }).click();
  expect((await saved).request().postDataJSON()).toEqual({ aihubTheme: 'dark' });
  await page.reload();
  await expect(page.getByRole('button', { name: '切换浅色主题' })).toBeVisible();
  await noOverflow(page);
});

test('全部工单的「已完成」列出已结束的工单：按页读取，滚到底自动加载，读完显示「已全部加载」', async ({ page, context, baseURL }, testInfo) => {
  const { api } = await fixture(context, baseURL!, { finished: 70 });
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.goto(`${origin}/app/aihub`);
  // The overview counts the unfinished work items only.
  await expect(page.getByRole('button', { name: '1 正在执行' })).toBeVisible();
  await expect(page.getByRole('button', { name: '1 等待答复' })).toBeVisible();
  await page.getByRole('button', { name: '查看全部工单' }).click();
  await page.getByRole('group', { name: '工单状态' }).getByRole('button', { name: '已完成' }).click();
  await expect(queue(page).getByRole('row')).toHaveCount(50);
  await expect(queue(page).getByRole('row').first()).toContainText('统一连接与模型配置');
  const end = page.locator('.hub-table .list-end');
  await expect(end.getByRole('button', { name: '加载更多工单' })).toBeAttached();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(queue(page).getByRole('row')).toHaveCount(71);
  await expect(end).toHaveText('已全部加载');
  await page.screenshot({ path: testInfo.outputPath('aihub-finished-paged.png'), fullPage: true });
  expect(api.map(({ path }) => path).filter(path => path.startsWith('/api/polyforge/work-items?status=wrapped')))
    .toEqual(['/api/polyforge/work-items?status=wrapped', '/api/polyforge/work-items?status=wrapped&cursor=p50']);
});

test('步骤与状态用工单页同一份中文标签：fix、deploy 与门禁失败、待执行、已取消', async ({ page, context, baseURL }) => {
  await fixture(context, baseURL!, { watchAnswer: { status: { wi: work[0].id, slug: work[0].slug, profile, workflowStatus: 'cancelled',
    declared_steps: [{ id: 'fix' }, { id: 'deploy' }], steps: [{ name: 'fix', status: 'failed_gate' }] } } });
  await page.goto(`${origin}/app/aihub`);
  await page.getByRole('button', { name: '查看全部工单' }).click();
  await queue(page).getByRole('button', { name: /#286/ }).click();
  await expect(page.locator('.hub-steps li')).toHaveText([/^1修复门禁失败$/, /^2部署待执行$/]);
  await expect(page.locator('.hub-card').filter({ has: page.getByRole('heading', { name: '执行步骤' }) }).locator('.hub-card-head .hub-pill'))
    .toHaveText('已取消');
});

test('总览按项目写「N 张进行中」，没有占位的「主机」页；「刷新列表」只重读队列', async ({ page, context, baseURL }) => {
  const { api } = await fixture(context, baseURL!);
  await page.goto(`${origin}/app/aihub`);
  const projects = page.locator('.hub-card').filter({ has: page.getByRole('heading', { name: '项目分布' }) });
  await expect(projects.getByRole('button')).toHaveText([/^polyforge2 张进行中$/, /^sandbox1 张进行中$/]);
  await expect(nav(page).getByRole('button')).toHaveText(['管理总览', '全部工单', '团队记忆']);
  await expect(page.getByRole('heading', { name: '主机', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '查看全部工单' }).click();
  await expect(queue(page).getByRole('row')).toHaveCount(4);
  const reads = () => api.filter(({ path }) => path.startsWith('/api/polyforge/work-items')).map(({ path }) => path);
  const before = reads().length;
  await page.getByRole('button', { name: '刷新列表' }).click();
  await expect.poll(() => reads().length).toBeGreaterThan(before);
  await page.waitForTimeout(300);
  expect(reads().slice(before)).toEqual(['/api/polyforge/work-items?status=all']);
});
