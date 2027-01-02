// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/HistorySkeleton.tsx, packages/ui/src/session/history-cache.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts
import { expect } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { permissionView } from './permission-views.ts';

const rows = Array.from({ length: 60 }, (_, n) => n % 2
  ? { role: 'assistant', content: [{ type: 'text', text: `第 ${n} 条回答` }] }
  : { role: 'user', content: [{ type: 'text', text: `第 ${n} 条提问` }] });
const ids = rows.map((_, n) => `row-${n}`);

async function gate(page: Page) {
  const state = { mode: 'answer' as 'answer' | 'hold' | 'fail' | 'drop', requests: [] as string[], held: [] as Route[] };
  const answer = (route: Route) => {
    const url = new URL(route.request().url());
    const tail = Number(url.searchParams.get('tail'));
    const before = url.searchParams.get('before');
    const end = before ? ids.indexOf(before) : ids.length;
    const start = Math.max(0, end - tail);
    return route.fulfill({ json: { sessionId: 'seed-pi', ...(before ? { before } : {}), context: {
      messages: rows.slice(start, end), entryIds: ids.slice(start, end), hasMore: start > 0, oldestEntryId: ids[start] } } });
  };
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => {
    const url = new URL(route.request().url());
    state.requests.push(`${url.pathname}${url.search}`);
    if (state.mode === 'hold') return void state.held.push(route);
    if (state.mode === 'fail') return route.fulfill({ status: 500, json: { error: '历史文件读不出来' } });
    if (state.mode === 'drop') return route.abort('connectionreset');
    return answer(route);
  });
  return {
    state,
    async release() {
      state.mode = 'answer';
      for (const route of state.held.splice(0)) await answer(route);
    },
  };
}

async function connect(page: Page, request: APIRequestContext) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const history = await gate(page);
  await signIn(page);
  return history;
}

async function open(page: Page, name: string) {
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: new RegExp(`^${name}`) });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
}

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });

export async function skeletonThenLatestRows(page: Page, request: APIRequestContext) {
  const history = await connect(page, request);
  history.state.mode = 'hold';
  await open(page, 'Pi 历史');
  const skeleton = thread(page).locator('.history-skeleton');
  await expect(skeleton).toBeVisible();
  await expect(skeleton.getByRole('status').or(skeleton)).toContainText('正在读取历史');
  await expect(page.getByText('仍在读取历史', { exact: false })).toHaveCount(0);
  await expect(page.getByText('开启一段新对话。')).toHaveCount(0);
  const box = (await skeleton.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await expect(page.getByText(/仍在读取历史，已等待 \d+ 秒/)).toBeVisible({ timeout: 5_000 });
  expect(history.state.requests[0]).toBe('/api/sessions/seed-pi?tail=20');
  await history.release();
  await expect(thread(page).getByText('第 59 条回答', { exact: true })).toBeVisible();
  await expect(skeleton).toHaveCount(0);
  await expect(page.getByText(/仍在读取历史/)).toHaveCount(0);
  await thread(page).evaluate(el => { el.scrollTop = 0; });
  await expect(thread(page).getByText('第 0 条提问', { exact: true })).toHaveCount(1, { timeout: 10_000 });
  expect(history.state.requests).toContain('/api/sessions/seed-pi/context?tail=50&before=row-40');
}

export async function failedReadAndRetry(page: Page, request: APIRequestContext, mode: 'fail' | 'drop') {
  const history = await connect(page, request);
  history.state.mode = mode;
  await open(page, 'Pi 历史');
  const failure = thread(page).getByRole('alert');
  if (mode === 'fail') await expect(failure).toContainText(/^读取历史失败：.*历史文件读不出来/);
  else {
    await expect(failure).toContainText('连接恢复后会自动重新读取历史。');
    await expect(failure).not.toContainText('读取历史失败');
  }
  await expect(page.getByText('开启一段新对话。')).toHaveCount(0);
  await expect(thread(page).locator('.history-skeleton')).toHaveCount(0);
  await expect(page.locator('.session-notice')).toHaveCount(0);
  history.state.mode = 'answer';
  await failure.getByRole('button', { name: '重试', exact: true }).click();
  await expect(thread(page).getByText('第 59 条回答', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(failure).toHaveCount(0);
}

export async function returnShowsLastContent(page: Page, request: APIRequestContext) {
  const history = await connect(page, request);
  await open(page, 'Pi 历史');
  await expect(thread(page).getByText('第 59 条回答', { exact: true })).toBeVisible();
  await open(page, 'Claude 历史');
  await expect(page.getByText('Claude 历史回答', { exact: true })).toBeVisible();
  history.state.mode = 'hold';
  const reads = history.state.requests.length;
  await open(page, 'Pi 历史');
  await expect(thread(page).getByText('第 59 条回答', { exact: true })).toBeVisible({ timeout: 1_000 });
  await expect(thread(page).locator('.history-skeleton')).toHaveCount(0);
  await expect.poll(() => history.state.requests.length).toBeGreaterThan(reads);
  expect(history.state.requests.at(-1)).toBe('/api/sessions/seed-pi?tail=50');
  await history.release();
  await expect(thread(page).getByText('第 59 条回答', { exact: true })).toBeVisible();
}

export async function composerLineBesideHistory(page: Page, request: APIRequestContext) {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('queue-seeded')) return;
    sessionStorage.setItem('queue-seeded', '1');
    localStorage.setItem('polyforge.sendQueue.v2', JSON.stringify([{ session: 'seed-pi', requestId: 'queued-before-open',
      text: '打开前排好的消息', images: [], kind: 'prompt', state: 'held', queuedAt: Date.now(), seq: 1 }]));
  });
  const history = await connect(page, request);
  await page.route(/\/api\/agent\/seed-pi$/, route => route.request().postDataJSON()?.type === 'get_harness_options'
    ? route.fulfill({ json: { requested: { model: { id: 'pi-standard', provider: 'fixture' } }, runtime: {}, locked: false } })
    : route.fallback());
  await page.route('**/api/sessions/seed-pi/permissions', route => route.fulfill({ json: permissionView({ requested: 'guard' }) }));
  const sent: string[] = [];
  const asked: { history?: number; lease?: number } = {};
  page.on('request', item => {
    if (/\/api\/sessions\/seed-pi\?/.test(item.url())) asked.history ??= Date.now();
    if (/\/api\/agent\/seed-pi\/lease$/.test(item.url())) asked.lease ??= Date.now();
    const body = item.method() === 'POST' && /\/api\/agent\/seed-pi$/.test(item.url()) ? item.postDataJSON() : undefined;
    if (body?.type === 'prompt') sent.push(body.message);
  });
  history.state.mode = 'hold';
  await open(page, 'Pi 历史');
  await expect(thread(page).locator('.history-skeleton')).toBeVisible();
  const model = page.locator('.session-chip[data-picker="model"]');
  const permission = page.locator('.session-chip.session-permission');
  await expect(model).not.toHaveText('模型 —', { timeout: 5_000 });
  await expect(permission).not.toHaveText('权限 —');
  expect(asked.lease! - asked.history!).toBeLessThan(1_000);
  await expect(thread(page).locator('.history-skeleton')).toBeVisible();
  await page.waitForTimeout(500);
  expect(sent).toEqual([]);
  await history.release();
  await expect(thread(page).getByText('第 59 条回答', { exact: true })).toBeVisible();
  await expect.poll(() => sent).toEqual(['打开前排好的消息']);
}

export async function sendWhileHistoryLoads(page: Page, request: APIRequestContext) {
  const history = await connect(page, request);
  await page.route(/\/api\/agent\/seed-pi$/, route => route.request().postDataJSON()?.type === 'get_harness_options'
    ? route.fulfill({ json: { requested: { model: { id: 'pi-standard', provider: 'fixture' } }, runtime: {}, locked: false } })
    : route.fallback());
  await page.route('**/api/sessions/seed-pi/permissions', route => route.fulfill({ json: permissionView({ requested: 'guard' }) }));
  const sent: string[] = [];
  page.on('request', item => {
    const body = item.method() === 'POST' && /\/api\/agent\/seed-pi$/.test(item.url()) ? item.postDataJSON() : undefined;
    if (body?.type === 'prompt') sent.push(body.message);
  });
  history.state.mode = 'hold';
  await open(page, 'Pi 历史');
  await expect(thread(page).locator('.history-skeleton')).toBeVisible();
  const model = page.locator('.session-chip[data-picker="model"]');
  const permission = page.locator('.session-chip.session-permission');
  await expect(model).not.toHaveText('模型 —', { timeout: 5_000 });
  await expect(permission).not.toHaveText('权限 —');
  await expect(model).toBeDisabled();
  await expect(permission).toBeDisabled();
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  await input.fill('历史还在加载时发的消息');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  const queue = page.getByRole('region', { name: '待发送', exact: true });
  await expect(queue.getByRole('listitem')).toContainText(['历史还在加载时发的消息']);
  await page.waitForTimeout(500);
  expect(sent).toEqual([]);
  await history.release();
  await expect(thread(page).getByText('第 59 条回答', { exact: true })).toBeVisible();
  await expect.poll(() => sent).toEqual(['历史还在加载时发的消息']);
  await expect(queue).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(sent).toEqual(['历史还在加载时发的消息']);
}
