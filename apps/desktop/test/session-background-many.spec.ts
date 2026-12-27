// carries: packages/ui/src/kit/background-store.ts, packages/ui/src/session/session-activity.ts, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/station/src/event-stream.ts, packages/session/src/host.ts, apps/station/src/station.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

// Six idle sessions with background work open at once — four panes and two more tabs — against a real host service
// (test/conn-host-server.mjs): the page watches only the four shown, yet the host reports every session's background
// work to the page's one stream, so each one's status follows at once: the panes' 「后台 N」, and for all six the
// tab's and the sidebar row's mark. The session list is frozen after its first read, so no poll can be what updates them.

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 3;
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess | undefined;
const names = ['后台一', '后台二', '后台三', '后台四', '后台五', '后台六'];

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 2200, height: 980 } });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = spawn(process.execPath, ['test/conn-host-server.mjs'], { env: { ...process.env, CONN_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    server!.once('exit', code => reject(new Error(`conn-host-server exited ${code}`)));
    server!.stdout!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
  });
});
test.afterAll(() => { server?.kill('SIGTERM'); });

async function control(page: Page, path: string, data: Record<string, unknown> = {}) {
  const response = await page.request.post(`${base}/__conn/${path}`, { data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<Record<string, unknown>>;
}
const task = (n: number, status = 'running') => ({ taskId: `bg-${n}`, kind: 'bash', label: `npm run job-${n}`, status, startedAt: Date.now() });
const sidebar = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const row = (page: Page, name: string) => sidebar(page).getByRole('button', { name: new RegExp(`^${name}`) }).first();
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const marked = (place: Locator) => place.locator('[data-activity="background"]');
const panes = (page: Page) => page.locator('.conversation-pane');
const count = (pane: Locator) => pane.locator('.session-meta .session-background');

async function split(pane: Locator) {
  await pane.locator('summary[aria-label="窗格布局"]').click();
  await pane.getByRole('button', { name: '上下分屏', exact: true }).click();
}

test('six idle sessions with background work: every one\'s tab and sidebar mark, and each pane\'s count, follow at once', async ({ page }) => {
  test.setTimeout(120_000);
  const ids: string[] = [];
  for (const [i, name] of names.entries()) {
    const { id } = await control(page, 'session', { name }) as { id: string };
    ids.push(id);
    await control(page, 'prompt', { id, text: `准备 ${name}` });
    await control(page, 'background', { id, task: task(i + 1) });
  }
  // The sidebar's list read every 5 s answers as its first read did from then on.
  let frozen: string | undefined;
  await page.route(url => url.pathname === '/api/sessions', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    frozen ??= await (await route.fetch()).text();
    await route.fulfill({ status: 200, contentType: 'application/json', body: frozen });
  });

  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await row(page, names[0]).click();
  for (const name of names.slice(1, 4)) {
    await split(page.locator('.conversation-pane[data-selected="true"]'));
    await row(page, name).click();
  }
  await expect(panes(page)).toHaveCount(4);
  for (const name of names.slice(4)) await row(page, name).click();
  // Panes show 一, 二, 三 and 六; 四 and 五 are tabs behind 六.
  await expect(tab(page, names[5])).toHaveAttribute('aria-selected', 'true');
  for (const pane of [0, 1, 2, 3]) await expect(count(panes(page).nth(pane))).toHaveText('后台 1');
  for (const name of names) {
    await expect(marked(row(page, name)), `${name} in the sidebar`).toHaveCount(1);
    await expect(marked(tab(page, name)), `${name}'s tab`).toHaveCount(1);
  }

  // Each change shows within 2 s, panes or not.
  const soon = { timeout: 2_000 };
  await control(page, 'background', { id: ids[4], task: task(5, 'completed') });
  await expect(marked(row(page, names[4]))).toHaveCount(0, soon);
  await expect(marked(tab(page, names[4]))).toHaveCount(0, soon);
  await control(page, 'background', { id: ids[3], task: task(14) });
  await control(page, 'background', { id: ids[3], task: task(4, 'completed') });
  await control(page, 'background', { id: ids[4], task: task(15) });
  await expect(marked(tab(page, names[4]))).toHaveCount(1, soon);
  await expect(marked(row(page, names[3]))).toHaveCount(1, soon);
  await control(page, 'background', { id: ids[1], task: task(12) });
  await expect(count(panes(page).nth(1))).toHaveText('后台 2', soon);
  await control(page, 'background', { id: ids[5], task: task(6, 'failed') });
  await expect(count(panes(page).nth(3))).toHaveCount(0, soon);
  await expect(marked(tab(page, names[5]))).toHaveCount(0, soon);
  await expect(marked(row(page, names[5]))).toHaveCount(0, soon);
  for (const name of [names[0], names[1], names[2], names[3], names[4]]) await expect(marked(row(page, name))).toHaveCount(1);
});

test('an idle session with only a timer: listed, kept over a reload, never marked as at work', async ({ page }) => {
  const { id } = await control(page, 'session', { name: '定时会话' }) as { id: string };
  await control(page, 'prompt', { id, text: '每 5 分钟看一次时间' });
  const timer = { taskId: 'cron-1', kind: 'cron', label: '看时间', status: 'running', nextAt: Date.now() + 300_000 };
  await control(page, 'background', { id, task: timer });
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  // The open tab, once the host keeps it: the reload opens it again.
  const kept = page.waitForResponse(response => response.url().endsWith('/api/client-state') && response.request().method() === 'PATCH'
    && response.ok() && Boolean(response.request().postData()?.includes(id)));
  await row(page, '定时会话').click();
  const button = page.locator('.conversation-pane[data-selected="true"] .session-background');
  const waits = async () => {
    await expect(button).toHaveText('后台 1');
    await button.click();
    const item = page.getByRole('list', { name: '运行中的子 Agent 和任务' }).getByRole('listitem');
    await expect(item).toHaveCount(1);
    await expect(item).toContainText('看时间');
    await expect(item).toContainText('等待中');
    await expect(marked(row(page, '定时会话'))).toHaveCount(0);
    await expect(marked(tab(page, '定时会话'))).toHaveCount(0);
    await expect(page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '从此处编辑' }).first()).toBeEnabled();
  };
  await waits();
  await kept;
  await page.reload();
  await waits();
  await control(page, 'background', { id, task: { ...timer, status: 'completed' } });
  await expect(button).toHaveCount(0);
});

test('archiving names the timers and background work it stops, and they are gone after 恢复', async ({ page }) => {
  const { id } = await control(page, 'session', { name: '发布检查' }) as { id: string };
  await control(page, 'prompt', { id, text: '准备' });
  for (const [taskId, kind] of [['agent-1', 'agent'], ['bash-1', 'bash'], ['cron-1', 'cron'], ['cron-2', 'cron']]) {
    await control(page, 'background', { id, task: { taskId, kind, label: taskId, status: 'running' } });
  }
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  const told = page.waitForResponse(response => new URL(response.url()).pathname === '/api/stream');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await told;
  // Never opened on this page: what it holds is known from the host's frames alone.
  const more = page.locator('summary[aria-label="发布检查 会话菜单"]');
  await sidebar(page).locator('.shell-session-item').filter({ has: more }).hover();
  await more.click();
  await sidebar(page).getByRole('menuitem', { name: '归档', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await expect(confirm).toContainText('归档「发布检查」会停掉：1 个子 Agent、1 个后台任务、2 个定时任务。');
  await expect(confirm).toContainText('取消归档后再发一句话，循环的定时任务会接着跑。');
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row(page, '发布检查')).toHaveCount(0);

  await sidebar(page).getByRole('button', { name: '已归档 1', exact: true }).click();
  await sidebar(page).getByRole('button', { name: '恢复会话 发布检查', exact: true }).click();
  await row(page, '发布检查').click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await expect(pane.getByRole('textbox', { name: '消息' })).toBeVisible();
  await expect(pane.getByText('回复：准备')).toBeVisible();
  await expect(pane.locator('.session-background')).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  for (const harness of ['pi', 'claude']) test(harness === 'pi' ? '刷新页面 asks about words typed for a running sub-agent, and no more once it ended'
    : '刷新页面 asks about words typed for a Claude sub-agent, also once it ended: the main session still passes them on', async ({ page }) => {
    // The host here runs Pi alone: the page reads its session as Claude's.
    if (harness === 'claude') await page.route(url => url.pathname === '/api/sessions', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replaceAll('"harness":"pi"', '"harness":"claude"') });
    });
    const agent = (status: string) => ({ taskId: 'bg-agent-1', kind: 'agent', label: '整理依赖', status, startedAt: Date.now(), detail: 'transcript', steerable: status === 'running' });
    const { id } = await control(page, 'session', { name: '插话会话' }) as { id: string };
    await control(page, 'prompt', { id, text: '准备' });
    await control(page, 'background', { id, task: agent('running') });
    await page.goto(`${base}/app/`);
    await page.getByRole('button', { name: '设置主机', exact: true }).first().click();
    await page.getByLabel('主机密钥').fill('conn-fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    const menu = page.getByRole('button', { name: '会话导航', exact: true });
    if (!await row(page, '插话会话').isVisible()) await menu.click();
    await row(page, '插话会话').click();
    const background = page.locator('.conversation-pane[data-selected="true"] .session-background');
    await background.click();
    await page.getByRole('list', { name: '运行中的子 Agent 和任务' }).getByRole('button').click();
    const drawer = page.getByRole('dialog', { name: '子 Agent 详情' });
    await drawer.getByLabel('插话内容').fill('换个思路');
    await drawer.getByRole('button', { name: '关闭详情' }).click();
    const refresh = page.getByRole('button', { name: '刷新页面', exact: true, includeHidden: true });
    const question = page.getByRole('dialog', { name: '刷新页面？', exact: true, includeHidden: true });
    await refresh.dispatchEvent('click');
    await expect(question).toContainText('刷新后会丢：插话。');
    await question.getByRole('button', { name: '取消', includeHidden: true }).dispatchEvent('click');
    await expect(question).toHaveCount(0);
    await control(page, 'background', { id, task: agent('completed') });
    await expect(background).toHaveCount(0);
    if (harness === 'claude') {
      await refresh.dispatchEvent('click');
      await expect(question).toContainText('刷新后会丢：插话。');
      return;
    }
    await Promise.all([page.waitForEvent('load'), refresh.dispatchEvent('click')]);
  });
});
