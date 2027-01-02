// carries: packages/ui/src/kit/library/*, packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/reload-place.ts
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page, Route } from '@playwright/test';
import { buildSync } from 'esbuild';
import { add, box, button, changes, content, detail, editor, follow, line, lines, list, logs, lookNote, main, model, models, notes, open, opens, picked,
  prepare, presetAgents, prompts, row, runs, runsWorld, select, shown, spaces, stacked, world } from './agents-fixture.ts';
import { signIn } from './page-fixture.ts';
import { openPhoneApp } from './phone-fixture.ts';
import { shot } from './run-world.ts';

test('a fresh host lists only the liaison in 已安装 and explains how to create custom agents', async ({ page }) => {
  await open(page, { agents: [] });
  await expect(list(page).getByRole('region')).toHaveCount(2);
  await expect(list(page).getByRole('region', { name: '已安装' }).locator('.pf-list-row')).toHaveText([/^联络员内置值守收下/]);
  await expect(list(page).getByRole('region', { name: '自定义' })).toContainText('暂无自定义智能体，点右上角「新建智能体」创建。');
  await expect(row(page, '联络员')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
  await button(page, '编辑').click();
  await expect(content(page).getByRole('heading', { name: '名称' })).toBeVisible();
  await expect(box(page, '名称')).toHaveCount(0);
  await editor(page).getByRole('button', { name: '返回列表' }).click();
});

test('an agent: its settings, its handover lines and the sharing change on its page; the rest is edited', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await expect(list(page).getByRole('region')).toHaveCount(2);
  const customRows = [/^代码审查AI 可派只看不改/, /^排查问题AI 可派查清/, /^审方案AI 可派动工前/, /^写代码AI 可派按/, /^查线上日志找报错/, /^写文档按/, /^整理发布说明把/];
  await expect(list(page).getByRole('region', { name: '已安装' }).locator('.pf-list-row')).toHaveText([/^联络员内置值守收下/]);
  await expect(list(page).getByRole('region', { name: '自定义' }).locator('.pf-list-row')).toHaveText(customRows);
  await expect(row(page, '联络员')).toHaveAttribute('aria-pressed', 'true');
  await row(page, '代码审查').click();
  await expect(detail(page).getByRole('heading', { name: '代码审查' })).toBeVisible();
  await expect(detail(page).getByText('你负责审查代码，只看不改。')).toBeVisible();
  for (const name of ['消息条数', '文件大小（MB）'] as const) await expect(line(page, name)).toBeVisible();
  await expect(detail(page).getByRole('textbox')).toHaveCount(2);
  await expect(detail(page).getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
  await expect(models(page)).toContainText(hosts);
  await expect(models(page).getByRole('combobox')).toHaveCount(0);
  await expect(picked(page, '权限')).toHaveText('只读');
  await expect(detail(page).getByText(lookNote)).toBeVisible();
  await expect(select(page, '权限').locator('option')).toHaveText([follow, '只读', '全部放行', '按需确认', '防误操作']);
  await expect(select(page, '权限').locator('option:disabled')).toHaveCount(0);

  await select(page, '权限').selectOption('按需确认');
  await expect(row(page, '代码审查')).toHaveText('代码审查AI 可派只看不改，把问题列出来');
  await detail(page).getByRole('switch', { name: /^公开给队友/ }).uncheck();
  await expect.poll(() => sent).toEqual([{ action: 'change', id: 'review', change: { picks: { access: 'ask' } } },
    { action: 'change', id: 'review', change: { public: false } }]);

  await button(page, '编辑').click();
  await expect(box(page, '名称')).toHaveValue('代码审查');
  await expect(box(page, '提示词')).toHaveValue(/^你负责审查代码，只看不改。/);
  await expect(content(page).getByRole('combobox', { name: '权限' }).locator('option:checked')).toHaveText('按需确认');
  await expect(content(page).getByRole('switch', { name: /^公开给队友/ })).not.toBeChecked();
  expect(sent.at(-1)).toEqual({ action: 'draft', id: 'review' });
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(list(page).getByRole('region', { name: '自定义' }).locator('.pf-list-row')).toHaveText(customRows);
  await expect(list(page).getByRole('region', { name: '未保存' }).getByRole('group')).toHaveCount(0);
});

test('sessions may start it by themselves: a switch on both pages, and a tag in the list', async ({ page }) => {
  await open(page);
  const sent = changes(page), toggle = (within = detail) => within(page).getByRole('switch', { name: /^允许会话调用/ }), tag = (name: string) => row(page, name).getByText('AI 可派', { exact: true });
  const last = (action: string, id: string, callable: boolean) => expect.poll(() => sent.at(-1)).toEqual({ action, id, change: { callable } });
  for (const [name, on] of [['写代码', true], ['代码审查', true], ['审方案', true], ['排查问题', true], ['写文档', false], ['整理发布说明', false]] as const) {
    await row(page, name).click();
    await expect(toggle()).toBeChecked({ checked: on });
    await expect(tag(name)).toHaveCount(on ? 1 : 0);
  }
  const [call, share] = await Promise.all([/^允许会话调用/, /^公开给队友/].map(async name => (await detail(page).getByRole('region', { name: '怎么用', exact: true }).getByRole('switch', { name }).boundingBox())!));
  expect(call!.y + call!.height).toBeLessThanOrEqual(share!.y);
  await row(page, '代码审查').click();
  await shot(page, '电脑-详情');
  await toggle().uncheck();
  await last('change', 'review', false);
  await expect(tag('代码审查')).toHaveCount(0);

  await row(page, '整理发布说明').click();
  await button(page, '编辑').click();
  await expect(toggle(content)).not.toBeChecked();
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await toggle().check();
  await last('change', 'notes', true);
  await expect(tag('整理发布说明')).toHaveCount(1);
  await page.reload();
  await expect(tag('整理发布说明')).toHaveCount(1);
  await expect(tag('代码审查')).toHaveCount(0);
  await row(page, '整理发布说明').click();
  await button(page, '编辑').click();
  await expect(toggle(content)).toBeChecked();
  await toggle(content).scrollIntoViewIfNeeded();
  await shot(page, '电脑-编辑页-开关');
  await toggle(content).uncheck();
  await last('draft-change', 'notes', false);
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(row(page, '整理发布说明')).toBeVisible();
  await expect(tag('整理发布说明')).toHaveCount(0);
  await page.reload();
  await expect(row(page, '整理发布说明')).toBeVisible();
  await expect(tag('整理发布说明')).toHaveCount(0);

  await row(page, '审方案').click();
  await button(page, '编辑').click();
  await expect(toggle(content)).toBeChecked();
});

const hosts = '跟随主机：使用第一个已安装的 Harness 及其默认模型。';

test('an agent has a first model and others behind it', async ({ page }) => {
  await open(page);
  const sent = changes(page), claude = { harness: 'claude' }, opus = { harness: 'claude', model: { id: 'claude-opus-5-5' } };
  const sonnet = { harness: 'claude', model: { id: 'claude-sonnet-4-5' }, effort: 'high' }, antigravity = { harness: 'antigravity' };
  const saved = (...models: object[]) => expect.poll(() => sent.at(-1)).toEqual({ action: 'change', id: 'logs', change: { picks: { models, access: 'look' } } });
  const pick = (rank: string, name: string, option: string) => model(page, rank).getByRole('combobox', { name, exact: true }).selectOption(option);
  await row(page, '查线上日志').click();
  await expect(models(page)).toContainText(hosts);
  await shot(page, '电脑-跟随主机');
  await add(page, '选一个模型').click();
  await expect(models(page)).not.toContainText(hosts);
  for (const name of ['模型', 'Effort']) await expect(select(page, name)).toBeDisabled();
  await expect(models(page).getByText('先选定 Harness，才能选模型和 Effort。')).toBeVisible();
  await shot(page, '电脑-还没选');
  await expect(add(page, '加一个备用')).toHaveCount(0);
  expect(sent).toEqual([]);
  await pick('首选', 'Harness', 'Claude Code');
  await saved(claude);
  await shown(page, [['首选', 'Claude Code', follow, follow]]);
  await expect(models(page).getByText('启动失败、未登录、额度用完或出错停止时，自动切换下一个。不会切换账号。')).toBeVisible();

  await add(page, '加一个备用').click();
  await pick('备用 1', 'Harness', 'Claude Code');
  await saved(claude, opus);
  await pick('备用 1', '模型', 'Sonnet 4.5');
  await pick('备用 1', 'Effort', '高');
  await saved(claude, sonnet);
  await add(page, '加一个备用').click();
  await pick('备用 2', 'Harness', 'Antigravity');
  await saved(claude, sonnet, antigravity);
  await expect(models(page).getByRole('button', { name: /^上移/ })).toHaveCount(2);
  await button(page, '上移备用 2').click();
  await saved(claude, antigravity, sonnet);
  await button(page, '上移备用 1').click();
  await saved(antigravity, claude, sonnet);

  await page.reload();
  await row(page, '查线上日志').click();
  await shown(page, [['首选', 'Antigravity', follow, follow], ['备用 1', 'Claude Code', follow, follow], ['备用 2', 'Claude Code', 'Sonnet 4.5', '高']]);
  await shot(page, '电脑-智能体页');
  await button(page, '编辑').click();
  await shown(page, [['首选', 'Antigravity', follow, follow], ['备用 1', 'Claude Code', follow, follow], ['备用 2', 'Claude Code', 'Sonnet 4.5', '高']], content);
  await models(page, content).scrollIntoViewIfNeeded();
  await shot(page, '电脑-编辑页');
  const inContent = (name: string) => models(page, content).getByRole('button', { name });
  await add(page, '加一个备用', content).click();
  await model(page, '备用 3', content).getByRole('combobox', { name: 'Harness' }).selectOption('Codex');
  await shown(page, [['首选', 'Antigravity', follow, follow], ['备用 1', 'Claude Code', follow, follow], ['备用 2', 'Claude Code', 'Sonnet 4.5', '高'], ['备用 3', 'Codex', follow, follow]], content);
  await inContent('删除备用 1').click();
  await shown(page, [['首选', 'Antigravity', follow, follow], ['备用 1', 'Claude Code', 'Sonnet 4.5', '高'], ['备用 2', 'Codex', follow, follow]], content);
  await inContent('上移备用 1').click();
  const left: Parameters<typeof shown>[1] = [['首选', 'Claude Code', 'Sonnet 4.5', '高'], ['备用 1', 'Antigravity', follow, follow], ['备用 2', 'Codex', follow, follow]];
  await shown(page, left, content);
  expect(sent.at(-1)).toEqual({ action: 'draft-change', id: 'logs', change: { picks: { models: [sonnet, antigravity, { harness: 'codex' }], access: 'look' } } });
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await shown(page, left);
  await page.reload();
  await row(page, '查线上日志').click();
  await shown(page, left);

  const refuse = (route: Route) => route.fulfill({ status: 503, json: { error: '主机没有回应。' } });
  await page.route('**/api/settings/agents', refuse);
  await button(page, '删除首选').click();
  await expect(models(page).getByRole('alert')).toHaveText('主机没有回应。');
  await page.unroute('**/api/settings/agents', refuse);
  for (const count of [2, 1, 0]) {
    await button(page, '删除首选').click();
    await expect(models(page).getByRole('listitem')).toHaveCount(count);
  }
  await expect(models(page)).toContainText(hosts);
  await expect(models(page).getByRole('alert')).toHaveCount(0);
});

test('while a change of the models is on its way they cannot be changed again', async ({ page }) => {
  const opus = { harness: 'claude', model: { id: 'claude-opus-5-5' }, effort: 'xhigh' }, sonnet = { harness: 'claude', model: { id: 'claude-sonnet-4-5' }, effort: 'low' };
  await open(page, { agents: [{ ...logs, models: [opus, sonnet] }] });
  await row(page, '查线上日志').click();
  const held: Route[] = [], last = () => (held.at(-1)!.request().postDataJSON() as { change: { picks: { models: unknown } } }).change.picks.models;
  await page.route('**/api/settings/agents', route => route.request().method() === 'POST' ? void held.push(route) : route.fallback());
  const effort = (rank: string, level: string) => model(page, rank).getByRole('combobox', { name: 'Effort' }).selectOption(level);
  async function during(change: () => Promise<unknown>, name: string) {
    const count = held.length + 1, { x, y, width, height } = (await button(page, name).boundingBox())!;
    await change();
    await expect.poll(() => held.length).toBe(count);
    await page.mouse.click(x + width / 2, y + height / 2);
    await expect(detail(page).locator('section[aria-label="模型"]')).toHaveAttribute('inert');
    expect(held).toHaveLength(count);
    await held.at(-1)!.fallback();
  }
  await during(() => button(page, '上移备用 1').click(), '删除首选');
  await shown(page, [['首选', 'Claude Code', 'Sonnet 4.5', '低'], ['备用 1', 'Claude Code', 'Opus 5.5', '极高']]);
  await during(() => effort('首选', '高'), '上移备用 1');
  expect(last()).toEqual([{ ...sonnet, effort: 'high' }, opus]);
  await during(() => button(page, '上移备用 1').click(), '上移备用 1');
  expect(last()).toEqual([opus, { ...sonnet, effort: 'high' }]);
  await shown(page, [['首选', 'Claude Code', 'Opus 5.5', '极高'], ['备用 1', 'Claude Code', 'Sonnet 4.5', '高']]);
  await add(page, '加一个备用').click();
  await during(() => model(page, '备用 2').getByRole('combobox', { name: 'Harness' }).selectOption('Codex'), '删除备用 2');
  await shown(page, [['首选', 'Claude Code', 'Opus 5.5', '极高'], ['备用 1', 'Claude Code', 'Sonnet 4.5', '高'], ['备用 2', 'Codex', follow, follow]]);
});

test('a backup of the same Harness is another model than the default of the host', async ({ page }) => {
  const claude = { harness: 'claude' }, sonnet = { harness: 'claude', model: { id: 'claude-sonnet-4-5' } }, pi = { harness: 'pi' };
  await open(page, { agents: [{ ...logs, models: [claude] }] });
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults: [
    { harness: 'claude', model: 'claude-opus-5-5' }, { harness: 'pi', model: '["gw","glm-5.3"]' }] } }));
  await page.reload();
  await row(page, '查线上日志').click();
  const sent = changes(page), models = () => sent.map(input => 'change' in input && 'picks' in input.change && input.change.picks?.models);
  const backup = (rank: string, name: string) => model(page, rank).getByRole('combobox', { name: 'Harness' }).selectOption(name);
  const full = async (rank: string, name: string) => {
    const count = sent.length;
    await backup(rank, name);
    await expect(model(page, rank).getByRole('alert')).toHaveText(`${name} 没有其他模型可添加。`);
    await expect(model(page, rank).getByRole('combobox', { name: 'Harness' })).toHaveValue('');
    expect(sent).toHaveLength(count);
  };
  await add(page, '加一个备用').click();
  await backup('备用 1', 'Claude Code');
  await expect.poll(models).toEqual([[claude, sonnet]]);
  await add(page, '加一个备用').click();
  await full('备用 2', 'Claude Code');
  await backup('备用 2', 'Pi');
  await expect.poll(() => models().at(-1)).toEqual([claude, sonnet, pi]);
  await add(page, '加一个备用').click();
  await full('备用 3', 'Pi');
  await backup('备用 3', 'Codex');
  await expect.poll(() => models().at(-1)).toEqual([claude, sonnet, pi, { harness: 'codex' }]);
  await add(page, '加一个备用').click();
  await full('备用 4', 'Codex');
});

test('changing the Harness or the model puts back what no longer fits', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  const last = () => sent.at(-1);
  const picks = (model: object) => ({ action: 'change', id: 'notes', change: { picks: { models: [model], access: 'guard' } } });
  await row(page, '整理发布说明').click();
  await expect(picked(page, 'Harness')).toHaveText('Claude Code');
  await expect(select(page, 'Harness').locator('option')).toHaveText(['Claude Code', 'Pi', 'Codex', 'Antigravity']);
  await expect(picked(page, '模型')).toHaveText('Opus 5.5');
  await expect(picked(page, 'Effort')).toHaveText('极高');
  await expect(detail(page).getByText('选择模型后，由 Harness 自动决定。')).toHaveCount(0);

  await select(page, '模型').selectOption('Sonnet 4.5');
  await expect(picked(page, 'Effort')).toHaveText(follow);
  expect(last()).toEqual(picks({ harness: 'claude', model: { id: 'claude-sonnet-4-5' } }));
  await expect(detail(page).getByText('选择模型后，由 Harness 自动决定。')).toBeVisible();
  await select(page, 'Effort').selectOption('高');
  await select(page, '模型').selectOption('Opus 5.5');
  await expect.poll(last).toEqual(picks({ harness: 'claude', model: { id: 'claude-opus-5-5' }, effort: 'high' }));
  await expect(picked(page, 'Effort')).toHaveText('高');
  await select(page, '模型').selectOption(follow);
  await expect.poll(last).toEqual(picks({ harness: 'claude', effort: 'high' }));
  await expect(select(page, 'Effort').locator('option')).toHaveText([follow, '低', '中', '高', '极高']);

  await select(page, 'Harness').selectOption('Pi');
  await expect.poll(last).toEqual(picks({ harness: 'pi' }));
  await expect(picked(page, '模型')).toHaveText(follow);
  await expect(picked(page, 'Effort')).toHaveText(follow);
  await expect(select(page, '模型').locator('option')).toHaveText([follow, 'glm-5.3 · 网关']);
  await expect(select(page, 'Effort')).toBeDisabled();
  await expect(detail(page).getByText('先选定模型，才能选 Effort。')).toBeVisible();
  await expect(select(page, '权限').locator('option:disabled')).toHaveText('防误操作（此主机不可用）');
  await expect(detail(page).getByText('防误操作：这台主机上的 Pi 太旧。')).toBeVisible();
  await select(page, '模型').selectOption('glm-5.3 · 网关');
  await expect.poll(last).toEqual(picks({ harness: 'pi', model: { id: 'glm-5.3', provider: 'gw' } }));
  await select(page, 'Harness').selectOption('Antigravity');
  await expect.poll(last).toEqual(picks({ harness: 'antigravity' }));
  await expect(select(page, 'Effort')).toBeDisabled();
  await expect(detail(page).getByText('Antigravity 没有单独的 Effort，强弱在模型名里选。')).toBeVisible();
});

test('the models and the permission wait for each other to be saved, and one that was not saved leaves the other', async ({ page }) => {
  await open(page);
  await row(page, '代码审查').click();
  const sent = changes(page), held: Route[] = [];
  const locked = async () => {
    for (const title of ['模型', '能做什么']) await expect(detail(page).locator(`section[aria-label="${title}"]`)).toHaveAttribute('inert');
    expect(sent).toHaveLength(held.length);
  };
  await page.route('**/api/settings/agents', route => route.request().method() !== 'POST' || held.length === 2 ? route.fallback() : void held.push(route));
  await add(page, '选一个模型').click();
  await select(page, 'Harness').selectOption('Pi');
  await expect.poll(() => held.length).toBe(1);
  await locked();
  await held[0]!.fallback();
  await expect(select(page, '模型')).toBeEnabled();
  await select(page, '权限').selectOption('按需确认');
  await expect.poll(() => held.length).toBe(2);
  await locked();
  await held[1]!.fulfill({ status: 503, json: { error: '主机没有回应。' } });
  await expect(detail(page).getByRole('alert')).toHaveText('主机没有回应。');
  await select(page, '权限').selectOption('全部放行');
  await expect.poll(() => sent.at(-1)).toEqual({ action: 'change', id: 'review', change: { picks: { models: [{ harness: 'pi' }], access: 'allow-all' } } });
});

test('an agent has its own handover lines, and what is left empty follows the host', async ({ page }) => {
  await open(page, { hostHandover: { megabytes: 0 }, agentDrafts: [{ ...notes, prompt: '分三组写。' }] });
  const sent = changes(page), auto = select(page, '自动交接');
  const messages = line(page, '消息条数'), size = line(page, '文件大小（MB）');
  const set = (handover: object, action = 'change') => ({ action, id: 'notes', change: { handover } });
  const save = async (field: Locator, value: string) => {
    const saved = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/settings/agents');
    await field.fill(value);
    await field.press('Enter');
    await saved;
  };
  await row(page, '整理发布说明').click();
  await expect(picked(page, '自动交接')).toHaveText(follow);
  await expect(auto.locator('option')).toHaveText([follow, '自动切换到新会话', '只提醒']);
  await expect(messages).toHaveValue('');
  await expect(messages).toHaveAttribute('placeholder', '跟随主机（1800）');
  await expect(size).toHaveAttribute('placeholder', '跟随主机（不限）');

  for (const value of ['99', '100001', '12.5', '很多']) {
    await messages.fill(value);
    await messages.press('Enter');
    await expect(detail(page).getByRole('alert')).toHaveText('请输入 100 到 100000 之间的整数，填 0 就不看这一条。');
  }
  expect(sent).toEqual([]);
  await save(messages, '3000');
  expect(sent).toEqual([set({ messages: 3000 })]);
  await save(size, '0');
  await auto.selectOption('只提醒');
  await expect.poll(() => sent.at(-1)).toEqual(set({ auto: false, messages: 3000, megabytes: 0 }));
  await page.reload();
  await row(page, '整理发布说明').click();
  await expect(messages).toHaveValue('3000');
  await expect(size).toHaveValue('0');
  await expect(picked(page, '自动交接')).toHaveText('只提醒');

  await button(page, '编辑').click();
  await expect(line(page, '消息条数', content)).toHaveValue('3000');
  await expect(line(page, '文件大小（MB）', content)).toHaveValue('0');
  expect((await line(page, '文件大小（MB）', content).boundingBox())!.width, 'room for the words of the host').toBeGreaterThanOrEqual(150);
  const draftAuto = content(page).getByRole('combobox', { name: '自动交接' });
  await expect(draftAuto.locator('option:checked')).toHaveText('只提醒');
  await line(page, '消息条数', content).fill('');
  await line(page, '消息条数', content).press('Enter');
  await draftAuto.selectOption('自动切换到新会话');
  await expect.poll(() => sent.at(-1)).toEqual(set({ auto: true, megabytes: 0 }, 'draft-change'));
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(messages).toHaveValue('3000');

  await save(messages, '');
  await save(size, '');
  await auto.selectOption(follow);
  await expect.poll(() => sent.at(-1)).toEqual(set({}));
  await page.reload();
  await row(page, '整理发布说明').click();
  await expect(messages).toHaveValue('');
  await expect(picked(page, '自动交接')).toHaveText(follow);
});

test('a handover line is saved before the next can be changed, also when the agent is picked again, and both are kept', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await open(page);
  await row(page, '代码审查').click();
  const sent = changes(page), first = Promise.withResolvers<void>();
  let held = false;
  await page.route('**/api/settings/agents', async route => {
    if (route.request().method() === 'POST' && !held) { held = true; await first.promise; }
    await route.fallback();
  });
  await line(page, '消息条数').fill('3000');
  await line(page, '消息条数').press('Enter');
  await expect.poll(() => sent).toHaveLength(1);
  await row(page, '代码审查').click();
  await expect(detail(page).locator('section[aria-label="会话太长时"]')).toHaveAttribute('inert');
  first.resolve();
  const saved = page.waitForResponse(response => response.request().postDataJSON()?.change?.handover?.auto === false);
  await select(page, '自动交接').selectOption('只提醒');
  await saved;
  await page.reload();
  await row(page, '代码审查').click();
  await expect(line(page, '消息条数')).toHaveValue('3000');
  await expect(picked(page, '自动交接')).toHaveText('只提醒');
});

test('settings on their way stay locked when another agent is shown and this one again', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const opus = { harness: 'claude', model: { id: 'claude-opus-5-5' } }, sonnet = { harness: 'claude', model: { id: 'claude-sonnet-4-5' } };
  await open(page, { agents: [notes, { ...logs, models: [opus, sonnet] }] });
  const sent = changes(page), held: Route[] = [];
  await page.route('**/api/settings/agents', route => route.request().method() === 'POST' && held.length < 2 ? void held.push(route) : route.fallback());
  await row(page, '查线上日志').click();
  for (const [at, change] of [() => button(page, '上移备用 1').click(), () => select(page, '自动交接').selectOption('只提醒')].entries()) {
    await change();
    await expect.poll(() => held.length).toBe(at + 1);
    await row(page, '整理发布说明').click();
    await expect(select(page, 'Harness')).toBeEnabled();
    await row(page, '查线上日志').click();
    for (const title of ['模型', '能做什么', '会话太长时']) await expect(detail(page).locator(`section[aria-label="${title}"]`)).toHaveAttribute('inert');
    await held[at]!.fallback();
    await expect(select(page, '自动交接')).toBeEnabled();
  }
  await expect(picked(page, '自动交接')).toHaveText('只提醒');
  await select(page, '权限').selectOption('全部放行');
  await expect.poll(() => sent.at(-1)).toEqual({ action: 'change', id: 'logs', change: { picks: { models: [sonnet, opus], access: 'allow-all' } } });
});

test('a backup can be added once the defaults of the host are known', async ({ page }) => {
  await open(page, { agents: [{ ...logs, models: [{ harness: 'claude' }] }] });
  const read = Promise.withResolvers<void>();
  await page.route('**/api/settings/session-defaults', async route => { await read.promise; await route.fallback(); });
  await page.reload();
  await row(page, '查线上日志').click();
  await expect(add(page, '加一个备用')).toBeDisabled();
  read.resolve();
  await expect(add(page, '加一个备用')).toBeEnabled();
});

test('a chosen model the catalog no longer has is still shown', async ({ page }) => {
  await open(page, { agents: [{ ...notes, models: [{ harness: 'claude', model: { id: 'claude-opus-4-1' }, effort: 'xhigh' }] }] });
  await row(page, '整理发布说明').click();
  await expect(picked(page, '模型')).toHaveText('Opus 4.1（已保存，目录未报告）');
  await expect(picked(page, 'Effort')).toHaveText('极高');
});

test('the switch shows what the host does until it is moved', async ({ page }) => {
  await open(page, { settings: { ...world.settings, publicSessions: false }, agents: [...presetAgents, { ...notes, public: true }, logs] });
  await row(page, '写代码').click();
  const shared = detail(page).getByRole('switch', { name: /^公开给队友/ });
  await expect(shared).not.toBeChecked();
  await expect(shared).toBeEnabled();
  await row(page, '整理发布说明').click();
  await expect(shared).toBeChecked();
});

test('deleting asks once', async ({ page }) => {
  await open(page);
  await row(page, '查线上日志').click();
  await button(page, '删除').click();
  const dialog = page.getByRole('dialog', { name: '删除「查线上日志」？' });
  await expect(dialog).toContainText('已经打开的会话不受影响。');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(row(page, '查线上日志')).toBeVisible();
  await button(page, '删除').click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(row(page, '查线上日志')).toHaveCount(0);
  await expect(row(page, '联络员')).toHaveAttribute('aria-pressed', 'true');
});

test('the search looks in the name and the line below it', async ({ page }) => {
  await open(page);
  const search = list(page).getByRole('searchbox', { name: '搜索智能体' });
  await search.fill('说明');
  await expect(list(page).getByRole('button', { name: /./ })).toHaveText([/^写文档/, /^整理发布说明/]);
  await search.fill('没有这个');
  await expect(list(page).getByText('没有匹配的智能体。')).toBeVisible();
  await expect(list(page).getByRole('region')).toHaveCount(0);
});

const started = async (page: Page) => (await (await page.request.get('/__fixture/trace')).json())
  .filter((call: { type?: string }) => call.type === 'ensure_session');

test('a session starts from the page, in a workspace or without one', async ({ page }) => {
  await open(page);
  await row(page, '代码审查').click();
  const bodies: unknown[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') bodies.push(request.postDataJSON()); });
  await button(page, '开始会话').click();
  const menu = page.getByRole('menu', { name: '在哪个项目干活？' });
  await expect(menu.getByRole('menuitem')).toHaveText(['polyforge等你先说', '就在这个工作空间未绑定项目 · 等你先说', '不用工作空间在主机根目录打开 · 等你先说']);
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(button(page, '开始会话')).toBeFocused();
  await button(page, '开始会话').click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('.conversation-pane [role=textbox], .conversation-pane textarea').first()).toBeVisible();
  await page.reload();
  await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
  await row(page, '代码审查').click();
  await button(page, '开始会话').click();
  await menu.getByRole('menuitem', { name: /^不用工作空间/ }).click();
  await expect.poll(() => bodies).toEqual([expect.objectContaining({ agent: 'review', cwd: '/fixture/site' }),
    expect.objectContaining({ agent: 'review', cwd: '/fixture' })]);
  expect(await started(page)).toHaveLength(2);
});

test('an agent on duty has one session in each workspace', async ({ page }) => {
  const agent = { id: 'opens', name: '代审' }, now = Date.now(), minute = 60_000;
  const both = { ...opens, openings: { ...opens.openings, 'gmi/polyforge': '看网关这边。' } };
  await open(page, { empty: true, workspaces: spaces, agents: [both], harnesses: { pi: 'ready', claude: 'ready' }, sessions: [
    { id: 'older', name: '更早的', cwd: '/fixture/work', agent }, { id: 'latest', name: '最近的', cwd: '/fixture/work', agent }],
  lastMessageAt: { older: now - 60 * minute, latest: now - 5 * minute } });
  const sent = changes(page), said = prompts(page), auto = select(page, '自动交接'), fixed = '自动切换到新会话';
  const duty = (within = detail) => within(page).getByRole('switch', { name: '长期值守' });
  const rail = page.getByRole('complementary', { name: '会话导航' }), pane = page.locator('.conversation-pane[data-selected="true"]');
  const agentBtn = rail.locator('[data-rail-agent="opens"]');
  const agentPop = page.getByRole('dialog', { name: '代审的会话' });
  const dutyRows = agentPop.getByRole('region', { name: '值守', exact: true }).locator('.shell-session-title');
  const back = async () => { await rail.getByRole('button', { name: '智能体', exact: true }).click(); await row(page, '代审').click(); };
  await row(page, '代审').click();
  await auto.selectOption('只提醒');
  await expect.poll(() => sent).toHaveLength(1);
  await expect(auto).toBeEnabled();
  await duty().check();
  await expect.poll(() => sent.at(-1)).toEqual({ action: 'change', id: 'opens', change: { onDuty: true } });
  await expect(auto).toHaveCount(0);
  await expect(detail(page).getByText(fixed, { exact: true })).toBeVisible();
  await expect(row(page, '代审').locator('.pf-tag')).toHaveText('值守');
  await page.reload();
  await row(page, '代审').click();
  await expect(duty()).toBeChecked();
  await expect(detail(page).getByText(fixed, { exact: true })).toBeVisible();
  await agentBtn.click();
  await expect(dutyRows).toHaveText(['最近的']);
  await page.keyboard.press('Escape');

  await button(page, '编辑').click();
  await expect(duty(content)).toBeChecked();
  await expect(content(page).getByText(fixed, { exact: true })).toBeVisible();
  await duty(content).uncheck();
  await expect.poll(() => sent.at(-1)).toEqual({ action: 'draft-change', id: 'opens', change: { onDuty: false } });
  await expect(content(page).getByRole('combobox', { name: '自动交接' }).locator('option:checked')).toHaveText('只提醒');
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(duty()).toBeChecked();

  await button(page, '开始会话').click();
  const menu = page.getByRole('menu', { name: '在哪个工作空间值守？' }).getByRole('menuitem'), there = '正在值守，点击打开';
  await expect(menu).toHaveText([`gmi-ws${there}`, 'osp-ws和 main 比，重点看 Go。', 'notes使用默认开场消息', '不用工作空间在主机根目录打开 · 使用默认开场消息']);
  await menu.filter({ hasText: 'osp-ws' }).click();
  await expect(pane).toHaveAttribute('data-session', 'fixture-2');
  await expect.poll(() => said).toEqual(['和 main 比，重点看 Go。']);
  await back();
  await button(page, '开始会话').click();
  await expect(menu.filter({ hasText: there })).toHaveText([/^gmi-ws/, /^osp-ws/]);
  await menu.filter({ hasText: 'gmi-ws' }).click();
  await expect(pane).toHaveAttribute('data-session', 'latest');
  const existing = page.waitForResponse('**/api/agent/new');
  await rail.getByRole('button', { name: '在 osp-ws 新建会话', exact: true }).click();
  const plus = page.getByRole('menu', { name: '新建会话', exact: true }).getByRole('menuitem', { name: /^代审/ });
  await expect(plus).toHaveText(`代审值守${there}`);
  await plus.click();
  expect(await (await existing).json()).toMatchObject({ existing: true, onDuty: true });
  await expect(pane).toHaveAttribute('data-session', 'fixture-2');
  await agentBtn.click();
  await expect(dutyRows).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(pane.getByText('待发送', { exact: false })).toHaveCount(0);
  expect(said).toEqual(['和 main 比，重点看 Go。']);

  await back();
  await duty().uncheck();
  await expect(picked(page, '自动交接')).toHaveText('只提醒');
  await expect(agentBtn.locator('.pf-tag')).toHaveCount(0, { timeout: 15_000 });
  await duty().check();
  await expect(row(page, '代审').locator('.pf-tag')).toBeVisible();
  await expect(agentBtn.locator('.pf-tag')).toHaveText('值守', { timeout: 15_000 });
  const reading = Promise.withResolvers<void>();
  await page.route('**/api/sessions', async route => { await reading.promise; await route.fallback(); });
  await agentBtn.click();
  await expect(dutyRows).toHaveCount(2);
  await agentPop.locator('.shell-session-item').filter({ hasText: '最近的' }).hover();
  await agentPop.locator('summary[aria-label="最近的 会话菜单"]').click();
  await agentPop.getByRole('menuitem', { name: '归档', exact: true }).click();
  await expect(agentPop.getByRole('button', { name: /^最近的/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await button(page, '开始会话').click();
  await expect(menu.first()).toHaveText('gmi-ws使用默认开场消息');
  await page.keyboard.press('Escape');
  const made = page.waitForRequest('**/api/agent/new');
  await rail.getByRole('button', { name: '在 gmi-ws 新建会话', exact: true }).click();
  await plus.click();
  expect((await made).postDataJSON()).toEqual({ type: 'ensure_session', agent: 'opens', cwd: '/fixture/work' });
  reading.resolve();
  await expect(pane).toHaveAttribute('data-session', 'fixture-3');
  await expect.poll(() => said).toEqual(['和 main 比，重点看 Go。', opens.opening]);
});

test('a started session is listed at once and stays', async ({ page }) => {
  await open(page, { empty: true, harnesses: { pi: 'ready', claude: 'ready' } });
  await row(page, '代码审查').click();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const group = rail.locator('.shell-workspace').filter({ hasText: '智能体的会话都在这里' });
  const names = group.locator('.rail-agent-name');
  const opened = page.locator('.conversation-pane[data-selected="true"]');
  const close = (name: string) => opened.getByRole('button', { name: `关闭 ${name}`, exact: true }).click();
  const kept = async () => (await (await page.request.get('/api/sessions')).json()).sessions.map((session: { id: string }) => session.id);
  const reading = Promise.withResolvers<void>();
  await page.route('**/api/sessions', async route => { await reading.promise; await route.fallback(); });
  await button(page, '开始会话').click();
  await page.getByRole('menuitem', { name: /^polyforge/ }).click();
  await expect(opened).toHaveAttribute('data-session', 'fixture-1');
  await expect(names).toHaveText(['代码审查']);
  reading.resolve();

  await opened.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(opened).toHaveAttribute('data-session', 'fixture-2');
  await expect.poll(kept).toEqual(['fixture-2']);
  await expect(names).toHaveText(['代码审查']);

  await close('代码审查');
  await expect(page.locator('[data-session="fixture-2"]')).toHaveCount(0);
  await expect(names).toHaveText(['代码审查']);
  await rail.getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await page.getByRole('menuitem', { name: /^普通会话/ }).click();
  await expect(opened).toHaveAttribute('data-session', 'fixture-3');
  await close('新会话');
  await expect.poll(kept).toEqual(['fixture-2']);

  await page.reload();
  await row(page, '代码审查').click();
  await expect(lines(page)).toContainText([/^代码审查空闲 · work · polyforge/]);
  await expect(lines(page)).not.toContainText(['Claude Code']);
  await expect(names).toHaveText(['代码审查']);
});

const part = async (page: Page, name: string) => (await detail(page).getByRole('region', { name, exact: true }).boundingBox())!;

test('the settings stand beside the sessions, below them where there is no room, and the list comes first in a narrow page', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const seed = runsWorld(), agent = { id: 'notes', name: notes.name };
  const prompt = ['# 规矩', '- 先读改动', '- 工单写成 polyforge#<编号>', ...Array.from({ length: 20 }, (_, at) => `第 ${at + 1} 段。`), '最后一段。'].join('\n\n');
  await open(page, { ...seed, agents: [...presetAgents, { ...notes, prompt, opening: '看一下当前分支。\n\n先看测试。', openings: { 'default/polyforge': '重点看 Go。' } }, logs],
    sessions: [...seed.sessions, ...['甲', '乙'].map(name => ({ id: name, name, harness: 'claude', cwd: '/fixture/work', agent, running: true }))] });
  await expect(row(page, '代码审查').getByText('1 个待答复')).toBeVisible();
  await expect(row(page, '整理发布说明').getByText('2 个运行中')).toBeVisible();
  await expect(row(page, '写文档')).not.toContainText('运行中');
  await row(page, '查线上日志').click();
  await expect(detail(page).getByText('看线上日志。')).toBeVisible();
  await expect(detail(page).getByRole('button', { name: '展开全文' })).toHaveCount(0);

  await row(page, '整理发布说明').click();
  const [sessions, settings] = [await part(page, '会话'), await part(page, '设置')];
  expect(settings.y).toBe(sessions.y);
  expect(settings.x).toBeGreaterThan(sessions.x + sessions.width);
  const text = detail(page).getByRole('region', { name: '提示词' }), said = detail(page).getByRole('region', { name: '开场消息' });
  await expect(text.getByRole('heading', { name: '规矩' })).toBeVisible();
  await expect(text.getByRole('listitem')).toHaveText(['先读改动', '工单写成 polyforge#<编号>']);
  const folded = (await text.boundingBox())!.height;
  await text.getByRole('button', { name: '展开全文' }).click();
  expect((await text.boundingBox())!.height).toBeGreaterThan(folded + 200);
  await expect(said.locator('summary')).toHaveText(['默认看一下当前分支。', 'polyforgework重点看 Go。']);
  await expect(said.getByText('先看测试。')).toBeHidden();
  await said.locator('summary').first().click();
  await expect(said.getByText('先看测试。')).toBeVisible();
  await button(page, '编辑').click();
  expect(await content(page).getByRole('region', { name: '设置' }).evaluate(card => card.scrollHeight - card.clientHeight), 'nothing cut off in the editor').toBe(0);
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(row(page, '整理发布说明')).toHaveAttribute('aria-pressed', 'true');
  await expect(runs(page)).toBeVisible();

  await page.reload();
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true }).click();
  await expect(detail(page)).toHaveCount(0);
  await row(page, '整理发布说明').click();
  await expect(list(page)).toBeHidden();
  await stacked(page);
  await button(page, '开始会话').click();
  await expect(page.getByRole('menu', { name: '在哪个项目干活？' })).toBeVisible();
  await page.keyboard.press('Escape');
  await select(page, '权限').selectOption('只读');
  await expect(picked(page, '权限')).toHaveText('只读');
  expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await button(page, '返回列表').click();
  await expect(detail(page)).toHaveCount(0);
  await row(page, '整理发布说明').click();
  await button(page, '编辑').click();
  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await expect(list(page)).toBeVisible();
  await expect(detail(page)).toHaveCount(0);
});

test('with Antigravity alone, starting opens a session on it', async ({ page }) => {
  await open(page, { harnesses: { antigravity: 'ready' } });
  await row(page, '写代码').click();
  await button(page, '开始会话').click();
  await page.getByRole('menuitem', { name: /^polyforge/ }).click();
  await expect(page.locator('.conversation-pane [role=textbox], .conversation-pane textarea').first()).toBeVisible();
  await expect(page.getByRole('button', { name: '选择 Harness', exact: true })).toHaveText('antigravity');
});

test('a list that cannot be read says why, and is read again on request', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await prepare(page);
  let holding = false;
  let held = 0;
  const release = Promise.withResolvers<void>();
  await page.route('**/api/settings/agents', async route => {
    if (!holding) return route.fulfill({ status: 500, json: { error: '读不出 agents.json：内容不是 JSON。' } });
    held++;
    await release.promise;
    await route.continue();
  });
  await signIn(page);
  const sessionsLoaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions' && response.ok());
  await page.reload();
  await expect(main(page).getByRole('alert')).toHaveText('读不出 agents.json：内容不是 JSON。', { timeout: 30_000 });
  await expect(main(page).getByRole('button', { name: '新建智能体' })).toHaveCount(0);
  await sessionsLoaded;
  await expect(page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
  holding = true;
  const before = held;
  const retry = page.waitForRequest('**/api/settings/agents');
  await main(page).getByRole('button', { name: '重试' }).click();
  await retry;
  await expect.poll(() => held).toBeGreaterThan(before);
  release.resolve();
  await expect(row(page, '代码审查')).toBeVisible();
  await expect(main(page).getByRole('alert')).toHaveCount(0);
});

const menuScript = buildSync({
  write: false, bundle: true, jsx: 'automatic', conditions: ['source'], loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { AgentMenu, useAgents } from '../../../packages/ui/src/session/agents/index.ts';
    let rows = [
      { id: 'review', builtin: true, name: 'review', note: '说明 review', prompt: '', version: '20261231.1', news: true },
      { id: 'debug', builtin: true, name: 'debug', note: '说明 debug', prompt: '' },
      { id: 'hub-1', builtin: false, name: '接口巡检', note: '核对契约', prompt: '', origin: { hub: 'team', user: 'u1', item: 'hub-1', by: '小满', version: '20261230.1', at: '2026-12-30T00:00:00Z', hash: 'h1' } },
    ];
    const client = { reads: 0, async agents() { client.reads++; return { agents: rows, drafts: [] }; },
      async changeAgent({ id }) { rows = [...rows, { id, name: '我的', note: '', prompt: '写', builtin: false }]; return { agents: rows, drafts: [], saved: 'mine' }; } };
    function Menu() {
      const { agents } = useAgents(client);
      const [anchor, setAnchor] = useState();
      const [log, setLog] = useState([]);
      const say = text => setLog(list => [...list, text]);
      return <><button onClick={event => setAnchor(event.currentTarget)}>加号</button><output>{log.join(' ')}</output>
        {anchor && <AgentMenu anchor={anchor} icon={() => <i />} agents={agents} sessions={[]} workspaces={[]} bare={false} onPick={start => say('pick:' + start?.agent)} onManage={() => say('manage')}
          onClose={() => setAnchor(undefined)} />}</>;
    }
    function Page() {
      const { change } = useAgents(client);
      const [saved, setSaved] = useState('');
      return <button onClick={() => void change({ action: 'draft-save', id: 'mine' }).then(({ saved }) => setSaved(saved))}>新建{saved}</button>;
    }
    createRoot(document.querySelector('main')).render(<><Menu /><Page /></>);
  ` },
}).outputFiles[0].text;

test('folding installed agents persists in client-state, searches inside folded rows, and keeps custom selection', async ({ page }) => {
  await open(page, { agents: [notes, logs] });
  const installed = list(page).getByRole('region', { name: '已安装', exact: true });
  const fold = installed.getByRole('button', { name: /^已安装/ });
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(fold).toContainText('1');
  await expect(installed.locator('.pf-list-row')).toHaveCount(0);
  await expect(row(page, '查线上日志')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.agentsInstalledFolded).toBe(true);

  const search = list(page).getByRole('searchbox', { name: '搜索智能体' });
  await search.fill('联络员');
  await expect(installed.locator('.pf-list-row')).toHaveCount(1);
  await expect(row(page, '联络员')).toBeVisible();
  await search.fill('');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');

  await page.reload();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, '查线上日志')).toHaveAttribute('aria-pressed', 'true');
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, '联络员')).toBeVisible();
});

test('changing a switch in the detail before clicking a list row keeps that agent selected even after re-sorting', async ({ page }) => {
  await open(page, { agents: [{ ...notes, callable: true }, logs] });
  await list(page).getByRole('region', { name: '已安装', exact: true }).getByRole('button', { name: /^已安装/ }).click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '整理发布说明' })).toBeVisible();
  await detail(page).getByRole('switch', { name: /^允许会话调用/ }).uncheck();
  await expect(list(page).getByRole('region', { name: '自定义' }).locator('.pf-list-row')).toHaveText([/^查线上日志/, /^整理发布说明/]);
  await expect(detail(page).getByRole('heading', { level: 1, name: '整理发布说明' })).toBeVisible();
  await expect(row(page, '整理发布说明')).toHaveAttribute('aria-pressed', 'true');
});

test('the menu: an ordinary session first, then the agents by kind, and an agent made on the page is there at once', async ({ page }) => {
  await page.route('https://station.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
  await page.goto('https://station.invalid/');
  await page.addScriptTag({ content: menuScript });
  const plus = page.getByRole('button', { name: '加号' });
  const menu = page.getByRole('menu', { name: '新建会话' });
  const items = menu.getByRole('menuitem');
  await plus.click();
  await expect(items).toHaveText(['普通会话直接聊，不带固定要求', 'review内置已修改有更新说明 review', 'debug内置说明 debug', '接口巡检AIHub · 小满核对契约', '管理智能体…']);
  await expect(menu.getByRole('group')).toHaveCount(1);
  await expect(menu.getByRole('group', { name: '已安装' })).toBeVisible();
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText('pick:undefined');
  await page.getByRole('button', { name: '新建' }).click();
  await expect(page.getByRole('button', { name: '新建mine' })).toBeVisible();
  await plus.click();
  await expect(menu.getByRole('group', { name: '自定义' }).getByRole('menuitem')).toHaveText(['我的']);
  await page.keyboard.press('ArrowUp');
  await expect(items.last()).toBeFocused();
  await page.keyboard.press('Enter');
  await plus.click();
  await menu.getByRole('menuitem', { name: '我的' }).click();
  await expect(page.getByRole('status')).toHaveText('pick:undefined manage pick:mine');
  await plus.click();
  await page.mouse.click(600, 600);
  await expect(menu).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  test('the list first, a detail in its place, and back by the arrow or the system, which closes a panel over it first', async ({ page }) => {
    await prepare(page);
    await openPhoneApp(page, { ...world, clientState: { uiFontSizeHighDpi: '18' } });
    await page.reload();
    await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
    await expect(detail(page)).toHaveCount(0);
    await row(page, '整理发布说明').click();
    await expect(detail(page).getByText('分两组写。')).toBeVisible();
    await expect(list(page)).toBeHidden();
    await expect(main(page).getByRole('button', { name: '新建智能体' })).toBeHidden();
    expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth), 'fits at the largest font').toBe(0);
    await button(page, '返回列表').click();
    await expect(row(page, '代码审查')).toBeVisible();
    await row(page, '写文档').click();
    await expect(list(page)).toBeHidden();
    const back = () => page.evaluate(() => {
      const { polyforgeAndroid } = window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } };
      polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'back', id: 'back-1' }) });
    });
    const panel = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
    await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true }).click();
    await expect(panel).toBeVisible();
    await back();
    await expect(panel).toBeHidden();
    await expect(detail(page).getByRole('heading', { name: '写文档' })).toBeVisible();
    await back();
    await expect(row(page, '代码审查')).toBeVisible();
    await expect(detail(page)).toHaveCount(0);
  });
});
