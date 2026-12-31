// carries: packages/ui/src/session/ComposerMenus.tsx, packages/ui/src/session/composer-menu.css, packages/ui/src/session/slash-commands.ts, packages/ui/src/session/file-fuzzy.ts, packages/ui/src/session/useMentionSearch.ts, packages/ui/src/session/session-mentions.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/kit/session-upload.ts, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts
import { expect } from '@playwright/test';
import type { APIRequestContext, Locator, Page, Request, TestInfo } from '@playwright/test';
import { createDirectory } from '@polyforge/messaging';
import { localPages } from '../../station/src/faces/local.ts';
import type { PageCall } from '../../station/src/faces/page.ts';
import { idlePlaceholder, openComposerSession, text } from './composer-layout.ts';
import { at, cardOf, composer as conversationComposer, openPane, world } from './run-world.ts';

export type Kind = 'keys' | 'touch';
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
async function choose(page: Page, menu: Locator, name: string, kind: Kind) {
  const option = menu.locator('[role="option"]').filter({ has: page.locator('.composer-menu-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`) }) });
  if (kind === 'touch') { await option.tap(); return; }
  for (let step = 0; step < 30 && await chosen(menu).textContent() !== name; step++) await page.keyboard.press('ArrowDown');
  await expect(chosen(menu)).toHaveText(name);
  await page.keyboard.press('Enter');
}
async function checkPlaced(page: Page, menu: Locator) {
  await expect(menu).toBeVisible();
  const [popup, form] = [(await menu.boundingBox())!, (await page.locator('.session-composer-box').boundingBox())!];
  const { width, height } = page.viewportSize()!;
  expect(popup.x).toBeGreaterThanOrEqual(0);
  expect(popup.x + popup.width).toBeLessThanOrEqual(width);
  expect(popup.y).toBeGreaterThanOrEqual(0);
  expect(popup.y + popup.height).toBeLessThanOrEqual(Math.min(height, form.y) + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  for (const row of [menu.locator('.composer-menu-head'), menu.locator('[role="option"], .composer-menu-empty').first()]) {
    const { x, y, width: w, height: h } = (await row.boundingBox())!;
    expect(await page.evaluate(([px, py]) => Boolean(document.elementFromPoint(px, py)?.closest('.composer-menu')), [x + w / 2, y + h / 2])).toBe(true);
  }
  await expect(menu.locator('.composer-menu-keys')).toHaveText(await menu.getAttribute('data-columns') === '2' ? '↑↓ ←→ · Enter' : 'Tab / Enter');
}

export async function checkSlashPalette(page: Page, request: APIRequestContext, kind: Kind, info: TestInfo) {
  await openComposerSession(page, request);
  const message = box(page);
  await expect(message).toHaveAttribute('placeholder', idlePlaceholder);
  await expect(palette(page)).toHaveCount(0);

  await message.pressSequentially('/');
  const menu = palette(page);
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('命令 · 7 个');
  expect(await names(menu)).toEqual(['/compact', '/model', '/new', '/reload', '/review', '/skill:dataviz', '/skill:polyforge']);
  expect(await menu.locator('.composer-menu-group-title').allTextContents()).toEqual(['内置4', '扩展1', '技能2']);
  await expect(chosen(menu)).toHaveText('/compact');
  await expect(menu.getByRole('option', { name: /\/skill:polyforge/ })).toContainText('把自然语言路由到 pf 动词');

  await message.pressSequentially('data');
  await expect(menu.getByRole('status')).toHaveText('命令 · 1 个匹配项');
  expect(await names(menu)).toEqual(['/skill:dataviz']);
  await message.fill('/charts');
  expect(await names(menu)).toEqual(['/skill:dataviz']);
  await message.fill('/zzz');
  await expect(menu).toContainText('没有匹配的命令。');
  await message.fill('/skill:dataviz 画图');
  await expect(menu).toHaveCount(0);
  await message.fill('a/b');
  await expect(menu).toHaveCount(0);

  await message.fill('');
  await message.pressSequentially('/');
  if (kind === 'keys') {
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

  const before = await prompts(request);
  if (kind === 'keys') {
    await message.pressSequentially('/');
    for (let step = 0; step < 6; step++) await page.keyboard.press('ArrowUp');
    await expect(chosen(menu)).toHaveText('/compact');
    await page.keyboard.press('Enter');
    await expect(message).toHaveValue('/compact ');
    await expect(menu).toHaveCount(0);
    expect(await prompts(request)).toBe(before);
    await message.fill('');
  }
  await message.pressSequentially('/com');
  await expect(chosen(menu)).toHaveText('/compact');
  await choose(page, menu, '/compact', kind);
  await expect(message).toHaveValue('/compact ');
  expect(await prompts(request)).toBe(before);
  await message.pressSequentially('保留计划');
  const send = () => kind === 'keys' ? page.keyboard.press('Enter') : page.getByRole('button', { name: '发送', exact: true }).tap();
  const [instructed] = await Promise.all([page.waitForRequest(isPrompt), send()]);
  expect(instructed.postDataJSON()).toMatchObject({ type: 'prompt', message: '/compact 保留计划' });
  await expect(message).toHaveValue('');
  await message.pressSequentially('/compact');
  if (kind === 'keys') await page.keyboard.press('Enter');
  else {
    await choose(page, menu, '/compact', kind);
    await page.getByRole('button', { name: '引导', exact: true }).tap();
  }
  await expect(page.getByText('当前回复结束后才能压缩上下文。')).toBeVisible();
  await expect(message).toHaveValue(kind === 'keys' ? '/compact' : '/compact ');
  await release(page, request);
  await message.fill('');
  if (kind === 'keys') {
    await message.pressSequentially('/compact');
    const [compact] = await Promise.all([page.waitForRequest(isPrompt), page.keyboard.press('Enter')]);
    expect(compact.postDataJSON()).toMatchObject({ type: 'prompt', message: '/compact' });
    await expect(message).toHaveValue('');
    await release(page, request);
    await message.pressSequentially('/mo');
    await page.keyboard.press('Enter');
    await expect(message).toHaveValue('/model ');
    await message.fill('');
  }

  const sent = await prompts(request);
  await message.pressSequentially(kind === 'keys' ? '/model' : '/mo');
  await choose(page, menu, '/model', kind);
  await expect(message).toHaveValue('');
  const models = page.locator('.session-option-menu').getByRole('listbox');
  await expect(models.getByRole('option', { name: /glm-5\.3/ })).toBeVisible();
  await expect(models.getByRole('option', { name: /kimi-k2/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(models).toHaveCount(0);

  await message.click();
  await message.pressSequentially(kind === 'keys' ? '/reload' : '/re');
  const [reload] = await Promise.all([page.waitForRequest(item => item.url().endsWith('/api/agent/seed-pi') && item.postDataJSON()?.type === 'reload'),
    choose(page, menu, '/reload', kind)]);
  expect(reload.postDataJSON()).toEqual({ type: 'reload' });
  await expect(message).toHaveValue('');
  await expect(page.locator('.desktop-toast')).toHaveText('正在重新加载…');

  await message.click();
  await message.pressSequentially('/new');
  await choose(page, menu, '/new', kind);
  await expect.poll(async () => (await trace(request)).filter(row => row.pathname === '/api/agent/new').length).toBe(1);
  await expect(box(page)).toHaveValue('');
  expect(await prompts(request)).toBe(sent);
}

export async function checkCommandlessPalette(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  const reason = '工作流编辑会话和管家会话不提供扩展命令与技能。';
  await page.route('**/api/agent/seed-pi', route => route.request().postDataJSON()?.type === 'get_commands'
    ? route.fulfill({ json: { commands: [], unavailable: reason } }) : route.fallback());
  const message = box(page);
  await message.pressSequentially('/');
  const menu = palette(page);
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('命令 · 2 个');
  expect(await names(menu)).toEqual(['/model', '/new']);
  await expect(menu.locator('.composer-menu-note')).toHaveText(reason);
  await message.pressSequentially('compact 保留计划');
  await expect(menu).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.getByText(`此会话不能压缩上下文：${reason}`)).toBeVisible();
  await expect(message).toHaveValue('/compact 保留计划');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  expect(await prompts(request)).toBe(0);
}

export async function checkCompactGuards(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  const message = box(page);
  await message.fill('/compact');
  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'image.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTaUAAAAASUVORK5CYII=', 'base64') });
  await expect(page.getByRole('list', { name: '待发送附件' })).toContainText('image.png');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByText('压缩上下文不能带附件或记忆引用：请先移除它们，或改成普通消息发送。')).toBeVisible();
  await expect(message).toHaveValue('/compact');
  expect(await prompts(request)).toBe(0);
  await page.getByRole('button', { name: '移除附件 image.png', exact: true }).click();
  await expect(page.getByRole('list', { name: '待发送附件' })).toHaveCount(0);
  const [compact] = await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  expect(compact.postDataJSON()).toMatchObject({ message: '/compact' });
  expect(compact.postDataJSON().images ?? []).toEqual([]);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await message.fill('压缩时插话');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  const steer = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '压缩时插话' });
  await expect(steer).toHaveAttribute('data-state', 'held');
  await expect(steer.getByRole('status')).toHaveCount(0);
  await expect(page.getByText('命令结果未知，请查看会话状态。')).toHaveCount(0);
  await steer.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(message).toHaveValue('压缩时插话');
  await release(page, request);
}

export async function checkComposingKeys(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  const message = box(page);
  await message.pressSequentially('/');
  const menu = palette(page);
  await expect(chosen(menu)).toHaveText('/compact');
  const composing = (key: string) => message.evaluate((area, name) => {
    area.dispatchEvent(new KeyboardEvent('keydown', { key: name, isComposing: true, bubbles: true, cancelable: true }));
  }, key);
  for (const key of ['ArrowDown', 'Tab', 'Enter']) await composing(key);
  await expect(chosen(menu)).toHaveText('/compact');
  await expect(message).toHaveValue('/');
  await message.evaluate(area => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })));
  await expect(message).toHaveValue('/');
  await message.fill('看 @');
  await expect(fileMenu(page)).toBeVisible();
  await composing('Enter');
  await expect(message).toHaveValue('看 @');
  expect(await prompts(request)).toBe(0);
}

export async function checkPaletteWithoutHostList(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await page.route('**/api/agent/seed-pi', route => route.request().postDataJSON()?.type === 'get_commands'
    ? route.fulfill({ status: 400, json: { error: 'Unsupported session command.', accepted: false } }) : route.fallback());
  await box(page).pressSequentially('/');
  const menu = palette(page);
  await expect(menu.locator('.composer-menu-note')).toContainText('未能读取此会话的命令');
  expect(await names(menu)).toEqual(['/compact', '/model', '/new', '/reload']);
}

export async function checkFileMenu(page: Page, request: APIRequestContext, kind: Kind, info: TestInfo) {
  await openComposerSession(page, request);
  const message = box(page);
  const menu = fileMenu(page);
  await message.pressSequentially('mail owner@example');
  await expect(menu).toHaveCount(0);
  await message.fill('');
  await message.pressSequentially('看一下 @');
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('文件 · 11 个匹配项');
  expect(await names(menu)).toHaveLength(firstRows(kind));
  expect((await names(menu)).slice(0, 3)).toEqual(['docs/', 'README.md', 'src/']);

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
    await page.keyboard.press('Tab');
    await expect(message).toHaveValue('@README.md ');
    await message.pressSequentially('@src');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(message).toHaveValue('@README.md @src');
  } else {
    await page.keyboard.press('Enter');
    await expect(message).toHaveValue('@rea\n');
    await expect(menu).toHaveCount(0);
  }
  expect(await prompts(request)).toBe(0);
}

export async function checkTruncatedIndex(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await page.route('**/api/sessions/seed-pi/file-index', route => route.fulfill({ json: { files: ['a.md', 'b/c.md'], truncated: true } }));
  await box(page).pressSequentially('@');
  const menu = fileMenu(page);
  await checkPlaced(page, menu);
  await expect(menu.getByRole('status')).toHaveText('文件 · 3 个匹配项 · 只列出前 2 个文件');
}

export async function checkEditedDraft(page: Page, request: APIRequestContext) {
  const asked = '看一下 @src/lib/chat.ts';
  await openComposerSession(page, request, '', [text('user', asked), text('assistant', '下一步先改输入框。')]);
  const message = box(page);
  const menu = fileMenu(page);
  await message.pressSequentially('先看 @README.md 再发一条比要编辑的那条更长的消息');
  await page.keyboard.press('Escape');
  await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  await release(page, request);
  await expect(message).toHaveValue('');
  await page.getByRole('article').filter({ hasText: asked }).hover();
  await page.getByRole('article').filter({ hasText: asked }).getByRole('group', { name: '消息操作' })
    .getByRole('button', { name: '从此处编辑' }).click();
  await expect(message).toHaveValue(asked);
  await expect(message).toBeFocused();
  await page.waitForTimeout(300);
  await expect(menu).toHaveCount(0);
  await message.press('End');
  await message.pressSequentially(' 和 @REA');
  await expect(menu).toBeVisible();
  expect((await names(menu))[0]).toBe('README.md');
}

const hour = 3_600_000;
const sessionId = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`;
type HostSession = { id: string; ago: number; title?: string; firstMessage?: string; workspace?: string; startedBy?: string };
const hostSessions: HostSession[] = [
  ...Array.from({ length: 9 }, (_, index) => ({ id: sessionId(index + 1), ago: 40 - index, title: `旧会话 ${9 - index}` })),
  { id: sessionId(20), ago: 2, title: '登录 "改造"' },
  { id: sessionId(21), ago: 3, firstMessage: `第一行\n${'长'.repeat(60)}`, workspace: '/w/web' },
  { id: sessionId(24), ago: 0, title: 'Pi 历史' },
];
const ticket = { cell: 'default', project: 'polyforge', wi: 'wi_640' };
const butler = { ...ticket, generation: 1 };
const mappings = [{ cell: 'default', workspace: '/w/polyforge', projects: ['polyforge'] }, { cell: 'default', workspace: '/w/web', projects: ['web'] }];
async function localAgents(url: URL, extra: HostSession[]): Promise<{ agents: Record<string, unknown>[] }> {
  const now = Date.now();
  const rows = [...hostSessions, ...extra].map(({ id, ago, title, firstMessage, workspace = '/w/polyforge', startedBy }) => ({ id, harness: 'pi', cwd: workspace, workspace,
    ...(title && { title }), name: title ?? firstMessage, lastMessageAt: now - ago * hour, ...(startedBy && { startedBy }) }));
  const butlerRow = { id: sessionId(22), harness: 'pi', cwd: '/w/polyforge', kind: 'butler', butler };
  const pages = localPages({
    directory: createDirectory({ sessions: [...rows, butlerRow], mappings,
      executions: [{ ...ticket, status: 'active', step: 'review', round: 1, session: sessionId(23), members: { agents: { review: sessionId(23) } } }],
      butlers: [{ ...butler, session: butlerRow.id, state: 'running' }] }),
    ticketSlug: () => 'polyforge#640',
    sessions: { rows: () => ({ sessions: rows }), store: { sessions: new Map([[butlerRow.id, butlerRow]]), lastMessageAt: () => now - hour } },
    scope: { pairs: async () => mappings.map(({ cell, workspace, projects: [project] }) => ({ workspace, profile: cell, project })) },
  } as unknown as Parameters<typeof localPages>[0]);
  let body = '';
  await pages['GET /api/local-agents']({ principal: { kind: 'user' }, verify() {}, url,
    res: { writeHead() { return this; }, setHeader() {}, end(text: string) { body = text; } } } as unknown as PageCall);
  const answer = JSON.parse(body);
  for (const agent of answer.agents) if (agent.session === sessionId(24)) agent.session = 'seed-pi';
  return answer;
}
const remote = (index: number, name: string, extra: object = {}) => ({ address: `agent:${sessionId(100 + index)}`, name, projects: ['polyforge'],
  user_id: 'u_me', user_name: '我', machine_id: 'm-pf-dev', machine_name: 'pf-dev', last_active_at: new Date(Date.now() - index * hour).toISOString(), ...extra });
const teammate = { user_id: 'u_zhang', user_name: '张三', machine_id: 'm-zhang', machine_name: 'zhang-mac' };
const remoteAgents = [
  remote(0, '部署'), remote(1, '登录改造', teammate), remote(2, '登录改造'),
  { ...remote(3, 'polyforge#652', teammate), address: 'butler:wi_652', work_item: 'polyforge#652' },
  ...Array.from({ length: 7 }, (_, index) => remote(index + 4, `远处 ${index + 1}`)), remote(11, '修 #12 的按钮'),
];
const hostAgents = [
  { id: 'coder', name: '写代码', note: '按要求改代码，在单独的工作副本里做' },
  { id: 'review', name: '代码审查', note: '只看不改，把问题列出来' },
  { id: 'plan-review', name: '审方案', note: '动工前对照最新代码挑漏洞' },
  { id: 'debug', name: '排查问题', note: '查清原因，不改代码' },
  { id: 'docs', name: '写文档', note: '按现有代码写说明' },
  { id: sessionId(70), name: '整理发布说明', note: '把这一版的改动写成大白话' },
  { id: sessionId(71), name: '翻译界面文字', note: '中英文对照，保持短' },
];
type AihubAnswer = { status?: number; json: object } | undefined;
async function routeSessions(page: Page, aihub?: (search: URLSearchParams) => AihubAnswer | Promise<AihubAnswer>, extra: HostSession[] = []) {
  const asked: { q: string | null; after: string | null; session: string | null }[] = [];
  await page.route(/\/api\/local-agents(\?|$)/, async route => route.fulfill({ json: await localAgents(new URL(route.request().url()), extra) }));
  await page.route('**/api/sessions/seed-pi/agents', route => route.fulfill({ json: { agents: hostAgents } }));
  await page.route('**/api/aihub-agents?*', async route => {
    const search = new URL(route.request().url()).searchParams;
    const q = search.get('q');
    asked.push({ q, after: search.get('after'), session: search.get('session') });
    const other = await aihub?.(search);
    if (other) { await route.fulfill(other).catch(() => undefined); return; }
    const found = remoteAgents.filter(row => !q || [row.name, row.machine_name, row.user_name, ...row.projects].some(word => word.includes(q)));
    const from = Number(search.get('after') ?? 0);
    await route.fulfill({ json: { agents: found.slice(from, from + 8), me: 'u_me', ...(from + 8 < found.length && { next_cursor: String(from + 8) }) } });
  });
  return asked;
}
const group = (page: Page, name: '本机会话' | '其他主机' | '智能体' | '文件') => fileMenu(page).getByRole('listbox', { name, exact: true });
const slow = { timeout: 20_000 };
const firstRows = (kind: Kind) => kind === 'touch' ? 3 : 5;
const more = (list: Locator) => list.getByRole('option', { name: '再加载 5 个', exact: true });
const groupTitles = (page: Page) => fileMenu(page).locator('.composer-menu-group-title');
const setComposerWidth = (page: Page, width: number) =>
  page.locator('.session-composer').evaluate((form, pixels) => { form.style.width = `${pixels}px`; }, width);

async function openMentions(page: Page, request: APIRequestContext, words = '@') {
  await openComposerSession(page, request);
  const asked = await routeSessions(page);
  await page.route('**/api/sessions/seed-pi/file-index', route => route.fulfill({ json: {
    files: Array.from({ length: 20 }, (_, index) => `file-${String(index).padStart(2, '0')}.ts`), truncated: false } }));
  await box(page).pressSequentially(words);
  await expect(group(page, '其他主机').getByRole('option', { name: /^部署/ })).toBeAttached(slow);
  for (const name of ['本机会话', '智能体', '文件'] as const) await expect(group(page, name).getByRole('option').first()).toBeAttached(slow);
  return asked;
}

const oneColumn = ['本机会话', '智能体', '文件 · 20 个匹配项', '其他主机'];
const twoColumns = [['本机会话', '其他主机'], ['智能体', '文件 · 20 个匹配项']];

export async function checkMentionGroups(page: Page, request: APIRequestContext, kind: Kind, info: TestInfo) {
  const asked = await openMentions(page, request, '问一下 @');
  const [here, there, agents, files] = [group(page, '本机会话'), group(page, '其他主机'), group(page, '智能体'), group(page, '文件')];
  const first = firstRows(kind);
  for (const list of [here, there, agents, files]) await expect(list.locator('.composer-menu-name')).toHaveCount(first);
  await checkPlaced(page, fileMenu(page));
  if (kind === 'touch') {
    await expect(fileMenu(page).locator('.composer-menu-column')).toHaveCount(1);
    await expect(groupTitles(page)).toHaveText(oneColumn);
  }
  await expect(fileMenu(page).getByRole('status')).toHaveText('文件 · 20 个匹配项');
  expect(await names(here)).toEqual(['#640 的启动智能体', '登录 "改造"', `第一行 ${'长'.repeat(36)}`, '旧会话 1', '旧会话 2'].slice(0, first));
  expect(await names(there)).toEqual(['部署', '登录改造', '登录改造', '#652 的启动智能体', '远处 1'].slice(0, first));
  const same = there.getByRole('option', { name: /^登录改造/ });
  await expect(same).toHaveText(['登录改造张三 · zhang-macpolyforge1小时前', '登录改造我的 pf-devpolyforge2小时前']);
  await expect(here.getByRole('option').nth(1)).toHaveText('登录 "改造"polyforge2小时前');
  await expect(agents.getByRole('option').nth(1)).toHaveText('代码审查只看不改，把问题列出来');
  for (const time of await here.locator('.composer-menu-time').all()) {
    expect(await time.evaluate(span => span.scrollWidth <= span.clientWidth + 1 && span.getBoundingClientRect().right <= span.closest('.composer-menu')!.getBoundingClientRect().right)).toBe(true);
  }
  const width = page.viewportSize()!.width;
  await page.screenshot({ path: info.outputPath(`mention-empty-${width}.png`), animations: 'disabled' });

  const press = async (list: Locator) => kind === 'touch' ? more(list).tap() : more(list).click();
  for (const [list, total] of [[here, 12], [there, 12], [agents, 7]] as const) {
    for (let count = first; count < total;) {
      await press(list);
      count = Math.min(count + 5, total);
      await expect(list.locator('.composer-menu-name')).toHaveCount(count, slow);
    }
    await expect(more(list)).toHaveCount(0);
    await expect(files.locator('.composer-menu-name')).toHaveCount(first);
  }
  await press(files);
  await expect(files.locator('.composer-menu-name')).toHaveCount(first + 5, slow);
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue('问一下 @');
  await page.screenshot({ path: info.outputPath(`mention-more-${width}.png`), animations: 'disabled' });
  expect(asked).toEqual([{ q: null, after: null, session: 'seed-pi' }, { q: null, after: '8', session: 'seed-pi' }]);
}

export async function checkMentionColumns(page: Page, request: APIRequestContext, info: TestInfo) {
  await openMentions(page, request);
  const menu = fileMenu(page), columns = menu.locator('.composer-menu-column');
  for (const width of [420, 419, 420]) {
    await setComposerWidth(page, width);
    await expect(columns).toHaveCount(width >= 420 ? 2 : 1);
    await checkPlaced(page, menu);
    const { width: shown, height } = (await menu.boundingBox())!;
    expect(shown).toBe(width);
    expect(height).toBeLessThanOrEqual(440);
    await expect(group(page, '智能体').locator('.composer-menu-name')).toHaveCount(width >= 420 ? 5 : 3);
    if (width < 420) await expect(groupTitles(page)).toHaveText(oneColumn);
    else for (const [at, titles] of twoColumns.entries()) await expect(columns.nth(at).locator('.composer-menu-group-title')).toHaveText(titles);
    await page.screenshot({ path: info.outputPath(`mention-columns-${width}.png`), animations: 'disabled' });
  }
  const [left, right] = [(await columns.nth(0).boundingBox())!, (await columns.nth(1).boundingBox())!];
  expect(right.x).toBeGreaterThanOrEqual(left.x + left.width - 1);
  await columns.nth(0).evaluate(column => { column.scrollTop = 10; });
  expect(await columns.evaluateAll(both => both.map(column => column.scrollTop))).toEqual([10, 0]);
  const name = group(page, '其他主机').locator('.composer-menu-name', { hasText: '登录改造' }).first();
  expect(await name.evaluate(span => span.scrollWidth <= span.clientWidth), 'a teammate\'s session is told by its name').toBe(true);

  await box(page).pressSequentially('没有这个');
  await expect(columns.nth(0).locator('.composer-menu-empty')).toHaveText(['没有匹配的会话。', '没有匹配的会话。'], slow);
  await expect(columns.nth(1).locator('.composer-menu-empty')).toHaveText(['没有匹配的智能体。', '没有匹配的文件。']);
  await expect(groupTitles(page)).toHaveText(['本机会话', '其他主机', '智能体', '文件 · 0 个匹配项']);
}

export async function checkMentionArrows(page: Page, request: APIRequestContext) {
  await openMentions(page, request);
  const menu = fileMenu(page), message = box(page);
  const row = menu.locator('[role="option"][aria-selected="true"]');
  const [left, right] = [menu.locator('.composer-menu-column').nth(0), menu.locator('.composer-menu-column').nth(1)];
  const press = async (key: string, times = 1) => { for (let n = 0; n < times; n++) await page.keyboard.press(key); };
  const top = async (list: Locator) => (await list.boundingBox())!.y;
  await expect(row).toContainText('#640 的启动智能体');
  await press('ArrowRight');
  await expect(row).toContainText('写代码');
  await press('ArrowDown', 2);
  await expect(row).toContainText('审方案');
  const height = await top(row);
  await press('ArrowLeft');
  await expect(row).toContainText('第一行');
  expect(Math.abs(await top(row) - height)).toBeLessThan(20);

  const inLeft = await left.getByRole('option').count();
  await press('ArrowDown', inLeft - 3);
  await expect(left.getByRole('option').last()).toHaveAttribute('aria-selected', 'true');
  await expect(row).toBeInViewport();
  await press('ArrowDown');
  await expect(row).toContainText('写代码');
  await press('ArrowDown', await right.getByRole('option').count());
  await expect(row).toContainText('#640 的启动智能体');
  await press('ArrowUp');
  await expect(right.getByRole('option').last()).toHaveAttribute('aria-selected', 'true');
  await expect(message).toHaveValue('@');

  const caret = () => message.evaluate((area: HTMLTextAreaElement) => area.selectionStart);
  await press('Escape');
  await message.fill('');
  await message.pressSequentially('@ 后面');
  await press('ArrowLeft', 3);
  await press('ArrowDown');
  await expect(row).toContainText('#640 的启动智能体');
  await press('ArrowRight');
  expect(await caret()).toBe(2);
  await press('ArrowLeft', 2);
  expect(await caret()).toBe(0);

  await message.fill('');
  await setComposerWidth(page, 419);
  await message.pressSequentially('@');
  await expect(row).toContainText('#640 的启动智能体');
  await press('ArrowLeft');
  expect(await caret()).toBe(0);
}

const agentChips = (page: Page) => page.getByRole('list', { name: '提到的智能体', exact: true }).getByRole('listitem');

export async function checkAgentMention(page: Page, request: APIRequestContext) {
  await openMentions(page, request, '让 @');
  const message = box(page);
  await message.pressSequentially('review');
  await expect(group(page, '智能体').locator('.composer-menu-name')).toHaveText(['代码审查', '审方案']);
  await page.keyboard.press('Enter');
  await expect(message).toHaveValue('让 @代码审查 ');
  await expect(fileMenu(page)).toHaveCount(0);
  await expect(agentChips(page)).toHaveText(['智能体 · 代码审查']);
  await message.pressSequentially('和 @大白话');
  await expect(group(page, '智能体').locator('.composer-menu-name')).toHaveText(['整理发布说明']);
  await page.keyboard.press('Tab');
  await message.pressSequentially('@代码审');
  await group(page, '智能体').getByRole('option', { name: /^代码审查/ }).click();
  await message.pressSequentially('@部署');
  await group(page, '其他主机').getByRole('option', { name: /^部署/ }).click(slow);
  await expect(message).toHaveValue('让 @代码审查 和 @整理发布说明 @代码审查 @部署 ');
  await expect(agentChips(page)).toHaveText(['智能体 · 代码审查', '智能体 · 整理发布说明']);
  await expect(chips(page)).toHaveText(['要联系的会话 · 部署（我的 pf-dev）']);
  await page.getByRole('button', { name: '移除提到的智能体 整理发布说明', exact: true }).click();
  await expect(agentChips(page)).toHaveText(['智能体 · 代码审查']);
  await expect(message).toBeFocused();
  await message.pressSequentially('看一遍');
  const [prompt] = await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  expect(sentText(prompt)).toBe(['让 @代码审查 和 @整理发布说明 @代码审查 @部署 看一遍', '',
    '［要联系的会话］', line('部署', '我的 pf-dev', `agent:${sessionId(100)}@aihub`), '',
    '［提到的智能体］', '- 代码审查，智能体编号 review：派它用 `pf agent start --agent review --text "任务"`；写进提示词或工作流时也写这个编号。'].join('\n'));
  await expect(agentChips(page)).toHaveCount(0);
}

export async function checkAgentsRefused(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await routeSessions(page);
  const refused = '这个会话是派出来的，不能再派智能体。';
  await page.route('**/api/sessions/seed-pi/agents', route => route.fulfill({ json: { agents: [], refused } }));
  await box(page).pressSequentially('@');
  await expect(fileMenu(page).getByText(refused, { exact: true })).toBeVisible(slow);
  await expect(group(page, '本机会话').locator('.composer-menu-name')).toHaveCount(5, slow);
}

export async function checkMentionOnce(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await routeSessions(page, search => ({ json: search.get('after')
    ? { agents: [remote(0, '部署'), remote(2, '只在第二个')], me: 'u_me', profile: 'second' }
    : { agents: [remote(0, '部署'), remote(1, '只在第一个')], me: 'u_me', profile: 'default', next_cursor: 'second:' } }));
  await box(page).pressSequentially('@');
  const there = group(page, '其他主机');
  await expect(there.locator('.composer-menu-name')).toHaveText(['部署', '只在第一个'], slow);
  await more(there).click();
  await expect(there.locator('.composer-menu-name')).toHaveText(['部署', '只在第一个', '只在第二个'], slow);
  const row = fileMenu(page).locator('[aria-selected="true"]');
  for (let step = 0; step < 30 && await row.textContent() !== 'README.md'; step++) await page.keyboard.press('ArrowDown');
  await expect(chosen(fileMenu(page))).toHaveText('README.md');
}

export async function checkMentionSearch(page: Page, request: APIRequestContext, info: TestInfo) {
  await openComposerSession(page, request);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const asked = await routeSessions(page, async search => {
    if (search.get('q') !== '登') return undefined;
    await held;
    return { json: { agents: [remote(50, '晚到的结果')], me: 'u_me' } };
  });
  const message = box(page);
  const [here, there] = [group(page, '本机会话'), group(page, '其他主机')];
  const found = async (word: string, local: string[], others: string[]) => {
    await message.fill('');
    await message.pressSequentially(`@${word}`);
    await expect(there.locator('.composer-menu-name')).toHaveText(others, slow);
    await expect(here.locator('.composer-menu-name')).toHaveText(local, slow);
  };
  await message.pressSequentially('@登');
  await expect.poll(() => asked.some(row => row.q === '登'), slow).toBe(true);
  await expect(fileMenu(page).getByText('正在读取…')).toBeVisible(slow);
  await message.pressSequentially('录');
  await expect.poll(() => asked.some(row => row.q === '登录'), slow).toBe(true);
  await expect(there.locator('.composer-menu-name')).toHaveText(['登录改造', '登录改造'], slow);
  release();
  await page.waitForTimeout(300);
  await expect(there.locator('.composer-menu-name')).toHaveText(['登录改造', '登录改造']);
  await expect(here.locator('.composer-menu-name')).toHaveText(['登录 "改造"']);
  await page.screenshot({ path: info.outputPath(`mention-search-${page.viewportSize()!.width}.png`), animations: 'disabled' });
  await found('张三', [], ['登录改造', '#652 的启动智能体']);
  await found('zhang', [], ['登录改造', '#652 的启动智能体']);
  await found('web', [`第一行 ${'长'.repeat(36)}`], []);
  for (const word of ['#640', 'polyforge#640', '#640的启动智能体', '#640的票管家']) await found(word, ['#640 的启动智能体'], []);
  for (const word of ['#652', 'polyforge#652', '#652的启动智能体', '#652的票管家']) await found(word, [], ['#652 的启动智能体']);
  for (const word of ['启动智能体', '票管家']) await found(word, ['#640 的启动智能体'], ['#652 的启动智能体']);
  await expect.poll(() => asked.at(-1)?.q, slow).toBe('#');
  const before = asked.length;
  await message.fill('');
  await message.fill('@部署');
  await expect(there.locator('.composer-menu-name')).toHaveText(['部署'], slow);
  expect(asked.slice(before).map(row => row.q)).toEqual(['部署']);
  await message.fill('foo@登录');
  await expect(fileMenu(page)).toHaveCount(0);
}

export async function checkAnsweringFileMenu(page: Page) {
  await openPane(page, world({ wi: 'wi_a', waiting: true,
    pending: [{ id: 'q1', at: at(1), slug: 'wi_a', title: '这份周报按什么排？', options: [] }] }));
  await cardOf(page, 'polyforge#500').click();
  const message = conversationComposer(page);
  await expect(message).toBeEnabled();
  await message.pressSequentially('@');
  const menu = fileMenu(page);
  await checkPlaced(page, menu);
  expect((await menu.boundingBox())!.width).toBeGreaterThanOrEqual(420);
  await expect(menu.locator('.composer-menu-column')).toHaveCount(1);
  await expect(menu.getByRole('status')).toHaveText('文件 · 11 个匹配项');
  await expect(menu.locator('.composer-menu-name')).toHaveCount(3);
  await more(menu).click();
  await expect(menu.locator('.composer-menu-name')).toHaveCount(8);
}

export async function checkMentionMark(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  let releaseEmpty = () => {};
  const heldEmpty = new Promise<void>(resolve => { releaseEmpty = resolve; });
  await routeSessions(page, async search => {
    if (search.get('q')) return undefined;
    await heldEmpty;
    return { json: { agents: [remote(0, '部署')], me: 'u_me' } };
  });
  await page.route(/\/api\/local-agents(\?|$)/, route => route.fulfill({ json: { agents: [] } }));
  await page.route('**/api/sessions/seed-pi/agents', route => route.fulfill({ json: { agents: [hostAgents[1]!] } }));

  const message = box(page);
  await message.pressSequentially('@');
  await expect(chosen(fileMenu(page))).toHaveText('代码审查', slow);
  releaseEmpty();
  await expect(group(page, '其他主机').locator('.composer-menu-name')).toHaveText(['部署'], slow);
  await expect(chosen(fileMenu(page))).toHaveText('代码审查');
  await page.keyboard.press('Enter');
  await expect(message).toHaveValue('@代码审查 ');
}

export async function checkMentionMarkBeforeAgents(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  let releaseChat = () => {};
  const heldChat = new Promise<void>(resolve => { releaseChat = resolve; });
  let releaseAgents = () => {};
  const heldAgents = new Promise<void>(resolve => { releaseAgents = resolve; });
  await routeSessions(page, async search => {
    if (search.get('q') !== 'chat') return undefined;
    await heldChat;
    return { json: { agents: [remote(1, 'chat 会话')], me: 'u_me' } };
  });
  await page.route('**/api/sessions/seed-pi/agents', async route => {
    await heldAgents;
    await route.fulfill({ json: { agents: hostAgents } });
  });

  const message = box(page);
  await message.pressSequentially('@chat');
  await expect(chosen(fileMenu(page))).toHaveText('ChatInput.tsx', slow);
  releaseChat();
  await expect(group(page, '其他主机').locator('.composer-menu-name')).toHaveText(['chat 会话'], slow);
  releaseAgents();
  await expect(fileMenu(page).getByText('没有匹配的智能体。', { exact: true })).toBeVisible(slow);
  await expect(chosen(fileMenu(page))).toHaveText('ChatInput.tsx');
  await page.keyboard.press('Enter');
  await expect(message).toHaveValue('@src/components/ChatInput.tsx ');
}

export async function checkMentionWithoutAihub(page: Page, request: APIRequestContext, info: TestInfo) {
  await openComposerSession(page, request);
  const reason = '读不到内置 AIHub：连不上。';
  await routeSessions(page, () => ({ status: 502, json: { error: reason } }));
  const message = box(page);
  await message.pressSequentially('@');
  await expect(fileMenu(page).getByText(reason)).toBeVisible(slow);
  for (const name of ['本机会话', '智能体', '文件'] as const) await expect(group(page, name).locator('.composer-menu-name')).toHaveCount(5, slow);
  await page.screenshot({ path: info.outputPath(`mention-without-aihub-${page.viewportSize()!.width}.png`), animations: 'disabled' });
  await group(page, '文件').getByRole('option', { name: /README\.md/ }).click();
  await expect(message).toHaveValue('@README.md ');
  await message.pressSequentially('@640');
  await group(page, '本机会话').getByRole('option', { name: /#640 的启动智能体/ }).click();
  await expect(message).toHaveValue('@README.md @#640 的启动智能体 ');
  await expect(chips(page)).toContainText('#640 的启动智能体（本机）');
}

export async function checkMentionLeftOut(page: Page, request: APIRequestContext, info: TestInfo) {
  await openComposerSession(page, request);
  const reason = '读不到内置 AIHub：连不上。';
  await routeSessions(page, search => ({ json: search.get('after')
    ? { agents: [remote(1, '登录改造')], me: 'u_me', profile: 'lab' }
    : { agents: [remote(0, '部署')], me: 'u_me', profile: 'lab', next_cursor: 'lab:c2', missing: [reason] } }));
  await box(page).pressSequentially('@');
  const there = group(page, '其他主机'), said = fileMenu(page).getByText(reason, { exact: true });
  await expect(there.locator('.composer-menu-name')).toHaveText(['部署'], slow);
  await expect(said).toBeVisible();
  expect((await said.boundingBox())!.y).toBeGreaterThanOrEqual((await there.boundingBox())!.y + (await there.boundingBox())!.height - 1);
  await said.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`mention-left-out-${page.viewportSize()!.width}.png`), animations: 'disabled' });
  await more(there).click();
  await expect(there.locator('.composer-menu-name')).toHaveText(['部署', '登录改造'], slow);
  await expect(said).toBeVisible();
}

const chips = (page: Page) => page.getByRole('list', { name: '要联系的会话', exact: true }).getByRole('listitem');
async function pick(page: Page, name: '本机会话' | '其他主机', option: RegExp, kind: Kind = 'keys') {
  const row = group(page, name).getByRole('option', { name: option });
  await expect(row).toBeVisible(slow);
  await (kind === 'touch' ? row.tap() : row.click());
}

export async function checkMentionStarted(page: Page, request: APIRequestContext, kind: Kind) {
  await openComposerSession(page, request);
  const started = { id: sessionId(30), ago: 1, title: '派出去的排查', workspace: '/w/polyforge', startedBy: 'seed-pi' };
  await routeSessions(page, undefined, [started]);
  const message = box(page);
  const here = group(page, '本机会话');
  const startedName = here.locator('.composer-menu-name', { hasText: '派出去的排查' });
  await message.pressSequentially('@');
  await expect(here.locator('.composer-menu-name')).toHaveCount(firstRows(kind), slow);
  await expect(startedName).toHaveCount(0);
  await message.pressSequentially('派出去');
  await expect(here.locator('.composer-menu-name')).toHaveText(['派出去的排查'], slow);
  for (const _ of '派出去') await message.press('Backspace');
  await expect(here.locator('.composer-menu-name')).toHaveCount(firstRows(kind), slow);
  await expect(startedName).toHaveCount(0);
  await message.pressSequentially('派出去');
  await pick(page, '本机会话', /派出去的排查/, kind);
  await expect(message).toHaveValue('@派出去的排查 ');
  await expect(chips(page)).toHaveText(['要联系的会话 · 派出去的排查（本机）']);
}

const sentText = (item: Request) => item.postDataJSON().message as string;
const line = (name: string, place: string, address: string, profile = '') =>
  `- ${name}（${place}），地址 ${address}：用 \`pf ${profile}msg send --to ${address} --text "要说的话"\` 联系，回信会送到本会话。`;

export async function checkMentionSent(page: Page, request: APIRequestContext, kind: Kind, info: TestInfo) {
  await openComposerSession(page, request);
  await routeSessions(page);
  const message = box(page);
  await message.pressSequentially('请 @改造');
  await pick(page, '本机会话', /登录/, kind);
  await expect(message).toHaveValue('请 @登录 改造 ');
  await expect(fileMenu(page)).toHaveCount(0);
  await message.pressSequentially('和 @部');
  await pick(page, '其他主机', /部署/, kind);
  await message.pressSequentially('@部');
  await pick(page, '其他主机', /部署/, kind);
  await expect(message).toHaveValue('请 @登录 改造 和 @部署 @部署 ');
  await expect(chips(page)).toHaveText(['要联系的会话 · 登录 "改造"（本机）', '要联系的会话 · 部署（我的 pf-dev）']);
  await expect(page.locator('.session-composer')).not.toContainText('agent:');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath(`mention-chips-${page.viewportSize()!.width}.png`), animations: 'disabled' });
  await message.pressSequentially('对一下环境变量');
  const [prompt] = await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  expect(sentText(prompt)).toBe(['请 @登录 改造 和 @部署 @部署 对一下环境变量', '', '［要联系的会话］',
    line('登录 "改造"', '本机', `agent:${sessionId(20)}@localhost`), line('部署', '我的 pf-dev', `agent:${sessionId(100)}@aihub`)].join('\n'));
  await expect(chips(page)).toHaveCount(0);
  await expect(message).toHaveValue('');
}

export async function checkMentionOnDevice(page: Page, request: APIRequestContext) {
  await page.route('**/api/web-auth', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), device: { id: 'dev_1', name: 'phone' } } });
  });
  await openComposerSession(page, request);
  await routeSessions(page);
  await box(page).pressSequentially('@');
  for (const name of ['本机会话', '智能体', '文件', '其他主机'] as const) await expect(group(page, name).locator('.composer-menu-name')).toHaveCount(3, slow);
  await pick(page, '其他主机', /部署/, 'touch');
  await expect(box(page)).toHaveValue('@部署 ');
  const [prompt] = await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  expect(sentText(prompt)).toBe(['@部署', '', '［要联系的会话］', line('部署', '我的 pf-dev', `agent:${sessionId(100)}@aihub`)].join('\n'));
}

export async function checkMentionRemoved(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await routeSessions(page, () => ({ json: { agents: [remote(0, '部署'), remoteAgents[3]], me: 'u_me', profile: 'work' } }));
  const message = box(page);
  await message.pressSequentially('@');
  await pick(page, '其他主机', /#652 的启动智能体/);
  await message.pressSequentially('@');
  await pick(page, '其他主机', /部署/);
  await expect(chips(page)).toHaveCount(2);
  await page.getByRole('button', { name: '移除要联系的会话 部署', exact: true }).click();
  await expect(chips(page)).toHaveText(['要联系的会话 · #652 的启动智能体（张三 · zhang-mac）']);
  await expect(message).toBeFocused();
  const [prompt] = await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  expect(sentText(prompt)).toBe(['@#652 的启动智能体 @部署', '', '［要联系的会话］',
    line('#652 的启动智能体', '张三 · zhang-mac', 'butler:wi_652@aihub', '--profile work ')].join('\n'));
  await release(page, request);
  await message.pressSequentially('@');
  await pick(page, '其他主机', /部署/);
  await page.getByRole('button', { name: '移除要联系的会话 部署', exact: true }).click();
  const [plain] = await Promise.all([page.waitForRequest(isPrompt), page.getByRole('button', { name: '发送', exact: true }).click()]);
  expect(sentText(plain)).toBe('@部署 ');
}

export async function checkMentionRestored(page: Page, request: APIRequestContext) {
  await openComposerSession(page, request);
  await routeSessions(page);
  await page.route('**/api/agent/seed-pi', route => route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 400, json: { error: '主机拒绝了这条消息。', accepted: false } }) : route.fallback());
  const message = box(page);
  await message.pressSequentially('@部');
  await pick(page, '其他主机', /部署/);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(chips(page)).toHaveCount(0);
  await page.getByRole('button', { name: '改后重发', exact: true }).click(slow);
  await expect(message).toHaveValue('@部署 ');
  await expect(chips(page)).toHaveText(['要联系的会话 · 部署（我的 pf-dev）']);
}
