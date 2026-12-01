// carries: v0.3.0/client/src/renderer/AIHubView.tsx v0.3.0/client/src/renderer/aihub-view.css v0.3.0/client/src/renderer/App.tsx v0.3.0/client/src/renderer/client-state.ts
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';

// All browser requests are intercepted. Only compiled fixture assets are fetched from loopback.
const origin = 'https://workstation.test';
const at = '2026-11-29T09:39:00Z';
const profile = 'fixture-cell';
const question = '确认首期支持平台？';
const work = [
  { id: 'wi_286', project: 'polyforge', slug: 'polyforge#286', goal: '新 App 首期架构与最小闭环', status: 'awaiting_owner', profile, bundle_name: 'develop' },
  { id: 'wi_280', project: 'polyforge', slug: 'polyforge#280', goal: '自动应用步骤能力档', status: 'running', profile, bundle_name: 'develop' },
  { id: 'wi_285', project: 'polyforge', slug: 'polyforge#285', goal: '统一连接与模型配置', status: 'wrapped', profile },
  { id: 'wi_41', project: 'sandbox', slug: 'sandbox#41', goal: '干净环境部署验证', status: 'queued', profile },
];

// Two registered workspaces: AIHub reads all of them, never one workspace.
const workspaceIndex = { root: '/workspace', unregistered: [], cells: [], workspaces: [
  { path: '/workspace/polyforge', name: 'polyforge', bindings: [{ profile, projects: ['polyforge'] }] },
  { path: '/workspace/sandbox', name: 'sandbox', bindings: [{ profile, projects: ['sandbox'] }] },
] };

type Fixture = {
  authenticated: boolean; recorded: boolean; listUnavailable: boolean; partialList: boolean; watchDenied: boolean; wrongDetail: boolean;
};
async function fixture(context: BrowserContext, assets: string, options: Partial<Fixture> = {}) {
  const state: Fixture = { authenticated: true, recorded: false, listUnavailable: false, partialList: false, watchDenied: false, wrongDetail: false,
    ...options };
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
        if (path === '/api/claude') return send({ available: false });
        if (path === '/api/harnesses') return send({}, 404);
        // The rail's brand reads the host's version on connecting.
        if (path === '/api/settings') return send({ version: 'v0.3.0-dev.14', bundleVersion: '0.3.0-dev.19' });
        if (path === '/api/polyforge/cards') return send({ pfPresent: true, cards: [{ job: { wi: work[0].id, slug: work[0].slug, profile, status: 'needs_input' } }] });
        // The app's top bar counts running jobs.
        if (path === '/api/polyforge/running') return send({ running: 1 });
        // The app's running-job pane also counts running tasks, across every registered workspace (no query).
        if (path === '/api/polyforge/tasks' && !url.search) return send({ tasks: [], pairs: [] });
        if (path === '/api/workspaces') return send(workspaceIndex);
        if (path === '/api/polyforge/work-items') return send(state.listUnavailable ? { items: [], pairs: [], unavailable: '无法读取工单。' }
          : state.partialList ? { items: work.filter(row => row.project === 'polyforge'), pairs: [], unavailable: '无法读取 fixture-cell · sandbox 的工单。' }
            : { items: work, pairs: [] });
        // The workstation's route accepts only these query keys and answers any other with 400 (work-items.ts).
        const keys = [...url.searchParams.keys()];
        if (path === `/api/polyforge/work-items/${work[0].id}`) {
          if (keys.some(key => !['workspace', 'profile'].includes(key)) || url.searchParams.get('profile') !== profile) return send({}, 400);
          return send({ item: { ...(state.wrongDetail ? work[1] : work[0]), content: '当前工单正文。' } });
        }
        if (path === '/api/polyforge/watch') {
          if (keys.some(key => !['workspace', 'profile', 'wi'].includes(key))) return send({}, 400);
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
  // AIHub is the global view: its work-item reads name no workspace.
  expect(api.filter(({ path }) => path.startsWith('/api/polyforge/work-items')).every(({ path }) => !path.includes('workspace='))).toBe(true);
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
  await expect(page.getByRole('link', { name: '打开 Polyforge 登录' })).toBeVisible();
  await expect(page.getByText('当前工单正文。')).toHaveCount(0);
  expect(api.every(({ method, path }) => method === 'GET' && !path.includes('untrusted'))).toBe(true);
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
  await expect(page.getByRole('group', { name: '数据范围' }).getByRole('combobox', { name: '工作空间' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '数据范围' }).getByRole('combobox', { name: 'AIHub · 项目' }).locator('option'))
    .toHaveText(['fixture-cell.polyforge', 'fixture-cell.sandbox']);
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
