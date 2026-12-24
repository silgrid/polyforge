// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/session-activity.ts, packages/ui/src/session/session-panes.css, apps/desktop/src/renderer/app-shell.css, apps/station/src/station.ts, packages/session/src/host.ts
// A session's status against a real host service (test/conn-host-server.mjs), in the sidebar row and in the session's
// tab at once (owner 2026-12-05: the tab header shows pi-web's marks too): a spinner while it runs, amber while it waits
// for an answer, a green dot for messages not seen yet — off while the tab is the one shown — from the host's own list
// (its running and waiting ids, how far each session was seen). Both places show the same mark at every step.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 16;
const base = `http://127.0.0.1:${port}`;
/** A directory for the marks' screenshots (review only). */
const shots = process.env.TAB_ACTIVITY_SHOTS;
let server: ChildProcess | undefined;

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1280, height: 800 } });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = spawn(process.execPath, ['test/conn-host-server.mjs'], { env: { ...process.env, CONN_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    server!.once('exit', code => reject(new Error(`conn-host-server exited ${code}`)));
    server!.stdout!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
  });
});
test.afterAll(async () => {
  // Gone before the next file of this worker slot starts a server of its own.
  if (server?.exitCode === null) await new Promise(resolve => { server!.once('exit', resolve); server!.kill('SIGTERM'); });
});

async function control(page: Page, path: string, data: Record<string, unknown> = {}) {
  const response = await page.request.post(`${base}/__conn/${path}`, { data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<Record<string, unknown>>;
}

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const row = (page: Page, name: string) => rail(page).getByRole('button', { name: `${name} Pi`, exact: true });
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');

/** Session `name`'s mark in the sidebar and in its tab: the same one, or none in both (the sidebar reads every 5 s). */
async function marks(page: Page, name: string, activity: 'running' | 'awaiting' | 'unread' | undefined) {
  const inRow = rail(page).locator('.shell-session-item')
    .filter({ has: page.getByRole('button', { name: `${name} Pi`, exact: true }) }).locator('[data-activity]');
  const inTab = page.locator('.pane-tab').filter({ has: tab(page, name) }).locator('[data-activity]');
  const words = { running: '运行中', awaiting: '等待答复', unread: '有新消息' };
  if (activity) {
    await expect(inRow).toHaveAttribute('data-activity', activity, { timeout: 12_000 });
    await expect(inTab).toHaveAttribute('data-activity', activity);
    await expect(row(page, name)).toHaveAccessibleDescription(new RegExp(` · ${words[activity]}$`));
    await expect(tab(page, name)).toHaveAccessibleDescription(words[activity]);
  } else {
    await expect(inRow).toHaveCount(0, { timeout: 12_000 });
    await expect(inTab).toHaveCount(0);
  }
}

/**
 * The host has stored the page's layout with session `id`'s tab shown, so a reload restores it. The page saves its UI
 * state 300 ms after a change and on leaving (keepalive); a reload right after a click can read the host's state before
 * either write lands, most of all on a loaded host.
 */
async function layoutSaved(page: Page, id: string) {
  const shown = async () => {
    const response = await page.request.get(`${base}/api/client-state`);
    return response.ok() ? ((await response.json()) as { state?: { paneLayout?: { tree?: { active?: string } } } }).state?.paneLayout?.tree?.active : undefined;
  };
  await expect.poll(shown, { timeout: 15_000 }).toBe(id);
}

async function send(page: Page, text: string) {
  await selected(page).getByRole('textbox', { name: '消息', exact: true }).fill(text);
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
}

test('a running, waiting and finished session shows the same mark in its sidebar row and its tab; opening the tab clears the green dot', async ({ page }) => {
  test.setTimeout(120_000);
  const { id } = await control(page, 'session', { name: '活动甲' }) as { id: string };
  await control(page, 'session', { name: '活动乙' });
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await row(page, '活动甲').click();
  await expect(tab(page, '活动甲')).toHaveAttribute('aria-selected', 'true');
  await marks(page, '活动甲', undefined);

  // It runs: a spinner before the title, in the row and in the tab, the title still the tab's whole name.
  await send(page, 'hold 第一轮');
  await marks(page, '活动甲', 'running');
  if (shots) await page.locator('.pane-tabbar').first().screenshot({ path: `${shots}/desktop-1280-running.png` });

  // It asks the owner: amber, waiting before running.
  await control(page, 'ask', { id });
  await marks(page, '活动甲', 'awaiting');
  if (shots) await page.locator('.pane-tabbar').first().screenshot({ path: `${shots}/desktop-1280-awaiting.png` });

  // Another tab is shown, then the run ends with a reply nobody has seen: a green dot in both places.
  await row(page, '活动乙').click();
  await expect(tab(page, '活动乙')).toHaveAttribute('aria-selected', 'true');
  await control(page, 'emit', { id, text: '第一轮的回复' });
  await control(page, 'settle', { id });
  await marks(page, '活动甲', 'unread');
  await marks(page, '活动乙', undefined);
  if (shots) await page.screenshot({ path: `${shots}/desktop-1280-unread.png` });

  // Back on its tab: seen, the dot goes from both, and stays gone after a reload (the host keeps how far it was seen).
  await tab(page, '活动甲').click();
  await marks(page, '活动甲', undefined);
  await layoutSaved(page, id);
  await page.reload();
  await expect(tab(page, '活动甲')).toBeVisible();
  await marks(page, '活动甲', undefined);

  // A run that ends while its tab is shown leaves no dot: its messages are seen as they arrive.
  await expect(tab(page, '活动甲')).toHaveAttribute('aria-selected', 'true');
  await send(page, 'hold 第二轮');
  await marks(page, '活动甲', 'running');
  await control(page, 'emit', { id, text: '第二轮的回复' });
  await control(page, 'settle', { id });
  await expect(selected(page).getByRole('region', { name: '会话历史' })).toContainText('第二轮的回复');
  await marks(page, '活动甲', undefined);
});

test('a run this page starts or ends shows in the sidebar at once, not at the next 5 s read of the list', async ({ page }) => {
  test.setTimeout(60_000);
  const { id } = await control(page, 'session', { name: '活动丙' }) as { id: string };
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await row(page, '活动丙').click();
  await expect(tab(page, '活动丙')).toHaveAttribute('aria-selected', 'true');
  const inRow = rail(page).locator('.shell-session-item')
    .filter({ has: page.getByRole('button', { name: '活动丙 Pi', exact: true }) }).locator('[data-activity]');
  await expect(inRow).toHaveCount(0);
  // Right after a timed read of the list, so the next one is about 5 s away: the marks below come sooner than that.
  const listRead = () => page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions'
    && response.request().method() === 'GET', { timeout: 12_000 });
  await listRead();
  await send(page, 'hold 立即');
  await expect(inRow).toHaveAttribute('data-activity', 'running', { timeout: 2_500 });
  await listRead();
  await control(page, 'emit', { id, text: '很短的回复' });
  await control(page, 'settle', { id });
  await expect(inRow).toHaveCount(0, { timeout: 2_500 });
});
