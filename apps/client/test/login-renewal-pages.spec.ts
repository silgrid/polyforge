// carries: apps/client/src/renderer/host-login.ts, apps/client/src/renderer/browser-transport.ts, apps/client/src/renderer/WorkItemsView.tsx, apps/client/src/renderer/MemoryView.tsx, apps/client/src/renderer/ScopePicker.tsx, apps/client/src/renderer/settings/aihub-client.ts, apps/client/src/renderer/settings/workstation-settings-client.ts, apps/client/src/renderer/SessionView.tsx, apps/client/src/shared/pi-web.ts, apps/client/src/shared/workstation.ts, apps/client/src/renderer/RunPane.tsx, apps/client/src/renderer/WorkItemParts.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

// The pages that fetch on their own (work items, memory and the scope picker, settings) meet a lost login the way the
// transport does (login-renewal.spec.ts): the page signs in again — in a browser by asking for the key once — and the
// read goes on; a write goes again only when the host refused it at its login check, so it is applied once.

const prompt = (page: Page) => page.getByRole('dialog', { name: '登录已过期，请重新输入主机密钥' });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const notice = (page: Page) => page.getByRole('alert').filter({ hasText: '登录已过期' }).filter({ has: page.getByRole('button', { name: '重新登录' }) });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** The station's 401 from its login check, for a write (station.ts; fixture.mjs answers the same). */
const refusedAtLogin = { error: '主机登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'refused' };

type Trace = { method: string; pathname: string; type?: string; action?: string; answer?: unknown }[];
const trace = async (request: APIRequestContext): Promise<Trace> => await (await request.get('/__fixture/trace')).json();
const logins = async (request: APIRequestContext) => (await trace(request)).filter(entry => entry.pathname === '/api/web-auth' && entry.method === 'POST');

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function enterKey(page: Page) {
  await expect(prompt(page)).toBeVisible();
  await prompt(page).getByLabel('主机密钥').fill('fixture-secret');
  await prompt(page).getByRole('button', { name: '登录', exact: true }).click();
  await expect(prompt(page)).toHaveCount(0);
}

/**
 * The login expires at the first GET of any of `urls` (the page's own read): the cookie goes, and that read gets the
 * station's 401. Whatever else the page reads meanwhile meets the lost login too and waits for the same prompt.
 */
async function expireAt(page: Page, ...urls: (string | ((url: URL) => boolean))[]) {
  let expired = false;
  for (const url of urls) {
    await page.route(url, async route => {
      if (route.request().method() !== 'GET' || expired) return route.fallback();
      expired = true;
      await page.context().clearCookies();
      return route.fulfill({ status: 401, json: { error: '主机登录已失效，请重新登录。', accepted: false } });
    });
  }
}

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ request }) => {
  // The fixture's workspace maps one Cell·项目 pair, so the data views have something to read.
  expect((await request.post('/__fixture/reset', { data: {
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }] },
  } })).ok()).toBe(true);
});

test('memory: the workspaces and memory reads that meet an expired login wait for one key, then list', async ({ page, request }) => {
  await signIn(page);
  await expireAt(page, '**/api/workspaces', '**/api/memory?*');
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await enterKey(page);
  const memory = page.getByRole('main', { name: '记忆' });
  await expect(memory.getByRole('region', { name: '记忆列表' })).toContainText('polyforge 的发布约定');
  await expect(memory.getByText(/登录|认证/)).toHaveCount(0);
  // One prompt for both reads: the sign-in and the key.
  expect(await logins(request)).toHaveLength(2);
});

test('work items: the list read that meets an expired login waits for the key, then lists', async ({ page, request }) => {
  await signIn(page);
  // The 运行态 panel beside the conversation reads the analyses waiting for the owner (status=needs_owner) as it opens:
  // the login expires at the work page's own list read.
  await expireAt(page, url => url.pathname === '/api/polyforge/work-items' && url.searchParams.get('status') !== 'needs_owner');
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await enterKey(page);
  await expect(page.getByRole('region', { name: '工单列表', exact: true })).toContainText('检查 polyforge 的发布说明');
  await expect(page.getByText('主机登录已失效，请重新登录。')).toHaveCount(0);
  expect(await logins(request)).toHaveLength(2);
});

test('work items: a new work item the host refused at its login check is sent again after the key and created once', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.getByRole('region', { name: '工单列表', exact: true })).toContainText('检查 polyforge 的发布说明');
  const created: unknown[] = [];
  let refused = 0;
  await page.route('**/api/polyforge/work-items', async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    if (!refused++) {
      await page.context().clearCookies();
      return route.fulfill({ status: 401, json: refusedAtLogin });
    }
    const input = request.postDataJSON() as Record<string, string>;
    created.push(input);
    return route.fulfill({ json: { ok: true, item: { id: 'wi_287', slug: `${input.project}#287`, project: input.project, profile: input.profile,
      status: 'draft', goal: input.goal } } });
  });
  await page.getByRole('button', { name: '建工单' }).click();
  const dialog = page.getByRole('dialog', { name: '建工单' });
  await dialog.getByRole('textbox', { name: '标题' }).fill('只建一次');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await enterKey(page);
  await expect(page.getByText('已创建 #287', { exact: true })).toBeVisible();
  expect(refused).toBe(2);
  expect(created).toEqual([{ workspace: '/fixture/work', profile: 'default', project: 'polyforge', goal: '只建一次', content: '核对升级章节。' }]);
});

const builtinHub = {
  settings: { cells: [{ id: 'default', name: 'default', state: 'serving', limit: 0, effectiveLimit: 8, stepTimeout: null, stallWindow: null,
    workspaces: [], identity: 'builtin', server: 'http://localhost:8420/' }], canAddCells: true, canWriteCells: true },
  aihub: { view: { supported: true, identity: 'builtin', enabled: true, state: 'running', dataPath: '/srv/polyforge/station/aihub/data', snapshots: [],
    admin: { userId: 'usr_owner', displayName: '张三', login: 'zhang' } } },
};
async function openHub(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  // AIHub › 连接 reads the host's AIHub.
  await goToSettings(page, '连接');
  return settings(page).getByRole('region', { name: 'AIHub 详情', exact: true });
}

test('settings: the AIHub read that meets an expired login waits for the key, then shows', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: builtinHub })).ok()).toBe(true);
  await signIn(page);
  await expireAt(page, '**/api/host/aihub');
  const detail = await openHub(page);
  await enterKey(page);
  await expect(detail.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(detail.getByRole('alert')).toHaveCount(0);
  expect(await logins(request)).toHaveLength(2);
});

test('settings: a stop the host refused at its login check goes again once after the key, and stops once', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: builtinHub })).ok()).toBe(true);
  await signIn(page);
  const detail = await openHub(page);
  let refused = 0;
  await page.route('**/api/host/aihub', async route => {
    if (route.request().method() !== 'POST' || refused++) return route.fallback();
    await page.context().clearCookies();
    return route.fulfill({ status: 401, json: refusedAtLogin });
  });
  await detail.getByRole('button', { name: '停止', exact: true }).click();
  await page.getByRole('dialog', { name: '停止内置 AIHub？' }).getByRole('button', { name: '停止', exact: true }).click();
  await enterKey(page);
  await expect.poll(async () => (await trace(request)).filter(entry => entry.pathname === '/api/host/aihub' && entry.method === 'POST')
    .map(entry => entry.action)).toEqual(['stop']);
  expect(refused).toBe(2);
});

test('a session dialog answer refused at the login check: 「稍后」 refuses it with the reason, keeps the text, and it can be sent again once', async ({ page, request }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Claude 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('测试 Claude 会话');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  const dialog = { id: 'claude-permission:test:2', method: 'input', title: '输入参数', placeholder: '参数值' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-claude', dialog } })).ok()).toBe(true);
  let refused = 0;
  await page.route('**/api/agent/seed-claude', async route => {
    const body = route.request().postDataJSON() as { type?: string } | null;
    if (body?.type !== 'extension_ui_response' || refused++) return route.fallback();
    await page.context().clearCookies();
    return route.fulfill({ status: 401, json: refusedAtLogin });
  });
  const input = page.getByPlaceholder('参数值');
  await input.fill('只答一次');
  await page.getByRole('button', { name: '提交答复' }).click();
  await prompt(page).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(page.getByText('已拒绝：登录已过期，请重新输入主机密钥。原文已保留。')).toBeVisible();
  await expect(page.getByText(/命令结果未知|此请求已答复过/)).toHaveCount(0);
  await expect(input).toHaveValue('只答一次');
  await expect(page.getByRole('button', { name: '提交答复' })).toBeEnabled();
  // Signed in again from the notice, the same answer goes once.
  await notice(page).getByRole('button', { name: '重新登录' }).click();
  await enterKey(page);
  await page.getByRole('button', { name: '提交答复' }).click();
  await expect.poll(async () => (await trace(request)).filter(entry => entry.type === 'extension_ui_response').map(entry => entry.answer)).toEqual([
    { type: 'extension_ui_response', id: dialog.id, value: '只答一次' },
  ]);
  expect(refused).toBe(2);
});

test('after 「稍后」, a connection that expires too shows the page\'s own login page alone, not the notice as well', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: { pi: 'installing' } } })).ok()).toBe(true);
  await signIn(page);
  // An installation that runs keeps the page reading the harnesses: the read that expires the connection.
  await page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '新建标签', exact: true }).click();
  await expect(page.getByText('没有可用的 Harness，请先在设置中安装', { exact: true })).toBeVisible();
  await page.context().clearCookies();
  await prompt(page).getByRole('button', { name: '稍后', exact: true }).click();
  await expect(page.getByRole('heading', { name: '连接主机' })).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await expect(prompt(page)).toHaveCount(0);
  // The login page signs in; no prompt or notice comes back.
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '连接主机' })).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(prompt(page)).toHaveCount(0);
});

/** The Mac app's host bridge, faked: it signs the page's host in by itself, and here refuses with `message` (login-renewal.spec.ts). */
async function macAppRefusing(page: Page, message: string) {
  await page.addInitScript(refusal => {
    const row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: location.origin, current: true, status: 'online' };
    (window as unknown as Record<string, unknown>).polyforgeClient = { setThemeSource() {}, workstations: {
      list: async () => [row], refresh: async () => [row], onChange: () => () => undefined, generateKey: async () => 'k',
      test: async () => ({ ok: true }), add: async () => ({ ok: true, id: row.id }), open: async () => ({ ok: true }),
      update: async () => ({ ok: true }), remove: async () => ({ ok: true }), installerSource: async () => null,
      signInAgain: async () => ({ ok: false, message: refusal }),
    } };
  }, message);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test('work items: a lost login the Mac app could not renew shows the app\'s reason, not a fixed text', async ({ page }) => {
  await macAppRefusing(page, '办公室 Linux 拒绝了保存的密钥。');
  // Only the list read loses its login: the page's other requests stay signed in.
  await page.route('**/api/polyforge/work-items?*', route => route.request().method() === 'GET'
    ? route.fulfill({ status: 401, json: { error: '主机登录已失效，请重新登录。', accepted: false } }) : route.fallback());
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.getByText('登录已过期，自动重新登录未成功：办公室 Linux 拒绝了保存的密钥。')).toBeVisible();
  await expect(page.getByText('主机登录已失效，请重新登录。')).toHaveCount(0);
});
