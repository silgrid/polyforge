// carries: apps/station/src/faces/files.ts, packages/ui/src/kit/FileLinks.tsx, packages/ui/src/kit/preview-link.ts, packages/ui/src/files/FileTree.tsx, packages/ui/src/files/FileTreePopover.tsx, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, apps/desktop/src/renderer/useDesktopFiles.ts, apps/desktop/src/renderer/pages/DesktopFiles.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/files/file-explorer.css, packages/ui/src/kit/file-link.ts, packages/ui/src/kit/SafeSessionMarkdown.tsx, packages/ui/src/kit/session-markdown.css, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/file-links.css, packages/ui/src/kit/session-upload.ts, packages/ui/src/kit/open-in-files.ts, packages/files/src/files.ts, packages/ui/src/session/WebTab.tsx, packages/ui/src/kit/web-tab-context.ts
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createWww, serveFrame } from '../../station/src/faces/files.ts';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { fileHost } from './file-host-fixture.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { placeId } from './fixture.mjs';
import { signIn } from './page-fixture.ts';

const shots = process.env.PF_FILELINK_SHOTS;
const places = () => [['work', 'work'], ['gmi-ws', 'gmi-ws'], ['alpha', 'alpha']].map(([folder, name]) =>
  ({ id: placeId(join(host.root, folder)), name, path: join(host.root, folder) }));
const host = fileHost({ places });

const reply = [
  '按这条线读源码：`indexer/traits.rs` 看 `apply_event`，→ `scheduling/selector/reference.rs:3` 看评分 → `routing_host.rs` 看派发。',
  '',
  '另见 [说明文档](docs/guide.md#L3)、[目录](scheduling/selector)、[网页](https://example.com/docs)、`missing_file.rs` 与 [系统文件](/etc/hosts)。',
  '',
  '上游同一文件：[`indexer/traits.rs`](https://github.com/ai-dynamo/dynamo/blob/main/lib/kv_router/indexer/traits.rs#L7)。',
].join('\n');

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const thread = (page: Page) => page.getByRole('region', { name: '会话历史', exact: true });
const fileLink = (page: Page, name: string) => thread(page).getByRole('button', { name: `在文件浏览器中打开 ${name}`, exact: true });
const popover = (page: Page) => page.getByRole('dialog', { name: '文件', exact: true });
const fileButton = (page: Page) => rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true });
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const paneTab = (page: Page, name: string) => selected(page).locator('.pane-tab[data-kind="file"]').getByRole('tab', { name, exact: true });
const paneView = (page: Page) => selected(page).locator('.file-view');
const paneCurrentLine = (page: Page) => paneView(page).locator('.file-code-gutter [data-current-line]');
const fileView = (page: Page) => explorer(page).locator('.file-view');
const currentLine = (page: Page) => fileView(page).locator('.file-code-gutter [data-current-line]');
const notice = (page: Page, text: string) => page.locator('.session-notices').getByRole('alert').filter({ hasText: text });
const backToSession = (page: Page) => selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

async function openReply(page: Page, { phone = false, text = reply, first = 'indexer/traits.rs' } = {}) {
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '源码从哪读起？' }, { role: 'assistant', content: text }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page, host);
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(fileLink(page, first)).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 860 } });
test.beforeEach(async ({ page }) => {
  const lines = (name: string, count: number) => Array.from({ length: count }, (_, index) => `// ${name} 第 ${index + 1} 行`).join('\n');
  host.put('scheduling/selector/reference.rs', lines('reference.rs', 40));
  host.put('lib/kv_router/indexer/traits.rs', lines('traits.rs', 30));
  host.put('a/routing_host.rs', lines('a/routing_host.rs', 5));
  host.put('b/routing_host.rs', lines('b/routing_host.rs', 5));
  host.put('docs/guide.md', '# 指南\n\n第三行说明。\n\n第五行。\n');
  host.put('../gmi-ws/.repo/ieops-datachain/kv-indexer/Cargo.toml', '[package]\nname = "kv-indexer"\nversion = "0.1.0"\n');
  host.put('../gmi-ws/tools/shared.toml', 'gmi\n');
  host.put('../alpha/tools/shared.toml', 'alpha\n');
  await host.reset(page);
});

test('a path with a line opens in a pane file tab at that line; a directory link opens and reveals in the floating tree even before it mounted', async ({ page }) => {
  await openReply(page);
  await expect(popover(page)).toHaveCount(0);
  await shoot(page, 'filelink-1280-reply');
  await expect(thread(page).locator('code', { hasText: 'apply_event' })).toHaveCount(1);
  const link = fileLink(page, 'indexer/traits.rs');
  await expect(link).toHaveCSS('text-decoration-line', 'none');
  await link.hover();
  await expect(link).toHaveCSS('text-decoration-line', 'underline');
  await expect(thread(page).getByRole('button', { name: /apply_event/ })).toHaveCount(0);
  const web = thread(page).getByRole('link', { name: '网页', exact: true });
  await expect(web).toHaveAttribute('href', 'https://example.com/docs');
  await expect(web).toHaveAttribute('target', '_blank');
  await expect(thread(page).getByRole('button', { name: /example\.com/ })).toHaveCount(0);

  await fileLink(page, 'scheduling/selector').click();
  await expect(popover(page)).toBeVisible();
  await expect(popover(page).getByRole('button', { name: 'scheduling', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(popover(page).getByRole('button', { name: 'selector', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(popover(page).getByRole('button', { name: 'selector', exact: true })).toBeInViewport();
  await expect(popover(page).getByRole('button', { name: 'reference.rs', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  const reference = fileLink(page, 'scheduling/selector/reference.rs 第 3 行');
  await expect(reference).toHaveAttribute('title', '在文件浏览器中打开 scheduling/selector/reference.rs 第 3 行');
  await reference.click();
  await expect(paneTab(page, 'reference.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(paneCurrentLine(page)).toHaveText('3');
  await expect(paneView(page).locator('.file-code-line-mark')).toBeInViewport();
  await shoot(page, 'filelink-1280-opened-line');

  await fileButton(page).click();
  await expect(popover(page).getByRole('button', { name: 'scheduling', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(popover(page).getByRole('button', { name: 'selector', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(popover(page).getByRole('button', { name: 'reference.rs', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(popover(page).getByRole('button', { name: 'reference.rs', exact: true })).toBeInViewport();
  await page.keyboard.press('Escape');

  await backToSession(page);
  await expect(page.locator('.session-notices')).toBeEmpty();
  const guide = fileLink(page, 'docs/guide.md 第 3 行');
  await expect(guide).toHaveText('说明文档');
  await guide.focus();
  await page.keyboard.press('Enter');
  await expect(paneTab(page, 'guide.md')).toHaveAttribute('aria-selected', 'true');
  await expect(paneCurrentLine(page)).toHaveText('3');
});

test('a path not where it says opens its one match, offers several, and says a miss or an outside path', async ({ page }) => {
  await openReply(page);
  await fileLink(page, 'indexer/traits.rs').click();
  await expect(paneTab(page, 'traits.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(paneView(page).locator('.file-view-path')).toHaveText('work/lib/kv_router/indexer/traits.rs');

  await backToSession(page);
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
  await expect(paneTab(page, 'routing_host.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(paneView(page).locator('.file-view-path')).toHaveText('work/b/routing_host.rs');

  await backToSession(page);
  await fileLink(page, 'missing_file.rs').click();
  await expect(notice(page, '本主机的工作空间里都找不到 missing_file.rs。')).toBeVisible();
  await shoot(page, 'filelink-1280-missing');
  await notice(page, '本主机的工作空间里都找不到 missing_file.rs。').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.session-notices')).toBeEmpty();

  const tabsBefore = await selected(page).locator('.pane-tab[data-kind="file"]').count();
  await fileLink(page, '/etc/hosts').click();
  await expect(notice(page, '/etc/hosts 不在本主机的工作空间里，文件栏只打开工作空间里的文件。')).toBeVisible();
  await expect(selected(page).locator('.pane-tab[data-kind="file"]')).toHaveCount(tabsBefore);
});

const ownerReply = () => [
  '依赖在 `ieops-datachain/kv-indexer/Cargo.toml`，绝对路径是 `' + join(host.root, 'gmi-ws/.repo/ieops-datachain/kv-indexer/Cargo.toml') + ':2`。',
  '',
  '两边都有的配置：`tools/shared.toml`。',
].join('\n');
const popTreeRow = (page: Page, path: string) => popover(page).locator(`.file-explorer-row[title="${join(host.root, path)}"]`);

test('a link into another workspace opens a file tab even if this page has not read that workspace yet', async ({ page }) => {
  const cargo = 'gmi-ws/.repo/ieops-datachain/kv-indexer/Cargo.toml', absolute = join(host.root, cargo);
  await host.reset(page, { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: join(host.root, 'alpha'), name: 'alpha', bindings: [] }],
    directories: [join(host.root, 'gmi-ws')] } });
  await openReply(page, { text: ownerReply(), first: 'ieops-datachain/kv-indexer/Cargo.toml' });
  await fileButton(page).click();
  await expect(popTreeRow(page, 'alpha')).toBeVisible();
  await page.keyboard.press('Escape');
  expect((await page.request.post(`${host.origin}/api/workspaces/register`, { headers: { origin: host.origin }, data: { path: join(host.root, 'gmi-ws') } })).ok()).toBe(true);
  await fileLink(page, 'ieops-datachain/kv-indexer/Cargo.toml').click();
  await expect(paneTab(page, 'Cargo.toml')).toHaveAttribute('aria-selected', 'true');
  await expect(paneView(page).locator('.file-view-path')).toHaveText('gmi-ws/.repo/ieops-datachain/kv-indexer/Cargo.toml');
  await expect(paneView(page)).toContainText('name = "kv-indexer"');
  await fileButton(page).click();
  await expect(popTreeRow(page, cargo)).toHaveAttribute('aria-current', 'true');
  await expect(popTreeRow(page, cargo)).toBeInViewport();
  await expect(popTreeRow(page, 'alpha')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');
  await shoot(page, 'filelink2-1280-other-workspace');
  await paneView(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await backToSession(page);
  await expect(page.locator('.session-notices')).toBeEmpty();
  await expect(page.locator('.session-composer textarea')).toHaveValue(`@${absolute} `);

  await fileLink(page, `${absolute} 第 2 行`).click();
  await expect(paneTab(page, 'Cargo.toml')).toHaveAttribute('aria-selected', 'true');
  await expect(paneCurrentLine(page)).toHaveText('2');

  await backToSession(page);
  await fileLink(page, 'tools/shared.toml').click();
  const choices = page.getByRole('group', { name: '选择要打开的 tools/shared.toml', exact: true });
  await expect(choices).toContainText('本主机的工作空间里有 2 个 tools/shared.toml，选择要打开的：');
  await expect(choices.getByRole('button')).toHaveText(['gmi-ws tools/shared.toml', 'alpha tools/shared.toml', '取消']);
  await shoot(page, 'filelink2-1280-choose');
  await choices.getByRole('button', { name: 'alpha tools/shared.toml', exact: true }).click();
  await expect(paneTab(page, 'shared.toml')).toHaveAttribute('aria-selected', 'true');
  await expect(paneView(page).locator('.file-view-path')).toHaveText('alpha/tools/shared.toml');
  await expect(paneView(page)).toContainText('alpha');
  await fileButton(page).click();
  await expect(popTreeRow(page, 'alpha/tools/shared.toml')).toHaveAttribute('aria-current', 'true');
  await expect(popTreeRow(page, 'alpha/tools/shared.toml')).toBeInViewport();
  await page.keyboard.press('Escape');
});

test('a web link to a repository file still opens the page; the icon after it opens the workspace\'s copy at its line', async ({ page }) => {
  await openReply(page);
  const upstream = thread(page).getByRole('link', { name: 'indexer/traits.rs', exact: true });
  await expect(upstream).toHaveAttribute('href', 'https://github.com/ai-dynamo/dynamo/blob/main/lib/kv_router/indexer/traits.rs#L7');
  await expect(upstream).toHaveAttribute('target', '_blank');
  const icon = fileLink(page, 'lib/kv_router/indexer/traits.rs 第 7 行');
  await expect(thread(page).locator('.session-file-link-icon')).toHaveCount(1);
  await expect(icon).toHaveAttribute('title', '在文件浏览器中打开 lib/kv_router/indexer/traits.rs 第 7 行');
  const [linkBox, iconBox] = [await upstream.boundingBox(), await icon.boundingBox()];
  expect(Math.abs(iconBox!.x - (linkBox!.x + linkBox!.width))).toBeLessThan(8);
  expect(iconBox!.height).toBeLessThanOrEqual(22);
  await shoot(page, 'uifix-1280-web-link-icon');
  await icon.click();
  await expect(paneTab(page, 'traits.rs')).toHaveAttribute('aria-selected', 'true');
  await expect(paneView(page).locator('.file-view-path')).toHaveText('work/lib/kv_router/indexer/traits.rs');
  await expect(paneCurrentLine(page)).toHaveText('7');
});

const wwwReply = [
  '报告在 `www/report/index.html`，也就是 `/fixture/work/www/report/index.html`；网页地址 /files/work/report/ 。',
  '',
  '另有 `notes/www.md`。',
].join('\n');

test('on a host without a preview origin a path in the workspace\'s www/ opens its /files/ page, relative or absolute; other paths still open in the files panel', async ({ page }) => {
  await openReply(page, { text: wwwReply, first: 'www/report/index.html' });
  for (const name of ['www/report/index.html', '/fixture/work/www/report/index.html']) {
    const popup = page.waitForEvent('popup');
    await fileLink(page, name).click();
    expect(new URL((await popup).url()).pathname).toBe('/files/work/report/index.html');
    await expect(page.locator('.session-notices')).toBeEmpty();
    await expect(selected(page).locator('.pane-tab[data-kind="file"]')).toHaveCount(0);
  }
  const address = thread(page).getByRole('link', { name: '/files/work/report/', exact: true });
  await expect(address).toHaveAttribute('target', '_blank');
  expect(new URL(await address.getAttribute('href') ?? '', host.origin).pathname).toBe('/files/work/report/');
  await shoot(page, 'www-1280-reply');
  await fileLink(page, 'notes/www.md').click();
  await expect(notice(page, 'notes/www.md')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
});

test.describe('on a host with a preview origin', () => {
  const slow = { timeout: 20_000 };
  let previewServer: Server;
  let preview: string;
  test.beforeAll(async () => {
    const www = createWww({ workspaces: () => places().filter(place => place.name !== 'alpha') });
    previewServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', preview);
      if (url.pathname.startsWith('/files/')) void www.serve(req, res, url, new URL(host.origin));
      else if (url.pathname.startsWith('/frame/')) serveFrame(req, res, url, new URL(host.origin));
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
      host.put(path, text);
    }
    await host.reset(page, { previewPorts: [], previewOrigin: preview });
    const elsewhere = join(host.root, 'gmi-ws/www/other.html');
    await openReply(page, { text: `报告 \`www/report/index.html\`，也就是 \`/fixture/work/www/report/index.html\`；网页地址 /files/work/report/ 。计划 \`www/plan.pdf\`，别处 \`${elsewhere}\`。`,
      first: 'www/report/index.html' });
    await expect(thread(page).getByRole('link', { name: '/files/work/report/', exact: true })).toHaveAttribute('href', `${preview}/files/work/report/`, slow);
    const popups: string[] = [];
    page.context().on('page', opened => popups.push(opened.url()));
    const webTabs = page.locator('.pane-tab[data-kind="web"]').getByRole('tab');
    const shown = (base: string) => page.frameLocator(`.web-tab[data-base="${base}"] iframe`).frameLocator('iframe').getByRole('heading');
    const back = () => rail(page).getByRole('button', { name: 'Pi 历史' }).click();
    for (const name of ['www/report/index.html', '/fixture/work/www/report/index.html']) {
      await fileLink(page, name).click();
      await expect(shown('/files/work/report')).toHaveText('测试报告', slow);
      await expect(webTabs).toHaveText(['测试报告'], slow);
      await expect(page.locator('.web-tab:not([hidden])').getByLabel('网页地址')).toHaveValue('/files/work/report/index.html', slow);
      await back();
      await expect(fileLink(page, name)).toBeVisible(slow);
    }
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
    await expect(selected(page).locator('.pane-tab[data-kind="file"]')).toHaveCount(0);
    await expect(page.locator('.session-notices')).toBeEmpty();
  });
});

test.describe('phone app 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('in the phone apps a reply\'s path opens the files panel at its line, and back returns to the reply', async ({ page }) => {
    await fakeAndroidApp(page);
    await openReply(page, { phone: true });
    await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
    await fileLink(page, 'scheduling/selector/reference.rs 第 3 行').tap();
    await expect(explorer(page)).toBeVisible();
    await expect(explorer(page).getByRole('heading', { name: 'reference.rs', level: 2, exact: true })).toBeVisible();
    await expect(currentLine(page)).toHaveText('3');
    expect((await explorer(page).boundingBox())!.width).toBe(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, 'filelink-app-390-opened');
    expect(await pressBack(page)).toBe(true);
    await expect(explorer(page)).toBeHidden();
    await expect(fileLink(page, 'scheduling/selector/reference.rs 第 3 行')).toBeVisible();
    await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
    await explorer(page).getByRole('button', { name: '返回文件列表', exact: true }).tap();
    await expect(explorer(page).getByRole('navigation', { name: '项目文件树' })).toBeVisible();
    await explorer(page).getByRole('navigation', { name: '项目文件树' }).getByRole('button', { name: 'reference.rs', exact: true }).tap();
    expect(await pressBack(page)).toBe(true);
    await expect(explorer(page).getByRole('navigation', { name: '项目文件树' })).toBeVisible();
  });
});
