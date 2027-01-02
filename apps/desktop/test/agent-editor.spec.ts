// carries: packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, packages/ui/src/kit/library/*, packages/ui/src/kit/Pager.tsx, packages/ui/src/kit/pager.css, packages/ui/src/kit/page-range.ts, packages/ui/src/kit/SplitEditor.tsx, packages/ui/src/kit/split-editor.css, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionRows.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/refresh-check.ts, apps/desktop/src/renderer/pages/ListedSession.tsx
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { add, box, button, changes, chat, content, detail, drafted, editor, fixture, follow, kind, line, lines, list, main, message, models, notes, open,
  openMenu, opens, picked, prompts, refuseWrites, reviewer, row, runs, runsWorld, saveAs, spaces, world } from './agents-fixture.ts';
import { shot } from './run-world.ts';

test.use({ viewport: { width: 1360, height: 880 } });

const head = (page: Page, name: string) => editor(page).getByRole('button', { name, exact: true });
const tag = (page: Page) => editor(page).locator('header').getByRole('status');
const unsaved = (page: Page) => list(page).getByRole('region', { name: '未保存' });
const resume = async (page: Page, name = '代审') => {
  await unsaved(page).getByRole('group', { name }).getByRole('button', { name: '继续编辑' }).click();
  await expect(message(page)).toBeVisible();
};
const locked = (page: Page) => expect(tag(page)).toHaveText('AI 正在回复 · 回复后可编辑');
const say = async (page: Page, text: string) => {
  await message(page).fill(text);
  await message(page).press('Enter');
  await locked(page);
};
const finish = async (page: Page) => {
  await fixture(page, 'release', { id: 'chat' });
  await expect(content(page)).not.toHaveAttribute('inert');
};
const drafts = async (page: Page) => (await (await page.request.get('/api/settings/agents')).json()).drafts;
const hold = async (page: Page, action: string) => {
  const held: { route?: Route } = {};
  await page.route('**/api/settings/agents', route => {
    if (held.route || route.request().postDataJSON()?.action !== action) return route.fallback();
    held.route = route;
  });
  return held;
};
const change = (value: object, id = 'reviewer') => ({ action: 'draft-change', id, change: value });

test('a new agent opens beside a conversation the user starts, can be written by hand, and is selected once saved', async ({ page }) => {
  await open(page);
  const sent = changes(page), said = prompts(page);
  await main(page).getByRole('button', { name: '新建智能体' }).click();
  await expect(editor(page).getByRole('heading', { name: '新建智能体' })).toBeVisible();
  await expect(message(page)).toBeVisible();
  await expect(tag(page)).toHaveText('还是空的');
  await expect(head(page, '保存')).toBeDisabled();
  await expect(box(page, '提示词')).toHaveAttribute('placeholder', /^在左侧告诉 AI 你想让它做什么/);
  expect(said).toEqual([]);
  await box(page, '名称').fill('检查接口');
  await box(page, '说明').fill('看接口和文档对不对得上');
  await expect(head(page, '保存')).toBeDisabled();
  await box(page, '提示词').fill('对照接口文档检查代码。');
  await expect(tag(page)).toHaveText('未保存');
  const refuse = (route: Route) => route.request().postDataJSON()?.action === 'draft-save'
    ? route.fulfill({ status: 500, json: { error: '写不进 agents.json。' } }) : route.fallback();
  await page.route('**/api/settings/agents', refuse);
  await head(page, '保存').click();
  await expect(editor(page).getByRole('alert')).toHaveText('写不进 agents.json。');
  await page.unroute('**/api/settings/agents', refuse);
  await head(page, '保存').click();
  await expect(page.locator('.desktop-toast')).toHaveText('已保存，当前使用的是 20261231.1。');
  await expect(editor(page)).toHaveCount(0);
  await expect(row(page, '检查接口')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { name: '检查接口' })).toBeVisible();
  await expect(detail(page).getByText('对照接口文档检查代码。')).toBeVisible();
  await expect(models(page)).toContainText('跟随主机：使用第一个已安装的 Harness 及其默认模型。');
  await expect(picked(page, '权限')).toHaveText(follow);
  await expect(unsaved(page)).toHaveCount(0);
  expect(sent[0]).toEqual({ action: 'draft' });
  expect(sent.at(-1)).toMatchObject({ action: 'draft-save' });
});

test('the content follows as soon as one tool ends, is locked while the AI replies, and can be changed after', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  await say(page, '再加一条');
  await expect(content(page)).toHaveAttribute('inert');
  for (const name of ['保存', '删除草稿']) await expect(head(page, name)).toBeDisabled();
  await fixture(page, 'agent-draft', { id: 'reviewer', draft: { name: '代审 PR', prompt: '审完回信。\n没有问题就直接说。', models: [{ harness: 'codex' }] } });
  await expect(box(page, '提示词')).toHaveValue('审完回信。\n没有问题就直接说。');
  await expect(box(page, '名称')).toHaveValue('代审 PR');
  await expect(content(page).getByRole('combobox', { name: 'Harness' }).locator('option:checked')).toHaveText('Codex');
  await locked(page);
  await finish(page);
  await expect(tag(page)).toHaveText('未保存');
  await content(page).getByRole('combobox', { name: 'Harness' }).selectOption('Pi');
  await content(page).getByRole('switch', { name: /^公开给队友/ }).uncheck();
  await expect.poll(() => drafts(page)).toEqual([expect.objectContaining({ models: [{ harness: 'pi' }], public: false, name: '代审 PR' })]);
});

test('a message waits for the unsaved text, once, and is not sent when it cannot be written', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const said = prompts(page), sent = changes(page);
  let held: Route | undefined;
  await page.route('**/api/settings/agents', route => {
    if (route.request().postDataJSON()?.action !== 'draft-change') return route.fallback();
    held = route;
  });
  await message(page).fill('看看我改的');
  await box(page, '提示词').fill('审完回信，先说结论。');
  await message(page).press('Enter');
  await expect.poll(() => held?.request().postDataJSON()).toEqual(change({ prompt: '审完回信，先说结论。' }));
  await expect(editor(page).getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await message(page).press('Enter');
  expect(said).toEqual([]);
  await expect(message(page)).toHaveValue('看看我改的');
  await held!.fulfill({ status: 503, json: { error: '主机没有回应。' } });
  await expect(editor(page).getByRole('alert').filter({ hasText: '智能体内容保存失败，未发送' })).toBeVisible();
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：主机没有回应。');
  await expect(message(page)).toHaveValue('看看我改的');
  await expect(box(page, '提示词')).toHaveValue('审完回信，先说结论。');
  expect(said).toEqual([]);

  held = undefined;
  await message(page).press('Enter');
  await expect.poll(() => Boolean(held)).toBe(true);
  expect(said).toEqual([]);
  await held!.fallback();
  await expect.poll(() => said).toEqual(['看看我改的']);
  await expect(content(page).getByRole('alert')).toHaveCount(0);
  expect((await drafts(page))[0].prompt).toBe('审完回信，先说结论。');
  expect(sent).toHaveLength(2);
});

test('a setting still on its way is written before the message goes', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const said = prompts(page);
  let held: Route | undefined;
  await page.route('**/api/settings/agents', route => {
    if (route.request().postDataJSON()?.action !== 'draft-change') return route.fallback();
    held = route;
  });
  await content(page).getByRole('combobox', { name: 'Harness' }).selectOption('Codex');
  await expect.poll(() => Boolean(held)).toBe(true);
  await message(page).fill('换好了吗');
  await message(page).press('Enter');
  await expect(editor(page).getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  expect(said).toEqual([]);
  await held!.fallback();
  await expect.poll(() => said).toEqual(['换好了吗']);
});

test('what the AI wrote takes the place of text that was not written, and is not written over', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  await say(page, '先看看');
  await finish(page);
  const allow = await refuseWrites(page);
  await box(page, '提示词').fill('旧字');
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：主机没有回应。');
  await fixture(page, 'emit', { id: 'chat', event: { type: 'agent_start' } });
  await locked(page);
  await expect(box(page, '提示词')).toHaveValue('旧字');
  await fixture(page, 'agent-draft', { id: 'reviewer', draft: { prompt: 'AI 写的。' } });
  await expect(box(page, '提示词')).toHaveValue('AI 写的。');
  await expect(content(page).getByRole('alert')).toHaveCount(0);
  await finish(page);
  await allow();
  const sent = changes(page);
  await box(page, '名称').click();
  await say(page, '好');
  expect(sent).toEqual([]);
  expect((await drafts(page))[0].prompt).toBe('AI 写的。');
});

test('the name and the line below it keep their titles, are written by Enter or by a click elsewhere, and Esc takes a change back', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const sent = changes(page);
  for (const title of ['名称', '说明', '提示词']) await expect(content(page).getByRole('heading', { name: title, exact: true })).toBeVisible();
  await box(page, '名称').fill('审 PR ');
  await box(page, '名称').press('Enter');
  await expect.poll(() => sent).toEqual([change({ name: '审 PR ' })]);
  await box(page, '说明').fill('审完就回信');
  const written = page.waitForResponse(response => response.request().postDataJSON()?.change?.note === '审完就回信');
  await box(page, '提示词').click();
  await (await written).finished();
  await expect.poll(() => sent).toEqual([change({ name: '审 PR ' }), change({ note: '审完就回信' })]);
  await box(page, '名称').fill('不要了');
  await box(page, '名称').press('Escape');
  await expect(box(page, '名称')).toHaveValue('审 PR ');
  await box(page, '名称').fill('');
  await expect(head(page, '保存')).toBeDisabled();
  await box(page, '名称').press('Escape');
  await expect(head(page, '保存')).toBeEnabled();
  expect(sent).toHaveLength(2);
});

test('a handover line is written on leaving it, 保存 included; one out of range stays, says the range and holds back 保存 and a message', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const sent = changes(page), said = prompts(page), messages = line(page, '消息条数', content);
  await messages.fill('99');
  await head(page, '保存').click();
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：请输入 100 到 100000 之间的整数，填 0 就不看这一条。');
  await expect(head(page, '保存')).toBeEnabled();
  await message(page).fill('看看我改的');
  await message(page).press('Enter');
  await expect(editor(page).getByRole('alert').filter({ hasText: '智能体内容保存失败，未发送' })).toBeVisible();
  await expect(messages).toHaveValue('99');
  expect([sent, said]).toEqual([[], []]);

  await messages.fill('3000');
  await head(page, '保存').click();
  await expect(page.locator('.desktop-toast')).toHaveText('已保存，当前使用的是 20261231.1。');
  expect(sent).toEqual([change({ handover: { messages: 3000 } }), { action: 'draft-save', id: 'reviewer' }]);
  await expect(line(page, '消息条数')).toHaveValue('3000');
});

test('handover lines changed one after another are all written after 返回列表', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const held = await hold(page, 'draft-change');
  await content(page).getByRole('combobox', { name: '自动交接' }).selectOption('只提醒');
  await line(page, '消息条数', content).fill('3000');
  await line(page, '文件大小（MB）', content).fill('20');
  await head(page, '返回列表').click();
  await expect(editor(page)).toHaveCount(0);
  await held.route!.fallback();
  await expect.poll(async () => (await drafts(page))[0].handover).toEqual({ auto: false, messages: 3000, megabytes: 20 });
});

test('the prompt: Enter is a line break, it is written once typing stops, and one too long says so', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const sent = changes(page);
  await box(page, '提示词').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('拿不准的先问我。');
  await expect.poll(() => sent).toEqual([change({ prompt: '审完回信。\n拿不准的先问我。' })]);
  await expect(box(page, '提示词')).toBeFocused();
  await page.keyboard.type('别猜。');
  await expect(box(page, '提示词')).toHaveValue('审完回信。\n拿不准的先问我。别猜。');
  await expect.poll(() => sent.at(-1)).toEqual(change({ prompt: '审完回信。\n拿不准的先问我。别猜。' }));
  const before = sent.length;
  await box(page, '提示词').fill('长'.repeat(20_001));
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：提示词最多 20000 字，现在 20001 字。');
  expect(sent).toHaveLength(before);
  await box(page, '提示词').fill('');
  await expect(head(page, '保存')).toBeDisabled();
});

test('text that was not written says so after leaving, is there on the way back, and a reload asks', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const allow = await refuseWrites(page);
  await box(page, '名称').fill('审 PR');
  await box(page, '提示词').fill('分三组写。');
  await head(page, '返回列表').click();
  await expect(page.locator('.desktop-toast')).toHaveText('「代审」保存失败：主机没有回应。');
  await resume(page);
  await expect(box(page, '名称')).toHaveValue('审 PR');
  await expect(box(page, '提示词')).toHaveValue('分三组写。');
  const asked: string[] = [];
  page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.dismiss(); });
  await page.reload({ timeout: 3000 }).catch(() => undefined);
  expect(asked).toEqual(['beforeunload']);
  await allow();
  await head(page, '返回列表').click();
  await expect(unsaved(page).getByRole('group', { name: '审 PR' })).toBeVisible();
  await page.reload();
  await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
  expect(asked).toHaveLength(1);
});

test('leaving loses nothing: the draft is listed, with its conversation, after another page and a reload', async ({ page }) => {
  await open(page, { ...drafted, agentDrafts: [{ ...notes }, reviewer] });
  await expect(unsaved(page).getByRole('group')).toHaveText(['代审新建继续编辑删除草稿']);
  await resume(page);
  await box(page, '提示词').fill('分三组写。');
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: '记忆', exact: true }).click();
  await expect(main(page)).toHaveCount(0);
  await expect.poll(async () => (await drafts(page))[1].prompt).toBe('分三组写。');
  await page.reload();
  await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
  await resume(page);
  await expect(box(page, '提示词')).toHaveValue('分三组写。');
  await expect(editor(page).getByText('写好了，全文就在这一页的智能体内容里。')).toBeVisible();
  await expect(rail.getByText('编辑智能体')).toHaveCount(0);
});

test('an agent of one\'s own is changed in its draft, which 编辑 opens again; one only looked at is not listed', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await row(page, '整理发布说明').click();
  for (const name of ['消息条数', '文件大小（MB）'] as const) await expect(line(page, name)).toBeVisible();
  await expect(detail(page).getByRole('textbox')).toHaveCount(2);
  await button(page, '编辑').click();
  await expect(editor(page).getByRole('heading', { name: '编辑「整理发布说明」' })).toBeVisible();
  await expect(tag(page)).toHaveText('未修改');
  await expect(head(page, '放弃修改')).toBeVisible();
  await head(page, '返回列表').click();
  await expect(row(page, '整理发布说明')).toHaveAttribute('aria-pressed', 'true');
  await expect(unsaved(page)).toHaveCount(0);
  await button(page, '编辑').click();
  await box(page, '提示词').fill('分三组写。');
  await head(page, '返回列表').click();
  await expect(unsaved(page).getByRole('group')).toHaveText(['整理发布说明修改继续编辑放弃修改']);
  await expect(detail(page).getByText('分两组写。')).toBeVisible();
  await expect.poll(async () => (await drafts(page))[0].prompt).toBe('分三组写。');
  await button(page, '编辑').click();
  await expect(box(page, '提示词')).toHaveValue('分三组写。');
  await saveAs(page, '新版本');
  await expect(detail(page).getByText('分三组写。')).toBeVisible();
  await expect(row(page, '整理发布说明')).toHaveAttribute('aria-pressed', 'true');
  expect(sent.filter(({ action }) => action === 'draft')).toHaveLength(3);
});

test('discarding asks once, from the list and from the editor; deleting an agent says its draft goes too', async ({ page }) => {
  await open(page, { ...drafted, agentDrafts: [{ ...notes, prompt: '分三组写。' }, reviewer] });
  const kept = '未保存的修改会删除，已保存的不受影响。对话保留，下次编辑可继续使用。';
  await resume(page);
  await head(page, '删除草稿').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('此草稿和编辑对话都会删除。');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(box(page, '提示词')).toHaveValue('审完回信。');
  await head(page, '删除草稿').click();
  await dialog.getByRole('button', { name: '删除草稿', exact: true }).click();
  await expect(editor(page)).toHaveCount(0);
  await expect(unsaved(page).getByRole('group')).toHaveText(['整理发布说明修改继续编辑放弃修改']);
  await row(page, '整理发布说明').click();
  await button(page, '删除').click();
  await expect(dialog).toContainText('未保存的修改和编辑它的对话会一并删除。');
  await dialog.getByRole('button', { name: '取消' }).click();
  await unsaved(page).getByRole('button', { name: '放弃修改' }).click();
  await expect(dialog).toContainText(kept);
  await dialog.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(unsaved(page)).toHaveCount(0);
  await expect(row(page, '整理发布说明')).toBeVisible();
  await row(page, '整理发布说明').click();
  await button(page, '删除').click();
  await expect(dialog).toContainText('编辑它的对话会一并删除。');
  await expect(dialog).not.toContainText('未保存的修改');
});

test('编辑 goes on with the conversation of the last time, after a save and after its changes were discarded', async ({ page }) => {
  await open(page, { sessions: [{ ...chat, draft: notes.id }], agentDrafts: [{ ...notes }] });
  const said = editor(page).getByText('写好了，全文就在这一页的智能体内容里。');
  await row(page, '整理发布说明').click();
  await button(page, '编辑').click();
  await expect(said).toBeVisible();
  await box(page, '提示词').fill('分三组写。');
  await saveAs(page, '新版本');
  await expect(editor(page)).toHaveCount(0);
  await button(page, '编辑').click();
  await expect(said).toBeVisible();
  await head(page, '放弃修改').click();
  await page.getByRole('dialog').getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(editor(page)).toHaveCount(0);
  await button(page, '编辑').click();
  await expect(said).toBeVisible();
  await expect(box(page, '提示词')).toHaveValue('分三组写。');
});

test('settings that cannot be read say why and cannot be saved, with the prompt still there', async ({ page }) => {
  await open(page, { ...drafted, agentDrafts: [{ ...reviewer, name: '', problem: '第 3 行少了逗号' }] });
  await resume(page, '未命名');
  await expect(content(page).getByRole('alert')).toHaveText('无法读取设置：第 3 行少了逗号。请让 AI 修复，或放弃此草稿。');
  await expect(box(page, '提示词')).toHaveValue('审完回信。');
  await expect(content(page).getByRole('combobox')).toHaveCount(0);
  await expect(head(page, '保存')).toBeDisabled();
  await say(page, '改好它');
  await fixture(page, 'agent-draft', { id: 'reviewer', draft: { name: '代审', problem: null } });
  await expect(box(page, '名称')).toHaveValue('代审');
  await finish(page);
  await expect(head(page, '保存')).toBeEnabled();
});

test('without a Harness the conversation says why, and the content is still written and saved', async ({ page }) => {
  await open(page, { harnesses: {} });
  await main(page).getByRole('button', { name: '新建智能体' }).click();
  await expect(editor(page).getByRole('complementary').getByRole('alert')).toHaveText('没有可用的 Harness，请先在设置中安装');
  await box(page, '名称').fill('检查接口');
  await box(page, '提示词').fill('对照接口文档检查代码。');
  await head(page, '保存').click();
  await expect(row(page, '检查接口')).toHaveAttribute('aria-pressed', 'true');
});

test('what the AI wrote while the page was away is there on the way back, and typing adds to it', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  await say(page, '写长一点');
  await head(page, '返回列表').click();
  await expect(editor(page)).toHaveCount(0);
  await fixture(page, 'agent-draft', { id: 'reviewer', draft: { prompt: 'AI 在你离开时写的全文。' } });
  await fixture(page, 'release', { id: 'chat' });
  await resume(page);
  await expect(box(page, '提示词')).toHaveValue('AI 在你离开时写的全文。');
  await box(page, '提示词').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('我加一句。');
  await expect.poll(async () => (await drafts(page))[0].prompt).toBe('AI 在你离开时写的全文。我加一句。');
});

test('a turn that ends while the connection is down unlocks the content as the AI left it', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  await say(page, '写长一点');
  await fixture(page, 'mute', { id: 'chat' });
  await fixture(page, 'agent-draft', { id: 'reviewer', draft: { prompt: 'AI 在断线时写的全文。' } });
  await fixture(page, 'release', { id: 'chat' });
  await fixture(page, 'drop', {});
  await expect(content(page)).not.toHaveAttribute('inert', { timeout: 15_000 });
  await expect(box(page, '提示词')).toHaveValue('AI 在断线时写的全文。');
});

test('保存 waits for all that was typed, and nothing can be typed until the host answers', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const writing = await hold(page, 'draft-change'), saving = await hold(page, 'draft-save');
  await box(page, '提示词').fill('先说结论。');
  await expect.poll(() => Boolean(writing.route)).toBe(true);
  await box(page, '名称').fill('审 PR');
  await head(page, '保存').click();
  await expect(content(page)).toHaveAttribute('inert');
  expect(saving.route).toBeUndefined();
  await writing.route!.fallback();
  await expect.poll(() => Boolean(saving.route)).toBe(true);
  await expect(content(page)).toHaveAttribute('inert');
  await saving.route!.fallback();
  await expect(detail(page).getByRole('heading', { name: '审 PR' })).toBeVisible();
  await expect(detail(page).getByText('先说结论。')).toBeVisible();
});

test('a space at the end of a name or a line stays while it is typed, however slow the host, and is not saved', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  for (const [name, key] of [['名称', 'name'], ['说明', 'note']] as const) {
    const writing = await hold(page, 'draft-change');
    await box(page, '提示词').fill(`先写${name}。`);
    await expect.poll(() => Boolean(writing.route)).toBe(true);
    await box(page, name).fill('');
    await page.keyboard.type('审 ');
    const written = page.waitForResponse(response => key in (response.request().postDataJSON()?.change ?? {}));
    await writing.route!.fallback();
    await (await written).finished();
    await page.keyboard.type('PR');
    await expect(box(page, name)).toHaveValue('审 PR');
    await page.keyboard.type(' ');
  }
  await head(page, '保存').click();
  await expect(detail(page).getByRole('heading', { name: '审 PR' })).toBeVisible();
  const { agents } = await (await page.request.get('/api/settings/agents')).json();
  expect(agents.at(-1)).toMatchObject({ name: '审 PR', note: '审 PR' });
});

test('保存 does not save when the text cannot be written, and the text stays, also when the file is read again', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  await say(page, '先看看');
  await finish(page);
  const sent = changes(page);
  await refuseWrites(page);
  await box(page, '提示词').fill('写不进去的。');
  await head(page, '保存').click();
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：主机没有回应。');
  await expect(content(page)).not.toHaveAttribute('inert');
  expect(sent.filter(({ action }) => action === 'draft-save')).toEqual([]);
  const retry = await hold(page, 'draft-change');
  await fixture(page, 'emit', { id: 'chat', event: { type: 'agent_start' } });
  await locked(page);
  await expect.poll(() => Boolean(retry.route)).toBe(true);
  let read!: Route;
  await page.route('**/api/settings/agents', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    read = route;
  });
  await fixture(page, 'agent-draft', { id: 'reviewer', draft: { note: 'AI 改的说明' } });
  const failed = page.waitForResponse(response => response.url().endsWith('/api/settings/agents') && response.status() === 503);
  await retry.route!.fallback();
  await (await failed).finished();
  await expect.poll(() => Boolean(read)).toBe(true);
  await read.fallback();
  await expect(box(page, '说明')).toHaveValue('AI 改的说明');
  await expect(box(page, '提示词')).toHaveValue('写不进去的。');
});

test('a name typed while the prompt is being written is written before the message goes', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  const said = prompts(page), writing = await hold(page, 'draft-change');
  await box(page, '提示词').fill('先说结论。');
  await expect.poll(() => Boolean(writing.route)).toBe(true);
  const naming = await hold(page, 'draft-change');
  await box(page, '名称').fill('审 PR');
  await message(page).fill('看看名字');
  await message(page).press('Enter');
  await writing.route!.fallback();
  await expect.poll(() => naming.route?.request().postDataJSON()).toEqual(change({ name: '审 PR' }));
  expect(said).toEqual([]);
  await naming.route!.fallback();
  await expect.poll(() => said).toEqual(['看看名字']);
});

test('what could not be written says so after leaving, by the name the agent has now: a setting as well as text', async ({ page }) => {
  await open(page);
  await main(page).getByRole('button', { name: '新建智能体' }).click();
  await expect(message(page)).toBeVisible();
  await box(page, '名称').fill('检查接口');
  await box(page, '名称').press('Enter');
  await expect.poll(async () => (await drafts(page))[0].name).toBe('检查接口');
  const setting = await hold(page, 'draft-change');
  await add(page, '选一个模型', content).click();
  await content(page).getByRole('combobox', { name: 'Harness' }).selectOption('Codex');
  await expect.poll(() => Boolean(setting.route)).toBe(true);
  await head(page, '返回列表').click();
  await expect(editor(page)).toHaveCount(0);
  await setting.route!.fulfill({ status: 503, json: { error: '主机没有回应。' } });
  await expect(page.locator('.desktop-toast')).toHaveText('「检查接口」保存失败：主机没有回应。');
});

test('Esc that ends the choice of a Chinese character leaves the name as typed', async ({ page }) => {
  await open(page, drafted);
  await resume(page);
  await box(page, '名称').fill('审 PR');
  await box(page, '名称').evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true })));
  await expect(box(page, '名称')).toHaveValue('审 PR');
});

const pick = async (page: Page, title: string, item: string) => (await openMenu(page, title)).filter({ hasText: item }).click();

test('an agent lists the sessions opened with it: at work first, then the latest, each saying where, with what and by whom', async ({ page }) => {
  await open(page, runsWorld());
  await row(page, '代码审查').click();
  await expect(lines(page)).toContainText([
    /^看重试的改动待答复 · site · 20分钟前/,
    /^看价格表的改动空闲 · 对话 · 5分钟前 · 运行 3 小时 20 分 · 46 轮 · 12 MB/, /^看说明书已归档 · work · polyforge · 10分钟前/, /^旧的 1空闲/]);
  const [sessions, prompt, shared] = await Promise.all([runs(page), detail(page).getByRole('region', { name: '提示词' }), detail(page).getByRole('switch', { name: /^公开给队友/ })]
    .map(async part => (await part.boundingBox())!));
  expect(sessions!.y).toBeLessThan(prompt!.y);
  expect(shared!.x).toBeGreaterThan(sessions!.x + sessions!.width);
  await kind(page, '会话派发的').click();
  await expect(lines(page)).toHaveText([/^看登录超时的改动运行中 · work · polyforge · 30分钟前 · 运行 6 分钟 · 2 轮.*由「修登录超时」派发$/]);

  for (const [side, title, name] of [['我创建的', '看重试的改动', '重试看完了'], ['会话派发的', '看登录超时的改动', '登录看完了']] as const) {
    await kind(page, side).click();
    await lines(page).getByRole('button', { name: `停止会话 ${title}` }).click();
    await expect(lines(page).filter({ hasText: title })).toContainText('空闲');
    await expect(lines(page).getByRole('button', { name: /^停止/ })).toHaveCount(0);
    await pick(page, title, '重命名');
    await lines(page).getByRole('textbox').fill(name);
    await lines(page).getByRole('textbox').press('Enter');
    const line = lines(page).filter({ hasText: name });
    await expect(line).toContainText('空闲');
    await pick(page, name, '归档');
    await expect(line).toContainText('已归档');
    await line.getByRole('button', { name: `恢复会话 ${name}` }).click();
    await expect(line).toContainText('空闲');
  }
  await lines(page).getByRole('button', { name: '登录看完了 Codex' }).click();
  await expect(main(page)).toHaveCount(0);
  await expect(page.getByRole('main', { name: '当前会话' })).toContainText('登录看完了');
});

test('a session whose turn is over has nothing to stop, also when a sub-agent of it asks', async ({ page }) => {
  await open(page, runsWorld());
  await fixture(page, 'dialog', { id: 'idle', dialog: { id: 'ask', method: 'confirm', title: '运行这条命令？', agent: { id: 'sub', name: '查价格' } } });
  await page.reload();
  await row(page, '代码审查').click();
  const asking = lines(page).filter({ hasText: '看价格表的改动' });
  await expect(asking).toContainText('待答复');
  await expect(asking.getByRole('button', { name: /^停止/ })).toHaveCount(0);
});

test('a session with a new message says so to a screen reader', async ({ page }) => {
  await open(page, runsWorld());
  await page.route('**/api/sessions', async route => {
    const reply = await route.fetch(), body = await reply.json();
    await route.fulfill({ response: reply, json: { ...body, sessions: body.sessions.map((row: { id: string }) => row.id === 'idle' ? { ...row, seenAt: 1 } : row) } });
  });
  await page.reload();
  await row(page, '代码审查').click();
  await expect(lines(page).getByRole('button', { name: '看价格表的改动 Pi' })).toHaveAccessibleDescription('空闲 · 对话 · 5分钟前 · 运行 3 小时 20 分 · 46 轮 · 12 MB · 有新消息');
});

test('ten sessions a page, and an agent without one says so', async ({ page }) => {
  await open(page, runsWorld(24));
  await row(page, '代码审查').click();
  const range = runs(page).getByText(/^第 .* 条$/), back = runs(page).getByRole('button', { name: '上一页' }), next = runs(page).getByRole('button', { name: '下一页' });
  await expect(lines(page)).toHaveCount(10);
  await expect(range).toHaveText('第 1–10 条，共 27 条');
  await expect(back).toBeDisabled();
  await expect(runs(page).getByRole('button', { name: /^显示全部/ })).toHaveCount(0);
  await next.click();
  await expect(range).toHaveText('第 11–20 条，共 27 条');
  await next.click();
  await expect(range).toHaveText('第 21–27 条，共 27 条');
  await expect(lines(page)).toHaveCount(7);
  await expect(next).toBeDisabled();

  await fixture(page, 'reset', { ...world, ...runsWorld(18) });
  await page.reload();
  await row(page, '代码审查').click();
  await next.click();
  await next.click();
  await expect(range).toHaveText('第 21–21 条，共 21 条');
  await lines(page).hover();
  await lines(page).getByLabel('旧的 18 会话菜单').first().click();
  await page.getByRole('menuitem', { name: '删除' }).click();
  await page.getByRole('dialog', { name: '删除会话' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(range).toHaveText('第 11–20 条，共 20 条');
  await expect(lines(page)).toHaveCount(10);
  await expect(next).toBeDisabled();

  await fixture(page, 'reset', { ...world, ...runsWorld(7) });
  await page.reload();
  await row(page, '代码审查').click();
  await expect(lines(page)).toHaveCount(10);
  await expect(next).toHaveCount(0);
  await openMenu(page, '旧的 7');
  await page.keyboard.press('Escape');
  await row(page, '查线上日志').click();
  await openMenu(page, '查线上报错');
  await page.keyboard.press('Escape');
  await row(page, '整理发布说明').click();
  await expect(runs(page)).toContainText('暂无使用它创建的会话。');
  await button(page, '编辑').click();
  await expect(box(page, '提示词')).toBeVisible();
  await expect(main(page).getByRole('region', { name: '会话', exact: true })).toHaveCount(0);
});

test('own sessions and those others started are two lists, each from its first page', async ({ page }) => {
  const seed = runsWorld(10, 9), agent = { id: 'review', name: '代码审查' };
  const more = [{ id: 'far', name: '看网关', harness: 'codex', cwd: '/fixture/work', agent: { ...agent, project: 'default/网关' }, startedBy: 'parent' },
    { id: 'only', name: '写说明', harness: 'codex', cwd: '/fixture/work', agent: { id: 'notes', name: notes.name }, startedBy: 'parent' }];
  await open(page, { ...seed, sessions: [...seed.sessions, ...more] });
  await row(page, '代码审查').click();
  const range = runs(page).getByText(/^第 .* 条$/), next = runs(page).getByRole('button', { name: '下一页' });
  const filter = runs(page).getByRole('combobox', { name: '项目' }), pressed = (side: '我创建的' | '会话派发的') => expect(kind(page, side)).toHaveAttribute('aria-pressed', 'true');
  const counts = async (own: number, sent: number) => {
    await expect(kind(page, '我创建的')).toHaveText(`我创建的 ${own}`);
    await expect(kind(page, '会话派发的')).toHaveText(`会话派发的 ${sent}`);
  };
  const remove = async (title: string) => {
    await pick(page, title, '删除');
    await page.getByRole('dialog', { name: '删除会话' }).getByRole('button', { name: '删除', exact: true }).click();
  };
  await pressed('我创建的');
  await counts(13, 11);
  await expect(filter.locator('option')).toHaveText(['全部项目', 'work · polyforge', 'work · 网关', '未记录项目']);
  await next.click();
  await expect(lines(page)).toHaveText([/^旧的 8/, /^旧的 9/, /^旧的 10/]);

  await kind(page, '会话派发的').click();
  await expect(range).toHaveText('第 1–10 条，共 11 条');
  await expect(lines(page).first(), 'at work, though the oldest').toContainText('看登录超时的改动');
  await expect(runs(page).getByText('其他会话派发的任务，完成后结论会交回原会话。')).toBeVisible();
  await next.click();
  await expect(lines(page)).toHaveText([/^看网关/]);
  await filter.selectOption('未记录项目');
  await counts(2, 5);
  await expect(lines(page)).toHaveCount(5);
  await kind(page, '我创建的').click();
  await expect(filter.locator('option:checked')).toHaveText('未记录项目');
  await expect(lines(page)).toHaveText([/^看重试的改动/, /^看价格表的改动/]);
  await filter.selectOption('work · 网关');
  await counts(0, 1);
  await expect(runs(page).getByText('此项目下暂无会话。')).toBeVisible();

  await filter.selectOption('work · polyforge');
  await expect(range).toHaveText('第 1–10 条，共 11 条');
  await next.click();
  await remove('旧的 10');
  await expect(lines(page)).toHaveCount(10);
  await counts(10, 5);
  await filter.selectOption('全部项目');
  await kind(page, '会话派发的').click();
  await next.click();
  await remove('看网关');
  await expect(lines(page)).toHaveCount(10);
  await expect(range).toHaveCount(0);

  await row(page, '整理发布说明').click();
  await pressed('会话派发的');
  await expect(lines(page)).toHaveText([/^写说明/]);
  await kind(page, '我创建的').click();
  await expect(runs(page).getByText('暂无你创建的会话。')).toBeVisible();

  await page.setViewportSize({ width: 820, height: 880 });
  await button(page, '返回列表').click();
  await row(page, '代码审查').click();
  await next.click();
  await expect(range).toHaveText('第 11–12 条，共 12 条');
  await kind(page, '会话派发的').click();
  await kind(page, '我创建的').click();
  await expect(range).toHaveText('第 1–10 条，共 12 条');
  await next.click();
  await button(page, '返回列表').click();
  await row(page, '代码审查').click();
  await pressed('我创建的');
  await expect(range).toHaveText('第 1–10 条，共 12 条');
});

test('a started session leads to the one that started it, archived or not, and says when it is not there', async ({ page }) => {
  const seed = runsWorld(), title = '把登录超时和重试一起修好，再把相关的说明都改到和代码一致，最后把每一条测试都跑一遍，全部通过后再告诉我';
  const sent = [['由归档的派来', 'done'], ['没人认领', 'gone']].map(([name, startedBy]) =>
    ({ id: `by-${startedBy}`, name: name!, harness: 'codex', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' }, startedBy }));
  await open(page, { ...seed, sessions: [...seed.sessions.map(row => row.id === 'parent' ? { ...row, name: title } : row), ...sent] });
  await row(page, '代码审查').click();
  const line = (name: string) => lines(page).filter({ hasText: name }), current = page.getByRole('main', { name: '当前会话' });
  await kind(page, '会话派发的').click();
  await expect(line('没人认领')).toHaveText(/找不到派发它的会话$/);
  await expect(line('没人认领').getByRole('button', { name: /派发它的会话/ })).toHaveCount(0);
  await expect(line('看登录超时的改动').getByRole('button', { name: '看登录超时的改动 Codex' }))
    .toHaveAccessibleDescription(`运行中 · work · polyforge · 30分钟前 · 运行 6 分钟 · 2 轮 由「${title}」派发`);
  await expect(line('没人认领').getByRole('button', { name: '没人认领 Codex' })).toHaveAccessibleDescription(/找不到派发它的会话$/);
  const from = line('看登录超时的改动').getByRole('button', { name: `由「${title}」派发` }), short = line('由归档的派来').getByRole('button', { name: '由「看说明书」派发' });
  const [long, one, column] = await Promise.all([from, short, runs(page)].map(async part => (await part.boundingBox())!));
  expect(long!.height).toBeGreaterThan(one!.height + 10);
  expect(long!.x + long!.width).toBeLessThanOrEqual(column!.x + column!.width);
  expect(await from.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await from.click();
  await expect(current).toContainText(title);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '智能体', exact: true }).click();
  await row(page, '代码审查').click();
  await kind(page, '会话派发的').click();
  await short.click();
  await expect(current).toContainText('看说明书');
});

test('the sessions of an agent are told apart by project', async ({ page }) => {
  const now = Date.now(), agent = { id: 'review', name: '代码审查' };
  const at = (name: string, minutes: number, cwd: string, project?: string) =>
    ({ id: `at-${minutes}`, name, harness: 'claude', cwd, agent: { ...agent, project }, lastMessageAt: now - minutes * 60_000 });
  const gateway = Array.from({ length: 12 }, (_, n) => at(`网关 ${n + 1}`, 10 + n, '/fixture/work', 'gmi/网关'));
  const seed = (...rows: ReturnType<typeof at>[]) => ({ ...runsWorld(), workspaces: spaces, archived: [], sessions: rows,
    lastMessageAt: Object.fromEntries(rows.map(({ id, lastMessageAt }) => [id, lastMessageAt])) });
  await open(page, seed(at('没写项目', 1, '/fixture/work'), at('只有一个', 2, '/fixture/site'), at('同名的', 3, '/fixture/work', 'gmi/polyforge'),
    ...gateway, at('换绑前的', 50, '/fixture/site', 'gmi/网关'), at('换绑前同名的', 51, '/fixture/site', 'gmi/polyforge')));
  await row(page, '代码审查').click();
  const filter = runs(page).getByRole('combobox', { name: '项目' }), range = runs(page).getByText(/^第 .* 条$/);
  const next = runs(page).getByRole('button', { name: '下一页' });
  await expect(filter.locator('option')).toHaveText(['全部项目', 'osp-ws · polyforge', 'gmi-ws · polyforge', 'gmi-ws · 网关', '未记录项目']);
  await expect(filter.locator('option:checked')).toHaveText('全部项目');
  await expect(lines(page).filter({ hasText: /^(没写项目|只有一个|同名的|网关 1空闲)/ })).toContainText([
    /^没写项目空闲 · gmi-ws/, /^只有一个空闲 · osp-ws · polyforge/, /^同名的空闲 · gmi-ws · polyforge/,
    /^网关 1空闲 · gmi-ws · 网关/]);
  await next.click();
  await expect(range).toHaveText('第 11–17 条，共 17 条');
  await expect(lines(page).last()).toContainText(/^换绑前同名的空闲 · osp-ws · polyforge/);

  await filter.selectOption('gmi-ws · 网关');
  await expect(range).toHaveText('第 1–10 条，共 13 条');
  await expect(runs(page).getByRole('status')).toHaveCount(0);
  await next.click();
  await expect(lines(page)).toContainText([/^网关 11/, /^网关 12/, /^换绑前的空闲 · osp-ws · 网关/]);
  await filter.selectOption('gmi-ws · polyforge');
  await expect(lines(page)).toContainText([/^同名的/, /^换绑前同名的/]);
  await expect(lines(page)).toHaveCount(2);
  await expect(range).toHaveCount(0);
  await filter.selectOption('osp-ws · polyforge');
  await expect(lines(page)).toContainText([/^只有一个/]);
  await expect(lines(page)).toHaveCount(1);
  await filter.selectOption('未记录项目');
  await expect(lines(page)).toContainText([/^没写项目/]);
  await expect(lines(page)).toHaveCount(1);
  await lines(page).hover();
  await lines(page).getByLabel('没写项目 会话菜单').first().click();
  await page.getByRole('menuitem', { name: '删除' }).click();
  await page.getByRole('dialog', { name: '删除会话' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(range).toHaveText('第 1–10 条，共 16 条');
  await expect(filter.locator('option:checked')).toHaveText('全部项目');
  await expect(filter.locator('option')).toHaveCount(4);

  const rail = page.getByRole('complementary', { name: '会话导航' }).locator('.shell-workspace').filter({ hasText: '智能体的会话都在这里' });
  await rail.locator('[data-rail-agent="review"]').click();
  const pop = page.getByRole('dialog', { name: '代码审查的会话' });
  const place = (title: string) => pop.locator('.shell-session-item').filter({ hasText: title }).locator('.shell-session-meta');
  await expect(place('只有一个')).toContainText('osp-ws · polyforge');
  await expect(place('同名的').first()).toContainText('gmi-ws · polyforge');
  await page.keyboard.press('Escape');

  await fixture(page, 'reset', { ...world, ...seed(at('甲', 1, '/fixture/site'), at('乙', 2, '/fixture/site', 'default/polyforge')) });
  await page.reload();
  await row(page, '代码审查').click();
  await expect(lines(page)).toHaveCount(2);
  await expect(filter).toHaveCount(0);
});

test('the opening message is written and saved, for one project too, and is gone once emptied', async ({ page }) => {
  await open(page, { ...drafted, workspaces: spaces, agentDrafts: [{ ...reviewer, openings: { 'default/旧站': '看旧站。', 'gone/报表': '看报表。' } }] });
  await resume(page);
  const sent = changes(page), section = content(page).locator('.agents-openings');
  const add = section.getByRole('button', { name: '＋ 给一个项目单独写' }), menu = page.getByRole('menu', { name: '给哪个项目写？' });
  const away = () => content(page).getByRole('heading', { name: '提示词' }).click();
  await expect(box(page, '默认开场消息')).toHaveAttribute('placeholder', '不写就等你先说');
  await expect(section.locator('span')).toHaveText(['默认', '旧站old-ws', '报表未绑定工作空间']);
  await box(page, '默认开场消息').fill('看一下当前分支。\n先看测试。');
  await away();
  await expect.poll(() => sent).toEqual([change({ opening: '看一下当前分支。\n先看测试。' })]);

  await add.click();
  await expect(menu.getByRole('group')).toHaveCount(2);
  await expect(menu.getByRole('group', { name: 'gmi-ws' }).getByRole('menuitem')).toHaveText(['polyforge', '网关']);
  await menu.getByRole('group', { name: 'gmi-ws' }).getByRole('menuitem', { name: '网关' }).click();
  await expect(box(page, '网关 的开场消息')).toBeFocused();
  await page.keyboard.type('看限流配置。');
  await add.click();
  await expect.poll(() => sent.at(-1)).toEqual(change({ openings: { 'gmi/网关': '看限流配置。' } }));
  await expect(menu.getByRole('menuitem', { name: '网关' })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: '网关' })).toHaveText('网关已写过');
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('group', { name: 'osp-ws' }).getByRole('menuitem')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(box(page, 'polyforge 的开场消息')).toBeFocused();
  await section.getByRole('button', { name: '移除 报表 的开场消息' }).click();
  await expect(box(page, '报表 的开场消息')).toHaveCount(0);
  expect(sent.slice(2)).toEqual([change({ openings: { 'gone/报表': '' } })]);

  await page.reload();
  await resume(page);
  await expect(box(page, '默认开场消息')).toHaveValue('看一下当前分支。\n先看测试。');
  await expect(section.locator('span')).toHaveText(['默认', '旧站old-ws', '网关gmi-ws']);
  await expect(box(page, '网关 的开场消息')).toHaveValue('看限流配置。');
  await head(page, '保存').click();
  const shown = detail(page).getByRole('region', { name: '开场消息' });
  await expect(shown.locator('summary')).toHaveText(['默认看一下当前分支。', '旧站old-ws看旧站。', '网关gmi-ws看限流配置。']);
  for (const [at, text] of ['看一下当前分支。\n先看测试。', '看旧站。', '看限流配置。'].entries()) {
    await expect(shown.locator('details > div').nth(at)).toBeHidden();
    await shown.locator('summary').nth(at).click();
    await expect(shown.locator('details > div').nth(at)).toBeVisible();
    await expect(shown.locator('details > div').nth(at)).toHaveText(text);
  }

  await button(page, '编辑').click();
  for (const name of ['默认开场消息', '旧站 的开场消息', '网关 的开场消息']) await box(page, name).fill('');
  await away();
  await expect(section.locator('span')).toHaveText(['默认']);
  await saveAs(page, '新版本');
  await expect(detail(page).getByRole('heading', { name: '代审' })).toBeVisible();
  await expect(shown).toHaveCount(0);
});

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const pane = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const starts = (page: Page) => {
  const sent: unknown[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') sent.push(request.postDataJSON()); });
  return sent;
};
const started = (cwd: string, project?: string, agent = 'opens') => ({ type: 'ensure_session', agent, cwd, ...(project && { project }) });

test('the opening message of the picked project is sent, once, where the project is', async ({ page }) => {
  const twins = { ...opens, id: 'twins', name: '两处同名', openings: { 'gmi/polyforge': '看网关这边。', 'default/polyforge': '看主仓库。' } };
  await open(page, { empty: true, workspaces: spaces, agents: [opens, notes, twins], harnesses: { pi: 'ready', claude: 'ready' } });
  const said = prompts(page), made = starts(page);
  const menu = page.getByRole('menu', { name: '在哪个项目干活？' }), project = (at: number) => menu.getByRole('menuitem', { name: /^polyforge/ }).nth(at);
  const start = async (name: string, item: typeof menu, message?: string) => {
    await rail(page).getByRole('button', { name: '智能体', exact: true }).click();
    await row(page, name).click();
    await button(page, '开始会话').click();
    const before = said.length, count = made.length;
    await item.click();
    await expect(pane(page)).toHaveAttribute('data-session', `fixture-${count + 1}`);
    await expect.poll(() => said.slice(before)).toEqual(message ? [message] : []);
    if (message) await expect(pane(page).locator('article').filter({ hasText: message })).toHaveCount(1);
  };
  await row(page, '两处同名').click();
  await expect(detail(page).getByRole('region', { name: '开场消息' }).locator('summary')).toHaveText([/^默认/, /^polyforgegmi-ws/, /^polyforgeosp-ws/]);
  await row(page, '代审').click();
  await button(page, '开始会话').click();
  await expect(menu.getByRole('group').locator('h3')).toHaveText(['gmi-ws', 'osp-ws', 'notes']);
  await expect(menu.getByRole('menuitem')).toHaveText(['polyforge使用默认开场消息', '网关看限流配置。', 'polyforge和 main 比，重点看 Go。',
    '就在这个工作空间未绑定项目 · 使用默认开场消息', '不用工作空间在主机根目录打开 · 使用默认开场消息']);
  await page.keyboard.press('Escape');
  await start('代审', project(0), '看一下当前分支。');
  await start('代审', project(1), '和 main 比，重点看 Go。');
  await start('代审', menu.getByRole('menuitem', { name: /^就在这个工作空间/ }), '看一下当前分支。');
  await start('代审', menu.getByRole('menuitem', { name: /^不用工作空间/ }), '看一下当前分支。');
  await start('整理发布说明', menu.getByRole('menuitem', { name: '网关 等你先说' }));
  expect(made).toEqual([started('/fixture/work', 'gmi/polyforge'), started('/fixture/site', 'default/polyforge'), started('/fixture/notes'),
    started('/fixture'), started('/fixture/work', 'gmi/网关', 'notes')]);
  const listed = (await (await page.request.get('/api/sessions')).json()).sessions;
  expect(listed.find((session: { id: string }) => session.id === 'fixture-2').agent).toEqual({ id: 'opens', name: '代审', project: 'default/polyforge' });

  const plus = page.getByRole('menu', { name: '新建会话' }), agent = plus.getByRole('menuitem', { name: '代审', exact: true });
  made.length = said.length = 0;
  await rail(page).getByRole('button', { name: '在 gmi-ws 新建会话' }).click();
  await agent.click();
  await expect(agent).toHaveAttribute('aria-expanded', 'true');
  const places = plus.locator('.agent-menu-projects');
  await expect(places.getByRole('menuitem')).toHaveText(['polyforge使用默认开场消息', '网关看限流配置。']);
  await expect(places.locator('h3')).toHaveCount(0);
  await plus.getByRole('menuitem', { name: /^整理发布说明/ }).click();
  await expect(agent).toHaveAttribute('aria-expanded', 'false');
  await expect(places.getByRole('menuitem')).toHaveText(['polyforge等你先说', '网关等你先说']);
  await agent.click();
  expect(made).toEqual([]);
  await places.getByRole('menuitem', { name: /^网关/ }).click();
  await expect.poll(() => said).toEqual(['看限流配置。']);
  for (const name of ['在 osp-ws 新建会话', '在 notes 新建会话', '新建对话']) {
    const count = said.length;
    await rail(page).getByRole('button', { name }).click();
    await expect(agent).not.toHaveAttribute('aria-expanded');
    await agent.click();
    await expect(plus).toHaveCount(0);
    await expect.poll(() => said.length).toBe(count + 1);
  }
  expect(said.slice(1)).toEqual(['和 main 比，重点看 Go。', '看一下当前分支。', '看一下当前分支。']);
  expect(made).toEqual([started('/fixture/work', 'gmi/网关'), started('/fixture/site', 'default/polyforge'), started('/fixture/notes'), started('/fixture')]);

  await rail(page).getByRole('button', { name: '在 osp-ws 新建会话' }).click();
  await plus.getByRole('menuitem', { name: /^普通会话/ }).click();
  await expect(pane(page)).toHaveAttribute('data-session', 'fixture-10');
  await pane(page).locator('summary[aria-label="窗格布局"]').click();
  await pane(page).getByRole('button', { name: '上下分屏', exact: true }).click();
  await page.locator('.conversation-pane').first().getByRole('button', { name: '打开会话标签页', exact: true }).click();
  await page.getByRole('dialog', { name: '在当前窗格打开会话' }).getByRole('button', { name: '新建会话', exact: true }).click();
  await agent.click();
  await expect(places.locator('h3')).toHaveText(['osp-ws', 'gmi-ws', 'notes']);
  await places.getByRole('menuitem', { name: '不用工作空间' }).click();
  await expect.poll(() => made.at(-1)).toEqual(started('/fixture'));
  await expect.poll(() => said.length).toBe(5);
  await page.reload();
  await expect(row(page, '代审')).toBeVisible({ timeout: 30_000 });
  await rail(page).locator('[data-rail-agent="opens"]').click();
  await page.getByRole('dialog', { name: '代审的会话' }).getByRole('button', { name: /^看限流配置。/ }).click();
  await expect(pane(page).locator('article').filter({ hasText: '看限流配置。' })).toHaveCount(1);
  expect(said).toHaveLength(5);
});

test('the opening message that did not go stays and follows to the next Harness', async ({ page }) => {
  await open(page, { empty: true, workspaces: spaces, agents: [opens], harnesses: { pi: 'ready', claude: 'ready' } });
  const said = prompts(page);
  const pick = async (name: RegExp) => {
    await rail(page).getByRole('button', { name: '智能体', exact: true }).click();
    await row(page, '代审').click();
    await button(page, '开始会话').click();
    await page.getByRole('menuitem', { name }).click();
  };
  const refuse = (route: Route) => route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 400, json: { accepted: false, error: '额度用完了。' } }) : route.fallback();
  await page.route('**/api/agent/fixture-*', refuse);
  await pick(/^网关/);
  const message = pane(page).locator('article').filter({ hasText: '看限流配置。' });
  await expect(message.getByRole('alert')).toContainText('额度用完了。');
  await page.unroute('**/api/agent/fixture-*', refuse);
  await message.getByRole('button', { name: '重试', exact: true }).click();
  await expect(message.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => said).toEqual(['看限流配置。', '看限流配置。']);

  await page.route('**/api/agent/fixture-*', refuse);
  await pick(/^网关/);
  await expect(pane(page)).toHaveAttribute('data-session', 'fixture-2');
  await message.getByRole('button', { name: '改后重发', exact: true }).click();
  await page.unroute('**/api/agent/fixture-*', refuse);
  said.length = 0;
  await pane(page).getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(pane(page)).toHaveAttribute('data-session', 'fixture-3');
  await expect(pane(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue('看限流配置。');
  await pane(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(message).toHaveCount(1);
  await expect.poll(() => said).toEqual(['看限流配置。']);
  const { sessions } = await (await page.request.get('/api/sessions')).json();
  expect(sessions.map(({ id, agent }: { id: string; agent: object }) => [id, agent]).sort()).toEqual(
    ['fixture-1', 'fixture-3'].map(id => [id, { id: 'opens', name: '代审', project: 'gmi/网关' }]));
  await page.reload();
  await expect(row(page, '代审')).toBeVisible({ timeout: 30_000 });
  expect(said).toHaveLength(1);
  expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
});

async function waitForTopic(page: Page, topic: string) {
  await expect.poll(async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.includes(topic)));
  }, { timeout: 5_000 }).toBe(true);
}

async function expectRowTagFits(page: Page, rowButton: ReturnType<typeof row>, tagButton: ReturnType<typeof row>) {
  const [nameBox, rowBox, tagBox, listBox] = await Promise.all([
    rowButton.locator('strong').boundingBox(),
    rowButton.boundingBox(),
    tagButton.boundingBox(),
    list(page).boundingBox(),
  ]);
  expect(nameBox).not.toBeNull();
  expect(rowBox).not.toBeNull();
  expect(tagBox).not.toBeNull();
  expect(listBox).not.toBeNull();
  expect(nameBox!.width).toBeGreaterThanOrEqual(40);
  expect(nameBox!.height).toBeLessThanOrEqual(30);
  const separate = tagBox!.x >= rowBox!.x + rowBox!.width - 1 || tagBox!.y >= rowBox!.y + rowBox!.height - 1;
  expect(separate).toBe(true);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(listBox!.x + listBox!.width + 1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

async function expectFullRowBackground(
  wrap: ReturnType<typeof list>,
  rowButton: ReturnType<typeof row>,
  tagButton: ReturnType<typeof row>,
  token: '--nav-active' | '--hover',
) {
  const [wrapBox, tagBox, colors] = await Promise.all([
    wrap.boundingBox(),
    tagButton.boundingBox(),
    wrap.evaluate((el, cssVar) => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = `var(${cssVar})`;
      document.body.append(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const rowEl = el.querySelector('.pf-list-row')!;
      return {
        expected,
        wrapBg: getComputedStyle(el).backgroundColor,
        rowBg: getComputedStyle(rowEl).backgroundColor,
      };
    }, token),
  ]);
  expect(colors.wrapBg).toBe(colors.expected);
  expect(colors.rowBg).toBe('rgba(0, 0, 0, 0)');
  expect(tagBox!.x).toBeGreaterThanOrEqual(wrapBox!.x - 1);
  expect(tagBox!.y).toBeGreaterThanOrEqual(wrapBox!.y - 1);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(wrapBox!.x + wrapBox!.width + 1);
  expect(tagBox!.y + tagBox!.height).toBeLessThanOrEqual(wrapBox!.y + wrapBox!.height + 1);
}

test('updates unsaved list and AI editing tags from library/agent events without losing search, selection, or scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const longPrompt = Array.from({ length: 45 }, (_, i) => `第 ${i + 1} 条改代码要求。`).join('\n');
  await open(page, {
    agents: world.agents.map(item => item.id === 'coder' ? { ...item, prompt: longPrompt } : item),
  });
  await waitForTopic(page, 'library/agent');

  const search = list(page).getByRole('searchbox', { name: '搜索智能体' });
  await search.fill('代码');
  expect(await list(page).locator('.pf-list-row').count()).toBeGreaterThanOrEqual(2);
  await expect(list(page).locator('.pf-list-row').first()).not.toContainText('写代码');
  await row(page, '写代码').click();
  await expect(row(page, '写代码')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { level: 1, name: '写代码' })).toBeVisible();
  const beforeScroll = await main(page).evaluate(el => {
    el.scrollTop = 120;
    return el.scrollTop;
  });
  expect(beforeScroll).toBeGreaterThan(0);

  await fixture(page, 'agent-draft', { id: 'coder', create: true, draft: { editing: 'running' } });
  await fixture(page, 'publish', { topic: 'library/agent', kind: 'copy.changed' });

  await expect(unsaved(page)).toHaveCount(0);
  const savedWrap = list(page).locator('.library-row-wrap', { has: page.getByRole('button', { name: /^写代码/ }) });
  const runningTag = savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true });
  await expect(runningTag).toBeVisible();
  await expect(runningTag).toHaveAttribute('data-tone', 'blue');
  await expect(row(page, '写代码').locator('.library-editing-tag')).toHaveCount(0);
  await expect(search).toHaveValue('代码');
  await expect(row(page, '写代码')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { level: 1, name: '写代码' })).toBeVisible();
  const afterScroll = await main(page).evaluate(el => el.scrollTop);
  expect(Math.abs(afterScroll - beforeScroll)).toBeLessThanOrEqual(1);
  await expectRowTagFits(page, row(page, '写代码'), runningTag);
  await expectFullRowBackground(savedWrap, row(page, '写代码'), runningTag, '--nav-active');
  await shot(page, '电脑-智能体-AI正在编辑');

  await row(page, '代码审查').click();
  await savedWrap.hover();
  await expectFullRowBackground(savedWrap, row(page, '写代码'), runningTag, '--hover');
  await row(page, '写代码').click();

  await search.fill('');
  await expect(row(page, '写代码')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { level: 1, name: '写代码' })).toBeVisible();

  await fixture(page, 'agent-draft', { id: 'coder', draft: { editing: 'awaiting' } });
  await fixture(page, 'publish', { topic: 'library/agent', kind: 'copy.changed' });
  const awaitingTag = savedWrap.getByRole('button', { name: '等你回答', exact: true });
  await expect(awaitingTag).toBeVisible();
  await expect(awaitingTag).toHaveAttribute('data-tone', 'amber');

  await awaitingTag.click();
  await expect(editor(page).getByRole('heading', { name: '编辑「写代码」' })).toBeVisible();
  await head(page, '返回列表').click();
  await expect(editor(page)).toHaveCount(0);

  await fixture(page, 'agent-draft', { id: 'coder', draft: { prompt: `${longPrompt}\n新增一行。`, editing: 'running' } });
  await fixture(page, 'publish', { topic: 'library/agent', kind: 'copy.changed' });
  const draftGroup = unsaved(page).getByRole('group', { name: '写代码' });
  await expect(draftGroup).toBeVisible();
  await expect(draftGroup.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);

  await fixture(page, 'agent-draft', { id: 'coder', draft: { prompt: longPrompt, editing: null } });
  await fixture(page, 'publish', { topic: 'library/agent', kind: 'copy.changed' });
  await expect(unsaved(page)).toHaveCount(0);
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);

  await button(page, '编辑').click();
  await expect(editor(page).getByRole('heading', { name: '编辑「写代码」' })).toBeVisible();
  await head(page, '放弃修改').click();
  await page.getByRole('dialog').getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(editor(page)).toHaveCount(0);

  await fixture(page, 'agent-draft', { id: 'coder', create: true, draft: { editing: 'running' } });
  await fixture(page, 'publish', { topic: 'library/agent', kind: 'copy.changed' });
  await expect(savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(editor(page)).toHaveCount(0);

  await savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true }).click();
  await expect(editor(page).getByRole('heading', { name: '编辑「写代码」' })).toBeVisible();
  expect((await page.request.post('/api/settings/agents', { data: { action: 'draft-drop', id: 'coder' } })).ok()).toBe(true);
  await fixture(page, 'publish', { topic: 'library/agent', kind: 'copy.changed' });
  await expect(editor(page)).toHaveCount(0);

  await fixture(page, 'agent-draft', { id: 'coder', create: true, draft: { editing: 'running' } });
  await fixture(page, 'publish', { topic: 'library/agent', kind: 'copy.changed' });
  await expect(savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
});
