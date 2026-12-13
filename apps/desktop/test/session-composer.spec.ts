// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionModelControls.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/markdown-list-continuation.ts, packages/ui/src/kit/mobile-shell.ts
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { createServer as createVite } from 'vite';
import type { ViteDevServer } from 'vite';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

// SessionView mounted alone with the props App.tsx passes (sendKey, location, onManageConnections and the
// composer's memory references), backed by the same fake workstation as the App fixture.
// The page's own viewport meta (index.html), so a phone lays it out at its width.
const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>' +
  '<script type="module" src="/test/session-view-fixture.tsx"></script></html>';

let server: Server | undefined;
let vite: ViteDevServer | undefined;
let workstation: Server;
let origin: string;

test.use({ viewport: { width: 1100, height: 740 } });
test.beforeAll(async () => {
  workstation = createFixture();
  vite = await createVite({
    configFile: false, logLevel: 'error', cacheDir: '.cache/vite-session-composer', esbuild: { jsx: 'automatic' },
    optimizeDeps: { entries: ['test/session-view-fixture.tsx'] },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  const frontend = vite;
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (path.startsWith('/api/') || path.startsWith('/__fixture/')) workstation.emit('request', req, res);
    else frontend.middlewares(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  await vite?.close();
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
});
test.beforeEach(async ({ request }) => {
  expect((await request.post(`${origin}/__fixture/reset`)).ok()).toBe(true);
});

const isPrompt = (item: Request) => item.method() === 'POST' && item.url().endsWith('/api/agent/seed-pi') && item.postDataJSON()?.type === 'prompt';
async function prompts(page: Page) {
  const trace: { type?: string }[] = await (await page.request.get(`${origin}/__fixture/trace`)).json();
  return trace.filter(entry => entry.type === 'prompt').length;
}
async function open(page: Page, query = '') {
  await page.goto(`${origin}/${query}`);
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
}

test('meta row and summary name the project and workstation', async ({ page }) => {
  const toolKey = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '历史提问' }] },
    { type: 'tool', toolKey, toolName: 'read', ended: true, isError: false, output: 'ok' },
    { role: 'assistant', content: [{ type: 'text', text: 'Pi 历史回答' }] },
  ];
  await page.route(/\/api\/sessions\/seed-pi\?/, route => route.fulfill({
    json: { sessionId: 'seed-pi', context: { messages, entryIds: ['entry-0', 'entry-1', 'entry-2'], hasMore: false } },
  }));
  await open(page, '?project=Polyforge');
  const location = page.locator('.session-location');
  await expect(location).toContainText('Polyforge · 开发工作机');
  await expect(location.getByTitle('/fixture/work')).toHaveText('Polyforge · 开发工作机');
  await page.getByRole('button', { name: '总结', exact: true }).click();
  const summary = page.getByRole('region', { name: '会话总结' });
  await expect(summary.locator('dt')).toHaveText(['起始请求', '最近回复', '最近回复中的工具', '项目范围', '工作目录']);
  await expect(summary.locator('dd')).toHaveText(['历史提问', 'Pi 历史回答', 'read', 'Polyforge', '/fixture/work']);
  // No placeholder section: the host reports no work items of a session.
  await expect(summary.getByRole('heading')).toHaveCount(0);

  await open(page);
  await expect(location).toContainText('对话 · 开发工作机');
});

test('memory references are removable pills and are appended to the sent prompt', async ({ page }, info) => {
  await open(page, '?project=Polyforge');
  const quote = page.getByRole('button', { name: '引用到当前会话' });
  const pills = page.getByRole('list', { name: '已附上的记忆' });
  const draft = page.getByRole('textbox', { name: '消息' });
  await quote.click();
  await expect(pills).toHaveText('已附上记忆 · 首期平台评审');
  await expect(draft).toHaveValue('');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await pills.getByRole('button', { name: '移除记忆引用 首期平台评审', exact: true }).click();
  await expect(pills).toHaveCount(0);
  await expect(draft).toBeFocused();
  await expect(page.getByRole('button', { name: '引用到当前会话' })).toBeVisible();

  await quote.click();
  await draft.fill('请按这条记忆核对');
  await page.screenshot({ path: info.outputPath('composer-reference-1100x740.png'), animations: 'disabled' });
  const prompt = page.waitForRequest(isPrompt);
  await draft.press('Enter');
  expect((await prompt).postDataJSON().message).toBe('请按这条记忆核对\n\n［引用记忆］首期平台评审\n首期只支持 Linux 与 macOS。\n远端连接走 HTTPS。');
  await expect(pills).toHaveCount(0);
  await expect(draft).toHaveValue('');
  await expect(page.getByRole('button', { name: '引用到当前会话' })).toBeVisible();
});

test('a session holds one memory reference: another replaces it, the same one detaches it', async ({ page }) => {
  await open(page, '?project=Polyforge');
  const pills = page.getByRole('list', { name: '已附上的记忆' });
  const draft = page.getByRole('textbox', { name: '消息' });
  await page.getByRole('button', { name: '引用到当前会话' }).click();
  await expect(pills.getByRole('listitem')).toHaveText(['已附上记忆 · 首期平台评审']);
  await page.getByRole('button', { name: '引用另一条记忆' }).click();
  await expect(pills.getByRole('listitem')).toHaveText(['已附上记忆 · 连接名称和标识分开']);
  // The first memory is no longer attached: its toggle offers to reference it again, which replaces the second.
  await page.getByRole('button', { name: '引用到当前会话' }).click();
  await expect(pills.getByRole('listitem')).toHaveText(['已附上记忆 · 首期平台评审']);
  await page.getByRole('button', { name: '引用另一条记忆' }).click();
  await draft.fill('按引用核对');
  const prompt = page.waitForRequest(isPrompt);
  await draft.press('Enter');
  expect((await prompt).postDataJSON().message).toBe('按引用核对\n\n［引用记忆］连接名称和标识分开\n显示名称可以修改，模型引用仍用稳定标识。');
  await expect(pills).toHaveCount(0);
});

test('Ctrl/⌘+Enter mode keeps Enter for new lines and never sends while an input method composes', async ({ page }) => {
  await open(page, '?sendKey=modifier');
  const draft = page.getByRole('textbox', { name: '消息' });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await expect(send).toHaveAttribute('title', '发送（Ctrl/⌘+Enter）');
  await expect(send).toHaveAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
  await draft.fill('第一行');
  await draft.press('Enter');
  await draft.pressSequentially('第二行');
  await expect(draft).toHaveValue('第一行\n第二行');
  await draft.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true,
  })));
  await expect(draft).toHaveValue('第一行\n第二行');
  expect(await prompts(page)).toBe(0);
  const prompt = page.waitForRequest(isPrompt);
  await draft.press('Control+Enter');
  expect((await prompt).postDataJSON().message).toBe('第一行\n第二行');
  await expect(draft).toHaveValue('');
});

test('Enter mode sends on Enter, ignores Ctrl+Enter and composing Enter', async ({ page }) => {
  await open(page);
  const draft = page.getByRole('textbox', { name: '消息' });
  await expect(page.getByRole('button', { name: '发送', exact: true })).toHaveAttribute('title', '发送（Enter）');
  await draft.fill('输入法确认中');
  await draft.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
  })));
  await draft.press('Control+Enter');
  await expect(draft).toHaveValue('输入法确认中');
  expect(await prompts(page)).toBe(0);
  const prompt = page.waitForRequest(isPrompt);
  await draft.press('Enter');
  expect((await prompt).postDataJSON().message).toBe('输入法确认中');
});

test('an input method keyCode 229 neither sends nor stops, even with isComposing false', async ({ page }) => {
  await open(page);
  const draft = page.getByRole('textbox', { name: '消息' });
  // Some input methods report keyCode 229 on the confirming key without setting isComposing.
  const imeKey = async (key: string) => expect(await draft.evaluate((element, key) => {
    const event = new KeyboardEvent('keydown', { key, keyCode: 229, isComposing: false, bubbles: true, cancelable: true });
    element.dispatchEvent(event);
    return [event.keyCode, event.isComposing];
  }, key)).toEqual([229, false]);
  await draft.fill('输入法候选');
  await imeKey('Enter');
  await expect(draft).toHaveValue('输入法候选');
  expect(await prompts(page)).toBe(0);
  const prompt = page.waitForRequest(isPrompt);
  await draft.press('Enter');
  await prompt;
  const stop = page.getByRole('button', { name: '停止', exact: true });
  await expect(stop).toBeEnabled();
  await imeKey('Escape');
  await expect(stop).toBeEnabled();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const trace: { type?: string }[] = await (await page.request.get(`${origin}/__fixture/trace`)).json();
  expect(trace.filter(entry => entry.type === 'abort')).toHaveLength(0);
});

test('a file pasted while another is still uploading is reported, not dropped silently', async ({ page }) => {
  const uploads: string[] = [];
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(/\/api\/sessions\/seed-pi\/uploads\?/, async route => {
    const name = new URL(route.request().url()).searchParams.get('name')!;
    uploads.push(name);
    await held;
    return route.fulfill({ json: { path: `.polyforge-attachments/0b5f1a2c-1d2e-4f3a-8b9c-0d1e2f3a4b5c-${name}` } });
  });
  await open(page);
  const draft = page.getByRole('textbox', { name: '消息' });
  const paste = (name: string) => draft.evaluate((element, name) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['notes'], name, { type: 'text/plain' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, name);
  await paste('first.txt');
  await expect(page.getByText('正在添加附件…', { exact: true })).toBeVisible();
  await paste('second.txt');
  await expect(page.getByRole('alert')).toHaveText('正在添加附件，文件未加入，请稍后再添加。');
  release();
  const pending = page.getByRole('list', { name: '待发送附件' });
  await expect(pending.getByRole('listitem')).toHaveCount(1);
  await expect(pending).toContainText('first.txt');
  expect(uploads).toEqual(['first.txt']);
});

async function harnessOptions(page: Page, options: { requested?: object; models: object[] }) {
  const reads: boolean[] = [];
  await page.route('**/api/agent/seed-pi', route => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body?.type !== 'get_harness_options') return route.continue();
    reads.push(body.catalog === true);
    return route.fulfill({ json: {
      requested: options.requested ?? {}, runtime: {}, locked: false, ...(body.catalog ? { catalog: { models: options.models } } : {}),
    } });
  });
  return { catalogReads: () => reads.filter(Boolean).length };
}

test('with no model available the composer says so before any menu opens and blocks sending', async ({ page }) => {
  const { catalogReads } = await harnessOptions(page, { models: [] });
  await open(page);
  const managed = page.getByLabel('管理连接次数');
  const model = page.getByRole('button', { name: '选择模型', exact: true });
  const hint = page.locator('.session-composer-hint');
  await expect(hint).toContainText('暂无可用模型。');
  await expect(model).toHaveText('暂无可用模型');
  const draft = page.getByRole('textbox', { name: '消息' });
  await draft.fill('没有模型时不发送');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await draft.press('Enter');
  await expect(draft).toHaveValue('没有模型时不发送');
  expect(await prompts(page)).toBe(0);
  await hint.getByRole('button', { name: '管理连接', exact: true }).click();
  await expect(managed).toHaveText('1');
  await model.click();
  const menu = page.locator('.session-option-menu');
  await expect(menu).toContainText('暂无可用模型。');
  await menu.getByRole('button', { name: '管理连接', exact: true }).click();
  await expect(managed).toHaveText('2');
  await expect(menu).toHaveCount(0);
  // One catalog read serves the hint and the menu.
  expect(catalogReads()).toBe(1);
});

test('a session with a requested model reads no catalog until its menu opens', async ({ page }) => {
  const ref = { id: 'pi-standard', provider: 'fixture' };
  const { catalogReads } = await harnessOptions(page, { requested: { model: ref }, models: [{ ...ref, name: 'Pi Standard' }] });
  await open(page);
  const model = page.getByRole('button', { name: '选择模型', exact: true });
  await expect(model).toHaveText('pi-standard');
  await expect(page.locator('.session-composer-hint')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await page.getByRole('textbox', { name: '消息' }).fill('有模型');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  expect(catalogReads()).toBe(0);
  await model.click();
  await expect(page.getByRole('option', { name: /Pi Standard/ })).toBeVisible();
  expect(catalogReads()).toBe(1);
});

// Markdown list continuation (owner 2026-12-04, markdown-list-continuation.ts): a line break the box inserts in a list
// item starts the next one, and one in an empty item ends the list.
test('Shift+Enter continues a Markdown list, an empty item ends it and one undo takes a continuation back', async ({ page }) => {
  await open(page);
  const draft = page.getByRole('textbox', { name: '消息' });
  await draft.pressSequentially('- a');
  await draft.press('Shift+Enter');
  await expect(draft).toHaveValue('- a\n- ');
  await draft.press('ControlOrMeta+z');
  await expect(draft).toHaveValue('- a');
  await draft.press('Shift+Enter');
  await draft.pressSequentially('b');
  await draft.press('Shift+Enter');
  await expect(draft).toHaveValue('- a\n- b\n- ');
  await draft.press('Shift+Enter');
  await expect(draft).toHaveValue('- a\n- b\n');
  await draft.pressSequentially('1、第一项');
  await draft.press('Shift+Enter');
  await expect(draft).toHaveValue('- a\n- b\n1、第一项\n2、');
  expect(await prompts(page)).toBe(0);
  // The edits reach the draft itself, not just the box: what goes out is the continued text.
  await draft.press('Shift+Enter');
  await expect(draft).toHaveValue('- a\n- b\n1、第一项\n');
  const prompt = page.waitForRequest(isPrompt);
  await draft.press('Enter');
  expect((await prompt).postDataJSON().message).toBe('- a\n- b\n1、第一项\n');
});

test('a line break an input method inserts while composing leaves the list alone', async ({ page }) => {
  await open(page);
  const draft = page.getByRole('textbox', { name: '消息' });
  await draft.pressSequentially('- a');
  // The input method's own line break arrives while it composes; the list does not continue on it.
  const prevented = await draft.evaluate(element => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    const event = new InputEvent('beforeinput', { inputType: 'insertLineBreak', isComposing: true, bubbles: true, cancelable: true });
    element.dispatchEvent(event);
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    return event.defaultPrevented;
  });
  expect(prevented).toBe(false);
  await expect(draft).toHaveValue('- a');
  await draft.press('Shift+Enter');
  await expect(draft).toHaveValue('- a\n- ');
});

// On a phone Enter only breaks the line; the send button sends (owner 2026-12-05). A phone is a touch screen at the phone
// layout's width, as the stylesheets have it, or one of the phone apps (session-composer-layout.spec.ts).
test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  for (const sendKey of ['enter', 'modifier'] as const) {
    test(`with the ${sendKey} send key Enter breaks the line and continues the list, the send button sends`, async ({ page }) => {
      await open(page, sendKey === 'modifier' ? '?sendKey=modifier' : '');
      const draft = page.getByRole('textbox', { name: '消息' });
      const send = page.getByRole('button', { name: '发送', exact: true });
      // The button names no key: none sends here.
      await expect(send).toHaveAttribute('title', '发送');
      await expect(send).not.toHaveAttribute('aria-keyshortcuts');
      await draft.pressSequentially('第一行');
      await draft.press('Enter');
      await draft.pressSequentially('- a');
      await draft.press('Enter');
      await expect(draft).toHaveValue('第一行\n- a\n- ');
      await draft.pressSequentially('b');
      await draft.press('Enter');
      await draft.press('Enter');
      await expect(draft).toHaveValue('第一行\n- a\n- b\n');
      // Neither does Ctrl+Enter from a keyboard attached to the phone.
      await draft.press('Control+Enter');
      expect(await prompts(page)).toBe(0);
      const text = await draft.inputValue();
      expect(text.startsWith('第一行\n- a\n- b\n')).toBe(true);
      const prompt = page.waitForRequest(isPrompt);
      await send.click();
      expect((await prompt).postDataJSON().message).toBe(text);
      await expect(draft).toHaveValue('');
    });
  }
});
