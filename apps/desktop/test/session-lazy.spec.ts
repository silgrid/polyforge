// carries: apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/App.tsx, packages/ui/src/session/list/index.ts, packages/ui/src/session/model/session-groups.ts, packages/ui/src/session/composer-state.ts, packages/ui/src/session/pane-layout.ts, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/send-queue.ts, packages/ui/src/files/file-edit.ts, packages/ui/src/kit/requests/page-client.ts
import { expect as quick, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { editableHost } from './file-edit-fixture.ts';
import { side } from './file-explorer-fixture.ts';
import { plainSession } from './new-session.ts';
import { signIn } from './page-fixture.ts';

const expect = quick.configure({ timeout: 20_000 });
const id = 'fixture-1';
const workspaces = { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }] };
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTaUAAAAASUVORK5CYII=';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const box = (page: Page) => selected(page).getByRole('textbox', { name: '消息', exact: true });
const tabs = (page: Page) => page.locator('.conversation-pane').getByRole('tab');
const send = (page: Page) => selected(page).getByRole('button', { name: '发送', exact: true }).click();
const close = (page: Page, name = '新会话') => selected(page).getByRole('button', { name: `关闭 ${name}`, exact: true }).click();
const asked = (page: Page) => page.getByRole('dialog', { name: '关掉这个会话？', exact: true });
const answer = (page: Page, name: '取消' | '关掉') => asked(page).getByRole('button', { name, exact: true }).click();
const toast = (page: Page) => page.locator('.desktop-toast');
const nameless = (page: Page) => rail(page).getByRole('button', { name: /^新(会话|对话) / });
const listed = (page: Page, name: string) => rail(page).getByRole('button', { name: `${name} Pi`, exact: true });
const text = (value: string) => ({ role: 'user', content: [{ type: 'text', text: value }] });
const isList = (url: URL) => url.pathname === '/api/sessions';

async function post(request: APIRequestContext, path: string, data: object) {
  expect((await request.post(path, { data })).ok(), path).toBe(true);
}

function watch(page: Page) {
  const seen = { deletes: [] as string[], created: 0, prompts: [] as string[] };
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'DELETE' && pathname.startsWith('/api/sessions/')) seen.deletes.push(pathname.slice('/api/sessions/'.length));
    if (request.method() === 'POST' && /^\/api\/sessions\/[^/]+\/delete$/.test(pathname)) seen.deletes.push(`with history: ${pathname}`);
    if (pathname === '/api/agent/new') seen.created++;
    if (request.method() === 'POST' && /^\/api\/agent\/[^/]+$/.test(pathname) && request.postDataJSON()?.type === 'prompt') seen.prompts.push(request.postDataJSON().message);
  });
  return seen;
}

const listRead = (page: Page) => page.waitForResponse(response => isList(new URL(response.url())) && response.ok());

async function plus(page: Page, name = '在 work 新建会话') {
  const seen = watch(page);
  const read = listRead(page);
  await plainSession(rail(page).getByRole('button', { name, exact: true }));
  await expect(selected(page)).toHaveAttribute('data-session', id);
  await expect(box(page)).toBeFocused();
  await read;
  return seen;
}

async function open(page: Page, request: APIRequestContext, data: object = {}) {
  await post(request, '/__fixture/reset', { workspaces, ...data });
  await signIn(page);
}

async function expectAsks(page: Page, name?: string) {
  await close(page, name);
  await expect(asked(page)).toContainText('还没发出或保存的内容会丢掉。');
}

async function deletedElsewhere(page: Page) {
  const read = listRead(page);
  await read;
  expect((await page.request.delete(`/api/sessions/${id}`)).ok()).toBe(true);
  await listRead(page);
  await listRead(page);
}

test.use({ viewport: { width: 1440, height: 980 } });
test.describe.configure({ timeout: 90_000 });

test('新建后标签页打开、光标在输入框，侧栏、计数、已归档、选会话的对话框里都没有它', async ({ page, request }, testInfo) => {
  await open(page, request, { archived: ['seed-claude'] });
  const counts = rail(page).locator('.shell-group-count');
  const archived = rail(page).getByRole('button', { name: /已归档/ });
  await expect(rail(page).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
  const before = [await counts.allTextContents(), await archived.innerText()];
  await plus(page);
  await expect(tabs(page)).toHaveText(['新会话']);
  await listRead(page);
  await expect(nameless(page)).toHaveCount(0);
  expect([await counts.allTextContents(), await archived.innerText()]).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath('session-lazy-new-1440x980.png') });
  await archived.click();
  await expect(rail(page).getByRole('button', { name: /^Claude 历史/ })).toBeVisible();
  await expect(nameless(page)).toHaveCount(0);
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await selected(page).getByRole('button', { name: '选择会话', exact: true }).click();
  const picker = page.getByRole('dialog');
  await expect(picker.getByText('Pi 历史')).toBeVisible();
  await expect(picker.locator('strong', { hasText: /^新(会话|对话)$/ })).toHaveCount(0);
});

test('刚新建就读到一份不含它的列表，标签页还在', async ({ page, request }) => {
  await open(page, request);
  await page.route(isList, async route => {
    const response = await route.fetch();
    const list = await response.json() as { sessions: { id: string }[] };
    await route.fulfill({ response, json: { ...list, sessions: list.sessions.filter(row => row.id !== id) } });
  });
  await plus(page);
  await listRead(page);
  await listRead(page);
  await expect(tabs(page)).toHaveText(['新会话']);
  await expect(nameless(page)).toHaveCount(0);
});

test('刷新页面，空会话的标签页还在', async ({ page, request }) => {
  await open(page, request);
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/client-state' &&
    (response.request().postData() ?? '').includes(id));
  await plus(page);
  await saved;
  await page.reload();
  await expect(selected(page)).toHaveAttribute('data-session', id);
  await expect(box(page)).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
  await expect(nameless(page)).toHaveCount(0);
});

test('发出第一句话就进列表，名字是这句话，中间不出现「新会话」', async ({ page, request }, testInfo) => {
  await open(page, request);
  await rail(page).evaluate(node => {
    const seen: string[] = [];
    const look = () => { if (/新会话|新对话/.test((node as HTMLElement).innerText)) seen.push((node as HTMLElement).innerText); };
    new MutationObserver(look).observe(node, { childList: true, subtree: true, characterData: true });
    Object.assign(window, { namelessSeen: seen });
  });
  await plus(page);
  const taken = Promise.withResolvers<void>();
  await page.route(`**/api/agent/${id}`, async route => {
    if (route.request().postDataJSON()?.type === 'prompt') await taken.promise;
    await route.fallback();
  });
  await box(page).fill('把登录页改成两栏');
  await send(page);
  await expect(listed(page, '把登录页改成两栏')).toBeVisible();
  await expect(tabs(page)).toHaveText(['把登录页改成两栏']);
  await listRead(page);
  await expect(listed(page, '把登录页改成两栏')).toHaveAttribute('aria-current', 'true');
  taken.resolve();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  await listRead(page);
  await expect(listed(page, '把登录页改成两栏')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('session-lazy-sent-1440x980.png') });
  expect(await page.evaluate(() => (window as unknown as { namelessSeen: string[] }).namelessSeen)).toEqual([]);
});

test('第一句话没发成，这个会话又不在列表里，关标签页先问', async ({ page, request }) => {
  await open(page, request, { reject: true });
  const seen = await plus(page);
  await page.route(isList, route => route.abort());
  await box(page).fill('发不出去的话');
  await send(page);
  await expect(selected(page).getByText(/未送达/)).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /发不出去的话/ })).toHaveCount(0);
  await expectAsks(page, '发不出去的话');
  expect(seen.deletes).toEqual([]);
});

test.describe('手机', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const nav = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });
  const back = (page: Page) => page.getByRole('button', { name: '关闭会话导航', exact: true }).click({ position: { x: 380, y: 400 } });
  const start = async (page: Page, request: APIRequestContext) => {
    await open(page, request);
    await nav(page).tap();
    await plainSession(rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }));
    await expect(selected(page)).toHaveAttribute('data-session', id);
  };

  test('手机：新建后不在列表里，发出第一句话才进', async ({ page, request }, testInfo) => {
    await start(page, request);
    await listRead(page);
    await nav(page).tap();
    await expect(rail(page).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
    await expect(nameless(page)).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('session-lazy-phone-list-390x844.png') });
    await back(page);
    await box(page).fill('手机上说的话');
    await send(page);
    await expect(selected(page).locator('[data-streaming]')).toBeVisible();
    await nav(page).tap();
    await expect(listed(page, '手机上说的话')).toBeVisible();
  });

  test('手机：新建后退回列表，不点会话再返回，空会话的输入框还在', async ({ page, request }) => {
    await start(page, request);
    await nav(page).tap();
    await expect(rail(page).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
    await expect(nameless(page)).toHaveCount(0);
    await back(page);
    await expect(box(page)).toBeVisible();
    await expect(selected(page)).toHaveAttribute('data-session', id);
  });
});

test('没有内容，关标签页不问，只发一次删除', async ({ page, request }) => {
  await open(page, request);
  const seen = await plus(page);
  await box(page).fill('  ');
  await close(page);
  await expect(tabs(page)).toHaveCount(0);
  await expect(asked(page)).toHaveCount(0);
  await expect.poll(() => seen.deletes).toEqual([id]);
  await listRead(page);
  await expect(toast(page)).toHaveCount(0);
  expect(seen).toEqual({ deletes: [id], created: 1, prompts: [] });
});

test('写了字，关标签页先问；取消后字还在、没有删除；确认后先关再删，之后没有新建会话的请求', async ({ page, request }, testInfo) => {
  await open(page, request);
  const seen = await plus(page);
  await box(page).fill('还没想好');
  await expectAsks(page);
  await page.screenshot({ path: testInfo.outputPath('session-lazy-ask-1440x980.png') });
  await answer(page, '取消');
  await expect(asked(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('还没想好');
  expect(seen.deletes).toEqual([]);
  let tabsLeft: number | undefined;
  await page.route(`**/api/sessions/${id}`, async route => {
    if (route.request().method() === 'DELETE') tabsLeft = await tabs(page).count();
    await route.fallback();
  });
  await expectAsks(page);
  await answer(page, '关掉');
  await expect(tabs(page)).toHaveCount(0);
  await expect.poll(() => tabsLeft).toBe(0);
  await listRead(page);
  await expect(toast(page)).toHaveCount(0);
  expect(seen).toEqual({ deletes: [id], created: 1, prompts: [] });
});

test('贴了图、正在上传附件，关标签页先问', async ({ page, request }) => {
  await open(page, request);
  const seen = await plus(page);
  const files = selected(page).locator('.session-attachments input[type=file]');
  await files.setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from(pixel, 'base64') });
  const attached = selected(page).getByRole('list', { name: '待发送附件' }).getByRole('listitem');
  await expect(attached).toHaveCount(1);
  await expectAsks(page);
  await answer(page, '取消');
  await expect(attached).toHaveCount(1);
  await attached.getByRole('button', { name: '移除附件 pixel.png', exact: true }).click();
  const uploading = Promise.withResolvers<void>(), uploaded = Promise.withResolvers<void>();
  await page.route(/\/uploads\?/, async route => {
    uploading.resolve();
    await uploaded.promise;
    await route.fulfill({ json: { path: '.polyforge-attachments/0-note.txt' } });
  });
  await files.setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('note\n') });
  await uploading.promise;
  await expect(attached).toHaveCount(0);
  await expectAsks(page);
  await answer(page, '取消');
  expect(seen.deletes).toEqual([]);
  await expectAsks(page);
  await answer(page, '关掉');
  await expect(tabs(page)).toHaveCount(0);
  const answered = page.waitForResponse(/\/uploads\?/);
  uploaded.resolve();
  await answered;
  let warned = false;
  page.on('dialog', dialog => { warned = true; void dialog.accept(); });
  await page.reload();
  await expect(rail(page).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
  expect(warned).toBe(false);
});

test('带着预填内容（在会话里聊、来信），关标签页先问', async ({ page, request }) => {
  await open(page, request, { workspaces: { ...workspaces, cells: [{ profile: 'default', state: 'serving', configHash: 'a' }] } });
  await page.route('**/api/polyforge/work-items/wi_fixture10?*', route => route.fulfill({ json: { item: { id: 'wi_fixture10', slug: 'polyforge#10',
    project: 'polyforge', profile: 'default', goal: '检查 polyforge 的发布说明', status: 'draft', displayStatus: 'draft', content: '先记下。' } } }));
  const letter = { id: 'conv_a', profile: 'default', from: { mine: false, person: '张三', agent: 'session', name: '登录改造' }, title: '联调脚本报 401',
    to: { mine: true }, state: 'pending', lastId: 'conv_a-1', lastAt: new Date().toISOString() };
  await page.route(/\/api\/agent-rounds/, route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/conv_a')
    ? { letters: [{ id: 'conv_a-1', from: letter.from, text: '联调脚本报 401', at: letter.lastAt }] }
    : { missing: [], notices: [], hubs: [{ profile: 'default', total: { pending: 1 } }], groups: { pending: { total: 1, rows: [letter] },
      away: { total: 0, rows: [] }, local: { total: 0, rows: [] }, done: { total: 0, rows: [] } } } }));
  await page.route(/\/api\/message-drafts/, route => route.fulfill({ json: { drafts: [] } }));
  await page.route(/\/api\/team-messages/, route => route.fulfill({ json: { owner: 'me', contacts: [], conversations: [], projects: [] } }));
  const seen = watch(page);
  await page.getByRole('button', { name: '工单入口' }).click();
  await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#10/ }).click();
  await page.getByRole('group', { name: '还没聊清楚' }).getByRole('button', { name: '在会话里聊' }).click();
  await expect(box(page)).toHaveValue(/polyforge#10/);
  await expectAsks(page);
  await answer(page, '关掉');
  await expect(tabs(page)).toHaveCount(0);

  await page.getByRole('button', { name: '团队消息', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '团队消息', exact: true });
  await panel.getByRole('tab', { name: 'Agent', exact: true }).click();
  await panel.locator('.team-messages-row').filter({ hasText: '联调脚本报 401' }).click();
  await panel.getByRole('button', { name: '选会话处理', exact: true }).click();
  await page.getByRole('dialog', { name: '用哪个会话处理？', exact: true }).getByRole('button', { name: /^新建会话/ }).click();
  await expect(selected(page).getByRole('list', { name: '附上的原文', exact: true })).toContainText('来信');
  await expect(box(page)).toHaveValue('');
  await expectAsks(page);
  await answer(page, '取消');
  expect(seen.deletes).toEqual([id]);
});

test('断网时排队的消息，关标签页先问；切到别的标签页，点「待发」提示回到这个空会话', async ({ page, request }) => {
  await open(page, request);
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  const seen = await plus(page);
  await post(request, '/__fixture/outage', { offline: true });
  await post(request, '/__fixture/drop', { id, failures: 99 });
  const reveal = page.locator('.connection-bar').getByRole('button', { name: '1 条消息待发送', exact: true });
  await expect(page.locator('.connection-bar')).toBeVisible();
  await box(page).fill('断网时说的');
  await send(page);
  await expect(reveal).toBeVisible();
  await expect(box(page)).toHaveValue('');
  await expect(nameless(page)).toHaveCount(0);
  await expectAsks(page);
  await answer(page, '取消');
  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await reveal.click();
  await expect(selected(page)).toHaveAttribute('data-session', id);
  await expect(selected(page).getByRole('region', { name: '待发送', exact: true })).toContainText('断网时说的');
  await expectAsks(page);
  await answer(page, '关掉');
  await expect(tabs(page)).toHaveText(['Pi 历史']);
  await expect(reveal).toHaveCount(0);
  await post(request, '/__fixture/outage', { offline: false });
  await post(request, '/__fixture/drop', { id, failures: 0 });
  await listRead(page);
  expect([seen.prompts, seen.created]).toEqual([[], 1]);
});

const edited = async (page: Page) => {
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  await files.getByRole('navigation', { name: '项目文件树' }).getByRole('button', { name: 'a.txt', exact: true }).click();
  const editor = files.locator('.file-view').getByRole('textbox', { name: '编辑 a.txt', exact: true });
  await editor.fill('beta\n');
  await expect(files.locator('.file-view').getByRole('img', { name: '未保存' })).toBeVisible();
  return editor;
};

test('「对话」的文件栏里有没保存的修改，关标签页先问；取消后修改还在，关掉就丢掉', async ({ page, request }) => {
  await open(page, request);
  await editableHost(page, { 'a.txt': { text: 'alpha\n' } }, [id]);
  const seen = await plus(page, '新建对话');
  const editor = await edited(page);
  await expectAsks(page);
  await answer(page, '取消');
  await expect(editor).toHaveValue('beta\n');
  expect(seen.deletes).toEqual([]);
  await expectAsks(page);
  await answer(page, '关掉');
  await expect.poll(() => seen.deletes).toEqual([id]);
  await expect(page.getByRole('complementary', { name: '文件', exact: true }).getByRole('img', { name: '未保存' })).toHaveCount(0);
});

test('工作空间里的文件有没保存的修改，关掉空会话不问，修改还在', async ({ page, request }) => {
  await open(page, request, { workspaces: { list: [...workspaces.list, { path: '/fixture/side', name: 'side', bindings: [] }] } });
  await editableHost(page, { 'a.txt': { text: 'alpha\n' } }, [side]);
  const seen = await plus(page, '在 side 新建会话');
  const editor = await edited(page);
  await close(page);
  await expect(tabs(page)).toHaveCount(0);
  await expect(asked(page)).toHaveCount(0);
  await expect.poll(() => seen.deletes).toEqual([id]);
  await expect(editor).toHaveValue('beta\n');
});

test('两个空的「对话」在同一目录：关第一个不问，修改还在；关最后一个才先问', async ({ page, request }) => {
  await open(page, request);
  await editableHost(page, { 'a.txt': { text: 'alpha\n' } }, [id, 'fixture-2']);
  const seen = await plus(page, '新建对话');
  const editor = await edited(page);
  await plainSession(rail(page).getByRole('button', { name: '新建对话', exact: true }));
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await tabs(page).first().click();
  await expect(selected(page)).toHaveAttribute('data-session', id);
  await selected(page).getByRole('button', { name: '关闭 新会话', exact: true }).first().click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(asked(page)).toHaveCount(0);
  await expect.poll(() => seen.deletes).toEqual([id]);
  await expect(editor).toHaveValue('beta\n');
  await expectAsks(page);
  await answer(page, '取消');
  expect(seen.deletes).toEqual([id]);
  await expect(editor).toHaveValue('beta\n');
});

test('发过话马上关标签页，不发删除，没有报错提示', async ({ page, request }) => {
  await open(page, request);
  const seen = await plus(page);
  await box(page).fill('发完就关');
  await send(page);
  await close(page, '发完就关');
  await expect(tabs(page)).toHaveCount(0);
  await listRead(page);
  await expect(asked(page)).toHaveCount(0);
  await expect(toast(page)).toHaveCount(0);
  await expect(listed(page, '发完就关')).toBeVisible();
  expect(seen).toEqual({ deletes: [], created: 1, prompts: ['发完就关'] });
});

for (const [why, data] of [['断网', {}], ['主机拒收', { reject: true }]] as const) {
  test(`发完就关、请求失败（${why}），会话还在侧栏，点开能找回这句话`, async ({ page, request }) => {
    await open(page, request, data);
    const seen = await plus(page);
    const closed = Promise.withResolvers<void>();
    await page.route(`**/api/agent/${id}`, async route => {
      if (route.request().postDataJSON()?.type !== 'prompt') return route.fallback();
      await closed.promise;
      return why === '断网' ? route.abort() : route.fallback();
    });
    await box(page).fill('发完就关掉的话');
    const sending = page.waitForRequest(request => request.url().endsWith(`/api/agent/${id}`) && request.postDataJSON()?.type === 'prompt');
    await send(page);
    await sending;
    await close(page, '发完就关掉的话');
    await expect(tabs(page)).toHaveCount(0);
    closed.resolve();
    await listRead(page);
    await listRead(page);
    await expect(listed(page, '发完就关掉的话')).toBeVisible();
    await listed(page, '发完就关掉的话').click();
    await expect(selected(page).getByText('发完就关掉的话').first()).toBeVisible();
    expect(seen.deletes).toEqual([]);
  });
}

test('发送途中断了，关标签页先问', async ({ page, request }) => {
  await open(page, request);
  const seen = await plus(page);
  await page.route(`**/api/agent/${id}`, async route => {
    if (route.request().postDataJSON()?.type !== 'prompt') return route.fallback();
    await post(request, '/__fixture/outage', { offline: true });
    await post(request, '/__fixture/drop', { id, failures: 99 });
    return route.abort();
  });
  await box(page).fill('断在半路');
  await send(page);
  await expect(selected(page).getByRole('region', { name: '待发送', exact: true })).toContainText('网络中断，发送结果未知；恢复后自动重发，不会重复。');
  await selected(page).locator('.pane-tab-close').click();
  await expect(asked(page)).toBeVisible();
  await answer(page, '取消');
  expect(seen.deletes).toEqual([]);
});

test('第一句话发到了，后面的话还排着：没读到新列表时会话也留在侧栏', async ({ page, request }) => {
  await open(page, request);
  await plus(page);
  await page.route(isList, route => route.abort());
  await box(page).fill('第一句话');
  await send(page);
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  await page.route(`**/api/agent/${id}`, route => route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 409, json: { error: 'Pi is compacting the context; send once it ends.', accepted: false, reason: 'pi-compacting' } }) : route.fallback());
  await box(page).fill('排着的话');
  await selected(page).getByRole('button', { name: '引导', exact: true }).click();
  await expect(selected(page).getByRole('region', { name: '待发送', exact: true }).getByRole('listitem')).toHaveAttribute('data-state', 'held');
  await box(page).fill('再写一句');
  await expect(box(page)).toHaveValue('再写一句');
  await expect(listed(page, '第一句话')).toBeVisible();
});

test('只起了名，关标签页不删', async ({ page, request }) => {
  await open(page, request);
  const seen = await plus(page);
  expect((await page.request.patch(`/api/sessions/${id}`, { data: { name: '登录页' } })).ok()).toBe(true);
  await expect(listed(page, '登录页')).toBeVisible();
  await box(page).fill('没发的字');
  await close(page, '登录页');
  await expect(tabs(page)).toHaveCount(0);
  await expect(asked(page)).toHaveCount(0);
  await listRead(page);
  await expect(listed(page, '登录页')).toBeVisible();
  expect(seen.deletes).toEqual([]);
});

test('主机上已有别的设备发的话，这边还当它是空的：关标签页后会话还在，之后列表里照常显示', async ({ page, request }) => {
  await open(page, request);
  const seen = await plus(page);
  await page.route(isList, route => route.abort());
  await post(request, '/__fixture/emit', { id, history: text('手机上说的'), event: { type: 'fixture' } });
  await close(page);
  await expect(tabs(page)).toHaveCount(0);
  await expect(toast(page)).toHaveText('空会话删除失败：会话已有消息，不能删除。');
  expect(seen.deletes).toEqual([id]);
  await page.unroute(isList);
  await listed(page, '手机上说的').click();
  await expect(selected(page).getByRole('region', { name: '会话历史' })).toContainText('手机上说的');
});

test('别处删掉空会话，没写字的标签页自己关', async ({ page, request }) => {
  await open(page, request);
  const seen = await plus(page);
  await listRead(page);
  expect((await page.request.delete(`/api/sessions/${id}`)).ok()).toBe(true);
  await expect(tabs(page)).toHaveCount(0);
  expect(seen).toEqual({ deletes: [], created: 1, prompts: [] });
});

for (const [what, put] of [
  ['写了字', async (page: Page) => { await box(page).fill('还没发的字'); }],
  ['带附件', async (page: Page) => {
    await selected(page).locator('.session-attachments input[type=file]')
      .setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from(pixel, 'base64') });
    await expect(selected(page).getByRole('list', { name: '待发送附件' }).getByRole('listitem')).toHaveCount(1);
    await box(page).fill('还没发的字');
  }],
] as const) {
  test(`别处删掉空会话，${what}的，标签页和内容都留着，没有新建会话的请求；点发送，提示「未送达」，点「编辑」字回到输入框；自己关时先问，不发删除`, async ({ page, request }) => {
    await open(page, request);
    const seen = await plus(page);
    await put(page);
    const attachments = selected(page).getByRole('list', { name: '待发送附件' }).getByRole('listitem');
    const attached = await attachments.count();
    await deletedElsewhere(page);
    await expect(tabs(page)).toHaveText(['新会话']);
    await expect(box(page)).toHaveValue('还没发的字');
    await expect(attachments).toHaveCount(attached);
    await send(page);
    await expect(selected(page).getByText(/未送达：.*Session not found/)).toBeVisible();
    await selected(page).getByRole('button', { name: '编辑', exact: true }).click();
    await expect(box(page)).toHaveValue('还没发的字');
    await expect(attachments).toHaveCount(attached);
    await expectAsks(page);
    await answer(page, '关掉');
    await expect(tabs(page)).toHaveCount(0);
    await listRead(page);
    expect([seen.deletes, seen.created]).toEqual([[], 1]);
  });
}

test('别处删掉空会话，有排队消息的，标签页和消息都留着；自己关时先问，不发删除', async ({ page, request, context }) => {
  await open(page, request);
  const seen = await plus(page);
  await listRead(page);
  await context.setOffline(true);
  await expect(page.locator('.connection-bar')).toBeVisible();
  await box(page).fill('排队的话');
  await send(page);
  await expect(selected(page).getByRole('region', { name: '待发送', exact: true })).toContainText('排队的话');
  await post(request, '/api/web-auth', { password: 'fixture-secret' });
  expect((await request.delete(`/api/sessions/${id}`)).ok()).toBe(true);
  const read = listRead(page);
  await context.setOffline(false);
  await read;
  await listRead(page);
  await expect(tabs(page)).toHaveCount(1);
  await expect(selected(page).getByText('排队的话').first()).toBeVisible();
  await selected(page).locator('.pane-tab-close').click();
  await expect(asked(page)).toBeVisible();
  await answer(page, '关掉');
  await expect(tabs(page)).toHaveCount(0);
  await listRead(page);
  expect([seen.deletes, seen.created]).toEqual([[], 1]);
});

test('别处删掉空的「对话」，文件栏里有没保存的修改，标签页和修改都留着', async ({ page, request }) => {
  await open(page, request);
  await editableHost(page, { 'a.txt': { text: 'alpha\n' } }, [id]);
  const seen = await plus(page, '新建对话');
  const editor = await edited(page);
  await deletedElsewhere(page);
  await expect(tabs(page)).toHaveText(['新会话']);
  await expect(editor).toHaveValue('beta\n');
  await expectAsks(page);
  await answer(page, '取消');
  expect(seen.deletes).toEqual([]);
});
