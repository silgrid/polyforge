// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/session-activity.ts, packages/ui/src/session/session-panes.css, apps/desktop/src/renderer/app-shell.css, apps/station/src/faces/sessions.ts, packages/session/src/host*.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { installFakeClock, stepListPoll } from './page-requests.ts';

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 16;
const base = `http://127.0.0.1:${port}`;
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

  await send(page, 'hold 第一轮');
  await marks(page, '活动甲', 'running');
  await page.locator('.pane-tabbar').first().screenshot({ path: test.info().outputPath('desktop-1280-running.png') });

  await control(page, 'ask', { id });
  await marks(page, '活动甲', 'awaiting');
  await page.locator('.pane-tabbar').first().screenshot({ path: test.info().outputPath('desktop-1280-awaiting.png') });

  await row(page, '活动乙').click();
  await expect(tab(page, '活动乙')).toHaveAttribute('aria-selected', 'true');
  await control(page, 'emit', { id, text: '第一轮的回复' });
  await control(page, 'settle', { id });
  await marks(page, '活动甲', 'unread');
  await marks(page, '活动乙', undefined);
  await page.screenshot({ path: test.info().outputPath('desktop-1280-unread.png') });

  await tab(page, '活动甲').click();
  await marks(page, '活动甲', undefined);
  await layoutSaved(page, id);
  await page.reload();
  await expect(tab(page, '活动甲')).toBeVisible();
  await marks(page, '活动甲', undefined);

  await expect(tab(page, '活动甲')).toHaveAttribute('aria-selected', 'true');
  await send(page, 'hold 第二轮');
  await marks(page, '活动甲', 'running');
  await control(page, 'emit', { id, text: '第二轮的回复' });
  await control(page, 'settle', { id });
  await expect(selected(page).getByRole('region', { name: '会话历史' })).toContainText('第二轮的回复');
  await marks(page, '活动甲', undefined);
});

test('a sub-agent\'s box stays once the main turn ends, is stopped, or the page reloads, and one click answers it', async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  const { id } = await control(page, 'session', { name: '活动丁' }) as { id: string };
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('conn-fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await row(page, '活动丁').click();
  await expect(tab(page, '活动丁')).toHaveAttribute('aria-selected', 'true');
  const card = selected(page).locator('fieldset.session-dialog');
  const asked = async (text: string) => {
    await send(page, `hold ${text}`);
    await marks(page, '活动丁', 'running');
    await control(page, 'ask', { id, agent: '跑页面测试' });
    await marks(page, '活动丁', 'awaiting');
    await control(page, 'emit', { id, text: `${text}的回复` });
  };
  const waits = async (text: string) => {
    await expect(selected(page).locator('.session-state')).toHaveText('待你确认');
    await expect(selected(page).getByRole('region', { name: '会话历史' })).toContainText(`${text}的回复`);
    await expect(card.locator('.session-dialog-source')).toHaveText('子 agent「跑页面测试」');
    await marks(page, '活动丁', 'awaiting');
  };
  const allow = async () => {
    await card.getByRole('button', { name: '允许一次', exact: true }).click();
    await expect(card).toHaveCount(0);
    await marks(page, '活动丁', undefined);
    await expect(selected(page).getByRole('alert')).toHaveCount(0);
  };

  await asked('第一轮');
  await control(page, 'settle', { id });
  await waits('第一轮');
  let optionReads = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/agent/${id}` && request.postDataJSON()?.type === 'get_harness_options') optionReads++;
  });
  for (let second = 0; second < 5; second++) {
    await page.clock.runFor(1_000);
    await page.waitForTimeout(100);
  }
  expect(optionReads, 'model options read while the box waits').toBe(0);
  await page.screenshot({ path: test.info().outputPath('desktop-1280-agent-box.png') });
  await allow();

  await asked('第二轮');
  await control(page, 'settle', { id });
  await waits('第二轮');
  await layoutSaved(page, id);
  await page.reload();
  await waits('第二轮');
  await allow();

  await asked('第三轮');
  await selected(page).getByRole('button', { name: '停止', exact: true }).click();
  await expect(selected(page).locator('.session-state')).toHaveText('待你确认');
  await expect(selected(page).getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await allow();

  await send(page, 'hold 第四轮');
  await marks(page, '活动丁', 'running');
  await selected(page).getByRole('button', { name: '停止', exact: true }).click();
  await expect(selected(page).locator('.session-state')).toHaveText('已暂停');
  await control(page, 'ask', { id, agent: '跑页面测试' });
  await page.clock.runFor(31_000);
  await marks(page, '活动丁', 'awaiting');
  await allow();
});

test('a run this page starts or ends shows in the sidebar at once, not at the next 5 s read of the list', async ({ page }) => {
  test.setTimeout(60_000);
  await installFakeClock(page);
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
  await stepListPoll(page, { heartbeat: `${base}/__conn/heartbeat` });
  await send(page, 'hold 立即');
  await expect(inRow).toHaveAttribute('data-activity', 'running', { timeout: 2_500 });
  await stepListPoll(page, { heartbeat: `${base}/__conn/heartbeat` });
  await control(page, 'emit', { id, text: '很短的回复' });
  await control(page, 'settle', { id });
  await expect(inRow).toHaveCount(0, { timeout: 2_500 });
});
