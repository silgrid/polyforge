// carries: apps/client/src/renderer/ComposerMenus.tsx, apps/client/src/renderer/composer-menu.css, apps/client/src/renderer/slash-commands.ts, apps/client/src/renderer/file-fuzzy.ts, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-upload.ts
// Shared by session-composer-menus.spec.ts (desktop) and mobile-composer-menus.spec.ts (phones): the composer's 「/」
// command palette and 「@」 file menu (polyforge#286 dev.30 SLASHCMD), one popup over the message box. A keyboard walks
// it with ↑↓ and chooses with Tab or Enter; on a phone Enter breaks the line and a tap chooses.
import { expect } from '@playwright/test';
import type { APIRequestContext, Locator, Page, Request, TestInfo } from '@playwright/test';
import { openComposerSession } from './composer-layout.ts';

export type Kind = 'keys' | 'touch';
export const idlePlaceholder = '消息…输入 / 使用命令，输入 @ 查找文件';
const box = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const palette = (page: Page) => page.locator('.composer-menu[data-menu="slash"]');
const fileMenu = (page: Page) => page.locator('.composer-menu[data-menu="at"]');
const chosen = (menu: Locator) => menu.locator('[role="option"][aria-selected="true"] .composer-menu-name');
const names = (menu: Locator) => menu.locator('[role="option"] .composer-menu-name').allTextContents();
const isPrompt = (item: Request) => item.method() === 'POST' && item.url().endsWith('/api/agent/seed-pi') && item.postDataJSON()?.type === 'prompt';
const trace = async (request: APIRequestContext): Promise<{ method: string; pathname: string; type?: string }[]> =>
  (await request.get('/__fixture/trace')).json();
const prompts = async (request: APIRequestContext) => (await trace(request)).filter(row => row.type === 'prompt').length;
const release = async (page: Page, request: APIRequestContext) => {
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
};
/** Chooses the option named `name`: the highlighted one with Enter on a keyboard, a tap on a phone. */
async function choose(page: Page, menu: Locator, name: string, kind: Kind) {
  const option = menu.locator('[role="option"]').filter({ has: page.locator('.composer-menu-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`) }) });
  if (kind === 'touch') { await option.tap(); return; }
  for (let step = 0; step < 30 && await chosen(menu).textContent() !== name; step++) await page.keyboard.press('ArrowDown');
  await expect(chosen(menu)).toHaveText(name);
  await page.keyboard.press('Enter');
}
/** The popup sits over the message box, inside the screen. */
async function checkPlaced(page: Page, menu: Locator) {
  await expect(menu).toBeVisible();
  const [popup, form] = [(await menu.boundingBox())!, (await page.locator('.session-composer-box').boundingBox())!];
  const { width, height } = page.viewportSize()!;
  expect(popup.x).toBeGreaterThanOrEqual(0);
  expect(popup.x + popup.width).toBeLessThanOrEqual(width);
  expect(popup.y).toBeGreaterThanOrEqual(0);
  expect(popup.y + popup.height).toBeLessThanOrEqual(Math.min(height, form.y) + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  // Nothing covers or clips it: its first and last rows are what a pointer hits there.
  for (const row of [menu.locator('.composer-menu-head'), menu.locator('[role="option"], .composer-menu-empty').first()]) {
    const { x, y, width: w, height: h } = (await row.boundingBox())!;
    expect(await page.evaluate(([px, py]) => Boolean(document.elementFromPoint(px, py)?.closest('.composer-menu')), [x + w / 2, y + h / 2])).toBe(true);
  }
  await expect(menu.locator('.composer-menu-keys')).toHaveText('Tab / Enter');
}

/** 「/」: the palette opens, filters by name then description, completes a skill for sending and runs the page's own commands. */
export async function checkSlashPalette(page: Page, request: APIRequestContext, kind: Kind, info: TestInfo) {
  await openComposerSession(page, request);
  const message = box(page);
  await expect(message).toHaveAttribute('placeholder', idlePlaceholder);
  await expect(palette(page)).toHaveCount(0);

  // Opening: the page's own commands, then the session's by source, each group with its count.
  await message.pressSequentially('/');
  const menu = palette(page);
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('命令 · 6 个');
  expect(await names(menu)).toEqual(['/compact', '/model', '/new', '/review', '/skill:dataviz', '/skill:polyforge']);
  expect(await menu.locator('.composer-menu-group-title').allTextContents()).toEqual(['内置3', '扩展1', '技能2']);
  await expect(chosen(menu)).toHaveText('/compact');
  await expect(menu.getByRole('option', { name: /\/skill:polyforge/ })).toContainText('把自然语言路由到 pf 动词');

  // Filtering: a skill by its bare name; a description only when no name matches; nothing at all says so.
  await message.pressSequentially('data');
  await expect(menu.getByRole('status')).toHaveText('命令 · 1 个匹配项');
  expect(await names(menu)).toEqual(['/skill:dataviz']);
  await message.fill('/charts');
  expect(await names(menu)).toEqual(['/skill:dataviz']);
  await message.fill('/zzz');
  await expect(menu).toContainText('没有匹配的命令。');
  // A second word ends the command: the palette closes, and an address is no command.
  await message.fill('/skill:dataviz 画图');
  await expect(menu).toHaveCount(0);
  await message.fill('a/b');
  await expect(menu).toHaveCount(0);

  // A skill is written into the box and waits for the rest of the message; nothing is sent by choosing it.
  await message.fill('');
  await message.pressSequentially('/');
  if (kind === 'keys') {
    // ↑↓ walk the list and stop at its ends; Esc closes it until the word changes.
    await page.keyboard.press('ArrowUp');
    await expect(chosen(menu)).toHaveText('/compact');
    await page.keyboard.press('ArrowDown');
    await expect(chosen(menu)).toHaveText('/model');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(page.locator('.session-state')).toHaveText('空闲');
    await message.pressSequentially('s');
    await expect(chosen(menu)).toHaveText('/skill:dataviz');
    await message.fill('/');
  }
  await checkPlaced(page, menu);
  await page.screenshot({ path: info.outputPath(`palette-${page.viewportSize()!.width}.png`), animations: 'disabled' });
  await choose(page, menu, '/skill:polyforge', kind);
  await expect(message).toHaveValue('/skill:polyforge ');
  await expect(menu).toHaveCount(0);
  await expect(message).toBeFocused();
  expect(await prompts(request)).toBe(0);
  await message.pressSequentially('列出工单');
  const [skill] = await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  expect(skill.postDataJSON().message).toBe('/skill:polyforge 列出工单');
  await release(page, request);

  // /compact goes at once as the message it is; Tab writes it into the box first, for instructions.
  await message.pressSequentially('/com');
  await expect(chosen(menu)).toHaveText('/compact');
  const [compact] = await Promise.all([page.waitForRequest(isPrompt), choose(page, menu, '/compact', kind)]);
  expect(compact.postDataJSON()).toMatchObject({ type: 'prompt', message: '/compact' });
  await expect(message).toHaveValue('');
  // While that turn runs, a second /compact is refused in the page and the draft stays.
  await message.pressSequentially('/comp');
  await choose(page, menu, '/compact', kind);
  await expect(page.getByText('当前回复结束后才能压缩上下文。')).toBeVisible();
  await expect(message).toHaveValue('/comp');
  await release(page, request);
  await message.fill('');
  if (kind === 'keys') {
    await message.pressSequentially('/com');
    await page.keyboard.press('Tab');
    await expect(message).toHaveValue('/compact ');
    await message.pressSequentially('保留计划');
    const [instructed] = await Promise.all([page.waitForRequest(isPrompt), page.keyboard.press('Enter')]);
    expect(instructed.postDataJSON().message).toBe('/compact 保留计划');
    await release(page, request);
  }

  // /model opens the model picker; nothing is sent.
  const sent = await prompts(request);
  await message.pressSequentially('/mo');
  await choose(page, menu, '/model', kind);
  await expect(message).toHaveValue('');
  const models = page.locator('.session-option-menu').getByRole('listbox');
  await expect(models.getByRole('option', { name: /glm-5\.3/ })).toBeVisible();
  await expect(models.getByRole('option', { name: /kimi-k2/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(models).toHaveCount(0);

  // /new opens a new session, as the sidebar's 「+」 does.
  await message.click();
  await message.pressSequentially('/new');
  await choose(page, menu, '/new', kind);
  await expect.poll(async () => (await trace(request)).filter(row => row.pathname === '/api/agent/new').length).toBe(1);
  await expect(box(page)).toHaveValue('');
  expect(await prompts(request)).toBe(sent);
}

/** A session whose Harness offers no commands (a restricted permission profile) lists the page's own and says why. */
export async function checkRestrictedPalette(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  const reason = '受限权限档的会话不提供扩展命令与技能。';
  await page.route('**/api/agent/seed-pi', route => route.request().postDataJSON()?.type === 'get_commands'
    ? route.fulfill({ json: { commands: [], unavailable: reason } }) : route.fallback());
  await box(page).pressSequentially('/');
  const menu = palette(page);
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('命令 · 3 个');
  expect(await names(menu)).toEqual(['/compact', '/model', '/new']);
  await expect(menu.locator('.composer-menu-note')).toHaveText(reason);
}

/** A host that cannot list the commands (one before dev.30, a Harness that did not start) still offers the page's own. */
export async function checkPaletteWithoutHostList(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await page.route('**/api/agent/seed-pi', route => route.request().postDataJSON()?.type === 'get_commands'
    ? route.fulfill({ status: 400, json: { error: 'Unsupported session command.', accepted: false } }) : route.fallback());
  await box(page).pressSequentially('/');
  const menu = palette(page);
  await expect(menu.locator('.composer-menu-note')).toContainText('未能读取此会话的命令');
  expect(await names(menu)).toEqual(['/compact', '/model', '/new']);
}

/** 「@」: the file menu opens after whitespace, filters, drills into folders and writes the chosen path at the caret. */
export async function checkFileMenu(page: Page, request: APIRequestContext, kind: Kind, info: TestInfo) {
  await openComposerSession(page, request);
  const message = box(page);
  const menu = fileMenu(page);
  // An address is no file token.
  await message.pressSequentially('mail owner@example');
  await expect(menu).toHaveCount(0);
  await message.fill('');
  await message.pressSequentially('看一下 @');
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('文件 · 11 个匹配项');
  expect((await names(menu)).slice(0, 4)).toEqual(['docs/', 'README.md', 'src/', 'my notes/']);

  // Filtering by name; the chosen file closes its token with a space and the caret after it.
  await message.pressSequentially('chat');
  await expect(menu.getByRole('status')).toHaveText('文件 · 2 个匹配项');
  expect(await names(menu)).toEqual(['ChatInput.tsx', 'chat.ts']);
  await page.screenshot({ path: info.outputPath(`files-${page.viewportSize()!.width}.png`), animations: 'disabled' });
  await expect(menu.getByRole('option', { name: /chat\.ts/ })).toContainText('src/lib/');
  await choose(page, menu, 'chat.ts', kind);
  await expect(message).toHaveValue('看一下 @src/lib/chat.ts ');
  await expect(menu).toHaveCount(0);
  await expect(message).toBeFocused();
  expect(await message.evaluate((area: HTMLTextAreaElement) => area.selectionStart)).toBe('看一下 @src/lib/chat.ts '.length);
  await message.pressSequentially('和 @zzz');
  await expect(menu).toContainText('没有匹配的文件。');

  // A folder stays open to drill down; a path with a space takes the quoted form.
  await message.fill('');
  await message.pressSequentially('@do');
  await choose(page, menu, 'docs/', kind);
  await expect(message).toHaveValue('@docs/');
  expect(await names(menu)).toEqual(['my notes/', 'plan.md', 'todo.md']);
  await choose(page, menu, 'my notes/', kind);
  await expect(message).toHaveValue('@"docs/my notes/"');
  expect(await names(menu)).toEqual(['todo.md']);
  await choose(page, menu, 'todo.md', kind);
  await expect(message).toHaveValue('@"docs/my notes/todo.md" ');
  await expect(menu).toHaveCount(0);

  await message.fill('');
  await message.pressSequentially('@rea');
  if (kind === 'keys') {
    // Tab chooses as Enter does; Esc closes the menu and leaves the text.
    await page.keyboard.press('Tab');
    await expect(message).toHaveValue('@README.md ');
    await message.pressSequentially('@src');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(message).toHaveValue('@README.md @src');
  } else {
    // A phone's Enter breaks the line (owner 2026-12-05); it chooses nothing.
    await page.keyboard.press('Enter');
    await expect(message).toHaveValue('@rea\n');
    await expect(menu).toHaveCount(0);
  }
  expect(await prompts(request)).toBe(0);
}

/** An index the host's cap cut short says so in the menu's head. */
export async function checkTruncatedIndex(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await page.route('**/api/sessions/seed-pi/file-index', route => route.fulfill({ json: { files: ['a.md', 'b/c.md'], truncated: true } }));
  await box(page).pressSequentially('@');
  const menu = fileMenu(page);
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('文件 · 3 个匹配项 · 索引不完整');
}
