// carries: apps/station/src/faces/files.ts, packages/ui/src/files/PreviewDialog.tsx, packages/ui/src/files/preview-dialog.css, packages/ui/src/kit/preview-link.ts, packages/ui/src/kit/SafeSessionMarkdown.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/WebTab.tsx, packages/ui/src/session/web-tab.css, packages/ui/src/kit/web-tab-context.ts, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/kit/ImageZoom.tsx, packages/ui/src/kit/image-zoom.ts, apps/desktop/src/renderer/index.html, packages/files/src/preview-frame.ts, packages/files/src/www.ts
// 端口: the rail's 「端口 N」 lists the ports a dev server listens on inside the host — command, folder and who started it — in a popover above it; a row
// opens the port in a 网页 tab of the selected pane, 新窗口 in a new tab. The tab's iframe is the host's preview origin
// (its name on another port): the frame page there (packages/files/src/preview-frame.ts, served here as the host serves
// it) holds the dev page, so the dev page is of another origin than the host page and reaches neither its window (the
// Mac app's bridges) nor the host's API with the owner's login. A reply's /preview/<port>/ — in its text, its inline
// code, a link, and the dev server's own local address under it — opens a 网页 tab too (a new tab with ⌘/Ctrl). A port
// nobody listens on, or the host's error page in the frame, shows the tab's own empty state; a preview port that does
// not answer says so. A workspace's static page, /files/<workspace>/…, opens such a tab too, one for each folder or file
// of its www/, and loads anew when it is opened again; served here as the host serves it (faces/files.ts createWww) from
// real files. On a 390 px phone 「端口」 is a dialog in the drawer and a row opens a new tab; a static page opens a 网页 tab
// there and in the Android app, whose back button closes it, and a page of its own in the iPhone app. The fixture stands
// in for the host: GET /api/preview/ports (and the preview origin it names), a page under /preview/<port>/ and, for a
// port in previewDown, the host's 502 page; a server of this spec on the slot's port + 19 is the preview origin.
// Screenshots go to PF_PREVIEW_SHOTS when it is set.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Frame, FrameLocator, Page } from '@playwright/test';
import { createWww, serveFrame } from '../../station/src/faces/files.ts';
import { imageBox, tiledPng } from './image-zoom-fixture.ts';
import { dragTab } from './session-tabs.ts';

const ports = [
  { port: 5173, process: 'node vite --base /preview/5173/', cwd: 'work/app', owner: { kind: 'session', id: 'seed-pi' } },
  { port: 8080, process: null, cwd: null, owner: { kind: 'terminal' } },
];
/** What the host lists beside the user's own servers while tests run: ports the system handed out, 32768 the first. */
const systemPorts = Array.from({ length: 412 }, (_, n) => ({ port: 32_768 + n * 3, process: 'node --conditions=source --import=../../tools/unit-env.mjs test/fixture-server.mjs', cwd: 'work/app', owner: null }));
const manyPorts = [...ports, { port: 32_767, process: 'node api.mjs', cwd: 'work/api', owner: null }, ...systemPorts];
const lastSystemPort = systemPorts.at(-1)!.port;
const reply = [
  '原型起好了：打开 /preview/5173/ 看看。',
  '',
  '也可以用 `/preview/3000/`、[关于页](/preview/8080/about)，开发服务器打印的地址 http://localhost:5173/preview/5173/ 也行',
  '',
  '代码里的 `src/preview/5173/a.ts` 与没有 base 的 http://localhost:4000/ 不是预览。',
].join('\n');

const fixturePort = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
const host = `http://127.0.0.1:${fixturePort}`;
// The host's preview origin: its name on another port. As the host does, it answers the frame page and /preview/ (here
// the fixture's own pages, fetched from it) and nothing else.
const preview = `http://127.0.0.1:${fixturePort + 19}`;
// A preview origin nothing answers on (a tunnel that forwards only the host's port).
const unanswered = `http://127.0.0.1:${fixturePort + 12}`;
let previewServer: Server | undefined;
/** The folder of the registered workspace `work`, whose www/ the preview origin serves, and what was read of it. */
let workspace: string;
let filesRead: string[] = [];
/** How many requests the preview origin has had. */
let asked = 0;
const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(join(workspace, 'www', path)), { recursive: true });
  writeFileSync(join(workspace, 'www', path), text);
};
test.beforeEach(() => {
  filesRead = [];
  rmSync(join(workspace, 'www'), { recursive: true, force: true });
  put('index.html', '<!doctype html><title>全部报告</title><h1>全部报告</h1>');
  put('report/index.html', '<!doctype html><title>测试报告</title><h1>测试报告 第 1 版</h1><a href="b.html">第二页</a>');
  put('report/b.html', '<!doctype html><title>第二页</title><h1>报告第二页</h1>');
  put('性能 对比/index.html', '<!doctype html><h1>性能对比</h1>');
  put('性能 对比/第二 页.html', '<!doctype html><h1>性能第二页</h1>');
  put('v1.2/index.html', '<!doctype html><title>一点二版</title><h1>一点二版</h1>');
  put('plan.txt', '一份文本');
  put('plan.pdf', '%PDF-1.4');
});
test.beforeAll(async () => {
  workspace = join(mkdtempSync(join(tmpdir(), 'pf-preview-www-')), 'work');
  mkdirSync(workspace);
  const www = createWww({ workspaces: () => [{ path: workspace }] });
  previewServer = createServer((req, res) => {
    asked++;
    const url = new URL(req.url ?? '/', preview);
    if (url.pathname.startsWith('/frame/')) return void serveFrame(req, res, url, new URL(host));
    if (url.pathname.startsWith('/files/')) {
      filesRead.push(url.pathname);
      return void www.serve(req, res, url, new URL(host));
    }
    if (!url.pathname.startsWith('/preview/') || req.method !== 'GET') return void res.writeHead(404).end();
    get(`${host}${url.pathname}${url.search}`, answer => {
      res.writeHead(answer.statusCode ?? 502, { 'content-type': String(answer.headers['content-type'] ?? 'text/html') });
      answer.pipe(res);
    }).on('error', () => res.writeHead(502).end());
  });
  await new Promise<void>(resolve => previewServer!.listen(fixturePort + 19, '127.0.0.1', resolve));
});
test.afterAll(async () => {
  await new Promise(resolve => previewServer?.close(resolve));
  rmSync(dirname(workspace), { recursive: true, force: true });
});

const shots = process.env.PF_PREVIEW_SHOTS;
async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史', exact: true });

async function reset(request: APIRequestContext, previewPorts: unknown[], previewDown: number[] = [], previewDenied: number[] = [],
  previewOrigin: string | null = preview) {
  expect((await request.post('/__fixture/reset', { data: { previewPorts, previewDown, previewDenied, previewOrigin } })).ok()).toBe(true);
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** 「端口」 at the rail's foot, between 「设置」 and 「反馈问题」, an icon with the count on it: the desktop's popover. */
async function openPorts(page: Page, count?: number) {
  const foot = rail(page).locator('.shell-rail-footer');
  const ports = foot.getByRole('button', { name: '端口', exact: true });
  await expect(foot.getByRole('button')).toHaveText(['', '', count ? `${count}` : '', '']);
  if (count) await expect(ports).toHaveAccessibleDescription(`${count} 个在监听`);
  await expect(rail(page).locator('.shell-rail-links').getByRole('button', { name: /预览|端口/ })).toHaveCount(0);
  await ports.click();
  const popover = page.getByRole('dialog', { name: '端口' });
  await expect(popover).toBeVisible();
  return popover;
}

/** The phone's 「端口」 in the drawer, an icon with the count on it as on a desktop: the dialog it opens. */
async function openPhonePorts(page: Page, count?: number) {
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const foot = rail(page).locator('.shell-rail-footer');
  await expect(foot.getByRole('button')).toHaveText(['', count ? `${count}` : '', '']);
  if (count) {
    const ports = foot.getByRole('button', { name: '端口', exact: true });
    await expect(ports).toHaveAccessibleDescription(`${count} 个在监听`);
    // On the icon's top right corner, not floating above it in the taller button.
    const icon = (await ports.locator('.shell-icon').boundingBox())!;
    const badge = (await ports.locator('.shell-preview-count').boundingBox())!;
    expect(badge.x + badge.width / 2).toBeGreaterThan(icon.x + icon.width / 2);
    expect(badge.y + badge.height / 2).toBeLessThan(icon.y + icon.height / 2);
    expect(badge.y + badge.height / 2).toBeGreaterThanOrEqual(icon.y - 2);
  }
  await foot.getByRole('button', { name: '端口', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '端口' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function opensPreview(page: Page, click: () => Promise<void>, path: string) {
  // A new tab, opened in front (a click) or behind (⌘/Ctrl-click): the context's new page either way.
  const [popup] = await Promise.all([page.context().waitForEvent('page'), click()]);
  await expect(popup).toHaveURL(new RegExp(`${path.replace(/[/?]/g, '\\$&')}$`));
  await expect(popup.getByRole('heading')).toHaveText(`fixture preview ${path.split('?')[0]}`);
  await popup.close();
}

const pane = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const tabOf = (page: Page, base: string) => pane(page).locator(`.web-tab[data-base="${base}"]`);
/** The page a 网页 tab shows: the frame inside the tab's frame page. */
const shownPage = (page: Page, base: string): FrameLocator => page.frameLocator(`.web-tab[data-base="${base}"] iframe`).frameLocator('iframe');
const webTab = (page: Page, port: number) => tabOf(page, `/preview/${port}`);
const devPage = (page: Page, port: number) => shownPage(page, `/preview/${port}`);
/** The dev page's frame itself, to run its scripts. */
function devFrame(page: Page, port: number): Frame {
  const frame = page.frames().find(each => each.parentFrame()?.parentFrame() === page.mainFrame() && each.url().includes(`/preview/${port}/`));
  if (!frame) throw new Error(`no dev page of port ${port}`);
  return frame;
}

/** What a dev page's script reaches: the bridges on parent, top and opener, the host's cookie, the host's API. */
async function reach(frame: Frame) {
  return frame.evaluate(async home => {
    const bridge = (win: Window | null) => {
      try { return typeof (win as unknown as Record<string, unknown> | null)?.polyforgeLocalWorkstation; } catch { return 'blocked'; }
    };
    const client = (win: Window | null) => {
      try { return typeof (win as unknown as Record<string, unknown> | null)?.polyforgeClient; } catch { return 'blocked'; }
    };
    const status = async (address: string) => {
      try { return (await fetch(address, { credentials: 'include' })).status; } catch { return 'refused'; }
    };
    return {
      parent: [bridge(window.parent), client(window.parent)], top: [bridge(window.top), client(window.top)], opener: [bridge(window.opener), client(window.opener)],
      cookie: document.cookie.includes('pi_web_session'), ownApi: await status('/api/web-auth'), hostApi: await status(`${home}/api/web-auth`),
    };
  }, host);
}
/** Nothing of the host page's: `undefined` (no such window or property) or blocked across origins counts as out of reach. */
const outOfReach = (seen: Awaited<ReturnType<typeof reach>>) => {
  for (const name of ['parent', 'top', 'opener'] as const) for (const kind of seen[name]) expect(['undefined', 'blocked'], name).toContain(kind);
  expect(seen.cookie).toBe(false);
  expect(seen.ownApi).toBe(404);
  expect(seen.hostApi).toBe('refused');
};

test('「端口 N」 lists the ports with command, folder and who started them; a row opens a 网页 tab', async ({ page, request }) => {
  await reset(request, ports);
  await signIn(page);
  const popover = await openPorts(page, 2);
  const list = popover.getByRole('list', { name: '可预览的端口' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  const vite = list.getByRole('button', { name: '在网页标签打开端口 5173' });
  await expect(vite).toContainText('node vite --base /preview/5173/');
  await expect(vite).toContainText('work/app · Pi 历史');
  await expect(list.getByRole('button', { name: '在网页标签打开端口 8080' })).toContainText('未知进程');
  await expect(list.getByRole('button', { name: '在网页标签打开端口 8080' })).toContainText('终端');
  await expect(list.getByRole('link', { name: '在新窗口打开端口 5173' })).toHaveAttribute('target', '_blank');
  await expect(list.getByRole('link', { name: '在新窗口打开端口 5173' })).toHaveAttribute('href', `${preview}/preview/5173/`);
  await popover.getByLabel('端口说明').click();
  await expect(popover).toContainText('/preview/端口/');
  await shoot(page, 'ports-desktop');
  await opensPreview(page, () => list.getByRole('link', { name: '在新窗口打开端口 5173' }).click(), '/preview/5173/');

  await vite.click();
  await expect(popover).toBeHidden();
  const tab = pane(page).getByRole('tab', { name: 'dev server 5173' });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(webTab(page, 5173).getByLabel('网页地址')).toHaveValue('/preview/5173/');
  // The frame is the preview origin's frame page, not the host page's origin.
  expect(new URL((await webTab(page, 5173).locator('iframe').getAttribute('src'))!).origin).toBe(preview);
  const frame = devPage(page, 5173);
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/');
  await shoot(page, 'web-tab');
  outOfReach(await reach(devFrame(page, 5173)));

  // The address takes another page on the same port; another port's is refused.
  const address = webTab(page, 5173).getByLabel('网页地址');
  await address.fill('/preview/5173/docs/');
  await address.press('Enter');
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');
  await expect(address).toHaveValue('/preview/5173/docs/');
  // Back and forward move the dev page through the frame page; the address follows.
  await webTab(page, 5173).getByRole('button', { name: '后退' }).click();
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/');
  await expect(address).toHaveValue('/preview/5173/');
  await webTab(page, 5173).getByRole('button', { name: '前进' }).click();
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');
  await expect(address).toHaveValue('/preview/5173/docs/');
  for (const other of ['/preview/9999/', '/preview/5173/../5174/', '/preview/5173/%2e%2e/5174/', '/preview/5173/../../api/sessions']) {
    await address.fill(other);
    await address.press('Enter');
    await expect(address, other).toHaveAttribute('aria-invalid', 'true');
  }
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');

  // A session tab beside it hides the page without unloading it; the 网页 tab comes back after a reload, where it was.
  const loaded = await devFrame(page, 5173).evaluate(() => { (window as unknown as { mark: number }).mark = 7; return performance.timeOrigin; });
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(webTab(page, 5173)).toBeHidden();
  await tab.click();
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');
  expect(await devFrame(page, 5173).evaluate(() => [(window as unknown as { mark?: number }).mark, performance.timeOrigin])).toEqual([7, loaded]);
  await page.waitForTimeout(600); // the layout saves 300 ms after a change
  await page.reload();
  await expect(pane(page).getByRole('tab', { name: 'dev server 5173' })).toBeVisible();
  await pane(page).getByRole('tab', { name: 'dev server 5173' }).click();
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');
  await pane(page).getByRole('button', { name: '关闭 dev server 5173' }).click();
  await expect(webTab(page, 5173)).toHaveCount(0);
});

test('ports the system handed out are one line, 其他 N 个, that opens; the count leaves them out', async ({ page, request }) => {
  await reset(request, manyPorts);
  await signIn(page);
  const popover = await openPorts(page, 3);
  await expect(popover.getByRole('list', { name: '可预览的端口' }).getByRole('listitem')).toHaveCount(3);
  await expect(popover.getByRole('button', { name: '在网页标签打开端口 32767' })).toBeVisible();
  const first = popover.getByRole('button', { name: '在网页标签打开端口 32768' });
  await expect(first).toBeHidden();
  await shoot(page, 'ports-others-closed');
  await popover.getByText('其他 412 个', { exact: true }).click();
  await expect(popover.getByRole('list', { name: '其他端口' }).getByRole('listitem')).toHaveCount(412);
  await expect(first).toBeVisible();
  await shoot(page, 'ports-others-open');
  await first.click();
  await expect(webTab(page, 32768)).toBeVisible();
});

test('「端口」 says when nothing listens, with its hint, and reads the list again', async ({ page, request }) => {
  await reset(request, []);
  await signIn(page);
  const popover = await openPorts(page);
  await expect(popover.getByRole('status')).toContainText('主机里现在没有可预览的端口。');
  await expect(popover.getByRole('status')).toContainText('vite --base /preview/5173/');
  await reset(request, ports.slice(0, 1));
  await expect(popover.getByRole('button', { name: '在网页标签打开端口 5173' })).toBeVisible({ timeout: 10_000 });
});

test('a 网页 tab whose port nobody listens on, or whose server the host cannot reach, shows its own state and retries', async ({ page, request }) => {
  await reset(request, ports, [8080]);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '原型在哪看？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  // 3000 is not listening: the tab's empty state, in the page's theme.
  await thread(page).locator('a.session-preview-link').nth(1).click();
  const closed = webTab(page, 3000);
  await expect(closed.getByRole('heading', { name: '端口 3000 上没有服务在监听' })).toBeVisible();
  await expect(closed).toContainText('开发服务器没有用 /preview/<端口>/ 作 base');
  await expect(closed.locator('iframe')).toHaveCount(0);
  await shoot(page, 'web-tab-closed');
  // It comes up: the tab checks again every 5 s and loads it.
  await reset(request, [...ports, { port: 3000, process: null, cwd: null, owner: null }], [8080]);
  await expect(devPage(page, 3000).getByRole('heading')).toHaveText('fixture preview /preview/3000/', { timeout: 15_000 });
  // 8080 listens but its server does not answer: the host's 502 page in the frame becomes the tab's state.
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await thread(page).locator('a.session-preview-link').nth(2).click();
  await expect(webTab(page, 8080).getByRole('heading', { name: '连不上端口 8080 上的服务' })).toBeVisible();
  await expect(webTab(page, 8080).getByRole('button', { name: '重试' })).toBeVisible();
});

test('a 网页 tab that comes back after its server restarts shows the page the user was on, not the first one', async ({ page, request }) => {
  await reset(request, ports);
  await signIn(page);
  await (await openPorts(page, 2)).getByRole('button', { name: '在网页标签打开端口 5173' }).click();
  const frame = devPage(page, 5173);
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/');
  // The user moves inside the page (its own link, not the address bar).
  await frame.locator('body').evaluate(() => location.assign('/preview/5173/about/'));
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/about/');
  await expect(webTab(page, 5173).getByLabel('网页地址')).toHaveValue('/preview/5173/about/');
  // The server goes away: a reload shows the tab's state; it comes back: the tab checks again and returns to /about/.
  await reset(request, ports, [5173]);
  await webTab(page, 5173).getByRole('button', { name: '刷新' }).click();
  await expect(webTab(page, 5173).getByRole('heading', { name: '连不上端口 5173 上的服务' })).toBeVisible();
  await reset(request, ports);
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/about/', { timeout: 15_000 });
});

test('a port the host refuses, or a login that expired, says so without the usual causes and without retrying', async ({ page, request }) => {
  await reset(request, ports, [], [3000]);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '原型在哪看？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await thread(page).locator('a.session-preview-link').nth(1).click();
  const refused = webTab(page, 3000);
  await expect(refused.getByRole('heading', { name: '端口 3000 不能预览' })).toBeVisible();
  await expect(refused).toContainText('它由另一个用户的进程监听');
  await expect(refused).not.toContainText('常见原因');
  await expect(refused).not.toContainText('每 5 秒');
  await expect(refused.locator('iframe')).toHaveCount(0);
});

test.describe('in the Mac app (a page with the app\'s bridges)', () => {
  // The Mac app's preload puts polyforgeClient and polyforgeLocalWorkstation on the host page's window. The 网页 tab's
  // dev page is of the preview origin, so its scripts reach neither, nor the host's cookie or API.
  // As the preload: on the host page's own window alone (Playwright runs an init script in every frame).
  const bridges = (home: string) => {
    if (location.origin !== home || window !== window.top) return;
    const win = window as unknown as Record<string, unknown>;
    win.polyforgeClient = { setThemeSource() {} };
    win.polyforgeLocalWorkstation = { hostKey: async () => 'host-secret' };
  };

  test('端口 and a reply\'s link open a 网页 tab, whose dev page finds no bridge on parent, top or opener', async ({ page, request }) => {
    await reset(request, ports);
    await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
      messages: [{ role: 'user', content: '原型在哪看？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
    } } }));
    await page.addInitScript(bridges, host);
    await signIn(page);
    // The host page's own scripts hold the bridges (what a dev page of the same origin would reach through parent).
    expect(await page.evaluate(() => typeof (window as unknown as Record<string, unknown>).polyforgeLocalWorkstation)).toBe('object');
    await (await openPorts(page, 2)).getByRole('button', { name: '在网页标签打开端口 5173' }).click();
    await expect(devPage(page, 5173).getByRole('heading')).toHaveText('fixture preview /preview/5173/');
    const seen = await reach(devFrame(page, 5173));
    outOfReach(seen);
    expect(seen.top).toEqual(['blocked', 'blocked']);
    // The frame page too: another origin than the host page.
    const framePage = page.frames().find(each => each.parentFrame() === page.mainFrame())!;
    expect(await framePage.evaluate(() => { try { return typeof (window.top as unknown as Record<string, unknown>).polyforgeClient; } catch { return 'blocked'; } })).toBe('blocked');
    await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
    await thread(page).locator('a.session-preview-link').nth(2).click();
    await expect(devPage(page, 8080).getByRole('heading')).toHaveText('fixture preview /preview/8080/about');
    outOfReach(await reach(devFrame(page, 8080)));
  });
});

test('a host that names no preview origin opens no 网页 tab: rows and links open a page of their own, a kept tab offers one', async ({ page, request }) => {
  await reset(request, ports);
  await signIn(page);
  await (await openPorts(page, 2)).getByRole('button', { name: '在网页标签打开端口 5173' }).click();
  await expect(devPage(page, 5173).getByRole('heading')).toHaveText('fixture preview /preview/5173/');
  await page.waitForTimeout(600); // the layout saves 300 ms after a change
  // The same host naming none now (a reset would drop the kept layout).
  await page.route('**/api/preview/ports', async route => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...await answer.json(), origin: null } });
  });
  await page.reload();
  const popover = await openPorts(page, 2);
  const vite = popover.getByRole('link', { name: '打开端口 5173 的预览' });
  await expect(vite).toHaveAttribute('href', '/preview/5173/');
  await expect(popover.getByRole('button', { name: '在网页标签打开端口 5173' })).toHaveCount(0);
  await opensPreview(page, () => vite.click(), '/preview/5173/');
  await page.keyboard.press('Escape');
  // The layout keeps the tab's path, not its page's title: with no page loaded it keeps the port's name.
  const tab = pane(page).getByRole('tab', { name: '端口 5173' });
  await tab.click();
  await expect(webTab(page, 5173)).toContainText('这台主机没有预览端口');
  await expect(webTab(page, 5173).getByRole('link', { name: '打开网页' })).toHaveAttribute('href', '/preview/5173/');
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('a preview port that does not answer (a tunnel of the host\'s port alone) says so in the tab, with 在新窗口打开', async ({ page, request }) => {
  await reset(request, ports, [], [], unanswered);
  await signIn(page);
  await (await openPorts(page, 2)).getByRole('button', { name: '在网页标签打开端口 5173' }).click();
  const tab = webTab(page, 5173);
  await expect(tab.getByRole('heading', { name: `预览端口连不上（127.0.0.1:${fixturePort + 12}）` })).toBeVisible({ timeout: 15_000 });
  await expect(tab).toContainText('SSH 隧道');
  await expect(tab).not.toContainText('内置 Tailscale');
  await expect(tab.locator('.web-tab-empty').getByRole('button', { name: '在新窗口打开' })).toBeVisible();
  await expect(tab.locator('iframe')).toHaveCount(0);
});

test('a reply\'s preview paths are links through the host; a click opens a 网页 tab, ⌘/Ctrl-click a new tab', async ({ page, request }) => {
  await reset(request, ports);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '原型在哪看？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  const links = thread(page).locator('a.session-preview-link');
  await expect(links).toHaveCount(4);
  await shoot(page, 'preview-reply');
  const hrefs = await links.evaluateAll(anchors => anchors.map(anchor => [anchor.textContent, anchor.getAttribute('href'), anchor.getAttribute('target')]));
  // On a desktop they point at the host's preview origin, where a ⌘/Ctrl-click opens them.
  expect(hrefs).toEqual([
    ['/preview/5173/', `${preview}/preview/5173/`, '_blank'],
    ['/preview/3000/', `${preview}/preview/3000/`, '_blank'],
    ['关于页', `${preview}/preview/8080/about`, '_blank'],
    ['http://localhost:5173/preview/5173/', `${preview}/preview/5173/`, '_blank'],
  ]);
  // A path inside another path stays code; the dev server's address without the base stays an ordinary web link.
  await expect(thread(page).getByRole('button', { name: '在文件浏览器中打开 src/preview/5173/a.ts', exact: true })).toBeVisible();
  await expect(thread(page).getByRole('link', { name: 'http://localhost:4000/' })).toHaveAttribute('href', 'http://localhost:4000/');
  await opensPreview(page, () => links.nth(2).click({ modifiers: ['ControlOrMeta'] }), '/preview/8080/about');
  await links.nth(2).click();
  await expect(devPage(page, 8080).getByRole('heading')).toHaveText('fixture preview /preview/8080/about');
  await expect(pane(page).getByRole('tab', { name: 'dev server 8080' })).toHaveAttribute('aria-selected', 'true');
});

const filesReply = [
  '两份报告：[测试报告](/files/work/report/) 和 [性能对比](</files/work/性能 对比/>)，测试报告的 [第二页](/files/work/report/b.html)。',
  '',
  '另有 `/files/work/plan.txt`、[计划](/files/work/plan.pdf)、[丢了的](/files/work/gone/) 和 [全部报告](/files/work/)，[旧版](/files/work/v1.2)。',
].join('\n');
const slow = { timeout: 20_000 };
const reportBase = '/files/work/report';
const compareBase = `/files/work/${encodeURIComponent('性能 对比')}`;
const link = (page: Page, name: string) => thread(page).locator('a.session-preview-link', { hasText: name });

/** The Pi history session, whose reply names the static pages (`filesReply`). */
async function openFilesReply(page: Page, request: APIRequestContext) {
  await reset(request, ports);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '报告在哪看？' }, { role: 'assistant', content: filesReply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await backToSession(page);
  // The page knows the host's preview origin: links point at it, and 网页 tabs open.
  await expect(link(page, '测试报告').first()).toHaveAttribute('href', `${preview}/files/work/report/`, slow);
}
async function backToSession(page: Page) {
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(link(page, '第二页')).toBeVisible(slow);
}
const webTabs = (page: Page) => pane(page).locator('.pane-tab[data-kind="web"]').getByRole('tab');
/** How often the preview origin was asked for the static page `path`. */
const reads = (path: string) => filesRead.filter(read => read === path).length;

test('a reply\'s static page opens a 网页 tab; the same report goes back to its tab, loaded anew, and another report gets its own', async ({ page, request }) => {
  await openFilesReply(page, request);
  const popups: string[] = [];
  page.context().on('page', opened => popups.push(opened.url()));
  await link(page, '测试报告').first().click();
  const frame = shownPage(page, reportBase);
  await expect(frame.getByRole('heading')).toHaveText('测试报告 第 1 版', slow);
  await expect(webTabs(page)).toHaveText(['测试报告'], slow);
  await expect(tabOf(page, reportBase).getByLabel('网页地址')).toHaveValue('/files/work/report/');
  // The iframe is the preview origin's; the page's scripts find neither the host page nor its API.
  expect(new URL((await tabOf(page, reportBase).locator('iframe').getAttribute('src'))!).origin).toBe(preview);
  outOfReach(await reach(page.frames().find(each => each.url() === `${preview}/files/work/report/`)!));

  // Another report: a tab of its own, called by its folder as its page has no title.
  await backToSession(page);
  await link(page, '性能对比').click();
  await expect(shownPage(page, compareBase).getByRole('heading')).toHaveText('性能对比', slow);
  await expect(webTabs(page)).toHaveText(['测试报告', '性能 对比'], slow);

  // The first again: its own tab, with what the file holds now.
  put('report/index.html', '<!doctype html><title>测试报告</title><h1>测试报告 第 2 版</h1><a href="b.html">第二页</a>');
  await backToSession(page);
  await link(page, '测试报告').first().click();
  await expect(frame.getByRole('heading')).toHaveText('测试报告 第 2 版', slow);
  await expect(webTabs(page).first()).toHaveAttribute('aria-selected', 'true');
  expect(reads('/files/work/report/')).toBe(2);

  // Another page of the same report moves that tab there; the page's own links move it too.
  await backToSession(page);
  await link(page, '第二页').click();
  await expect(frame.getByRole('heading')).toHaveText('报告第二页', slow);
  await expect(tabOf(page, reportBase).getByLabel('网页地址')).toHaveValue('/files/work/report/b.html', slow);
  await expect(webTabs(page)).toHaveText(['第二页', '性能 对比'], slow);
  await backToSession(page);
  await link(page, '测试报告').first().click();
  await frame.getByRole('link', { name: '第二页' }).click();
  await expect(tabOf(page, reportBase).getByLabel('网页地址')).toHaveValue('/files/work/report/b.html', slow);
  await tabOf(page, reportBase).getByRole('button', { name: '后退' }).click();
  await expect(frame.getByRole('heading')).toHaveText('测试报告 第 2 版', slow);
  await expect(webTabs(page)).toHaveCount(2);
  expect(popups).toEqual([]);
});

test('a failed port list read keeps an open 网页 tab', async ({ page, request }) => {
  await openFilesReply(page, request);
  await link(page, '测试报告').first().click();
  const heading = shownPage(page, reportBase).getByRole('heading');
  await expect(heading).toHaveText('测试报告 第 1 版', slow);
  await expect(webTabs(page)).toHaveText(['测试报告'], slow);
  const before = asked;
  await page.route('**/api/preview/ports', route => route.abort());
  // Opening the popover reads the list again.
  const popover = await openPorts(page, 2);
  await expect(popover.getByRole('alert')).toBeVisible(slow);
  await expect(heading).toHaveText('测试报告 第 1 版');
  await page.unroute('**/api/preview/ports');
  await expect(popover.getByRole('list', { name: '可预览的端口' })).toBeVisible(slow);
  await expect(heading).toHaveText('测试报告 第 1 版', slow);
  expect(asked).toBe(before);
});

test('a static page tab\'s address takes the same report only, and 在新窗口打开 opens a page of its own', async ({ page, request }) => {
  await openFilesReply(page, request);
  await link(page, '测试报告').first().click();
  const tab = tabOf(page, reportBase);
  const frame = shownPage(page, reportBase);
  await expect(frame.getByRole('heading')).toHaveText('测试报告 第 1 版', slow);
  const address = tab.getByLabel('网页地址');
  await address.fill('/files/work/report/b.html');
  await address.press('Enter');
  await expect(frame.getByRole('heading')).toHaveText('报告第二页', slow);
  for (const other of ['/files/work/plan.txt', '/files/work/report/../plan.txt', '/files/other/report/', '/files/work/report/a.pdf', '/preview/5173/', '/api/sessions']) {
    await address.fill(other);
    await address.press('Enter');
    await expect(address, other).toHaveAttribute('aria-invalid', 'true');
  }
  await expect(address).toHaveAttribute('title', `只能打开 ${reportBase} 里的网页、文本和图片`);
  await expect(frame.getByRole('heading')).toHaveText('报告第二页');
  const [popup] = await Promise.all([page.context().waitForEvent('page'), tab.getByRole('button', { name: '在新窗口打开' }).click()]);
  await expect(popup).toHaveURL(`${preview}/files/work/report/b.html`, slow);
});

test('a static page tab\'s address reads in words, and is copied, taken and loaded as the address it is', async ({ page, request }) => {
  await openFilesReply(page, request);
  await link(page, '性能对比').click();
  const tab = tabOf(page, compareBase);
  const frame = shownPage(page, compareBase);
  const address = tab.getByLabel('网页地址');
  await expect(frame.getByRole('heading')).toHaveText('性能对比', slow);
  await expect(address).toHaveValue('/files/work/性能 对比/', slow);
  const copied = () => address.evaluate(element => {
    const input = element as HTMLInputElement;
    input.select();
    const event = new ClipboardEvent('copy', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return [event.defaultPrevented, event.clipboardData!.getData('text/plain')];
  });
  expect(await copied()).toEqual([true, `${compareBase}/`]);
  // As it is shown, then with a page typed after it.
  await address.press('Enter');
  await expect(address).not.toHaveAttribute('aria-invalid');
  await address.fill('/files/work/性能 对比/第二 页.html');
  await address.press('Enter');
  await expect(frame.getByRole('heading')).toHaveText('性能第二页', slow);
  await expect(address).toHaveValue('/files/work/性能 对比/第二 页.html');
  expect(await copied()).toEqual([true, `${compareBase}/${encodeURIComponent('第二 页.html')}`]);
  const loaded = reads(`${compareBase}/${encodeURIComponent('第二 页.html')}`);
  await tab.getByRole('button', { name: '刷新' }).click();
  await expect.poll(() => reads(`${compareBase}/${encodeURIComponent('第二 页.html')}`), slow).toBe(loaded + 1);
  await address.fill('/files/work/性能 对比2/');
  await address.press('Enter');
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  await expect(address).toHaveAttribute('title', '只能打开 /files/work/性能 对比 里的网页、文本和图片');
});

test('a static page tab comes back after a reload, where it was and at its address', async ({ page, request }) => {
  await openFilesReply(page, request);
  await link(page, '第二页').click();
  await expect(shownPage(page, reportBase).getByRole('heading')).toHaveText('报告第二页', slow);
  await backToSession(page);
  await link(page, '性能对比').click();
  await expect(shownPage(page, compareBase).getByRole('heading')).toHaveText('性能对比', slow);
  await page.waitForTimeout(600); // the layout saves 300 ms after a change
  await page.reload();
  await expect(shownPage(page, compareBase).getByRole('heading')).toHaveText('性能对比', slow);
  await expect(pane(page).getByRole('tab')).toHaveText([/^Pi 历史/, '第二页', '性能 对比'], slow);
  await webTabs(page).first().click();
  await expect(shownPage(page, reportBase).getByRole('heading')).toHaveText('报告第二页');
  await expect(tabOf(page, reportBase).getByLabel('网页地址')).toHaveValue('/files/work/report/b.html');
});

test('网页 tabs change places without loading their pages again', async ({ page, request }) => {
  await page.setViewportSize({ width: 2200, height: 900 });
  await openFilesReply(page, request);
  await link(page, '第二页').click();
  await expect(shownPage(page, reportBase).getByRole('heading')).toHaveText('报告第二页', slow);
  await backToSession(page);
  await link(page, '性能对比').click();
  await expect(shownPage(page, compareBase).getByRole('heading')).toHaveText('性能对比', slow);
  await expect(webTabs(page)).toHaveText(['第二页', '性能 对比'], slow);
  const counts = () => [reads('/files/work/report/b.html'), reads(`${compareBase}/`)];
  const before = counts();
  expect(Math.min(...before)).toBeGreaterThan(0);
  const [first, second] = [webTabs(page).first(), webTabs(page).last()];
  for (const order of [['性能 对比', '第二页'], ['第二页', '性能 对比']]) {
    const box = (await first.boundingBox())!;
    await (await dragTab(page, second, { x: box.x + 4, y: box.y + box.height / 2 }))();
    await expect(webTabs(page)).toHaveText(order);
  }
  await first.click();
  await expect(shownPage(page, reportBase).getByRole('heading')).toHaveText('报告第二页');
  await page.waitForTimeout(500);
  expect(counts()).toEqual(before);

  // Another pane loads the page the tab is on.
  await pane(page).locator('summary[aria-label="窗格布局"]').click();
  await pane(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  const [left, right] = [page.locator('.conversation-pane').first(), page.locator('.conversation-pane').last()];
  const { x, y, width, height } = (await right.boundingBox())!;
  await (await dragTab(page, left.getByRole('tab', { name: '第二页' }), { x: x + width / 2, y: y + height / 2 }))();
  await expect(right.getByRole('tab')).toHaveText(['第二页']);
  await expect(shownPage(page, reportBase).getByRole('heading')).toHaveText('报告第二页', slow);
  await expect(right.getByLabel('网页地址')).toHaveValue('/files/work/report/b.html');
});

test('a static page that is not there says so with 重试, no usual causes and no retry of its own', async ({ page, request }) => {
  await openFilesReply(page, request);
  await link(page, '丢了的').click();
  const missing = tabOf(page, '/files/work/gone');
  await expect(missing.getByRole('heading', { name: '找不到这个文件' })).toBeVisible(slow);
  await expect(missing).toContainText('文件在该工作空间的 www/ 目录里');
  await expect(missing).not.toContainText('常见原因');
  await expect(missing).not.toContainText('自动重试');
  await expect(missing.locator('iframe')).toHaveCount(0);
  await expect(webTabs(page)).toHaveText(['gone']);
  put('gone/index.html', '<!doctype html><title>回来了</title><h1>回来了</h1>');
  await page.waitForTimeout(6_000); // a port's tab would have checked again after 5 s
  expect(reads('/files/work/gone/')).toBe(1);
  await missing.getByRole('button', { name: '重试' }).click();
  await expect(shownPage(page, '/files/work/gone').getByRole('heading')).toHaveText('回来了', slow);
});

test('⌘/Ctrl-click and a middle click open a static page in a page of its own, as does a file no tab shows; a text opens in a tab', async ({ page, request }) => {
  await openFilesReply(page, request);
  for (const [name, path, how] of [['测试报告', '/files/work/report/', { modifiers: ['ControlOrMeta'] }], ['测试报告', '/files/work/report/', { button: 'middle' }],
    ['计划', '/files/work/plan.pdf', {}]] as [string, string, Parameters<ReturnType<Page['locator']>['click']>[0]][]) {
    // A PDF downloads here (Chromium's viewer is off when headless): the page that asked for it is what counts.
    const [popup] = await Promise.all([page.context().waitForEvent('page'), link(page, name).first().click(how)]);
    await expect.poll(() => reads(path), slow).toBeGreaterThan(0);
    filesRead = [];
    await popup.close();
  }
  await expect(webTabs(page)).toHaveCount(0);
  await link(page, 'plan.txt').click();
  await expect(shownPage(page, '/files/work/plan.txt').locator('body')).toHaveText('一份文本', slow);
  await expect(webTabs(page)).toHaveText(['plan.txt']);
  await backToSession(page);
  await link(page, '全部报告').click();
  await expect(shownPage(page, '/files/work').getByRole('heading')).toHaveText('全部报告', slow);
  await expect(webTabs(page)).toHaveText(['plan.txt', '全部报告'], slow);
  // A folder whose name ends as a file's would, without its slash.
  await backToSession(page);
  await link(page, '旧版').click();
  await expect(shownPage(page, '/files/work/v1.2').getByRole('heading')).toHaveText('一点二版', slow);
});

const picture = tiledPng(1200, 800);
const pictureData = `data:image/png;base64,${picture.toString('base64')}`;
const svgPicture = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="teal"/></svg>';
const zoomed = (page: Page) => page.getByRole('dialog', { name: /^图片预览/ });
/** Long enough for a click's picture to be read and shown: what has not opened by then does not open. */
const settle = (page: Page) => page.waitForTimeout(500);

/** The report's tab, its page `body`, once its pictures have loaded. */
async function openPictures(page: Page, request: APIRequestContext, body: string) {
  put('report/shot.png', picture);
  put('report/drawing.svg', svgPicture);
  put('report/index.html', `<!doctype html><title>截图报告</title><h1>截图报告</h1>${body}`);
  await openFilesReply(page, request);
  await link(page, '测试报告').first().click();
  const frame = shownPage(page, reportBase);
  await expect(frame.getByRole('heading', { name: '截图报告' })).toBeVisible(slow);
  await loaded(frame);
  await expect(webTabs(page)).toHaveText(['截图报告'], slow);
  return frame;
}
/** The frame page hears a shown page's clicks once that page has loaded, its pictures included. */
const loaded = (frame: FrameLocator) =>
  expect.poll(() => frame.locator('html').evaluate(html => html.ownerDocument.readyState), slow).toBe('complete');

/** The zoom, open: it fits, the wheel enlarges it, and Esc closes it with the focus back on the tab's page. */
async function zoomsAndCloses(page: Page, base: string) {
  const dialog = zoomed(page);
  await expect(dialog).toBeVisible(slow);
  const fit = await imageBox(dialog);
  await page.mouse.move(fit.x + fit.width / 2, fit.y + fit.height / 2);
  await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await imageBox(dialog)).width, slow).toBeGreaterThan(fit.width * 1.2);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(tabOf(page, base).locator('iframe')).toBeFocused();
}

test('a click on a static page picture zooms it, one kept in a file or in the page itself', async ({ page, request }) => {
  // In lines of 76, as `base64` writes them.
  const wrapped = pictureData.replace(/,.*/, data => data.replace(/.{76}/g, '$&\n'));
  const frame = await openPictures(page, request, `<img src="shot.png" alt="登录页" width="300"><img src="${wrapped}" alt="内嵌图" width="300"><div style="height:4000px"></div>`);
  const kept = frame.getByRole('img', { name: '登录页' });
  await kept.hover();
  await expect(kept).toHaveCSS('cursor', 'zoom-in');
  await kept.click();
  await expect(zoomed(page).locator('.image-zoom-image')).toHaveJSProperty('naturalWidth', 1200, slow);
  await shoot(page, 'web-tab-zoom');
  const started = page.waitForEvent('download');
  await zoomed(page).getByRole('button', { name: '下载', exact: true }).click();
  expect((await started).suggestedFilename()).toBe('shot.png');
  await zoomsAndCloses(page, reportBase);
  // The keys are the shown page's again.
  await expect.poll(() => frame.locator('html').evaluate(html => html.ownerDocument.hasFocus()), slow).toBe(true);
  await page.keyboard.press('PageDown');
  await expect.poll(() => frame.locator('html').evaluate(html => html.scrollTop), slow).toBeGreaterThan(100);
  await frame.getByRole('img', { name: '内嵌图' }).click();
  await zoomsAndCloses(page, reportBase);
  // The tab is where it was, its page not loaded again.
  await expect(tabOf(page, reportBase).getByLabel('网页地址')).toHaveValue('/files/work/report/');
  await expect(webTabs(page)).toHaveText(['截图报告']);
  expect(reads('/files/work/report/')).toBe(1);
});

test('a picture the pointer rested on before the page had loaded shows the zoom\'s cursor on the next move', async ({ page, request }) => {
  put('report/shot.png', picture);
  put('report/index.html', '<!doctype html><h1>截图报告</h1><img src="shot.png" alt="普通图" width="300" height="200"><img src="late.png" alt="">');
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/late.png', async route => { await held; await route.abort(); });
  await openFilesReply(page, request);
  await link(page, '测试报告').first().click();
  const frame = shownPage(page, reportBase);
  const image = frame.getByRole('img', { name: '普通图' });
  await image.hover();
  expect(await image.evaluate(element => element.ownerDocument.readyState)).not.toBe('complete');
  release();
  await loaded(frame);
  await image.hover({ position: { x: 20, y: 20 } });
  await expect(image).toHaveCSS('cursor', 'zoom-in', slow);
});

test('a picture that links to itself zooms at the first click; ⌘/Ctrl-click, and one that cannot be shown, open the link', async ({ page, request }) => {
  const frame = await openPictures(page, request, `<a href="./shot.png"><img src="shot.png" alt="本页打开" width="200"></a>
<a href="shot.png" target="_blank"><img src="shot.png" alt="新页打开" width="200"></a>
<a href="drawing.svg"><img src="drawing.svg" alt="矢量图" width="200"></a>`);
  const popups: string[] = [];
  page.context().on('page', opened => popups.push(opened.url()));
  const address = tabOf(page, reportBase).getByLabel('网页地址');
  for (const name of ['本页打开', '新页打开']) {
    const image = frame.getByRole('img', { name });
    await image.hover();
    await expect(image).toHaveCSS('cursor', 'zoom-in');
    await image.click();
    await zoomsAndCloses(page, reportBase);
  }
  expect(popups).toEqual([]);
  await expect(address).toHaveValue('/files/work/report/');
  const opens = async (how: Parameters<ReturnType<Page['locator']>['click']>[0]) => {
    const [popup] = await Promise.all([page.context().waitForEvent('page'), frame.getByRole('img', { name: '新页打开' }).click(how)]);
    await popup.waitForURL(`${preview}/files/work/report/shot.png`);
    await popup.close();
    await expect(zoomed(page)).toHaveCount(0);
  };
  await opens({ modifiers: ['ControlOrMeta'] });
  // The host page shows no SVG, and the file read at the click is gone: each opens as its link would.
  await frame.getByRole('img', { name: '矢量图' }).click();
  await expect(address).toHaveValue('/files/work/report/drawing.svg', slow);
  await tabOf(page, reportBase).getByRole('button', { name: '后退' }).click();
  await expect(address).toHaveValue('/files/work/report/', slow);
  await expect(frame.getByRole('img', { name: '新页打开' })).toHaveJSProperty('complete', true, slow);
  await loaded(frame);
  rmSync(join(workspace, 'www/report/shot.png'));
  await opens({});
  await frame.getByRole('img', { name: '本页打开' }).click();
  await expect(tabOf(page, reportBase).getByRole('heading', { name: '找不到这个文件' })).toBeVisible(slow);
});

test('a click the page keeps does not zoom: a picture that links elsewhere or sits in a button, one the page handles, ⌘/Ctrl-click, an SVG', async ({ page, request }) => {
  const frame = await openPictures(page, request, `<img src="shot.png" alt="普通图" width="200">
<button onclick="document.title = '按钮收到'"><img src="shot.png" alt="按钮里的图" width="200"></button>
<img src="shot.png" alt="页面处理的图" width="200" onclick="event.preventDefault(); document.title = '页面收到'">
<img src="drawing.svg" alt="矢量图" width="200"><a href="b.html"><img src="shot.png" alt="链接到别处的图" width="200"></a>`);
  await frame.getByRole('img', { name: '矢量图' }).click();
  for (const modifier of ['Meta', 'Control', 'Shift', 'Alt'] as const) await frame.getByRole('img', { name: '普通图' }).click({ modifiers: [modifier] });
  await settle(page);
  await expect(zoomed(page)).toHaveCount(0);
  for (const [name, title] of [['按钮里的图', '按钮收到'], ['页面处理的图', '页面收到']]) {
    await frame.getByRole('img', { name }).click();
    await expect(webTabs(page), name).toHaveText([title], slow);
    await settle(page);
    await expect(zoomed(page), name).toHaveCount(0);
  }
  // The same page's plain picture zooms, so none of the above was silent for want of a listener.
  await frame.getByRole('img', { name: '普通图' }).click();
  await expect(zoomed(page)).toBeVisible(slow);
  await page.keyboard.press('Escape');
  await expect(zoomed(page)).toHaveCount(0);
  await frame.getByRole('img', { name: '链接到别处的图' }).click();
  await expect(frame.getByRole('heading')).toHaveText('报告第二页', slow);
  await settle(page);
  await expect(zoomed(page)).toHaveCount(0);
});

test('a picture file in a tab zooms', async ({ page, request }) => {
  await openPictures(page, request, '');
  const address = tabOf(page, reportBase).getByLabel('网页地址');
  await address.fill('/files/work/report/shot.png');
  await address.press('Enter');
  const image = shownPage(page, reportBase).locator('img');
  await expect(image).toHaveJSProperty('naturalWidth', 1200, slow);
  await loaded(shownPage(page, reportBase));
  await image.click();
  await zoomsAndCloses(page, reportBase);
  await expect(address).toHaveValue('/files/work/report/shot.png');
});

test('only a shown static page zooms: not a dev page\'s picture, nor a forged message of another picture or a hidden tab', async ({ page, request }) => {
  /** A message from the frame page of `base`'s tab, whose origin the shown page shares. */
  const forge = async (base: string, src: string) => {
    const frame = page.frames().find(each => each.parentFrame() === page.mainFrame() && new URL(each.url()).searchParams.get('to')?.startsWith(`${base}/`));
    await frame!.evaluate(([src, home]) => parent.postMessage({ pf: 'web-tab', kind: 'image', src, name: 'x.png' }, home), [src, host]);
  };
  await openPictures(page, request, '<img src="shot.png" alt="普通图" width="300">');
  const svgData = `data:image/svg+xml;base64,${Buffer.from(svgPicture).toString('base64')}`;
  for (const src of [`${preview}/files/work/report/shot.png`, '/files/work/report/shot.png', svgData, 'data:text/html;base64,PGI+', 'javascript:1']) {
    await forge(reportBase, src);
  }
  await settle(page);
  await expect(zoomed(page)).toHaveCount(0);

  await (await openPorts(page, 2)).getByRole('button', { name: '在网页标签打开端口 5173' }).click();
  await expect(devPage(page, 5173).getByRole('heading')).toHaveText('fixture preview /preview/5173/', slow);
  await devFrame(page, 5173).evaluate(src => {
    const image = document.createElement('img');
    Object.assign(image, { src, alt: '开发页的图', width: 300 });
    document.body.append(image);
  }, pictureData);
  await devPage(page, 5173).getByRole('img', { name: '开发页的图' }).click();
  await forge('/preview/5173', pictureData);
  await expect(tabOf(page, reportBase)).toBeHidden();
  await forge(reportBase, pictureData);
  await settle(page);
  await expect(zoomed(page)).toHaveCount(0);

  // Shown again, the same message of the static page opens it.
  await webTabs(page).first().click();
  await expect(tabOf(page, reportBase)).toBeVisible();
  await forge(reportBase, pictureData);
  await expect(zoomed(page)).toBeVisible(slow);
});

test.describe('on a 390 px phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('「端口」 is at the drawer\'s foot, its rows name who started them and fit the screen, and a tap opens a new tab', async ({ page, request }) => {
    await reset(request, ports);
    await signIn(page);
    const dialog = await openPhonePorts(page, 2);
    const vite = dialog.getByRole('link', { name: '打开端口 5173 的预览' });
    await expect(vite).toBeVisible();
    await expect(vite).toContainText('work/app · Pi 历史');
    const box = (await vite.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(rail(page)).toBeHidden();
    await shoot(page, 'preview-390');
    await opensPreview(page, () => vite.tap(), '/preview/5173/');
  });

  test('ports the system handed out are one line, 其他 N 个, that opens and scrolls to its last row', async ({ page, request }) => {
    await reset(request, manyPorts);
    await signIn(page);
    const dialog = await openPhonePorts(page, 3);
    await expect(dialog.getByRole('list', { name: '可预览的端口' }).getByRole('listitem')).toHaveCount(3);
    await expect(rail(page)).toBeHidden();
    await shoot(page, 'ports-others-closed-390');
    await dialog.getByText('其他 412 个', { exact: true }).tap();
    await expect(dialog.getByRole('list', { name: '其他端口' }).getByRole('listitem')).toHaveCount(412);
    // The user's own ports keep their place above, and a long command is cut within the screen.
    const box = (await dialog.getByRole('link', { name: '打开端口 5173 的预览' }).boundingBox())!;
    const line = (await dialog.getByText('其他 412 个', { exact: true }).boundingBox())!;
    await shoot(page, 'ports-others-open-390');
    await expect(dialog.getByRole('link', { name: '打开端口 5173 的预览' })).toBeInViewport({ ratio: 1 });
    expect(box.y + box.height).toBeLessThanOrEqual(line.y);
    const copy = (await dialog.getByRole('button', { name: '复制端口 32768 的地址' }).boundingBox())!;
    expect(copy.x + copy.width).toBeLessThanOrEqual(390);
    await dialog.locator('.desktop-dialog-body').evaluate(body => { body.scrollTop = body.scrollHeight; });
    await expect(dialog.getByRole('link', { name: `打开端口 ${lastSystemPort} 的预览` })).toBeInViewport({ ratio: 1 });
  });

  /** The phone app around the page, by its bridge; `pressBack` is its back button. */
  async function inApp(page: Page, platform: 'android' | 'ios') {
    await page.addInitScript(([home, platform]) => {
      if (location.origin !== home || window !== window.top) return;
      const win = window as unknown as Record<string, unknown>;
      win.polyforgeClient = { platform, version: 'test', onBack(listener: () => boolean) { win.pressBack = listener; return () => {}; } };
    }, [host, platform]);
  }
  /** One press of the app's back button; true when the page handled it. */
  const pressBack = (page: Page) => page.evaluate(() => (window as unknown as { pressBack: () => boolean }).pressBack());

  const tab = (page: Page, name: string) => pane(page).getByRole('tab', { name, exact: true });
  const isShown = (page: Page, name: string) => expect(tab(page, name)).toHaveAttribute('aria-selected', 'true', slow);
  /** Signs in and opens the sessions Pi 历史 and Claude 历史, whose reply is `text`, Pi 历史 last. */
  async function openSessions(page: Page, request: APIRequestContext, text: string, origin = preview) {
    await reset(request, ports, [], [], origin);
    await page.route(/\/api\/sessions\/seed-(?:pi|claude)(?:\/context)?\?/, route => {
      const sessionId = /seed-\w+/.exec(route.request().url())![0];
      return route.fulfill({ json: { sessionId, context: {
        messages: [{ role: 'user', content: '报告在哪看？' }, { role: 'assistant', content: text }], entryIds: ['u', 'a'], hasMore: false,
      } } });
    });
    await signIn(page);
    for (const name of ['Claude 历史', 'Pi 历史']) {
      await page.getByRole('button', { name: '会话导航', exact: true }).click();
      await rail(page).getByRole('button', { name: new RegExp(`^${name}`) }).click();
      await expect(rail(page)).toBeHidden();
      await isShown(page, name);
    }
    await expect(thread(page).locator('a.session-preview-link').first()).toBeVisible(slow);
  }
  /** Opens the static page `name` names in the shown session's reply; its heading is `heading`. */
  async function openPage(page: Page, name: string, base: string, heading: string) {
    await expect(link(page, name).first()).toHaveAttribute('href', new RegExp(`^${preview}/files/`), slow);
    await link(page, name).first().tap();
    await expect(shownPage(page, base).getByRole('heading')).toHaveText(heading, slow);
  }
  /** The pages opened in a window of their own. */
  function popupsOf(page: Page) {
    const popups: string[] = [];
    page.context().on('page', opened => popups.push(opened.url()));
    return popups;
  }
  /** The layout a desktop left on the host: a 网页 tab for `open`'s page, shown. */
  async function leftByDesktop(page: Page, open: () => Promise<void>) {
    await page.setViewportSize({ width: 1100, height: 740 });
    await open();
    await page.waitForTimeout(600); // the layout saves 300 ms after a change
    await page.setViewportSize({ width: 390, height: 844 });
  }

  test('a reply\'s static page opens a 网页 tab on a phone', async ({ page, request }) => {
    put('report/shot.png', picture);
    put('report/index.html', '<!doctype html><title>测试报告</title><h1>测试报告 第 1 版</h1><img src="shot.png" alt="登录页" width="300">');
    await openSessions(page, request, filesReply);
    const popups = popupsOf(page);
    await openPage(page, '测试报告', reportBase, '测试报告 第 1 版');
    const report = tabOf(page, reportBase);
    const toolbar = report.locator('.web-tab-toolbar');
    await expect(toolbar.getByRole('button', { name: '在新窗口打开' })).toBeVisible();
    for (const width of [360, 390, 412]) {
      await page.setViewportSize({ width, height: 844 });
      const row = (await toolbar.boundingBox())!;
      expect(row.x + row.width, `${width}`).toBeLessThanOrEqual(width);
      expect(await toolbar.evaluate(element => element.scrollWidth - element.clientWidth), `${width}`).toBe(0);
      for (const button of await toolbar.getByRole('button').all()) {
        const box = (await button.boundingBox())!;
        expect(box.width, `${width}`).toBeGreaterThanOrEqual(44);
        expect(box.height, `${width}`).toBeGreaterThanOrEqual(36);
        expect(box.x + box.width, `${width}`).toBeLessThanOrEqual(width);
      }
    }
    expect(await toolbar.getByLabel('网页地址').evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    const frame = shownPage(page, reportBase);
    await loaded(frame);
    await frame.getByRole('img', { name: '登录页' }).tap();
    await expect(zoomed(page)).toBeVisible(slow);
    await zoomed(page).getByRole('button', { name: /^关闭/ }).tap();
    await expect(zoomed(page)).toHaveCount(0);
    await pane(page).getByRole('button', { name: '关闭 测试报告' }).tap();
    await expect(page.locator('.web-tab')).toHaveCount(0);
    await isShown(page, 'Pi 历史');
    expect(popups).toEqual([]);
  });

  test('in the Android app back closes the 网页 tab and shows the session it came from', async ({ page, request }) => {
    await inApp(page, 'android');
    await openSessions(page, request, filesReply);
    const popups = popupsOf(page);
    await openPage(page, '测试报告', reportBase, '测试报告 第 1 版');
    await expect(tabOf(page, reportBase).getByRole('button', { name: '在新窗口打开' })).toHaveCount(0);
    await isShown(page, '测试报告');
    await shoot(page, 'android-1-page');
    // The tab next to it is Pi 历史's: a page of the other session tells the two apart.
    expect(await pressBack(page)).toBe(true);
    await expect(page.locator('.web-tab')).toHaveCount(0);
    await isShown(page, 'Pi 历史');
    await tab(page, 'Claude 历史').tap();
    await openPage(page, '测试报告', reportBase, '测试报告 第 1 版');
    expect(await pressBack(page)).toBe(true);
    await expect(page.locator('.web-tab')).toHaveCount(0);
    await isShown(page, 'Claude 历史');
    await shoot(page, 'android-2-back');

    // Each session's own page: back from Claude 历史's shows Claude 历史, whatever was shown since.
    await openPage(page, '测试报告', reportBase, '测试报告 第 1 版');
    await tab(page, 'Pi 历史').tap();
    await openPage(page, '性能对比', compareBase, '性能对比');
    await webTabs(page).first().tap();
    await isShown(page, '测试报告');
    expect(await pressBack(page)).toBe(true);
    await expect(webTabs(page)).toHaveText(['性能 对比']);
    await isShown(page, 'Claude 历史');
    expect(await pressBack(page)).toBe(true);
    await expect(rail(page)).toBeVisible();
    expect(popups).toEqual([]);
  });

  test('a static page tapped before the port list is read waits in its tab, not in a browser', async ({ page, request }) => {
    await inApp(page, 'android');
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/preview/ports', async route => { await held; await route.continue(); });
    await openSessions(page, request, filesReply);
    const popups = popupsOf(page);
    await link(page, '测试报告').first().tap();
    await expect(tabOf(page, reportBase)).toContainText('正在读取主机的预览端口…', slow);
    release();
    await expect(shownPage(page, reportBase).getByRole('heading')).toHaveText('测试报告 第 1 版', slow);
    expect(popups).toEqual([]);
    expect(await pressBack(page)).toBe(true);
    await expect(page.locator('.web-tab')).toHaveCount(0);
    await isShown(page, 'Pi 历史');
  });

  test('turning a phone sideways and back keeps the 网页 tab\'s page', async ({ page, request }) => {
    await openSessions(page, request, filesReply);
    await openPage(page, '测试报告', reportBase, '测试报告 第 1 版');
    const html = shownPage(page, reportBase).locator('html');
    await html.evaluate(element => { element.dataset.mark = 'kept'; });
    const before = asked;
    for (const [width, height] of [[844, 390], [390, 844]]) {
      // The rail's 端口 of the other layout reads the list for itself.
      const read = page.waitForResponse('**/api/preview/ports');
      await page.setViewportSize({ width, height });
      await read;
      await settle(page);
      await expect(html, `${width}`).toHaveAttribute('data-mark', 'kept');
    }
    expect(asked).toBe(before);
  });

  test('back leaves a 网页 tab this visit did not open from a link', async ({ page, request }) => {
    await inApp(page, 'android');
    await openSessions(page, request, filesReply);
    await openPage(page, '测试报告', reportBase, '测试报告 第 1 版');
    await page.waitForTimeout(600); // the layout saves 300 ms after a change
    await page.reload();
    await expect(shownPage(page, reportBase).getByRole('heading')).toHaveText('测试报告 第 1 版', slow);
    await pressBack(page);
    await settle(page);
    await expect(webTabs(page)).toHaveCount(1);
    await expect(tabOf(page, reportBase)).toBeVisible();
  });

  test('on a phone a dev server\'s page keeps a page of its own', async ({ page, request }) => {
    await openSessions(page, request, reply);
    await leftByDesktop(page, async () => {
      await (await openPorts(page, 2)).getByRole('button', { name: '在网页标签打开端口 8080' }).click();
      await expect(devPage(page, 8080).getByRole('heading')).toHaveText('fixture preview /preview/8080/', slow);
    });
    await inApp(page, 'android');
    // The page knows the host's preview origin before the link is looked at.
    const read = page.waitForResponse('**/api/preview/ports');
    await page.reload();
    await read;
    const kept = webTab(page, 8080);
    await expect(kept.getByRole('link', { name: '打开网页' })).toHaveAttribute('href', '/preview/8080/', slow);
    await expect(kept).toContainText('这个网页在手机上要单独打开。');
    await settle(page);
    await expect(kept.locator('iframe')).toHaveCount(0);
    await tab(page, 'Pi 历史').tap();
    const first = thread(page).locator('a.session-preview-link').first();
    await expect(first).toHaveAttribute('href', '/preview/5173/', slow);
    await opensPreview(page, () => first.tap(), '/preview/5173/');
    await expect(webTabs(page)).toHaveCount(1);
  });

  test('the iPhone app opens no 网页 tab', async ({ page, request }) => {
    await openSessions(page, request, filesReply);
    await leftByDesktop(page, async () => {
      await link(page, '性能对比').click();
      await expect(shownPage(page, compareBase).getByRole('heading')).toHaveText('性能对比', slow);
    });
    await inApp(page, 'ios');
    const read = page.waitForResponse('**/api/preview/ports');
    await page.reload();
    await read;
    const kept = tabOf(page, compareBase);
    await expect(kept.getByRole('link', { name: '打开网页' })).toHaveAttribute('href', `${compareBase}/`, slow);
    await settle(page);
    await expect(kept.locator('iframe')).toHaveCount(0);
    await pressBack(page);
    await settle(page);
    await expect(kept).toBeVisible();
    await tab(page, 'Pi 历史').tap();
    const report = link(page, '测试报告').first();
    await expect(report).toBeVisible(slow);
    const [popup] = await Promise.all([page.context().waitForEvent('page'), report.tap()]);
    await expect(popup).toHaveURL(`${host}/files/work/report/`, slow);
    await popup.close();
    await expect(webTabs(page)).toHaveCount(1);
  });

  test('the Android app says what to do when the preview port is out of reach', async ({ page, request }) => {
    await inApp(page, 'android');
    await openSessions(page, request, filesReply, unanswered);
    await expect(link(page, '测试报告').first()).toHaveAttribute('href', `${unanswered}/files/work/report/`, slow);
    await link(page, '测试报告').first().tap();
    const report = tabOf(page, reportBase);
    await expect(report.getByRole('heading', { name: /^预览端口连不上/ })).toBeVisible(slow);
    await expect(report).toContainText('安卓应用用内置 Tailscale 连接时打不开，可在应用的「设置 → Tailscale 连接方式」改用手机上的 Tailscale App。');
    await expect(report.getByRole('button', { name: '重试' })).toBeVisible();
    await expect(report.getByRole('button', { name: '在新窗口打开' })).toHaveCount(0);
    await shoot(page, 'android-3-unreachable');
  });
});
