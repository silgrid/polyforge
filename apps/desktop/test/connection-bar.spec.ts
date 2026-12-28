// carries: apps/desktop/src/renderer/ConnectionBar.tsx, apps/desktop/src/renderer/connection-bar.css, apps/desktop/src/renderer/connection-bar-state.ts, packages/ui/src/kit/connection-status.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/main.tsx
// A drop that recovers within 2 s shows nothing. Only the bar at the top of the page speaks of the network; the session
// area never does.
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { fakeMacApp } from './fake-bridges.ts';
import { signIn } from './page-fixture.ts';
import { emit, open } from './session-quiet.ts';

const shots = process.env.CONN_BAR_SHOTS;
const barText = '网络断开，正在重连…';
const bar = (page: Page) => page.locator('.connection-bar');
/** What any other place would say of a lost connection. */
const oldNotices = /连接已断开/;
// A name that is not loopback (Chromium maps it to the fixture's port): only there does the system going offline
// concern the host; a page on 127.0.0.1 (the Mac app's local host) reaches it without a network.
const remoteName = 'conn-bar.test';
const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866);

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: { args: [`--host-resolver-rules=MAP ${remoteName} 127.0.0.1`] } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  // When the bar first appeared (page clock), however briefly.
  await page.addInitScript(() => {
    const seen = window as Window & { __pfBarSeen?: number };
    new MutationObserver(() => {
      if (seen.__pfBarSeen === undefined && document.querySelector('.connection-bar')) seen.__pfBarSeen = performance.now();
    }).observe(document, { subtree: true, childList: true });
  });
});

async function runningSession(page: Page, origin = '') {
  // The login is the form's: only the browser knows this name (--host-resolver-rules), a request from the test does
  // not.
  await page.goto(`${origin}/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await startRun(page);
}

async function startRun(page: Page) {
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('断线前的消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(page.getByText(/实时事件已连接/)).toBeAttached();
}

const now = (page: Page) => page.evaluate(() => performance.now());
/** While a session is lost, each of its tries starts with one status read. */
async function leases(request: APIRequestContext) {
  const trace = await (await request.get('/__fixture/trace')).json() as { pathname: string }[];
  return trace.filter(entry => entry.pathname.endsWith('/lease')).length;
}
async function retryNow(page: Page, request: APIRequestContext) {
  const before = await leases(request);
  await bar(page).getByRole('button', { name: '立即重试', exact: true }).click();
  await expect.poll(() => leases(request), { timeout: 2_000 }).toBeGreaterThan(before);
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 0 } });
  await expect(bar(page)).toHaveText('已重新连接', { timeout: 15_000 });
}
const firstSeen = (page: Page) => page.evaluate(() => (window as Window & { __pfBarSeen?: number }).__pfBarSeen ?? null);

test('a dropped stream that is back within 2 s shows no bar and no notice in the session', async ({ page, request }) => {
  await runningSession(page);
  // One refused watch: the session is back on its second try, about a second later.
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 1, missedText: '断线期间完成的消息' } });
  await expect(page.getByText('断线期间完成的消息', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/实时事件已连接/)).toBeAttached();
  await page.waitForTimeout(3_500);
  expect(await firstSeen(page), 'the bar never showed').toBeNull();
  await expect(page.getByText(oldNotices)).toHaveCount(0);
});

test('a long drop shows the one bar at the top after 2 s; 「立即重试」 brings the session back and 「已重新连接」 goes by itself', async ({ page, request }) => {
  await fakeMacApp(page, undefined, () => {
    const seen: boolean[] = [];
    Object.assign(window, { __reported: seen });
    return { workstations: { reportConnection: (down: boolean) => { seen.push(down); } } };
  });
  await signIn(page);
  await startRun(page);
  const dropped = await now(page);
  const before = await leases(request);
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 99 } });
  await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));
  expect((await firstSeen(page))! - dropped, 'not before 2 s').toBeGreaterThanOrEqual(1_900);
  await expect(bar(page)).toHaveAttribute('data-sources', /\bsession\b/);
  await expect.poll(() => page.evaluate(() => (window as Window & { __reported?: boolean[] }).__reported)).toContain(true);
  await expect(page.getByText(barText)).toHaveCount(1);
  await expect(page.getByText(oldNotices)).toHaveCount(0);
  await expect(page.locator('.session-notices')).not.toContainText('连接');
  const box = (await bar(page).boundingBox())!;
  expect(box.y, 'at the top of the page').toBeLessThan(100);
  expect(Math.abs(box.x + box.width / 2 - 640), 'centred').toBeLessThanOrEqual(2);
  await expect(bar(page).getByText(/条消息待发送/)).toHaveCount(0);
  if (shots) await page.screenshot({ path: `${shots}/after-desktop-1280-down.png` });

  // After its fourth try the pane leaves 8 s until the next: the one the click makes is the click's.
  await expect.poll(() => leases(request), { timeout: 15_000 }).toBeGreaterThanOrEqual(before + 4);
  await retryNow(page, request);
  await expect.poll(() => page.evaluate(() => (window as Window & { __reported?: boolean[] }).__reported)).toContain(false);
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  if (shots) await page.screenshot({ path: `${shots}/after-desktop-1280-restored.png` });
  await expect(bar(page)).toHaveCount(0, { timeout: 4_000 });
  const trace = await (await request.get('/__fixture/trace')).json() as { pathname: string; type?: string }[];
  expect(trace.filter(entry => entry.type === 'prompt'), 'no message sent twice').toHaveLength(1);
});

test('「立即重试」 can be pressed while a run\'s details are open', async ({ page, request }) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { failures: [], cards: [{ key: 'task:default:task_open', taskId: 'task_open',
    profile: 'default', workspace: '/fixture/work', project: 'polyforge', goal: '打开的任务', status: 'running', group: 'running' }] } }));
  // The details lie over the whole bar at this width, the panel beside them open from the start.
  await page.setViewportSize({ width: 1440, height: 900 });
  await runningSession(page);
  await page.getByRole('complementary', { name: '运行态', exact: true }).getByRole('button', { name: /^任务 task_open/ }).click();
  await expect(page.getByRole('dialog', { name: '运行详情 task_open' })).toBeVisible();
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 99 } });
  await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));
  await retryNow(page, request);
});

test('the system going offline shows the bar; coming back online reconnects without a click', async ({ page, context, request }) => {
  await runningSession(page, `http://${remoteName}:${port}`);
  // The browser's own events, dispatched by hand: the suite's network namespace has only loopback, so navigator.onLine
  // is false from the start and setOffline fires neither event.
  const system = (type: 'offline' | 'online') => page.evaluate(name => { window.dispatchEvent(new Event(name)); }, type);
  await context.setOffline(true);
  await system('offline');
  await request.post('/__fixture/drop', { data: { id: 'seed-pi' } });
  await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));
  await expect(bar(page)).toHaveAttribute('data-sources', /\bbrowser\b/);
  await expect(page.getByText(oldNotices)).toHaveCount(0);
  await page.waitForTimeout(1_000);
  await context.setOffline(false);
  await system('online');
  await expect(bar(page)).toHaveText('已重新连接');
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(bar(page)).toHaveCount(0, { timeout: 4_000 });
});

test('a remote Mac host\'s down bar offers 检查, opening the check window with the firewall hint', async ({ page, request }) => {
  type Fixture = Window & { __reported?: boolean[]; __checkCalls?: unknown[] };
  await fakeMacApp(page, undefined, ({ rows }) => {
    const reported: boolean[] = [], checks: unknown[] = [];
    Object.assign(window, { __reported: reported, __checkCalls: checks });
    Object.assign(rows[0]!, { id: 'r-box', name: 'box' });
    const status = { v: 1, account: 'root', installed: true, current: '0.3.0-rc.5', hold: false, hostOp: null,
      supervisor: { running: true, pid: 100, startedAt: '2026-12-16T10:00:00.000Z', version: '0.3.0-rc.5' },
      services: { station: { running: true, pid: 101, startedAt: '2026-12-16T10:00:01.000Z' },
        aihub: { running: true, pid: 102, startedAt: '2026-12-16T10:00:02.000Z' } },
      ports: { page: { port: 8443, listening: true }, preview: { port: 8444, listening: true }, aihub: { port: 8420, listening: true } },
      logs: { supervisor: 'supervisor tail', station: 'station tail', aihub: 'aihub tail' } };
    return {
      version: '0.3.0-test', workstations: { reportConnection: (down: boolean) => { reported.push(down); } },
      nativeRemote: { available: async () => true, onCheckProgress: () => () => {}, action: async () => ({ ok: true }), update: async () => ({ ok: true }),
        check: async (_id: string, input: unknown) => { checks.push(input); return { ok: true, status }; } },
    };
  });
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('断线前的消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 99 } });
  await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));
  await expect.poll(() => page.evaluate(() => (window as Fixture).__reported)).toContain(true);
  await bar(page).getByRole('button', { name: '检查', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '检查 box' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('看管进程');
  await expect(dialog).toContainText('主机正常，但从这里连不上');
  await expect(dialog).toContainText('请检查网络，并在服务器的防火墙放行 8443 和 8444 端口。');
  await expect.poll(() => page.evaluate(() => (window as Fixture).__checkCalls)).toContainEqual({ action: 'status' });
  await dialog.getByLabel('关闭').click();
  await retryNow(page, request);
  await expect.poll(() => page.evaluate(() => (window as Fixture).__reported)).toContain(false);
});

const lost = {
  'the host refuses the watch': {
    answer: '/watch',
    lose: (request: APIRequestContext) => request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 999 } }),
    giveBack: (request: APIRequestContext) => request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 0 } }),
  },
  'the host does not answer': {
    answer: '/lease',
    async lose(request: APIRequestContext) {
      await request.post('/__fixture/outage', { data: { offline: true } });
      return request.post('/__fixture/drop', { data: { id: 'seed-pi' } });
    },
    giveBack: (request: APIRequestContext) => request.post('/__fixture/outage', { data: { offline: false } }),
  },
};
for (const [how, { answer, lose, giveBack }] of Object.entries(lost)) {
  test(`a lost session tries every 10 s, no more often, until the host is back: ${how}`, async ({ page, request }) => {
    test.setTimeout(90_000);
    await page.clock.install();
    await runningSession(page);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    // A try is over with its last answer; the pane sets its next one right after.
    let answers = 0;
    page.on('response', done => { if (new URL(done.url()).pathname.endsWith(answer)) answers++; });
    const pass = async (ms: number) => {
      const tries = await leases(request);
      const answered = answers;
      await page.clock.runFor(ms);
      await expect.poll(() => leases(request), { message: 'a new try' }).toBeGreaterThan(tries);
      await expect.poll(() => answers).toBeGreaterThan(answered);
      await page.waitForTimeout(200);
    };
    expect((await lose(request)).ok()).toBe(true);
    await page.waitForTimeout(500);
    for (let n = 0; n < 8; n++) await pass(10_500);
    // In small steps, so that the pane's 10 s count from the try's end, not from somewhere in a long step.
    let tries = await leases(request);
    while (await leases(request) === tries) {
      await page.clock.runFor(500);
      await page.waitForTimeout(200);
    }
    tries = await leases(request);
    await page.clock.runFor(9_000);
    await page.waitForTimeout(500);
    expect(await leases(request), 'no try within 9 s').toBe(tries);
    await pass(1_500);
    expect(await leases(request), 'one try at 10 s').toBe(tries + 1);
    for (let n = 0; n < 8; n++) await pass(10_500);
    await expect(bar(page)).toHaveText(new RegExp(`^${barText}`));

    expect((await giveBack(request)).ok()).toBe(true);
    await pass(10_500);
    await expect(page.getByText(/实时事件已连接/)).toBeAttached();
    await emit(request, 'seed-pi', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '，接着写' } });
    await page.clock.runFor(500);
    await expect(page.locator('[data-streaming]')).toContainText('接着写');
    const trace = await (await request.get('/__fixture/trace')).json() as { type?: string }[];
    expect(trace.filter(entry => entry.type === 'prompt'), 'no message sent twice').toHaveLength(1);
  });
}

/** In 8 s the pane tries 3 to 6 times, and the bar never says it is back. */
async function triedSlowly(page: Page, request: APIRequestContext, lose: () => Promise<unknown>) {
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { __barTexts: seen });
    new MutationObserver(() => {
      const text = document.querySelector('.connection-bar')?.textContent;
      if (text) seen.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const before = await leases(request);
  await lose();
  await page.waitForTimeout(8_000);
  const tries = await leases(request) - before;
  expect(tries).toBeGreaterThanOrEqual(3);
  expect(tries).toBeLessThanOrEqual(6);
  const texts = await page.evaluate(() => (window as Window & { __barTexts?: string[] }).__barTexts!.join('\n'));
  expect(texts).toContain(barText);
  expect(texts).not.toContain('已重新连接');
}

test('a watch the host keeps refusing is tried ever more slowly, the bar never saying it is back', async ({ page, request }) => {
  const task = { taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() - 5_000 };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task } })).ok()).toBe(true);
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(page.getByRole('button', { name: /^后台：1 个/ })).toBeVisible();
  await triedSlowly(page, request, () => request.post('/__fixture/drop', { data: { id: 'seed-claude', failures: 999 } }));
});

test('an idle session with a message waiting tries a refusing host ever more slowly, and sends it once', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await triedSlowly(page, request, async () => {
    await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 999 } });
    await page.getByLabel('消息', { exact: true }).fill('排队的消息');
    await page.getByRole('button', { name: '发送', exact: true }).click();
  });
  await expect(bar(page)).toContainText('1 条消息待发送');
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 0 } });
  await expect(page.locator('[data-streaming]')).toContainText('流式', { timeout: 15_000 });
  const trace = await (await request.get('/__fixture/trace')).json() as { type?: string }[];
  expect(trace.filter(entry => entry.type === 'prompt'), 'sent once').toHaveLength(1);
});
