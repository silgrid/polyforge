// carries: apps/client/src/renderer/FileLinks.tsx, apps/client/src/renderer/file-link.ts, apps/client/src/renderer/SafeSessionMarkdown.tsx, apps/client/src/renderer/session-markdown.css, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-view.css, apps/client/src/renderer/session-upload.ts, apps/client/src/renderer/open-in-files.ts, apps/workstation/service/files.ts
// A reply's file paths open in the files panel (owner 12-04): inline code that reads as a path and a Markdown link to a
// local file are links named 「在文件浏览器中打开 X」; a click finds the file (the session directory, else the host's search
// by suffix) and opens it there at its line; several matches are offered, a miss and a path outside the workspace are
// said; web links stay web links. Real file routes over real files (workstation/service/files.ts); screenshots go to
// PF_FILELINK_SHOTS when it is set.
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { readSessionFiles, searchSessionFiles, sessionFileDownload } from '../../workstation/service/files.ts';
import { HttpError } from '../../workstation/service/http.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

const shots = process.env.PF_FILELINK_SHOTS;
const cookie = 'pi_web_session=fixture.token';
let server: Server;
let origin: string;
let root: string;
let work: string;

const reply = [
  '按这条线读源码：`indexer/traits.rs` 看 `apply_event`，→ `scheduling/selector/reference.rs:3` 看评分 → `routing_host.rs` 看派发。',
  '',
  '另见 [说明文档](docs/guide.md#L3)、[网页](https://example.com/docs)、`missing_file.rs` 与 [系统文件](/etc/hosts)。',
  '',
  '上游同一文件：[`indexer/traits.rs`](https://github.com/ai-dynamo/dynamo/blob/main/lib/kv_router/indexer/traits.rs#L7)。',
].join('\n');

const thread = (page: Page) => page.getByRole('region', { name: '会话历史', exact: true });
const fileLink = (page: Page, name: string) => thread(page).getByRole('button', { name: `在文件浏览器中打开 ${name}`, exact: true });
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const tab = (page: Page, name: string) => explorer(page).getByRole('tablist', { name: '文件标签', exact: true }).getByRole('tab', { name, exact: true });
const fileView = (page: Page) => explorer(page).locator('.file-view');
const currentLine = (page: Page) => fileView(page).locator('.file-code-gutter [data-current-line]');
const notice = (page: Page, text: string) => page.locator('.session-notices').getByRole('alert').filter({ hasText: text });

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

/** Signs in and opens the Pi history session, whose one reply is `reply`. */
async function openReply(page: Page, { phone = false } = {}) {
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '源码从哪读起？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(fileLink(page, 'indexer/traits.rs')).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 860 } });
test.beforeAll(async ({}, info) => {
  test.setTimeout(180_000);
  const assets = join(info.project.outputDir, 'file-link-fixture', 'assets');
  await build({ configFile: false, root: resolve('src/renderer'), base: './', logLevel: 'warn', build: { outDir: assets, emptyOutDir: true },
    plugins: [react()] });
  server = createFixture({ assets });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', origin);
    const files = /^\/api\/sessions\/seed-pi\/(files|file-preview|file-image|file-download|file-search)$/.exec(url.pathname);
    try {
      if (files) {
        const verify = () => { if (!(req.headers.cookie ?? '').includes(cookie)) throw new HttpError(401, '主机登录已失效，请重新登录。', { accepted: false }); };
        verify();
        if (files[1] === 'file-download') {
          await sessionFileDownload(root, () => ({ cwd: work }))(req, res, url, { token: 'fixture', verify, origin: new URL(origin) });
        } else if (files[1] === 'file-search') {
          json(res, await searchSessionFiles(root, work, url.search));
        } else {
          json(res, await readSessionFiles(root, work, url.search, files[1] as 'files' | 'file-preview' | 'file-image'));
        }
        return;
      }
      fallback.call(server, req, res);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      json(res, { error: error instanceof Error ? error.message : 'Fixture failed.', ...(error instanceof HttpError ? error.extra : {}) },
        error instanceof HttpError ? error.status : 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

test.beforeEach(async ({ page }) => {
  root = mkdtempSync(join(tmpdir(), 'pf-file-link-'));
  work = join(root, 'work');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const lines = (name: string, count: number) => Array.from({ length: count }, (_, index) => `// ${name} 第 ${index + 1} 行`).join('\n');
  put('scheduling/selector/reference.rs', lines('reference.rs', 40));
  put('lib/kv_router/indexer/traits.rs', lines('traits.rs', 30));
  put('a/routing_host.rs', lines('a/routing_host.rs', 5));
  put('b/routing_host.rs', lines('b/routing_host.rs', 5));
  put('docs/guide.md', '# 指南\n\n第三行说明。\n\n第五行。\n');
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test.afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test('a path with a line opens in the files panel at that line; a Markdown file link too', async ({ page }) => {
  await openReply(page);
  await expect(explorer(page)).toBeHidden();
  await shoot(page, 'filelink-1280-reply');
  // Code that is not a path, and a web link, are what they were.
  await expect(thread(page).locator('code', { hasText: 'apply_event' })).toHaveCount(1);
  await expect(thread(page).getByRole('button', { name: /apply_event/ })).toHaveCount(0);
  const web = thread(page).getByRole('link', { name: '网页', exact: true });
  await expect(web).toHaveAttribute('href', 'https://example.com/docs');
  await expect(web).toHaveAttribute('target', '_blank');
  await expect(thread(page).getByRole('button', { name: /example\.com/ })).toHaveCount(0);

  const reference = fileLink(page, 'scheduling/selector/reference.rs 第 3 行');
  await expect(reference).toHaveAttribute('title', '在文件浏览器中打开 scheduling/selector/reference.rs 第 3 行');
  await reference.click();
  await expect(tab(page, 'reference.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(currentLine(page)).toHaveText('3');
  await expect(fileView(page).locator('.file-code-line-mark')).toBeInViewport();
  await expect(page.locator('.session-notices')).toBeEmpty();
  await shoot(page, 'filelink-1280-opened-line');

  // A Markdown link to a file, its line in a #L fragment; reached from the keyboard.
  const guide = fileLink(page, 'docs/guide.md 第 3 行');
  await expect(guide).toHaveText('说明文档');
  await guide.focus();
  await page.keyboard.press('Enter');
  await expect(tab(page, 'guide.md')).toHaveAttribute('aria-selected', 'true');
  await expect(currentLine(page)).toHaveText('3');
});

test('a path not where it says opens its one match, offers several, and says a miss or an outside path', async ({ page }) => {
  await openReply(page);
  // indexer/traits.rs is not in the session directory: the host's search finds lib/kv_router/indexer/traits.rs.
  await fileLink(page, 'indexer/traits.rs').click();
  await expect(tab(page, 'traits.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page).locator('.file-view-path')).toHaveText('lib/kv_router/indexer/traits.rs');

  // Two routing_host.rs: a choice above the composer, the first one focused; Esc cancels it.
  await fileLink(page, 'routing_host.rs').click();
  const choices = page.getByRole('group', { name: '选择要打开的 routing_host.rs', exact: true });
  await expect(choices).toContainText('工作空间里有 2 个 routing_host.rs，选择要打开的：');
  await expect(choices.getByRole('button', { name: 'a/routing_host.rs', exact: true })).toBeFocused();
  await shoot(page, 'filelink-1280-choose');
  await page.keyboard.press('Escape');
  await expect(choices).toHaveCount(0);
  await fileLink(page, 'routing_host.rs').click();
  await choices.getByRole('button', { name: 'b/routing_host.rs', exact: true }).click();
  await expect(choices).toHaveCount(0);
  await expect(tab(page, 'routing_host.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page).locator('.file-view-path')).toHaveText('b/routing_host.rs');

  await fileLink(page, 'missing_file.rs').click();
  await expect(notice(page, '工作空间里找不到 missing_file.rs。')).toBeVisible();
  await shoot(page, 'filelink-1280-missing');
  await notice(page, '工作空间里找不到 missing_file.rs。').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.session-notices')).toBeEmpty();

  const tabsBefore = await explorer(page).getByRole('tab').count();
  await fileLink(page, '/etc/hosts').click();
  await expect(notice(page, '/etc/hosts 不在工作空间内，未打开。')).toBeVisible();
  await expect(explorer(page).getByRole('tab')).toHaveCount(tabsBefore);
});

test('a web link to a repository file still opens the page; the icon after it opens the workspace\'s copy at its line', async ({ page }) => {
  await openReply(page);
  const upstream = thread(page).getByRole('link', { name: 'indexer/traits.rs', exact: true });
  await expect(upstream).toHaveAttribute('href', 'https://github.com/ai-dynamo/dynamo/blob/main/lib/kv_router/indexer/traits.rs#L7');
  await expect(upstream).toHaveAttribute('target', '_blank');
  const icon = fileLink(page, 'lib/kv_router/indexer/traits.rs 第 7 行');
  // Only that link has one: a link to a page (网页) has none.
  await expect(thread(page).locator('.session-file-link-icon')).toHaveCount(1);
  await expect(icon).toHaveAttribute('title', '在文件浏览器中打开 lib/kv_router/indexer/traits.rs 第 7 行');
  // The icon sits right after the link, on its line.
  const [linkBox, iconBox] = [await upstream.boundingBox(), await icon.boundingBox()];
  expect(Math.abs(iconBox!.x - (linkBox!.x + linkBox!.width))).toBeLessThan(8);
  expect(iconBox!.height).toBeLessThanOrEqual(22);
  await shoot(page, 'uifix-1280-web-link-icon');
  await icon.click();
  await expect(tab(page, 'traits.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page).locator('.file-view-path')).toHaveText('lib/kv_router/indexer/traits.rs');
  await expect(currentLine(page)).toHaveText('7');
});

test('in the phone apps, which have no files panel, a reply\'s paths stay text', async ({ page }) => {
  // The Android app's bridge (mobile-shell.ts): the page runs in the app's WebView.
  await page.addInitScript(() => Object.defineProperty(window, 'polyforgeClient', {
    value: Object.freeze({ platform: 'android', version: '0.1.0-test' }) }));
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '源码从哪读起？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const navigation = page.getByRole('button', { name: '会话导航', exact: true });
  if (await navigation.isVisible()) await navigation.click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(thread(page).locator('code', { hasText: 'indexer/traits.rs' }).first()).toBeVisible();
  // No icon after a web link to a repository file either.
  await expect(thread(page).getByRole('link', { name: 'indexer/traits.rs', exact: true })).toBeVisible();
  await expect(thread(page).locator('.session-file-link-icon')).toHaveCount(0);
  await expect(thread(page).getByRole('button', { name: /在文件浏览器中打开/ })).toHaveCount(0);
  // The Markdown file link is its text, as before.
  await expect(thread(page).locator('p', { hasText: '另见' })).toContainText('另见 说明文档、网页、missing_file.rs 与 系统文件。');
  await expect(thread(page).getByRole('link', { name: '网页', exact: true })).toHaveAttribute('href', 'https://example.com/docs');
});

test.describe('phone 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('a file link on a phone opens the side panel on the file', async ({ page }) => {
    await openReply(page, { phone: true });
    await shoot(page, 'filelink-390-reply');
    await fileLink(page, 'scheduling/selector/reference.rs 第 3 行').tap();
    await expect(explorer(page)).toBeVisible();
    await expect(tab(page, 'reference.rs')).toHaveAttribute('aria-selected', 'true');
    await expect(currentLine(page)).toHaveText('3');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, 'filelink-390-opened');
  });
});
