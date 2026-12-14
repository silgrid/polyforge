// carries: apps/desktop/src/renderer/ConnectionBar.tsx, apps/desktop/src/renderer/connection-bar-state.ts, apps/desktop/src/renderer/connection-bar.css, packages/ui/src/kit/browser/page-stream.ts, apps/station/src/event-stream.ts, apps/desktop/test/conn-host-server.mjs
// The HTTP/1.1 hint (polyforge#286 dev.31, OD-DP6) against a real host service (test/conn-host-server.mjs): each page
// watching a session holds one event stream, whose first frame counts this login's streams open then. Over plain HTTP the
// page that counts five shows 「本浏览器已开 5 个主机页面…」 on the connection bar's surface without the 调试 panel open;
// the four before it counted fewer and say nothing. Over HTTP/2 (CONN_H2=1) the same five pages say nothing.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';

const fixturePort = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
const sessionName = '提示会话';
const hintText = (count: number) => `本浏览器已开 ${count} 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口`;
const hint = (page: Page) => page.locator('.connection-bar[data-phase="pool"]');

test.describe.configure({ mode: 'serial', timeout: 150_000 });

/** A conn-host-server on `port` (`h2`: over HTTP/2 with TLS); stopped after the describe's tests. */
function hostServer(port: number, h2: boolean) {
  let server: ChildProcess | undefined;
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    server = spawn(process.execPath, ['test/conn-host-server.mjs'], {
      env: { ...process.env, CONN_PORT: String(port), ...(h2 && { CONN_H2: '1' }) }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('exit', code => reject(new Error(`conn-host-server exited ${code}`)));
      server!.stdout!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
    });
  });
  test.afterAll(() => { server?.kill('SIGTERM'); });
}

/**
 * A page of this browser with the session open and watched. The first page of a context signs in (`signIn`); the first
 * of a server also sends a held message (`first`: a running session is watched on every page that opens it, an idle one
 * is not). The others share the login.
 */
async function watching(page: Page, base: string, first = false, signIn = first) {
  await page.goto(`${base}/app/`);
  if (signIn) {
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('conn-fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
  }
  await page.getByRole('button', { name: new RegExp(`^${sessionName}`) }).first().click();
  if (first) {
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('hold 提示');
    await page.getByRole('button', { name: '发送', exact: true }).click();
  }
  await expect(page.getByText(/实时事件已连接/)).toBeAttached();
}

/** This login's event streams on the host, as the 调试 snapshot lists them. */
async function hostStreams(context: BrowserContext, base: string) {
  const answer = await context.request.get(`${base}/api/workstation/debug`);
  expect(answer.ok()).toBe(true);
  return ((await answer.json()) as { streams: { mine: unknown[] } }).streams.mine.length;
}

test.describe('over HTTP/1.1', () => {
  const base = `http://127.0.0.1:${fixturePort + 14}`;
  hostServer(fixturePort + 14, false);

  test('the fifth page shows the hint, the four before it do not; after closing the extra tabs a reload shows none', async ({ context }) => {
    expect((await context.request.post(`${base}/__conn/session`, { data: { name: sessionName } })).ok()).toBe(true);
    const pages: Page[] = [];
    for (let i = 0; i < 5; i++) {
      const page = await context.newPage();
      pages.push(page);
      await watching(page, base, i === 0);
    }
    await expect(hint(pages[4])).toHaveText(hintText(5));
    await expect(hint(pages[4]).getByRole('button', { name: '关闭提示', exact: true })).toBeVisible();
    for (const page of pages.slice(0, 4)) await expect(hint(page)).toHaveCount(0);
    expect(await hostStreams(context, base)).toBe(5);

    // Close three extra tabs; the host sees their streams close, and the fifth page loaded again counts two.
    for (const page of pages.splice(1, 3)) await page.close();
    await expect.poll(() => hostStreams(context, base)).toBe(2);
    await watching(pages[1], base);
    expect(await hostStreams(context, base)).toBe(2);
    await expect(pages[1].locator('.connection-bar')).toHaveCount(0);
    for (const page of pages) await page.close();
  });

  test('closed with ✕, the hint stays away for the page\'s life, also when its stream opens again counting five', async ({ context }) => {
    // A new context: its own login, the last test's pages gone with theirs.
    const pages: Page[] = [];
    for (let i = 0; i < 5; i++) {
      const page = await context.newPage();
      pages.push(page);
      await watching(page, base, false, i === 0);
      if (i === 0) expect(await hostStreams(context, base)).toBe(1);
    }
    const fifth = pages[4];
    await expect(hint(fifth)).toHaveText(hintText(5));
    await hint(fifth).getByRole('button', { name: '关闭提示', exact: true }).click();
    await expect(hint(fifth)).toHaveCount(0);

    // Every connection drops; the fifth page's new stream is held until the other four opened theirs, so its first
    // frame counts five again.
    const held = Promise.withResolvers<void>();
    await fifth.route('**/api/stream', async route => {
      await held.promise;
      await route.continue();
    });
    expect((await context.request.post(`${base}/__conn/cut`)).ok()).toBe(true);
    await expect.poll(() => hostStreams(context, base), { timeout: 30_000 }).toBe(4);
    held.resolve();
    await expect.poll(() => hostStreams(context, base), { timeout: 30_000 }).toBe(5);
    await expect(fifth.getByText(/实时事件已连接/)).toBeAttached({ timeout: 30_000 });
    // 「网络断开」 and 「已重新连接」 may pass first; after them the bar stays empty.
    await expect(fifth.locator('.connection-bar')).toHaveCount(0, { timeout: 15_000 });
    await fifth.waitForTimeout(1_000);
    await expect(fifth.locator('.connection-bar')).toHaveCount(0);
    for (const page of pages) await page.close();
  });
});

test.describe('over HTTP/2', () => {
  const base = `https://127.0.0.1:${fixturePort + 15}`;
  hostServer(fixturePort + 15, true);

  test('five pages of one login: no hint', async ({ browser }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    expect((await context.request.post(`${base}/__conn/session`, { data: { name: sessionName } })).ok()).toBe(true);
    const pages: Page[] = [];
    for (let i = 0; i < 5; i++) {
      const page = await context.newPage();
      pages.push(page);
      await watching(page, base, i === 0);
    }
    expect(await pages[4].evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).nextHopProtocol)).toBe('h2');
    expect(await hostStreams(context, base)).toBe(5);
    await pages[4].waitForTimeout(1_000);
    for (const page of pages) await expect(hint(page)).toHaveCount(0);
    await context.close();
  });
});
