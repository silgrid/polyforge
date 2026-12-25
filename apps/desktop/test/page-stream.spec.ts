// carries: packages/ui/src/kit/browser/page-stream.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/files/WorkspaceShell.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page, Request } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

// The fixture is plain HTTP/1.1: the browser opens at most six connections to it, so four watched panes and two
// terminals must not take six long-lived requests and stall every other request; each window holds one event stream.

const panes = (page: Page) => page.locator('.conversation-pane');
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const sidebar = (page: Page) => page.getByRole('complementary', { name: '会话导航' });

async function signIn(page: Page) {
  await page.goto('/');
  const login = page.getByRole('button', { name: '设置主机', exact: true });
  await expect.poll(() => login.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  await login.click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** The page's API requests still waiting for their response body: the long-lived ones once the page is quiet. */
function pending(page: Page) {
  const open = new Map<Request, string>();
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) open.set(request, `${request.method()} ${path.replace(/^\/api\/stream\/[\w-]+\//, '/api/stream/<id>/')}`);
  });
  page.on('requestfinished', request => { open.delete(request); });
  page.on('requestfailed', request => { open.delete(request); });
  return () => [...open.values()].sort();
}

async function run(pane: Locator, text: string) {
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill(text);
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane.locator('[data-streaming]')).toBeVisible();
}

async function split(pane: Locator) {
  await pane.locator('summary[aria-label="窗格布局"]').click();
  await pane.getByRole('button', { name: '左右分屏', exact: true }).click();
}

/** Opening Shell starts a terminal in HOME (`~`). */
async function startTerminal(page: Page) {
  await page.getByRole('button', { name: '终端', exact: true }).click();
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByRole('status')).toHaveText('已连接');
  await expect(shell.locator('.xterm-rows')).toContainText('~ $');
  return shell;
}

type Channel = { session?: string; terminal?: string; topics?: string[] };
const streams = async (page: Page) => (await (await page.request.get('/__fixture/streams')).json()) as Record<string, Channel>[];
const describe = (rows: Record<string, Channel>[]) => rows.map(channels => Object.values(channels)
  .map(channel => channel.topics ? `topic ${channel.topics.join()}` : channel.session ? `watch ${channel.session}` : `terminal ${channel.terminal}`).sort())
  .sort((a, b) => a.length - b.length);

/**
 * The page as a browser shows it over plain HTTP on another address than loopback (no secure context): no
 * crypto.randomUUID, no navigator.clipboard, isSecureContext false. What document.execCommand('copy') copies is kept
 * in window.__copied.
 */
async function insecureContext(page: Page) {
  await page.addInitScript(() => {
    delete (Crypto.prototype as { randomUUID?: unknown }).randomUUID;
    delete (Navigator.prototype as { clipboard?: unknown }).clipboard;
    Object.defineProperty(window, 'isSecureContext', { value: false });
    const copied: string[] = [];
    (window as unknown as { __copied: string[] }).__copied = copied;
    const exec = Document.prototype.execCommand;
    Document.prototype.execCommand = function (this: Document, command: string, ...rest: [boolean?, string?]) {
      const area = document.activeElement;
      if (command === 'copy' && area instanceof HTMLTextAreaElement) copied.push(area.value.slice(area.selectionStart, area.selectionEnd));
      return exec.call(this, command, ...rest);
    };
  });
}
const copiedTexts = (page: Page) => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);

test.use({ viewport: { width: 1440, height: 980 } });

test('outside a secure context (plain HTTP on another address) the page signs in, watches a session, copies a reply, starts a terminal and opens 使用偏好 without an alert', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await insecureContext(page);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await signIn(page);
  expect(await page.evaluate(() => [typeof crypto.randomUUID, 'clipboard' in navigator, isSecureContext])).toEqual(['undefined', false, false]);
  await sidebar(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const reply = selected(page).locator('article[data-role="assistant"]').filter({ hasText: 'Pi 历史回答' });
  await expect(reply).toBeVisible();
  await reply.hover();
  await reply.getByRole('group', { name: '消息操作' }).getByRole('button', { name: '复制', exact: true }).click();
  await expect(reply.getByRole('group', { name: '消息操作' }).getByRole('button', { name: '已复制', exact: true })).toBeVisible();
  expect(await copiedTexts(page)).toEqual(['Pi 历史回答']);
  // Sending watches the session over the page's stream (its channel id from randomUuid); the reply streams in.
  const watched = page.waitForRequest(r => r.method() === 'POST' && /^\/api\/stream\/[\w-]+\/watch$/.test(new URL(r.url()).pathname));
  await run(selected(page), '非安全上下文里发送');
  await watched;
  await expect(selected(page).locator('article[data-role="user"]').filter({ hasText: '非安全上下文里发送' })).toBeVisible();
  await expect(selected(page).locator('[data-streaming]')).toContainText('流式');
  const shell = await startTerminal(page);
  await shell.getByRole('button', { name: '关闭终端栏', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '终端');
  await expect(settings.getByRole('alert')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('when the clipboard API refuses to write (the Mac app refuses every permission) a reply is still copied through the textarea', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.addInitScript(() => {
    Object.defineProperty(Clipboard.prototype, 'writeText', {
      value: () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError')),
    });
    const copied: string[] = [];
    (window as unknown as { __copied: string[] }).__copied = copied;
    const exec = Document.prototype.execCommand;
    Document.prototype.execCommand = function (this: Document, command: string, ...rest: [boolean?, string?]) {
      const area = document.activeElement;
      if (command === 'copy' && area instanceof HTMLTextAreaElement) copied.push(area.value.slice(area.selectionStart, area.selectionEnd));
      return exec.call(this, command, ...rest);
    };
  });
  await signIn(page);
  expect(await page.evaluate(() => isSecureContext && 'clipboard' in navigator)).toBe(true);
  await sidebar(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const reply = selected(page).locator('article[data-role="assistant"]').filter({ hasText: 'Pi 历史回答' });
  await expect(reply).toBeVisible();
  await reply.hover();
  await reply.getByRole('group', { name: '消息操作' }).getByRole('button', { name: '复制', exact: true }).click();
  await expect(reply.getByRole('group', { name: '消息操作' }).getByRole('button', { name: '已复制', exact: true })).toBeVisible();
  expect(await copiedTexts(page)).toEqual(['Pi 历史回答']);
});

test('four watched panes and two terminals in two windows hold one event stream per window, and other requests go through', async ({ page, context, request }) => {
  expect((await request.post('/__fixture/reset', { data: { sessions: [
    { id: 'extra-one', name: '额外一', cwd: '/fixture/work' }, { id: 'extra-two', name: '额外二', cwd: '/fixture/work' },
  ] } })).ok()).toBe(true);
  const quiet = pending(page);
  const opened: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/stream') opened.push(request.url()); });
  await signIn(page);
  await expect.poll(async () => describe(await streams(page))).toEqual([['topic drafts', 'topic host', 'topic mailbox/owner']]);
  expect(opened).toHaveLength(1);

  // Four panes, each running a turn, so each watches its session.
  const names = ['Pi 历史', 'Claude 历史', '额外一', '额外二'];
  for (const [index, name] of names.entries()) {
    if (index) await split(selected(page));
    await sidebar(page).getByRole('button', { name }).click();
    await run(selected(page), `第 ${index + 1} 个窗格`);
  }
  await expect(panes(page)).toHaveCount(4);
  const shell = await startTerminal(page);

  // A second window of the same browser (an idle, read-only session): its own stream, carrying only its own terminal.
  const second = await context.newPage();
  // The host keeps one layout for every window (client-state): once the first window's panes are saved (300 ms after
  // a change, or when it is hidden), a new window opens them too. This one starts from an empty layout, as a window
  // opened before that save would: whether the save landed first is timing, not what this test is about.
  await second.route(url => url.pathname === '/api/client-state', route =>
    route.request().method() === 'GET' ? route.fulfill({ json: { state: {} } }) : route.continue());
  const secondQuiet = pending(second);
  // The browser login resumes in a new window.
  await second.goto('/');
  await expect(second.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await sidebar(second).getByRole('button', { name: '未知会话' }).click();
  await startTerminal(second);

  await expect.poll(async () => describe(await streams(page))).toEqual([
    ['terminal home', 'topic drafts', 'topic host', 'topic mailbox/owner'],
    ['terminal home', 'topic drafts', 'topic host', 'topic mailbox/owner', 'watch extra-one', 'watch extra-two', 'watch seed-claude', 'watch seed-pi'],
  ]);
  expect(opened).toHaveLength(1);
  // Once the windows are quiet, each holds exactly one long-lived request: its event stream.
  await expect.poll(quiet).toEqual(['GET /api/stream']);
  await expect.poll(secondQuiet).toEqual(['GET /api/stream']);

  // Six long-lived requests would have filled the browser's six connections; these requests now answer at once.
  await page.bringToFront();
  const reads = await page.evaluate(async () => {
    const started = performance.now();
    const replies = await Promise.all(Array.from({ length: 6 }, () => fetch('/api/sessions', { signal: AbortSignal.timeout(3_000) })));
    return { statuses: replies.map(reply => reply.status), ms: performance.now() - started };
  });
  expect(reads.statuses).toEqual(Array(6).fill(200));
  expect(reads.ms).toBeLessThan(2_000);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible({ timeout: 3_000 });
  await page.keyboard.press('Escape');

  // The stream drops: the panes watch again on one new stream; the terminal ended with the old one.
  expect((await request.post('/__fixture/drop', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(shell.getByRole('status')).toHaveText('终端连接已断开。');
  await expect.poll(async () => describe(await streams(page))).toEqual([
    ['terminal home', 'topic drafts', 'topic host', 'topic mailbox/owner'],
    ['topic drafts', 'topic host', 'topic mailbox/owner', 'watch extra-one', 'watch extra-two', 'watch seed-claude', 'watch seed-pi'],
  ]);
  expect(opened).toHaveLength(2);
  await expect(page.getByText(/实时事件已连接/)).toHaveCount(4);
  await expect.poll(quiet).toEqual(['GET /api/stream']);
  for (const id of ['seed-pi', 'seed-claude', 'extra-one', 'extra-two']) {
    expect((await request.post('/__fixture/release', { data: { id } })).ok()).toBe(true);
  }
  for (const index of [0, 1, 2, 3]) await expect(panes(page).nth(index).getByText('流式回答完成', { exact: true })).toHaveCount(1);
  await second.close();
});
