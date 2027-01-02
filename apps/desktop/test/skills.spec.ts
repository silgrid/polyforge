// carries: packages/ui/src/kit/library/*, packages/ui/src/session/skills/*, packages/ui/src/session/skills/page/*, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/session/connection/index.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/reload-place.ts, apps/desktop/src/renderer/pages/SessionNavigation.tsx
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { shot } from './run-world.ts';
import { aiWrites, body, button, changes, content, detail, editor, group, head, history, inUse, list, main, message, open, row, saveAs, saveMenu, shorterReplies,
  state, text, told, update, updated, useElsewhere, version } from './skills-fixture.ts';
import { diffCells, expectTwoColumnDiff } from './text-diff-assertions.ts';

test.use({ viewport: { width: 1440, height: 900 } });

const dialog = (page: Page) => page.getByRole('dialog');
const press = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true }).last().click();
const changed = (page: Page, change: 'add' | 'remove') => diffCells(dialog(page), change);
const notice = (page: Page) => editor(page).getByRole('region', { name: '当前使用的版本已更新' });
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
  await expect(names(page, '已安装')).toHaveText(['聊票', '写工作流', '写智能体', '写技能', '写自动化', '用 Polyforge']);
  await expect(row(page, '聊票').locator('.pf-tag')).toHaveText(['内置']);
  await expect(row(page, '用 Polyforge').locator('.pf-tag')).toHaveText(['内置', '只读']);
  await expect(group(page, '自定义')).toContainText('暂无自定义技能，点击右上角「新建技能」创建。');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('聊票');
  await expect(detail(page)).toContainText('ticket-talk');
  await expect(detail(page).getByRole('region', { name: '使用场景' })).toContainText('想改某个东西、但还没定改成什么样时就用');
  await expect(body(page)).toContainText('用户明确同意才提交。');
  await expect(history(page).getByRole('listitem')).toHaveCount(1);
  await shot(page, '电脑-列表');

  const fold = group(page, '已安装').getByRole('button', { name: /^已安装/ });
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(fold).toContainText('6');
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

  await row(page, '用 Polyforge').click();
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '只读']);
  await expect(detail(page)).toContainText('要和主机的版本对得上');
  await expect(button(page, '编辑')).toHaveCount(0);
  await expect(button(page, '删除')).toHaveCount(0);
  await expect(history(page)).toHaveCount(0);
});

test('the text of a skill keeps its line breaks and adds no blank line', async ({ page }) => {
  await open(page);
  await button(page, '编辑').click();
  await text(page).fill('# 聊票\n\n先问清楚。\n一轮问完。');
  await saveAs(page, '新版本');
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['内置', '已修改', '自定义 20261231.1']);
  const paragraph = body(page).locator('.session-markdown p');
  await expect(paragraph).toHaveText(/一轮问完。/);
  expect(await paragraph.evaluate(node => (node as HTMLElement).innerText)).toBe('先问清楚。\n一轮问完。');
});

test('each save is a version, and any of them or the official one is used again', async ({ page }) => {
  await open(page);
  const sent = changes(page), headTags = detail(page).locator('.agents-detail-head .pf-tag');
  await expect(headTags).toHaveText(['内置']);
  await button(page, '编辑').click();
  await expect(content(page)).toContainText('这两项不可修改，始终跟随官方');
  await expect(content(page)).toContainText('想改某个东西、但还没定改成什么样时就用');
  await expect(state(page)).toHaveText('未修改');
  await text(page).fill('# 聊票\n\n先说大概要做多久。');
  await expect(state(page)).toHaveText('未保存');
  await shot(page, '电脑-编辑');
  await head(page, '保存').click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['新版本自定义 20261231.1']);
  await expect(saveMenu(page)).toContainText('保留官方原版，不能覆盖');
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).click();
  await told(page, '已保存，当前使用的是自定义 20261231.1。');
  await expect(headTags).toHaveText(['内置', '已修改', '自定义 20261231.1']);
  await expect(row(page, '聊票').locator('.pf-tag')).toHaveText(['内置', '已修改']);
  await expect(body(page)).toContainText('先说大概要做多久。');
  await expect(history(page)).toContainText('此后新建的会话使用当前版本。已打开的会话中已加载的不受影响。');

  await button(page, '编辑').click();
  await head(page, '保存').click();
  await told(page, '未作改动，不生成新版本。');
  await expect(history(page).getByRole('listitem')).toHaveCount(2);
  await button(page, '编辑').click();
  await text(page).fill('# 聊票\n\n先说大概要做多久，再说要不要拆。');
  await head(page, '保存').click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['覆盖自定义 20261231.1', '新版本自定义 20261231.2']);
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(history(page).getByRole('listitem').locator('strong')).toHaveText(['官方', '自定义 20261231.2', '自定义 20261231.1']);

  await version(page, '自定义 20261231.1').getByRole('button', { name: '和官方对照' }).click();
  await expect(changed(page, 'add')).toHaveText(['＋先说大概要做多久。']);
  await expect(changed(page, 'remove').first()).toHaveText('−把一件事聊到可以交给别的 AI 独立完成，再写成工单。你不写产品代码。');
  await expectTwoColumnDiff(page);
  await press(page, '用这个版本');
  await told(page, '当前使用的是自定义 20261231.1。');
  await inUse(page, '自定义 20261231.1');
  await version(page, '官方').getByRole('button', { name: '用这个版本' }).click();
  await told(page, '当前使用的是官方。你的修改都在「历史版本」里。');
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
  const tag = row(page, '写智能体').locator('.pf-tag');
  await expect(tag).toHaveText(['内置', '已修改', '有更新']);
  await row(page, '写智能体').click();
  await expect(update(page)).toContainText('官方有更新，你的修改不受影响。');
  await button(page, '查看改动').click();
  await expect(changed(page, 'add')).toHaveText(['＋- 写好再给用户看。']);
  await press(page, '和我的对照');
  await expect(changed(page, 'add')).toHaveText(['＋- 先问清用途、模型和权限。']);
  await expectTwoColumnDiff(page);
  await shot(page, '电脑-和我的对照');
  await press(page, '继续用我的');
  await told(page, '继续使用当前版本。官方下次更新时仍会提示。');
  await expect(update(page)).toHaveCount(0);
  await expect(tag).toHaveText(['内置', '已修改']);
  await inUse(page, '自定义 20261226.1');
});

test('an official update is taken', async ({ page }) => {
  await open(page, updated);
  await row(page, '写智能体').click();
  await button(page, '改用官方').click();
  await expect(update(page)).toHaveCount(0);
  await expect(row(page, '写智能体').locator('.pf-tag')).toHaveText(['内置']);
  await inUse(page, '官方');
});

test('a skill of the user by the same name and a place that could not be linked are named', async ({ page }) => {
  await open(page, { 'agent-authoring': { ...shorterReplies, places: ['~/.claude/skills/agent-authoring', '~/.agents/skills/agent-authoring'] },
    'lane-authoring': { unlinked: [{ place: '~/.pi/agent/skills/lane-authoring', why: 'EACCES: permission denied' }] },
    polyforge: { places: ['~/.pi/agent/skills/polyforge'] } });
  await row(page, '写智能体').click();
  await expect(detail(page)).toContainText('Claude Code、Codex、Antigravity 正在使用你手动放置的版本（~/.claude/skills/agent-authoring、~/.agents/skills/agent-authoring），此处的修改不会同步过去。移走该目录并重启主机后，将使用这里的版本。');
  await expect(button(page, '编辑')).toBeEnabled();
  await shot(page, '电脑-自己放的同名技能');
  await row(page, '写工作流').click();
  await expect(detail(page)).toContainText('Pi 尚未同步当前版本（~/.pi/agent/skills/lane-authoring）：EACCES: permission denied。将在下次保存或主机启动时重试。');
  await row(page, '用 Polyforge').click();
  await expect(detail(page)).toContainText('Pi 正在使用你手动放置的版本（~/.pi/agent/skills/polyforge）。移走该目录并重启主机后，将使用这里的版本。');
});

for (const [choice, after] of [['保存为新版本', '我改的。'], ['重新编辑', '用户明确同意才提交。']] as const) {
  test(`a version used elsewhere while editing is not replaced without asking: ${choice}`, async ({ page }) => {
    await open(page, { 'ticket-talk': { versions: [{ at: '2026-12-24 08:05', text: '第一版。' }] } });
    await button(page, '编辑').click();
    await text(page).fill('我改的。');
    const written = page.waitForResponse(response => response.request().postDataJSON()?.action === 'draft-change');
    await text(page).blur();
    await written;
    await useElsewhere(page, 'ticket-talk');
    await saveAs(page, '新版本');
    await expect(notice(page)).toContainText('开始编辑后，当前使用的版本已更新。');
    await expect(head(page, '保存')).toBeDisabled();
    await notice(page).getByRole('button', { name: choice }).click();
    if (choice === '重新编辑') {
      await press(page, '重新编辑');
      await expect(notice(page)).toHaveCount(0);
      await expect(text(page)).toHaveValue(new RegExp(after));
    } else {
      await told(page, '已保存，当前使用的是自定义 20261231.1。');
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
  await expect(dialog(page)).toContainText('未保存的修改会删除，已保存的不受影响。对话保留，下次编辑可继续使用。');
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
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：主机没有回应。');
  await head(page, '返回列表').click();
  await expect(page.locator('.desktop-toast')).toHaveText('「聊票」保存失败：主机没有回应。');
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
  await expect(page.locator('.desktop-toast')).toHaveText('「聊票」保存失败：主机没有回应。');
  await expect(group(page, '未保存')).toContainText('聊票');
  await allow();
  await version(page, '官方').getByRole('button', { name: '用这个版本' }).click();
  await inUse(page, '官方');
  await expect(group(page, '未保存')).toContainText('聊票');

  await button(page, '编辑').click();
  await expect(text(page)).toHaveValue('没写进去的。');
  await expect(state(page)).toHaveText('未保存');
  await head(page, '保存').click();
  await expect(notice(page)).toContainText('开始编辑后，当前使用的版本已更新。');
  await notice(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(body(page)).toContainText('没写进去的。');
  await expect(group(page, '未保存')).toHaveCount(0);
});

test('a draft without a change leaves the version used since in use', async ({ page }) => {
  await open(page, { 'ticket-talk': { versions: [{ at: '2026-12-24 08:05', text: '第一版。' }] } });
  await button(page, '编辑').click();
  await expect(text(page)).toHaveValue('第一版。');
  await useElsewhere(page, 'ticket-talk');
  await head(page, '保存').click();
  await told(page, '未作改动，不生成新版本。');
  await inUse(page, '官方');
  await expect(history(page).getByRole('listitem')).toHaveCount(2);
});

test('a text of more than 20000 characters is refused, typed or written by the AI', async ({ page }) => {
  await open(page);
  await button(page, '编辑').click();
  await expect(message(page)).toBeVisible();
  await text(page).fill('字'.repeat(20_001));
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：正文须有 1 到 20000 个字。');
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
  await content(page).getByRole('textbox', { name: '名称', exact: true }).fill('接口变更核对');
  await content(page).getByRole('textbox', { name: '调用名', exact: true }).fill('taken');
  await content(page).getByRole('textbox', { name: '使用场景', exact: true }).fill('改动接口字段时用。');
  await text(page).fill('# 接口变更核对\n\n1. 核对增删字段。');
  await head(page, '保存').click();
  await expect(editor(page).getByRole('alert')).toContainText('已被占用（~/.claude/skills/taken）');
  await content(page).getByRole('textbox', { name: '调用名', exact: true }).fill('api-check');
  await head(page, '保存').click();
  await told(page, '已保存，当前使用的是 20261231.1。');
  await expect(names(page, '自定义')).toHaveText(['接口变更核对']);
  await expect(row(page, '接口变更核对').locator('.agents-face')).toHaveAttribute('data-own', 'true');
  await expect(detail(page).locator('.agents-face')).toHaveAttribute('data-own', 'true');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('接口变更核对');
  await expect(detail(page).locator('h1 + .pf-tag')).toHaveText('20261231.1');
  await expect(button(page, '删除')).toBeVisible();

  await button(page, '编辑').click();
  await expect(content(page)).toContainText('保存后不可修改。');
  await text(page).fill('# 接口变更核对\n\n1. 核对增删字段与默认值。');
  await head(page, '保存').click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['覆盖20261231.1', '新版本20261231.2']);
  await saveMenu(page).getByRole('menuitem', { name: /^覆盖/ }).click();
  await told(page, '已覆盖 20261231.1。');
  await expect(history(page).getByRole('listitem')).toHaveCount(1);
  await expect(body(page)).toContainText('默认值');
  expect(sent.at(-1)).toEqual({ action: 'draft-save', id: 'api-check', overwrite: true });

  await button(page, '删除').click();
  await expect(dialog(page)).toContainText('手动替换过的链接不受影响');
  await press(page, '删除');
  await expect(names(page, '自定义')).toHaveCount(0);
  await expect(group(page, '自定义')).toContainText('暂无自定义技能，点击右上角「新建技能」创建。');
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

test('updates unsaved list and AI editing tags from library/skill events without losing search, selection, or scroll', async ({ page }) => {
  const longSkill = `# 写技能\n\n${Array.from({ length: 40 }, (_, i) => `${i + 1}. 第 ${i + 1} 条技能说明。`).join('\n')}`;
  await open(page, { 'skill-authoring': { versions: [{ at: '2026-12-26 10:12', text: longSkill }] } });
  await expect.poll(async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.includes('library/skill')));
  }, { timeout: 5_000 }).toBe(true);

  const search = list(page).getByRole('searchbox', { name: '搜索技能' });
  await search.fill('写');
  expect(await list(page).locator('.pf-list-row').count()).toBeGreaterThanOrEqual(2);
  await expect(list(page).locator('.pf-list-row').first()).not.toContainText('写技能');
  await row(page, '写技能').click();
  await body(page).getByRole('button', { name: '展开全文' }).click();
  await expect(row(page, '写技能')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('写技能');
  const beforeScroll = await main(page).evaluate(el => {
    el.scrollTop = 100;
    return el.scrollTop;
  });
  expect(beforeScroll).toBeGreaterThan(0);

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'skill-authoring', create: true, editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);

  await expect(group(page, '未保存')).toHaveCount(0);
  const savedWrap = list(page).locator('.library-row-wrap', { has: page.getByRole('button', { name: /^写技能/ }) });
  const runningTag = savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true });
  await expect(runningTag).toBeVisible();
  await expect(runningTag).toHaveAttribute('data-tone', 'blue');
  await expect(row(page, '写技能').locator('.library-editing-tag')).toHaveCount(0);
  await expect(search).toHaveValue('写');
  await expect(row(page, '写技能')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('写技能');
  const afterScroll = await main(page).evaluate(el => el.scrollTop);
  expect(Math.abs(afterScroll - beforeScroll)).toBeLessThanOrEqual(1);
  const [nameBox, rowBox, tagBox, listBox] = await Promise.all([
    row(page, '写技能').locator('strong').boundingBox(),
    row(page, '写技能').boundingBox(),
    runningTag.boundingBox(),
    list(page).boundingBox(),
  ]);
  expect(nameBox!.width).toBeGreaterThanOrEqual(40);
  expect(nameBox!.height).toBeLessThanOrEqual(30);
  expect(tagBox!.x >= rowBox!.x + rowBox!.width - 1 || tagBox!.y >= rowBox!.y + rowBox!.height - 1).toBe(true);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(listBox!.x + listBox!.width + 1);

  await search.fill('');
  await expect(row(page, '写技能')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).locator('.agents-who h1')).toHaveText('写技能');

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'skill-authoring', editing: 'awaiting' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const awaitingTag = savedWrap.getByRole('button', { name: '等你回答', exact: true });
  await expect(awaitingTag).toBeVisible();
  await expect(awaitingTag).toHaveAttribute('data-tone', 'amber');

  await awaitingTag.click();
  await expect(editor(page).getByRole('heading', { name: '编辑「写技能」' })).toBeVisible();
  await head(page, '返回列表').click();
  await expect(editor(page)).toHaveCount(0);

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'skill-authoring', text: `${longSkill}\n41. 补一条。`, editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const draftGroup = group(page, '未保存').getByRole('group', { name: '写技能' });
  await expect(draftGroup).toBeVisible();
  await expect(draftGroup.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);
  await shot(page, '电脑-技能-未保存AI编辑中');

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'skill-authoring', text: longSkill, editing: null },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect(group(page, '未保存')).toHaveCount(0);
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);

  await button(page, '编辑').click();
  await expect(editor(page).getByRole('heading', { name: '编辑「写技能」' })).toBeVisible();
  await head(page, '放弃修改').click();
  await press(page, '放弃修改');
  await expect(editor(page)).toHaveCount(0);

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'skill-authoring', create: true, editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect(savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
});
