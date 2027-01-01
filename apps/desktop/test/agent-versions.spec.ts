// carries: packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, packages/ui/src/kit/library/*, packages/ui/src/kit/Pager.tsx, packages/ui/src/kit/page-range.ts
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { box, button, changes, content, detail, editor, history, inUse, list, main, notes, open, refuseWrites, row, save, saveAs, saveMenu, saved, select, told, updated, version } from './agents-fixture.ts';
import { shot } from './run-world.ts';

test.use({ viewport: { width: 1360, height: 900 } });

const dialog = (page: Page) => page.getByRole('dialog');
const press = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true }).last().click();
const changed = (page: Page, change: 'add' | 'remove') => dialog(page).locator(`p[data-change="${change}"]`);
const notice = (page: Page) => editor(page).getByRole('region', { name: '当前使用的版本已更新' });
const update = (page: Page) => detail(page).getByRole('region', { name: '官方有更新' });
async function elsewhere(page: Page, version: string) {
  const answer = await page.request.post('/api/settings/agents', { data: { action: 'use', id: 'notes', version } });
  expect(answer.ok(), await answer.text()).toBe(true);
}

test('a built-in agent is edited: each save is a version, and any of them or the official one is used again', async ({ page }) => {
  await open(page);
  await row(page, '写代码').click();
  const sent = changes(page), tags = row(page, '写代码').locator('.pf-tag'), headTags = detail(page).locator('.agents-detail-head .pf-tag');
  await expect(history(page).getByRole('listitem')).toHaveCount(1);
  await expect(version(page, '官方')).toHaveText(/^官方当前版本.*12-20 09:30 随主机更新查看内容$/);
  await expect(headTags).toHaveText(['内置', 'AI 可派']);
  await button(page, '编辑').click();
  await expect(content(page).getByText('内置的不能改名：别的智能体和技能按这个名字派它。')).toBeVisible();
  await box(page, '提示词').fill('你负责改代码。\n先说结论。');
  await save(page);
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['新版本本地 20261231.1']);
  await expect(saveMenu(page)).toContainText('保留官方原版，不能覆盖');
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).click();
  await told(page, '已保存，现在用的是本地 20261231.1。');
  await expect(headTags).toHaveText(['内置', 'AI 可派', '已修改', '本地 20261231.1']);
  await expect(tags).toHaveText(['内置', 'AI 可派', '已修改']);
  await inUse(page, '本地 20261231.1');
  await expect(version(page, '本地 20261231.1')).toContainText('14:06 保存');

  await button(page, '编辑').click();
  await box(page, '默认开场消息').fill('开工。');
  await save(page);
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['覆盖本地 20261231.1', '新版本本地 20261231.2']);
  await expect(saveMenu(page)).not.toContainText('保留官方原版');
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).click();
  await told(page, '已保存，现在用的是本地 20261231.2。');
  await expect(history(page).getByRole('listitem').locator('strong')).toHaveText(['官方', '本地 20261231.2', '本地 20261231.1']);
  await expect(history(page)).toContainText('以后新开的会话用当前版本，开着的不变。');

  await version(page, '本地 20261231.2').getByRole('button', { name: '和官方对照' }).click();
  await expect(dialog(page).getByRole('heading', { level: 3 })).toHaveText(['开场消息', '提示词']);
  await expect(changed(page, 'add')).toHaveText(['＋开工。', '＋你负责改代码。', '＋先说结论。']);
  await press(page, '关闭');
  await version(page, '本地 20261231.1').getByRole('button', { name: '查看内容' }).click();
  await expect(dialog(page)).toContainText('你负责改代码。');
  await expect(dialog(page)).not.toContainText('开工。');
  await dialog(page).getByRole('button', { name: '用这个版本' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await told(page, '现在用的是本地 20261231.1。');
  await inUse(page, '本地 20261231.1');
  await expect(detail(page).getByRole('region', { name: '开场消息' })).toHaveCount(0);

  await version(page, '官方').getByRole('button', { name: '用这个版本' }).click();
  await told(page, '现在用的是官方。你改的都在「历史版本」里。');
  await expect(tags).toHaveText(['内置', 'AI 可派']);
  await expect(headTags).toHaveText(['内置', 'AI 可派']);
  await expect(history(page).getByRole('listitem')).toHaveCount(3);
  expect(sent.filter(({ action }) => action === 'use')).toEqual([{ action: 'use', id: 'coder', version: '20261231.1' }, { action: 'use', id: 'coder' }]);
});

test('a save of the settings alone tells of no version', async ({ page }) => {
  await open(page, updated);
  await row(page, '代码审查').click();
  await button(page, '编辑').click();
  await content(page).getByRole('switch', { name: /^公开给队友/ }).uncheck();
  await save(page);
  await told(page, '已保存。');
  await expect(history(page).getByRole('listitem')).toHaveCount(2);
});

test('an official update is told until it is answered, and shows what changed and how it differs', async ({ page }) => {
  await open(page, updated);
  const tags = row(page, '代码审查').locator('.pf-tag');
  await expect(tags).toHaveText(['内置', 'AI 可派', '已修改', '有更新']);
  await row(page, '代码审查').click();
  await expect(update(page)).toContainText('官方有更新，你改的没有动。');
  await shot(page, '电脑-官方有更新');
  await button(page, '看改了什么').click();
  await expect(dialog(page)).toContainText('以前的官方');
  await expect(changed(page, 'add')).toHaveText(['＋4. 没有问题就直接说没有，不要凑数。']);
  await expect(changed(page, 'remove')).toHaveCount(0);
  await expect(dialog(page)).toContainText('3. 每个问题写清楚');
  await expect(dialog(page)).not.toContainText('1. 先看改了哪些文件');
  await expect(dialog(page)).toContainText('其余 3 行一样。');
  await press(page, '和我的对照');
  await expect(dialog(page)).toContainText('现在的官方');
  await expect(changed(page, 'add')).toHaveText([/^＋3\. .*最要紧的放最前面。$/]);
  await expect(changed(page, 'remove')).toHaveText([/^−3\. .*建议怎么改。$/]);
  await press(page, '继续用我的');
  await told(page, '继续用你的。官方下次再更新，还会提示。');
  await expect(dialog(page)).toHaveCount(0);
  await expect(update(page)).toHaveCount(0);
  await expect(tags).toHaveText(['内置', 'AI 可派', '已修改']);
  await inUse(page, '本地 20261226.1');
});

test('an official update is taken', async ({ page }) => {
  await open(page, updated);
  await row(page, '代码审查').click();
  await button(page, '改用官方').click();
  await expect(update(page)).toHaveCount(0);
  await expect(row(page, '代码审查').locator('.pf-tag')).toHaveText(['内置', 'AI 可派']);
  await inUse(page, '官方');
  await expect(version(page, '本地 20261226.1')).toBeVisible();
});

test('an agent of one\'s own has versions too: compared with the one in use, ten on a page', async ({ page }) => {
  await open(page, { agents: [{ ...notes, onDuty: true }], agentVersions: { notes: { versions: saved(11) } } });
  await row(page, '整理发布说明').click();
  await expect(history(page).getByRole('listitem')).toHaveCount(10);
  await expect(version(page, '官方')).toHaveCount(0);
  await inUse(page, '20261224.11');
  await expect(version(page, '20261224.11').getByRole('button')).toHaveText(['查看内容']);
  await expect(history(page)).toContainText('值守的会话下次换新时才用当前版本。');
  await history(page).getByRole('button', { name: '下一页' }).click();
  await version(page, '20261224.1').getByRole('button', { name: '与当前对比' }).click();
  await expect(dialog(page).getByRole('heading', { name: '20261224.1 与当前对比' })).toBeVisible();
  await expect(changed(page, 'remove')).toHaveText(['−写成 1 组。']);
  await expect(changed(page, 'add')).toHaveText(['＋写成 11 组。']);
  await press(page, '用这个版本');
  await told(page, '现在用的是 20261224.1。');
  await expect(row(page, '整理发布说明').locator('.pf-tag')).toHaveText(['值守']);
  await button(page, '编辑').click();
  await box(page, '名字').fill('写说明');
  await save(page);
  await told(page, '已保存。');
  await button(page, '删除').click();
  await expect(dialog(page)).toContainText('历史版本和编辑它的聊天一起删掉。');
});

for (const [choice, after] of [['保存为新版本', '分三组写。'], ['重新编辑', '写成 1 组。']] as const) {
  test(`a version used elsewhere while editing is not replaced without asking: ${choice}`, async ({ page }) => {
    await open(page, { agentVersions: { notes: { versions: saved(2) } } });
    const sent = changes(page);
    await row(page, '整理发布说明').click();
    await button(page, '编辑').click();
    await box(page, '提示词').fill('分三组写。');
    const written = page.waitForResponse(response => response.request().postDataJSON()?.action === 'draft-change');
    await box(page, '提示词').blur();
    await written;
    await expect(editor(page).locator('header').getByRole('status')).toHaveText('未保存');
    await elsewhere(page, '20261224.1');
    await expect(notice(page)).toHaveCount(0);
    await saveAs(page, '新版本');
    await expect(notice(page)).toContainText('开始编辑后，当前使用的版本已更新。');
    await expect(editor(page).getByRole('alert')).toHaveCount(0);
    await expect(editor(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
    await shot(page, '电脑-换过了');
    await notice(page).getByRole('button', { name: choice }).click();
    if (choice === '重新编辑') {
      await expect(dialog(page)).toContainText('没保存的修改会删掉');
      await press(page, '重新编辑');
      await expect(notice(page)).toHaveCount(0);
      await expect(box(page, '提示词')).toHaveValue(after);
      expect(sent.map(({ action }) => action).slice(-2)).toEqual(['draft-drop', 'draft']);
    } else {
      await told(page, '已保存，现在用的是 20261231.1。');
      await expect(detail(page).getByRole('region', { name: '提示词' })).toContainText(after);
      await expect(history(page).getByRole('listitem')).toHaveCount(3);
      expect(sent.at(-1)).toEqual({ action: 'draft-save', id: 'notes', anyway: true });
    }
  });
}

test('text the host never took is listed, and 编辑 goes on with it after another version is used', async ({ page }) => {
  await open(page, { agentVersions: { notes: { versions: saved(2) } } });
  await row(page, '整理发布说明').click();
  await button(page, '编辑').click();
  const allow = await refuseWrites(page);
  await box(page, '提示词').fill('没写进去的。');
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(page.locator('.desktop-toast')).toHaveText('「整理发布说明」没存上：主机没有回应。');
  const unsaved = list(page).getByRole('region', { name: '未保存' }).getByRole('group');
  await expect(unsaved).toHaveText(['整理发布说明修改继续编辑丢弃']);
  await allow();
  await version(page, '20261224.1').getByRole('button', { name: '用这个版本' }).click();
  await inUse(page, '20261224.1');
  await expect(unsaved).toHaveText(['整理发布说明修改继续编辑丢弃']);

  await button(page, '编辑').click();
  await expect(box(page, '提示词')).toHaveValue('没写进去的。');
  await expect(editor(page).locator('header').getByRole('status')).toHaveText('未保存');
  await save(page);
  await expect(notice(page)).toContainText('开始编辑后，当前使用的版本已更新。');
  await notice(page).getByRole('button', { name: '保存为新版本' }).click();
  await expect(detail(page).getByRole('region', { name: '提示词' })).toContainText('没写进去的。');
  await expect(unsaved).toHaveCount(0);
});

test('a change still being written when 重新编辑 is confirmed does not reach the new draft', async ({ page }) => {
  await open(page, { agentVersions: { notes: { versions: saved(2) } } });
  await row(page, '整理发布说明').click();
  await button(page, '编辑').click();
  await box(page, '提示词').fill('分三组写。');
  await elsewhere(page, '20261224.1');
  await save(page);
  await expect(notice(page)).toBeVisible();

  const sent = changes(page);
  const held: Route[] = [];
  await page.route('**/api/settings/agents', route => {
    if (route.request().postDataJSON()?.action !== 'draft-change') return route.fallback();
    held.push(route);
  });
  await box(page, '一句说明').fill('不要的说明');
  await notice(page).getByRole('button', { name: '重新编辑' }).click();
  await press(page, '重新编辑');
  await expect.poll(() => held.length).toBe(1);
  await expect(dialog(page).getByRole('button', { name: '正在重新编辑…' })).toBeVisible();
  await held[0]!.fallback();
  await expect(notice(page)).toHaveCount(0);
  await expect(box(page, '提示词')).toHaveValue('写成 1 组。');
  await expect(box(page, '一句说明')).toHaveValue(notes.note);
  expect(sent.map(({ action }) => action)).toEqual(['draft-change', 'draft-drop', 'draft']);
});

const drafts = {
  'one that does not say what it began with': { ...notes, prompt: '分三组写。' },
  'one begun with an official text that was updated since': { id: 'coder', name: '写代码', note: '按要求改代码', prompt: '先说结论。',
    base: { note: '按要求改代码', prompt: '以前的官方。' } },
};
for (const [which, draft] of Object.entries(drafts)) {
  test(`a draft is not saved without asking: ${which}`, async ({ page }) => {
    await open(page, { agentDrafts: [draft] });
    await list(page).getByRole('button', { name: '继续编辑' }).click();
    await expect(notice(page)).toBeVisible();
    await expect(editor(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
    const refused = await page.request.post('/api/settings/agents', { data: { action: 'draft-save', id: draft.id } });
    expect(refused.status()).toBe(409);
    await notice(page).getByRole('button', { name: '保存为新版本' }).click();
    await expect(detail(page).getByRole('region', { name: '提示词' })).toContainText(draft.prompt);
  });
}

test('the save dropdown supports keyboard navigation and overwriting the current version in place', async ({ page }) => {
  await open(page, { agentVersions: { notes: { versions: saved(2) } } });
  const sent = changes(page);
  await row(page, '整理发布说明').click();
  await button(page, '编辑').click();
  await box(page, '提示词').fill('改成原地覆盖。');
  await box(page, '提示词').blur();
  const trigger = editor(page).getByRole('button', { name: '保存', exact: true });
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(saveMenu(page)).toBeVisible();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText(['覆盖20261224.2', '新版本20261231.1']);
  await expect(saveMenu(page).getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(saveMenu(page)).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press('ArrowDown');
  await expect(saveMenu(page).getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Enter');
  await told(page, '已覆盖 20261224.2。');
  await expect(detail(page).getByRole('region', { name: '提示词' })).toContainText('改成原地覆盖。');
  await expect(history(page).getByRole('listitem')).toHaveCount(2);
  await inUse(page, '20261224.2');
  expect(sent.at(-1)).toEqual({ action: 'draft-save', id: 'notes', overwrite: true });
});

test('after another version is used, versions are compared only once they are read again', async ({ page }) => {
  await open(page, { agentVersions: { notes: { versions: saved(2) } } });
  await row(page, '整理发布说明').click();
  await inUse(page, '20261224.2');
  const path = '**/api/settings/agents/*/versions';
  await page.route(path, route => route.fulfill({ status: 500, json: { error: '智能体的文件读不出来。' } }));
  await version(page, '20261224.1').getByRole('button', { name: '用这个版本' }).click();
  await expect(history(page).getByRole('alert')).toHaveText('智能体的文件读不出来。');
  await expect(history(page).getByRole('button', { name: '与当前对比' })).toHaveCount(0);
  await page.unroute(path);
  await history(page).getByRole('button', { name: '重试' }).click();
  await version(page, '20261224.2').getByRole('button', { name: '与当前对比' }).click();
  await expect(changed(page, 'remove')).toHaveText(['−写成 2 组。']);
  await expect(changed(page, 'add')).toHaveText(['＋写成 1 组。']);
});

test('versions that cannot be read say why, and are read again on request', async ({ page }) => {
  const path = '**/api/settings/agents/*/versions';
  await page.route(path, route => route.fulfill({ status: 500, json: { error: '智能体的文件读不出来。' } }));
  await open(page);
  await row(page, '写代码').click();
  await expect(history(page).getByRole('alert')).toHaveText('智能体的文件读不出来。');
  await page.unroute(path);
  await history(page).getByRole('button', { name: '重试' }).click();
  await inUse(page, '官方');
  await expect(select(page, '权限')).toBeVisible();
  await expect(list(page)).toBeVisible();
  expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
});
