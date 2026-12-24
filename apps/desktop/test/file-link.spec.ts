// carries: apps/station/src/faces/files.ts, packages/ui/src/kit/FileLinks.tsx, packages/ui/src/kit/preview-link.ts, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/files/file-explorer.css, packages/ui/src/kit/file-link.ts, packages/ui/src/kit/SafeSessionMarkdown.tsx, packages/ui/src/kit/session-markdown.css, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-upload.ts, packages/ui/src/kit/open-in-files.ts, packages/files/src/files.ts, packages/ui/src/session/WebTab.tsx, packages/ui/src/kit/web-tab-context.ts
// A reply's file paths open in the files panel: inline code that reads as a path and a Markdown link to a
// local file are links named 「在文件浏览器中打开 X」; a click finds the file (the session directory, else the host's search
// by suffix) and opens it there at its line; several matches are offered, a miss and a path outside the workspace are
// said; web links stay web links. A path the session's workspace lacks is looked up in the host's other registered
// workspaces and opens there, the files panel marked 「来自工作空间 <名>」 (FILELINK2, the owner's osp-wx/gmi-ws case). Real
// file routes over real files (packages/files/src/files.ts); screenshots go to PF_FILELINK_SHOTS when it is set.
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readSessionFiles, searchSessionFiles, searchWorkspaces, workspacePlaceId } from '@polyforge/files';
import { createWww, download as transfer, serveFrame } from '../../station/src/faces/files.ts';
import { pageFailure } from '../../station/src/faces/http.ts';
import { HttpError } from '../../station/src/http.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

const shots = process.env.PF_FILELINK_SHOTS;
const cookie = 'pi_web_session=fixture.token';
let server: Server;
let origin: string;
let root: string;
let work: string;

/** The host's registered workspaces: the session's (work) and two more, as their folders lie on this disk. */
const places = () => [['work', 'work'], ['gmi-ws', 'gmi-ws'], ['alpha', 'alpha']].map(([folder, name]) =>
  ({ id: workspacePlaceId(join(root, folder)), name, path: join(root, folder) }));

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

/** Signs in and opens the Pi history session, whose one reply is `text` (`reply`). */
async function openReply(page: Page, { phone = false, text = reply, first = 'indexer/traits.rs' } = {}) {
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '源码从哪读起？' }, { role: 'assistant', content: text }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(fileLink(page, first)).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 860 } });
test.beforeAll(async () => {
  server = createFixture({ assets: fixtureAssets() });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', origin);
    // The session's routes read `work`; a registered workspace's place id (FILELINK2) reads that workspace's folder.
    const files = /^\/api\/sessions\/(seed-pi|workspace-[0-9a-f]{32})\/(files|file-preview|file-image|file-download|file-search|workspace-search)$/
      .exec(url.pathname);
    try {
      const cwd = files?.[1] === 'seed-pi' ? work : places().find(place => place.id === files?.[1])?.path;
      if (files && cwd) {
        // As station.ts: no-store on every answer (a cached one-byte read would skip the host).
        res.setHeader('cache-control', 'no-store');
        const verify = () => { if (!(req.headers.cookie ?? '').includes(cookie)) throw new HttpError(401, '主机登录已失效，请重新登录。', { accepted: false }); };
        verify();
        if (files[2] === 'file-download') {
          await transfer({ req, res, url, verify, principal: { kind: 'user' } }, root, cwd);
        } else if (files[2] === 'file-search') {
          json(res, await searchSessionFiles(root, cwd, url.search));
        } else if (files[2] === 'workspace-search') {
          json(res, await searchWorkspaces(root, places(), url.search, cwd));
        } else {
          json(res, await readSessionFiles(root, cwd, url.search, files[2] as 'files' | 'file-preview' | 'file-image'));
        }
        return;
      }
      fallback.call(server, req, res);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const { status, value } = pageFailure(error);
      json(res, value, status);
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
  // The other registered workspaces (FILELINK2): gmi-ws holds the repository the session's reply names.
  put('../gmi-ws/.repo/ieops-datachain/kv-indexer/Cargo.toml', '[package]\nname = "kv-indexer"\nversion = "0.1.0"\n');
  put('../gmi-ws/tools/shared.toml', 'gmi\n');
  put('../alpha/tools/shared.toml', 'alpha\n');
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

  // Nowhere in the host's workspaces (FILELINK2: the other workspaces are searched too).
  await fileLink(page, 'missing_file.rs').click();
  await expect(notice(page, '本主机的工作空间里都找不到 missing_file.rs。')).toBeVisible();
  await shoot(page, 'filelink-1280-missing');
  await notice(page, '本主机的工作空间里都找不到 missing_file.rs。').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.session-notices')).toBeEmpty();

  const tabsBefore = await explorer(page).getByRole('tab').count();
  await fileLink(page, '/etc/hosts').click();
  await expect(notice(page, '/etc/hosts 不在本主机的工作空间里，文件栏只打开工作空间里的文件。')).toBeVisible();
  await expect(explorer(page).getByRole('tab')).toHaveCount(tabsBefore);
});

/**
 * The owner's case (12-05): a session of osp-wx names `ieops-datachain/kv-indexer/Cargo.toml`, a file of the workspace
 * gmi-ws (its .repo), relatively and by its absolute path; another path lies in two other workspaces.
 */
const ownerReply = () => [
  '依赖在 `ieops-datachain/kv-indexer/Cargo.toml`，绝对路径是 `' + join(root, 'gmi-ws/.repo/ieops-datachain/kv-indexer/Cargo.toml') + ':2`。',
  '',
  '两边都有的配置：`tools/shared.toml`。',
].join('\n');
const originNote = (page: Page) => explorer(page).getByRole('note');

async function ownerCase(page: Page, phone: boolean) {
  const absolute = join(root, 'gmi-ws/.repo/ieops-datachain/kv-indexer/Cargo.toml');
  await openReply(page, { phone, text: ownerReply(), first: 'ieops-datachain/kv-indexer/Cargo.toml' });
  // Not in the session's workspace: found in gmi-ws, the files panel switching to it and saying so.
  await fileLink(page, 'ieops-datachain/kv-indexer/Cargo.toml')[phone ? 'tap' : 'click']();
  await expect(originNote(page)).toContainText('来自工作空间 gmi-ws');
  // A phone's files page has no tabs: the file's own header names it over its path (M-FILES).
  if (phone) await expect(explorer(page).getByRole('heading', { name: 'Cargo.toml', level: 2, exact: true })).toBeVisible();
  else await expect(tab(page, 'Cargo.toml')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page).locator(phone ? '.file-phone-title span' : '.file-view-path')).toHaveText('.repo/ieops-datachain/kv-indexer/Cargo.toml');
  await expect(fileView(page)).toContainText('name = "kv-indexer"');
  await expect(page.locator('.session-notices')).toBeEmpty();
  await shoot(page, `filelink2-${phone ? 390 : 1280}-other-workspace`);
  return absolute;
}

test('the owner\'s case: a path of another registered workspace opens there, marked, and the way back is the session\'s directory', async ({ page }) => {
  const absolute = await ownerCase(page, false);
  // 「插入草稿」 writes such a file's absolute path (the session rule for files outside the workspace).
  await fileView(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(page.locator('.session-composer textarea')).toHaveValue(`@${absolute} `);
  await originNote(page).getByRole('button', { name: '回到会话目录', exact: true }).click();
  await expect(originNote(page)).toHaveCount(0);
  await expect(explorer(page).getByRole('navigation', { name: '项目文件树' })).toContainText('scheduling');

  // Its absolute path with a line opens in gmi-ws too, at the line.
  await fileLink(page, `${absolute} 第 2 行`).click();
  await expect(originNote(page)).toContainText('来自工作空间 gmi-ws');
  await expect(tab(page, 'Cargo.toml')).toHaveAttribute('aria-selected', 'true');
  await expect(currentLine(page)).toHaveText('2');

  // In two other workspaces: both offered with their workspaces' names; the chosen one opens there.
  await fileLink(page, 'tools/shared.toml').click();
  const choices = page.getByRole('group', { name: '选择要打开的 tools/shared.toml', exact: true });
  await expect(choices).toContainText('本主机的工作空间里有 2 个 tools/shared.toml，选择要打开的：');
  await expect(choices.getByRole('button')).toHaveText(['gmi-ws tools/shared.toml', 'alpha tools/shared.toml', '取消']);
  await shoot(page, 'filelink2-1280-choose');
  await choices.getByRole('button', { name: 'alpha tools/shared.toml', exact: true }).click();
  await expect(originNote(page)).toContainText('来自工作空间 alpha');
  await expect(fileView(page)).toContainText('alpha');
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

/** A reply naming a page of the workspace's www/: relatively, by its absolute path, and as its /files/ address. */
const wwwReply = [
  '报告在 `www/report/index.html`，也就是 `/fixture/work/www/report/index.html`；网页地址 /files/work/report/ 。',
  '',
  '另有 `notes/www.md`。',
].join('\n');

/** The www/ paths open the /files/ page in a page of its own, no search and no 「找不到」; another path is as before. */
async function wwwCase(page: Page, phone: boolean) {
  await openReply(page, { phone, text: wwwReply, first: 'www/report/index.html' });
  for (const name of ['www/report/index.html', '/fixture/work/www/report/index.html']) {
    const popup = page.waitForEvent('popup');
    await fileLink(page, name)[phone ? 'tap' : 'click']();
    expect(new URL((await popup).url()).pathname).toBe('/files/work/report/index.html');
    await expect(page.locator('.session-notices')).toBeEmpty();
    await expect(explorer(page)).toBeHidden();
  }
  const address = thread(page).getByRole('link', { name: '/files/work/report/', exact: true });
  await expect(address).toHaveAttribute('target', '_blank');
  expect(new URL(await address.getAttribute('href') ?? '', origin).pathname).toBe('/files/work/report/');
  await shoot(page, `www-${phone ? 390 : 1280}-reply`);
  await fileLink(page, 'notes/www.md')[phone ? 'tap' : 'click']();
  await expect(notice(page, 'notes/www.md')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 390 : 1280);
}

test('on a host without a preview origin a path in the workspace\'s www/ opens its /files/ page, relative or absolute; other paths still open in the files panel', async ({ page }) => {
  await wwwCase(page, false);
});

test.describe('on a host with a preview origin', () => {
  const slow = { timeout: 20_000 };
  let previewServer: Server;
  let preview: string;
  test.beforeAll(async () => {
    // As the station's preview origin: the 网页 tab's frame page and the workspaces' www/.
    const www = createWww({ workspaces: () => places().filter(place => place.name !== 'alpha') });
    previewServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', preview);
      if (url.pathname.startsWith('/files/')) void www.serve(req, res, url, new URL(origin));
      else if (url.pathname.startsWith('/frame/')) serveFrame(req, res, url, new URL(origin));
      else res.writeHead(404).end();
    });
    previewServer.listen(0, '127.0.0.1');
    await once(previewServer, 'listening');
    const address = previewServer.address();
    if (!address || typeof address === 'string') throw new Error('Missing preview server port');
    preview = `http://127.0.0.1:${address.port}`;
  });
  test.afterAll(async () => { await new Promise(resolve => previewServer?.close(resolve)); });

  test('a path in a workspace\'s www/ opens in a 网页 tab, ⌘/Ctrl- or Shift-clicked in a page of its own, as a PDF does', async ({ page }) => {
    for (const [path, text] of [['www/report/index.html', '<!doctype html><title>测试报告</title><h1>测试报告</h1>'], ['www/plan.pdf', '%PDF-1.4'],
      ['../gmi-ws/www/other.html', '<!doctype html><title>别处的页</title><h1>别处的页</h1>']]) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    expect((await page.request.post(`${origin}/__fixture/reset`, { data: { previewPorts: [], previewOrigin: preview } })).ok()).toBe(true);
    const elsewhere = join(root, 'gmi-ws/www/other.html');
    await openReply(page, { text: `报告 \`www/report/index.html\`，也就是 \`/fixture/work/www/report/index.html\`；网页地址 /files/work/report/ 。计划 \`www/plan.pdf\`，别处 \`${elsewhere}\`。`,
      first: 'www/report/index.html' });
    // The page knows the preview origin: 网页 tabs open.
    await expect(thread(page).getByRole('link', { name: '/files/work/report/', exact: true })).toHaveAttribute('href', `${preview}/files/work/report/`, slow);
    const popups: string[] = [];
    page.context().on('page', opened => popups.push(opened.url()));
    const webTabs = page.locator('.pane-tab[data-kind="web"]').getByRole('tab');
    const shown = (base: string) => page.frameLocator(`.web-tab[data-base="${base}"] iframe`).frameLocator('iframe').getByRole('heading');
    const back = () => page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
    for (const name of ['www/report/index.html', '/fixture/work/www/report/index.html']) {
      await fileLink(page, name).click();
      await expect(shown('/files/work/report')).toHaveText('测试报告', slow);
      await expect(webTabs).toHaveText(['测试报告'], slow);
      await expect(page.locator('.web-tab:not([hidden])').getByLabel('网页地址')).toHaveValue('/files/work/report/index.html', slow);
      await back();
      await expect(fileLink(page, name)).toBeVisible(slow);
    }
    // Another registered workspace's, found by the host.
    await fileLink(page, elsewhere).click();
    await expect(shown('/files/gmi-ws/other.html')).toHaveText('别处的页', slow);
    await expect(webTabs).toHaveText(['测试报告', '别处的页'], slow);
    await back();
    expect(popups).toEqual([]);
    for (const [name, path, modifiers] of [['www/report/index.html', '/files/work/report/index.html', ['ControlOrMeta']],
      ['www/report/index.html', '/files/work/report/index.html', ['Shift']], ['www/plan.pdf', '/files/work/plan.pdf', []]] as const) {
      const [popup] = await Promise.all([page.context().waitForEvent('page'), fileLink(page, name).click({ modifiers: [...modifiers] })]);
      await expect.poll(() => new URL(popup.url()).pathname, slow).toBe(path);
      await popup.close();
    }
    await expect(webTabs).toHaveCount(2);
    await expect(explorer(page)).toBeHidden();
    await expect(page.locator('.session-notices')).toBeEmpty();
  });
});

test.describe('phone app 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  // The phone apps have the files panel too (dev.30 M-NAV): a reply's path opens it over the conversation at its line,
  // and the app's back closes it again.
  test('in the phone apps a reply\'s path opens the files panel at its line, and back returns to the reply', async ({ page }) => {
    // The Android app's bridge (mobile-shell.ts): the page runs in the app's WebView.
    await page.addInitScript(() => Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.1.0-test',
      onBack(listener: () => boolean) {
        (window as unknown as { __pfBack?: () => boolean }).__pfBack = listener;
        return () => undefined;
      },
    }) }));
    await openReply(page, { phone: true });
    await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
    await fileLink(page, 'scheduling/selector/reference.rs 第 3 行').tap();
    await expect(explorer(page)).toBeVisible();
    // The phone's files page (M-FILES): the file under its own header; back leaves it for the reply, not the tree.
    await expect(explorer(page).getByRole('heading', { name: 'reference.rs', level: 2, exact: true })).toBeVisible();
    await expect(currentLine(page)).toHaveText('3');
    expect((await explorer(page).boundingBox())!.width).toBe(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, 'filelink-app-390-opened');
    expect(await page.evaluate(() => (window as unknown as { __pfBack: () => boolean }).__pfBack())).toBe(true);
    await expect(explorer(page)).toBeHidden();
    await expect(fileLink(page, 'scheduling/selector/reference.rs 第 3 行')).toBeVisible();
    // Opened again from the top bar, the file's 返回文件列表 goes to the tree, and back from a file then does too.
    await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
    await explorer(page).getByRole('button', { name: '返回文件列表', exact: true }).tap();
    await expect(explorer(page).getByRole('navigation', { name: '项目文件树' })).toBeVisible();
    await explorer(page).getByRole('navigation', { name: '项目文件树' }).getByRole('button', { name: 'reference.rs', exact: true }).tap();
    expect(await page.evaluate(() => (window as unknown as { __pfBack: () => boolean }).__pfBack())).toBe(true);
    await expect(explorer(page).getByRole('navigation', { name: '项目文件树' })).toBeVisible();
  });
});

test.describe('phone 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('a file link on a phone opens the side panel on the file', async ({ page }) => {
    await openReply(page, { phone: true });
    await shoot(page, 'filelink-390-reply');
    await fileLink(page, 'scheduling/selector/reference.rs 第 3 行').tap();
    await expect(explorer(page)).toBeVisible();
    await expect(explorer(page).getByRole('heading', { name: 'reference.rs', level: 2, exact: true })).toBeVisible();
    await expect(currentLine(page)).toHaveText('3');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, 'filelink-390-opened');
  });

  test('a path of another registered workspace opens there on a phone too, marked', async ({ page }) => {
    await ownerCase(page, true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test('a www/ path opens its /files/ page on a phone too', async ({ page }) => {
    await wwwCase(page, true);
  });
});
