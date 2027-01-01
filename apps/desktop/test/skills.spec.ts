// carries: packages/ui/src/kit/library/*, packages/ui/src/session/skills/*, packages/ui/src/session/skills/page/*, packages/ui/src/session/versions/*, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/session/connection/index.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/reload-place.ts, apps/desktop/src/renderer/pages/SessionNavigation.tsx
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { shot } from './run-world.ts';
import { aiWrites, body, button, changes, content, detail, editor, group, head, history, inUse, list, main, message, open, row, saveAs, saveMenu, shorterReplies,
  state, text, told, update, updated, useElsewhere, version } from './skills-fixture.ts';

test.use({ viewport: { width: 1360, height: 900 } });

const dialog = (page: Page) => page.getByRole('dialog');
const press = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true }).last().click();
const changed = (page: Page, change: 'add' | 'remove') => dialog(page).locator(`p[data-change="${change}"]`);
const notice = (page: Page) => editor(page).getByRole('region', { name: '在用的内容换过了' });
const names = (page: Page, kind: string) => group(page, kind).getByRole('button').locator('strong');

async function refuseWrites(page: Page) {
  const refuse = (route: Route) => route.request().postDataJSON()?.action === 'draft-change'
    ? route.fulfill({ status: 503, json: { error: '主机没有回应。' } }) : route.fallback();
  await page.route('**/api/settings/skills', refuse);
  return () => page.unroute('**/api/settings/skills', refuse);
}

test('the page lists installed and custom skills, supports folding and search, and marks read-only ones', async ({ page }) => {
  await open(page);
  await expect(main(page).getByRole('heading', { level: 1, name: '技能', exact: true })).toBeVisible();
  await expect(names(page, '已安装')).toHaveText(['聊票', '回复格式', '写工作流', '写智能体', '写技能', '写自动化', '接入项目', '用 Polyforge', '反馈问题']);
  await expect(row(page, '聊票').locator('.pf-tag')).toHaveText(['内置']);
  await expect(row(page, '用 Polyforge').locator('.pf-tag')).toHaveText(['内置', '只读']);
  await expect(row(page, '反馈问题').locator('.pf-tag')).toHaveText(['内置', '只读']);
  await expect(group(page, '自定义')).toContainText('暂无自定义技能，点右上角「新建技能」创建。');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('聊票');
  await expect(detail(page)).toContainText('ticket-talk');
  await expect(detail(page).getByRole('region', { name: '什么时候用' })).toContainText('想改某个东西、但还没定改成什么样时就用');
  await expect(body(page)).toContainText('用户明确同意才提交。');
  await expect(history(page).getByRole('listitem')).toHaveCount(1);
  await shot(page, '电脑-列表');

  const fold = group(page, '已安装').getByRole('button', { name: /^已安装/ });
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(fold).toContainText('9');
  await expect(names(page, '已安装')).toHaveCount(0);
  await expect(detail(page).locator('.agents-who h1')).toHaveText('聊票');

  const search = list(page).getByRole('searchbox', { name: '搜索技能' });
  await search.fill('lane-auth');
  await expect(list(page).locator('.pf-list-row strong')).toHaveText(['写工作流']);
  await search.fill('没有这个');
  await expect(list(page)).toContainText('没有匹配的技能。');
  await search.fill('');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.skillsInstalledFolded).toBe(true);

  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '技能', exact: true }).click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('聊票');
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');

  for (const [name, why] of [['用 Polyforge', '要和主机的版本对得上'], ['反馈问题', '它会把内容发到公开的地方']] as const) {
    await row(page, name).click();
    await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '只读']);
    await expect(detail(page)).toContainText(why);
    await expect(button(page, '编辑')).toHaveCount(0);
    await expect(button(page, '删除')).toHaveCount(0);
    await expect(history(page)).toHaveCount(0);
  }
});

test('the text of a skill keeps its line breaks and adds no blank line', async ({ page }) => {
  await open(page);
  await button(page, '编辑').click();
  await text(page).fill('# 聊票\n\n先问清楚。\n一轮问完。');
  await saveAs(page, '新版本');
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '本地 20261231.1']);
  const paragraph = body(page).locator('.session-markdown p');
  await expect(paragraph).toHaveText(/一轮问完。/);
  expect(await paragraph.evaluate(node => (node as HTMLElement).innerText)).toBe('先问清楚。\n一轮问完。');
});

test('each save is a version, and any of them or the official one is used again', async ({ page }) => {
  await open(page);
  const sent = changes(page), headTags = detail(page).locator('.agents-detail-head .pf-tag');
  await expect(headTags).toHaveText(['内置']);
  await button(page, '编辑').click();
  await expect(content(page)).toContainText('这两项不能改，一直跟官方');
  await expect(content(page)).toContainText('想改某个东西、但还没定改成什么样时就用');
  await expect(state(page)).toHaveText('还没改动');
  await text(page).fill('# 聊票\n\n先说大概要做多久。');
  await expect(state(page)).toHaveText('没保存');
  await shot(page, '电脑-编辑');
  await head(page, '保存').click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['新版本本地 20261231.1']);
  await expect(saveMenu(page)).toContainText('保留官方原版，不能覆盖');
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).click();
  await told(page, '已保存，现在用的是本地 20261231.1。');
  await expect(headTags).toHaveText(['内置', '已修改', '本地 20261231.1']);
  await expect(row(page, '聊票').locator('.pf-tag')).toHaveText(['内置', '已修改']);
  await expect(body(page)).toContainText('先说大概要做多久。');
  await expect(history(page)).toContainText('以后新开的会话用当前版本。开着的会话，已经读进去的不变。');

  await button(page, '编辑').click();
  await head(page, '保存').click();
  await told(page, '没有改动，不多一个版本。');
  await expect(history(page).getByRole('listitem')).toHaveCount(2);
  await button(page, '编辑').click();
  await text(page).fill('# 聊票\n\n先说大概要做多久，再说要不要拆。');
  await head(page, '保存').click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['覆盖本地 20261231.1', '新版本本地 20261231.2']);
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(history(page).getByRole('listitem').locator('strong')).toHaveText(['官方', '本地 20261231.2', '本地 20261231.1']);

  await version(page, '本地 20261231.1').getByRole('button', { name: '和官方对照' }).click();
  await expect(changed(page, 'add')).toHaveText(['＋先说大概要做多久。']);
  await expect(changed(page, 'remove').first()).toHaveText('−把一件事聊到可以交给别的 AI 独立完成，再写成工单。你不写产品代码。');
  await press(page, '用这个版本');
  await told(page, '现在用的是本地 20261231.1。');
  await inUse(page, '本地 20261231.1');
  await version(page, '官方').getByRole('button', { name: '用这个版本' }).click();
  await told(page, '现在用的是官方。你改的都在「历史版本」里。');
  await expect(headTags).toHaveText(['内置']);
  await expect(history(page).getByRole('listitem')).toHaveCount(3);
  expect(sent.filter(({ action }) => action === 'use')).toEqual([{ action: 'use', id: 'ticket-talk', version: '20261231.1' }, { action: 'use', id: 'ticket-talk' }]);
});

test('the AI changes the text beside the conversation, after what was typed is written', async ({ page }) => {
  await open(page);
  const asked: unknown[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/agent/new') asked.push(request.postDataJSON());
  });
  await button(page, '编辑').click();
  await expect(message(page)).toBeVisible();
  expect(asked).toEqual([{ type: 'ensure_session', skill: 'ticket-talk' }]);
  const sent = changes(page);
  await text(page).fill('# 聊票\n\n我写的。');
  await message(page).fill('加一条');
  await message(page).press('Enter');
  await expect(content(page)).toHaveAttribute('inert');
  expect(sent).toEqual([{ action: 'draft-change', id: 'ticket-talk', text: '# 聊票\n\n我写的。' }]);
  await expect(head(page, '保存')).toBeDisabled();
  await aiWrites(page, 'ticket-talk', '# 聊票\n\n我写的。\n\n- AI 加的。');
  await expect(text(page)).toHaveValue('# 聊票\n\n我写的。\n\n- AI 加的。');
});

test('an official update is told until it is answered', async ({ page }) => {
  await open(page, updated);
  const tag = row(page, '回复格式').locator('.pf-tag');
  await expect(tag).toHaveText(['内置', '已修改', '有更新']);
  await row(page, '回复格式').click();
  await expect(update(page)).toContainText('官方有更新，你改的没有动。');
  await button(page, '看改了什么').click();
  await expect(changed(page, 'add')).toHaveText(['＋- 文件写路径，不把整个文件贴出来。']);
  await press(page, '和我的对照');
  await expect(changed(page, 'add')).toHaveText(['＋- 一条一行，最多五条，最要紧的放最前面。']);
  await shot(page, '电脑-和我的对照');
  await press(page, '继续用我的');
  await told(page, '继续用你的。官方下次再更新，还会提示。');
  await expect(update(page)).toHaveCount(0);
  await expect(tag).toHaveText(['内置', '已修改']);
  await inUse(page, '本地 20261226.1');
});

test('an official update is taken', async ({ page }) => {
  await open(page, updated);
  await row(page, '回复格式').click();
  await button(page, '改用官方').click();
  await expect(update(page)).toHaveCount(0);
  await expect(row(page, '回复格式').locator('.pf-tag')).toHaveText(['内置']);
  await inUse(page, '官方');
});

test('a skill of the user by the same name and a place that could not be linked are named', async ({ page }) => {
  await open(page, { 'output-format': { ...shorterReplies, places: ['~/.claude/skills/output-format', '~/.agents/skills/output-format'] },
    'lane-authoring': { unlinked: [{ place: '~/.pi/agent/skills/lane-authoring', why: 'EACCES: permission denied' }] },
    polyforge: { places: ['~/.pi/agent/skills/polyforge'] } });
  await row(page, '回复格式').click();
  await expect(detail(page)).toContainText('Claude Code、Codex、Antigravity 用的是你自己放的那份（~/.claude/skills/output-format、~/.agents/skills/output-format），这里改的到不了它。移走那个目录，重启主机，就用这里的。');
  await expect(button(page, '编辑')).toBeEnabled();
  await shot(page, '电脑-自己放的同名技能');
  await row(page, '写工作流').click();
  await expect(detail(page)).toContainText('Pi 还没用上当前版本（~/.pi/agent/skills/lane-authoring）：EACCES: permission denied。下次保存或主机启动时再试。');
  await row(page, '用 Polyforge').click();
  await expect(detail(page)).toContainText('Pi 用的是你自己放的那份（~/.pi/agent/skills/polyforge）。移走那个目录，重启主机，就用这里的。');
});

for (const [choice, after] of [['存成新版本', '我改的。'], ['重新编辑', '用户明确同意才提交。']] as const) {
  test(`a version used elsewhere while editing is not replaced without asking: ${choice}`, async ({ page }) => {
    await open(page, { 'ticket-talk': { versions: [{ at: '2026-12-24 08:05', text: '第一版。' }] } });
    await button(page, '编辑').click();
    await text(page).fill('我改的。');
    const written = page.waitForResponse(response => response.request().postDataJSON()?.action === 'draft-change');
    await text(page).blur();
    await written;
    await useElsewhere(page, 'ticket-talk');
    await saveAs(page, '新版本');
    await expect(notice(page)).toContainText('开始编辑以后，在用的内容换过了。');
    await expect(head(page, '保存')).toBeDisabled();
    await notice(page).getByRole('button', { name: choice }).click();
    if (choice === '重新编辑') {
      await press(page, '重新编辑');
      await expect(notice(page)).toHaveCount(0);
      await expect(text(page)).toHaveValue(new RegExp(after));
    } else {
      await told(page, '已保存，现在用的是本地 20261231.1。');
      await expect(body(page)).toContainText(after);
    }
  });
}

test('what was not saved is listed after leaving and a reload, goes on, and is discarded once confirmed', async ({ page }) => {
  await open(page);
  await button(page, '编辑').click();
  await head(page, '返回列表').click();
  await expect(group(page, '未保存')).toHaveCount(0);
  await button(page, '编辑').click();
  await text(page).fill('改到一半。');
  await head(page, '返回列表').click();
  await expect(group(page, '未保存')).toContainText('聊票');
  await expect.poll(async () => (await (await page.request.get('/api/settings/skills')).json()).drafts[0].text).toBe('改到一半。');
  await page.reload();
  await group(page, '未保存').getByRole('button', { name: '继续编辑' }).click();
  await expect(text(page)).toHaveValue('改到一半。');
  await head(page, '放弃修改').click();
  await expect(dialog(page)).toContainText('没保存的修改会删掉，已保存的不受影响。聊天留着，下次编辑接着用。');
  await press(page, '放弃修改');
  await expect(editor(page)).toHaveCount(0);
  await expect(group(page, '未保存')).toHaveCount(0);
});

test('text the host did not take stays, holds back 保存, and a reload asks first', async ({ page }) => {
  await open(page);
  await button(page, '编辑').click();
  const allow = await refuseWrites(page);
  await text(page).fill('没写进去的。');
  await head(page, '保存').click();
  await expect(content(page).getByRole('alert')).toHaveText('没存上：主机没有回应。');
  await head(page, '返回列表').click();
  await expect(page.locator('.desktop-toast')).toHaveText('「聊票」没存上：主机没有回应。');
  const asked: string[] = [];
  page.on('dialog', shown => {
    asked.push(shown.type());
    void shown.dismiss();
  });
  await page.reload({ timeout: 3000 }).catch(() => undefined);
  expect(asked).toEqual(['beforeunload']);
  await allow();
  await button(page, '编辑').click();
  await expect(text(page)).toHaveValue('没写进去的。');
});

test('text the host never took is listed, and 编辑 goes on with it after another version is used', async ({ page }) => {
  await open(page, { 'ticket-talk': { versions: [{ at: '2026-12-24 08:05', text: '第一版。' }] } });
  await button(page, '编辑').click();
  const allow = await refuseWrites(page);
  await text(page).fill('没写进去的。');
  await head(page, '返回列表').click();
  await expect(page.locator('.desktop-toast')).toHaveText('「聊票」没存上：主机没有回应。');
  await expect(group(page, '未保存')).toContainText('聊票');
  await allow();
  await version(page, '官方').getByRole('button', { name: '用这个版本' }).click();
  await inUse(page, '官方');
  await expect(group(page, '未保存')).toContainText('聊票');

  await button(page, '编辑').click();
  await expect(text(page)).toHaveValue('没写进去的。');
  await expect(state(page)).toHaveText('没保存');
  await head(page, '保存').click();
  await expect(notice(page)).toContainText('开始编辑以后，在用的内容换过了。');
  await notice(page).getByRole('button', { name: '存成新版本' }).click();
  await expect(body(page)).toContainText('没写进去的。');
  await expect(group(page, '未保存')).toHaveCount(0);
});

test('a draft without a change leaves the version used since in use', async ({ page }) => {
  await open(page, { 'ticket-talk': { versions: [{ at: '2026-12-24 08:05', text: '第一版。' }] } });
  await button(page, '编辑').click();
  await expect(text(page)).toHaveValue('第一版。');
  await useElsewhere(page, 'ticket-talk');
  await head(page, '保存').click();
  await told(page, '没有改动，不多一个版本。');
  await inUse(page, '官方');
  await expect(history(page).getByRole('listitem')).toHaveCount(2);
});

test('a text of more than 20000 characters is refused, typed or written by the AI', async ({ page }) => {
  await open(page);
  await button(page, '编辑').click();
  await expect(message(page)).toBeVisible();
  await text(page).fill('字'.repeat(20_001));
  await expect(content(page).getByRole('alert')).toHaveText('没存上：正文须有 1 到 20000 个字。');
  await text(page).fill('字'.repeat(20_000));
  await expect(content(page).getByRole('alert')).toHaveCount(0);
  const asked = page.waitForRequest(request => request.method() === 'POST' && request.postDataJSON()?.type === 'prompt');
  await message(page).fill('写长一点');
  await message(page).press('Enter');
  const session = new URL((await asked).url()).pathname.split('/').at(-1);
  await expect(content(page)).toHaveAttribute('inert');
  await aiWrites(page, 'ticket-talk', '字'.repeat(20_001));
  await expect(text(page)).toHaveValue('字'.repeat(20_001));
  expect((await page.request.post('/__fixture/release', { data: { id: session } })).ok()).toBe(true);
  await saveAs(page, '新版本');
  await expect(editor(page).getByRole('alert')).toHaveText('正文须有 1 到 20000 个字。');
});

test('a custom skill is created, edited with overwrite or new version, and deleted', async ({ page }) => {
  await open(page, { conflicts: { taken: ['~/.claude/skills/taken'] } });
  const sent = changes(page);
  await main(page).getByRole('button', { name: '新建技能', exact: true }).click();
  await expect(editor(page).getByRole('heading', { name: '新建技能' })).toBeVisible();
  await expect(head(page, '保存')).toBeDisabled();
  await content(page).getByRole('textbox', { name: '名字', exact: true }).fill('接口变更核对');
  await content(page).getByRole('textbox', { name: '调用名', exact: true }).fill('taken');
  await content(page).getByRole('textbox', { name: '什么时候用', exact: true }).fill('改动接口字段时用。');
  await text(page).fill('# 接口变更核对\n\n1. 核对增删字段。');
  await head(page, '保存').click();
  await expect(editor(page).getByRole('alert')).toContainText('已被占用（~/.claude/skills/taken）');
  await content(page).getByRole('textbox', { name: '调用名', exact: true }).fill('api-check');
  await head(page, '保存').click();
  await told(page, '已保存，现在用的是 20261231.1。');
  await expect(names(page, '自定义')).toHaveText(['接口变更核对']);
  await expect(row(page, '接口变更核对').locator('.agents-face')).toHaveAttribute('data-own', 'true');
  await expect(detail(page).locator('.agents-face')).toHaveAttribute('data-own', 'true');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('接口变更核对');
  await expect(detail(page).locator('h1 + .pf-tag')).toHaveText('20261231.1');
  await expect(button(page, '删除')).toBeVisible();

  await button(page, '编辑').click();
  await expect(content(page)).toContainText('保存以后不能改。');
  await text(page).fill('# 接口变更核对\n\n1. 核对增删字段与默认值。');
  await head(page, '保存').click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['覆盖20261231.1', '新版本20261231.2']);
  await saveMenu(page).getByRole('menuitem', { name: /^覆盖/ }).click();
  await told(page, '已覆盖 20261231.1。');
  await expect(history(page).getByRole('listitem')).toHaveCount(1);
  await expect(body(page)).toContainText('默认值');
  expect(sent.at(-1)).toEqual({ action: 'draft-save', id: 'api-check', overwrite: true });

  await button(page, '删除').click();
  await expect(dialog(page)).toContainText('自己换过的链接不动');
  await press(page, '删除');
  await expect(names(page, '自定义')).toHaveCount(0);
  await expect(group(page, '自定义')).toContainText('暂无自定义技能，点右上角「新建技能」创建。');
});

test('a list that cannot be read says why, and is read again on request', async ({ page }) => {
  await open(page);
  const path = '**/api/settings/skills';
  await page.route(path, route => route.fulfill({ status: 500, json: { error: '技能的设置读不出来。' } }));
  await page.reload();
  await expect(main(page).getByRole('alert')).toHaveText('技能的设置读不出来。');
  await page.unroute(path);
  await main(page).getByRole('button', { name: '重试' }).click();
  await expect(row(page, '聊票')).toBeVisible();
});
