// carries: packages/ui/src/host/debug/*, apps/desktop/src/renderer/App.tsx (its wiring), apps/desktop/src/shared/page-debug*, packages/host/src/debug-snapshot*
// The 10-21 outage replayed (「请求一直 pending」): pages of one browser against a real host service over plain HTTP
// (test/conn-host-server.mjs), where Chromium keeps at most six connections per origin for all its tabs. Each page
// watching a session holds one with its event stream. At five the 调试 panel warns that five of the six are taken; the
// sixth page takes the last one, and the panel's own read gets no answer in 5 s.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 13;
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess | undefined;

test.describe.configure({ mode: 'serial', timeout: 150_000 });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = spawn(process.execPath, ['test/conn-host-server.mjs'], { env: { ...process.env, CONN_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    server!.once('exit', code => reject(new Error(`conn-host-server exited ${code}`)));
    server!.stdout!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
  });
});
test.afterAll(() => { server?.kill('SIGTERM'); });

/**
 * A page of this browser with session `name` open; the first signs in, the others share its login. The first sends a
 * held message: a running session is watched (an idle one is not), on every page that opens it.
 */
async function watching(page: Page, name: string, first: boolean) {
  await page.goto(`${base}/app/`);
  if (first) {
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密钥').fill('conn-fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
  }
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
  if (first) {
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('hold 连接池');
    await page.getByRole('button', { name: '发送', exact: true }).click();
  }
}

test('five pages: 「六个连接中的 5 个」; the sixth: the panel waits 5 s in vain (poll-timeout)', async ({ context }) => {
  const made = await context.request.post(`${base}/__conn/session`, { data: { name: '连接池会话' } });
  expect(made.ok()).toBe(true);
  const first = await context.newPage();
  await watching(first, '连接池会话', true);
  await expect(first.getByText(/实时事件已连接/)).toBeAttached();
  await first.getByRole('button', { name: '调试', exact: true }).click();
  const panel = first.getByRole('complementary', { name: '调试', exact: true });
  await expect(panel.getByRole('region', { name: '本页面', exact: true })).toContainText('http/1.1');
  await expect(panel.locator('.debug-head').getByRole('status')).toHaveText('正常');

  const pages: Page[] = [];
  for (let i = 0; i < 4; i++) {
    const page = await context.newPage();
    pages.push(page);
    await watching(page, '连接池会话', false);
    await expect(page.getByText(/实时事件已连接/)).toBeAttached();
  }
  await first.bringToFront();
  const issues = panel.getByRole('list', { name: '问题' });
  await expect(issues.locator('[data-issue="pool"]')).toContainText('六个连接中的 5 个（5 个页面的事件流', { timeout: 15_000 });
  await expect(issues.locator('[data-issue="pool"]')).toHaveAttribute('data-tone', 'warning');

  // The sixth page's stream takes the last connection: the panel's next read waits and gives up after 5 s.
  const sixth = await context.newPage();
  pages.push(sixth);
  void watching(sixth, '连接池会话', false).catch(() => undefined);
  await first.bringToFront();
  await expect(issues.locator('[data-issue="poll-timeout"]')).toContainText('5 秒内无应答', { timeout: 40_000 });
  await expect(panel.locator('.debug-head').getByRole('status')).toHaveText(/^问题：\d+$/);
  for (const page of pages) await page.close();
});
