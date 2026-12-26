// carries: apps/desktop/src/renderer/style.css, apps/desktop/src/renderer/settings-view.css, packages/ui/src/kit/*.css, packages/ui/src/kit/settings/*.css, packages/ui/src/execution/*.css, packages/ui/src/workitem/work-items-view.css, packages/ui/src/session/session-view.css, packages/ui/src/messaging/*.css, packages/ui/src/files/*.css, packages/ui/src/workspace/*.css
// How tall a phone paints its buttons, fields and rows on each page, and how much taller a finger hits them
// (finger-target.ts): the size of every kind of control, a real tap at the ends of its reach, and rows of buttons whose
// reaches do not meet. A tablet's and a desktop's sizes: work-items.spec.ts.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { openComposerSession } from './composer-layout.ts';
import { editableHost } from './file-edit-fixture.ts';
import { button, expectFinger, expectTaps, iconButton } from './finger-target.ts';
import { ok, long, serveQuota, signIn } from './harness-quota-fixture.ts';
import { drawer, fromDrawer, openPhoneApp, phoneReset, tool } from './phone-fixture.ts';
import { ask, at, cardOf, composer, conversation, headOf, longHistory, openPane, pane, queueCard, queueWorld, stepCell, stepFlyout, toQueue, world } from './run-world.ts';
import { station, supported } from './workspace-shell-station.ts';

test.describe.configure({ timeout: 90_000 });
const name = (root: Page | Locator, label: string | RegExp) => root.getByRole('button', { name: label, exact: true });
/** The page is no wider than the screen. */
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
/** `targets` are painted in rows, a second one included; the rows' tops. */
async function twoRows(targets: Locator[]) {
  const tops = new Set(await Promise.all(targets.map(async target => Math.round((await target.boundingBox())!.y))));
  expect(tops.size, 'the buttons take two rows').toBeGreaterThan(1);
}

test('队列: two buttons on the ticket number\'s line, and two rows of project tabs that a finger tells apart', async ({ page }) => {
  await openPane(page, { ...queueWorld(), rows: ['polyforge', 'ieops', 'silgrid', 'workstation', 'yingfang', 'sandbox'].map(project => ({ cell: 'default', project, pending: [] })) });
  await toQueue(page);
  const card = queueCard(page, 'polyforge#633'), talk = card.getByRole('button', { name: /^再聊聊/ }), run = card.getByRole('button', { name: /^确认并开跑/ });
  for (const target of [talk, run]) await expectFinger(target, { ...button, font: '12px' });
  const { number, acts } = await headOf(card);
  for (const act of acts) expect(Math.abs((act.top + act.bottom - number.top - number.bottom) / 2), 'centred on the number').toBeLessThanOrEqual(12);
  expect(acts[0]!.left).toBeGreaterThan(number.right);
  await expectTaps([talk, run], 44);
  await pane(page).getByRole('region', { name: '队列卡片' }).evaluate(node => { node.scrollTop = 0; });
  const tabs = await pane(page).locator('.run-project-tab').all();
  for (const tab of tabs) await expectFinger(tab, { box: 30, reach: 38, font: '13px' });
  await twoRows(tabs);
  await expectTaps(tabs, 38);
  await fits(page);
});

test('队列: with 「确认并开跑」 scrolled up against the panel\'s head, a finger on the lower edge of 「刷新运行态」 still refreshes', async ({ page }) => {
  // Low enough for the list to scroll that far.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 600 });
  await openPane(page, queueWorld());
  await toQueue(page);
  const refresh = name(pane(page), '刷新运行态'), run = queueCard(page, 'polyforge#633').getByRole('button', { name: /^确认并开跑/ });
  await expect(run).toBeVisible();
  // The button stops 6 px under the head: its reach starts right there.
  const gap = () => run.evaluate(button => {
    const list = button.closest('[aria-label="队列卡片"]')!;
    const space = button.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.scrollTop += space - 6;
    return Math.abs(space - 6);
  });
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expectTaps([refresh], (await refresh.boundingBox())!.height);
  await expectTaps([refresh], 36);
});

test('票管家对话: the head\'s buttons, the answers in two rows, the composer', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  const question = { id: 'q1', at: at(1), slug: 'wi_a', step: 'build', title: '发布前要跑冒烟测试吗？', body: '我的建议：跑一遍。',
    options: [{ id: 'yes', label: '跑一遍，十分钟左右', recommended: true }, { id: 'no', label: '直接发布，出了问题再回退' }, { id: 'later', label: '明天再说' }] };
  await openPane(page, world({ wi: 'wi_a', waiting: true, pending: [question] }, { wi: 'wi_b', slug: 'sandbox#600', goal: '备份提醒', ticket: null }));
  await cardOf(page, 'polyforge#500').tap();
  const answers = ask(conversation(page), /冒烟测试/).getByRole('button');
  await expect(answers).toHaveCount(4);
  await expect(answers.first()).toBeInViewport();
  const head = [name(conversation(page), '返回卡片列表'), name(conversation(page), '重启票管家')];
  for (const target of head) await expectFinger(target, iconButton);
  await expectFinger(name(conversation(page), '打开工单'), { ...button, font: '12px' });
  for (const target of await answers.all()) await expectFinger(target, { ...button, font: '12px' });
  await twoRows(await answers.all());
  await expectTaps([...await answers.all(), ...head], 44);
  await expectFinger(name(conversation(page), '发送'), { box: 36, reach: 44, wide: 36 });
  await expectFinger(composer(page), { box: 36, font: '16px' });
  await fits(page);
  // Where the butler has no session yet, the composer standing in for it is as tall.
  await head[0]!.tap();
  await cardOf(page, 'sandbox#600').tap();
  await expectFinger(conversation(page).locator('.run-conv-composer > button'), { box: 36, reach: 44 });
  await expectFinger(conversation(page).locator('.run-conv-composer > textarea'), { box: 36, font: '16px' });
});

test('会话: the composer\'s row, an approval, and choices in two rows', async ({ page, request }) => {
  await openComposerSession(page, request);
  const message = page.getByRole('textbox', { name: '消息', exact: true });
  await expectFinger(message, { box: 36, font: '16px' });
  await message.fill('继续整理');
  await expectFinger(name(page, '发送'), { box: 36, reach: 44, wide: 36 });
  await expectTaps([name(page, '发送')], 44);
  await name(page, '发送').click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await message.fill('再看一下表格');
  const running = ['引导', '排队', '停止'].map(label => name(page.locator('.session-composer-box'), label));
  for (const target of running) await expectFinger(target, { box: 36, reach: 44, font: '12px' });
  await expectTaps(running, 44);
  const show = async (dialog: object) => expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog } })).ok()).toBe(true);
  await show({ id: 'pi-confirm', method: 'confirm', title: '允许运行 git push？', message: '测试主机的确认' });
  const approval = [name(page, '确认'), name(page, '拒绝')];
  for (const target of approval) await expectFinger(target, { ...button, font: '12px' });
  await expectTaps(approval, 44);
  await approval[0]!.click();
  await expect(approval[0]!).toHaveCount(0);
  await show({ id: 'pi-select', method: 'select', title: '选择发布渠道', options: ['开发渠道，每天都发', '候选渠道，验收后再发', '正式渠道'] });
  const choices = page.locator('.session-dialog-content .session-actions button');
  await expect(choices).toHaveCount(4);
  for (const target of await choices.all()) await expectFinger(target, { ...button, font: '12px' });
  await twoRows(await choices.all());
  await expectTaps(await choices.all(), 44);
  await fits(page);
});

/** The phone app on 工单 with a ticket that waits for its confirmation, in a project four workspaces map. */
async function openWork(page: Page) {
  const item = { id: 'wi_291', slug: 'polyforge#291', project: 'polyforge', profile: 'default', status: 'needs_owner', displayStatus: 'awaiting_analysis', goal: '默认关闭遥测',
    bundle_name: 'develop', source: 'human', brief: { what: '关闭遥测上报', why: '现在默认打开', after: '新装的主机不再上报' }, createdAt: at(0) };
  const bindings = [{ profile: 'default', projects: ['polyforge'] }];
  await page.route(/\/api\/polyforge\/work-items(\/[^?]+)?\?/, route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [], items: [item] } : { item: { ...item, content: '## 目标\n\n新装的主机默认不上报。' } } }));
  await page.route('**/api/polyforge/runs/**', route => route.fulfill({ status: 404, json: { error: 'Run not open: wi_291' } }));
  await openPhoneApp(page, { ...phoneReset, workspaces: { ...phoneReset.workspaces,
    list: ['polyforge-main', 'polyforge-release', 'polyforge-docs', 'site'].map(id => ({ path: `/fixture/${id}`, name: id, bindings })) } });
}

test('工单: the tabs, 「＋」 and the filters; 「确认并开跑」 and the workspaces to talk in', async ({ page }) => {
  await openWork(page);
  await fromDrawer(page, '工单入口');
  const kinds = page.getByRole('navigation', { name: '工作分类' }).getByRole('button'), create = name(page, '建工单');
  await expect(kinds).toHaveCount(2);
  const tabs = await kinds.all();
  for (const tab of tabs) await expectFinger(tab, { ...button, font: '12px' });
  await expectFinger(create, iconButton);
  await expectTaps([...tabs, create], 44);
  await expectFinger(page.locator('.list-filter-select').first(), { box: 36, font: '12px' });
  await fits(page);
  await page.locator('.work-row').first().click();
  const group = page.getByRole('group', { name: '等你确认' }), prep = [name(group, '确认并开跑'), name(group, '在会话里聊')];
  for (const target of prep) await expectFinger(target, { ...button, font: '12px' });
  await prep[1]!.tap();
  const places = group.getByRole('group', { name: '选择在哪个工作空间开会话' }).getByRole('button');
  await expect(places).toHaveCount(4);
  for (const target of await places.all()) await expectFinger(target, button);
  await twoRows(await places.all());
  await expectTaps([...prep, ...await places.all()], 44);
  await fits(page);
});

test('a phone app turned sideways is still a phone: 「＋」, 「确认并开跑」 and 设置 @phone-390-only', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await openWork(page);
  await name(page, '工单入口').click();
  await expectFinger(name(page, '建工单'), iconButton);
  await page.locator('.work-row').first().click();
  const run = name(page.getByRole('group', { name: '等你确认' }), '确认并开跑');
  await expectFinger(run, button);
  await expectTaps([run], 44);
  await name(page, '设置').first().click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expectFinger(name(settings, '关闭设置'), iconButton);
  await name(settings, '终端').click();
  await expectFinger(settings.getByRole('textbox', { name: /^历史行数/ }), { box: 36 });
  await expectFinger(settings.locator('.pf-inline-segments label').first(), button);
  await fits(page);
});

/** The page as the Android app shows it, turned sideways: a phone still, though wider than one. */
async function sideways(page: Page) {
  await page.addInitScript(() => Object.defineProperty(window, 'polyforgeClient', {
    value: Object.freeze({ platform: 'android', version: '0.1.0-test', onBack() { return () => {}; } }) }));
  await page.setViewportSize({ width: 844, height: 390 });
}

test('turned sideways: a question\'s choices in two rows that a finger tells apart @phone-390-only', async ({ page, request }) => {
  await sideways(page);
  await openComposerSession(page, request);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('继续整理');
  await name(page, '发送').click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  const options = ['开发渠道，每天都发，坏了当天就修', '候选渠道，验收通过之后再发给测试的人', '正式渠道，要等候选渠道跑满一周', '先不发，等下一批一起'];
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog: { id: 'pi-select', method: 'select', title: '选择发布渠道', options } } })).ok()).toBe(true);
  const choices = page.locator('.session-dialog-content .session-actions button');
  await expect(choices).toHaveCount(5);
  await twoRows(await choices.all());
  // The dock is low and scrolls: its end shows both rows.
  await page.locator('.session-dialog').evaluate(node => node.scrollIntoView({ block: 'end' }));
  await expectTaps(await choices.all(), 28);
  await expectTaps(await choices.all(), 44);
});

test('turned sideways: a step\'s models scroll no further than they reach @phone-390-only', async ({ page }) => {
  await sideways(page);
  await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').tap();
  await stepCell(page, '审查').tap();
  await stepFlyout(page).getByRole('button', { name: /^下一轮/ }).tap();
  const models = stepFlyout(page).locator('.step-next-models');
  await expect(models.locator('.pf-inline-add-button')).toBeVisible();
  expect(await models.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(0);
});

test('设置: rows, fields, segments and buttons; a button on a drop-down\'s line is as tall as it', async ({ page }) => {
  await serveQuota(page, 'claude', { supported: true, interval: 30, note: '默认关闭', accounts: { default: ok(long) } });
  await signIn(page);
  await name(page, '会话导航').click();
  await name(drawer(page), '设置').click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true }), categories = settings.getByRole('navigation', { name: '设置分类', exact: true });
  for (const row of await categories.getByRole('button').all()) await expectFinger(row, { box: 44, font: '14px' });
  await name(categories, '终端').click();
  const row = (label: string) => settings.locator('.pf-set-row', { hasText: label });
  expect((await row('光标闪烁').boundingBox())!.height).toBeLessThanOrEqual(45);
  await expectFinger(row('历史行数').getByRole('textbox'), { box: 36, font: '16px' });
  await expectFinger(row('字体').locator('select'), { box: 36, font: '16px' });
  const segments = await row('光标样式').locator('.pf-inline-segments label').all();
  for (const segment of segments) await expectFinger(segment, { ...button, font: '14px' });
  await expectTaps(segments, 44);
  const back = name(settings, '返回设置列表'), reset = settings.locator('.pf-inline-range-reset').first();
  for (const target of [back, reset]) await expectFinger(target, iconButton);
  await fits(page);
  await back.click();
  await name(categories, 'Harness').click();
  await name(settings.getByRole('navigation', { name: 'Harness 列表', exact: true }), 'Claude Code').click();
  const update = name(settings, '更新到最新版');
  await expectFinger(settings.getByRole('combobox', { name: 'npm 源' }), { box: 36, font: '16px' });
  await expectFinger(update, { box: 36, reach: 44, font: '14px' });
  await expectTaps([update], 44);
  await expectFinger(name(settings, '添加连接'), { ...button, font: '14px' });
  await fits(page);
  // Side by side here, in two rows where a line is too short for both.
  const login = settings.locator('.pf-settings-account .pf-settings-actions').first(), acts = await login.getByRole('button').all();
  expect(acts).toHaveLength(2);
  await login.evaluate(node => { node.style.flex = 'none'; node.style.width = '50px'; });
  await twoRows(acts);
  await login.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await expectTaps(acts, 44);
});

/** 团队消息 of the phone app's AIHub `default`: one chat, and one round of the agents'. */
async function openMessages(page: Page) {
  const last = { text: '收到，谢谢。', createdAt: at(2), mine: true }, you = { mine: true };
  const round = { id: 'msg-1', title: '先做第 1、3 块', state: 'pending', lastId: 'msg-1-1', lastAt: at(3), from: { mine: true, agent: 'butler', wi: 'wi_640', workItem: 'polyforge#640' }, to: you };
  await page.route('**/api/team-messages?*', route => route.fulfill({ json: { owner: 'me', contacts: [{ id: 'zhou', name: '周遥' }], projects: [],
    conversations: [{ id: 'c1', kind: 'direct', peer: 'zhou', name: '周遥', unread: 0, last }] } }));
  await page.route('**/api/team-messages/c1?*', route => route.fulfill({ json: { messages: [{ id: 'm1', ...last }], unread: 0, newestSeq: 1 } }));
  const group = (rows: object[]) => ({ total: rows.length, rows });
  await page.route('**/api/agent-rounds?*', route => route.fulfill({ json: { missing: [], hubs: [], notices: [], groups: { pending: group([round]), away: group([]), local: group([]), done: group([]) } } }));
  await openPhoneApp(page);
  await tool(page, '团队消息').click();
  return page.getByRole('complementary', { name: '团队消息', exact: true });
}

test('消息: 「发送」 and the picture button of a chat; the agents\' group heads and rows', async ({ page }) => {
  const panel = await openMessages(page);
  await name(panel, '周遥').click();
  const chat = panel.getByRole('region', { name: '消息对话', exact: true });
  await chat.getByRole('textbox').fill('好的');
  const send = name(chat, '发送'), album = panel.locator('.team-messages-picker');
  await expectFinger(send, { ...button, font: '13px' });
  await expectFinger(album, iconButton);
  await expectTaps([send, album], 44);
  await fits(page);
  await panel.getByRole('tab', { name: /^Agent/ }).click();
  await expectFinger(panel.locator('.agent-group > h3 > button').first(), { box: 36, font: '13px' });
  await expectFinger(panel.locator('.agent-group .team-messages-row').first(), { box: 50 });
  await fits(page);
});

test('文件: rows and the download beside each', async ({ page }) => {
  await editableHost(page, { 'plan.md': { text: '# 计划' }, 'main.ts': { text: 'export {};\n' } });
  await openPhoneApp(page);
  await fromDrawer(page, 'Pi 历史', true);
  await tool(page, '文件').click();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  await expectFinger(name(files, 'main.ts'), { box: 40, font: '14px' });
  await expectFinger(files.locator('.file-explorer-download').first(), { box: 40, wide: 44 });
  await fits(page);
});

test('终端: the keys, the sideways row\'s padding holding a finger\'s reach', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    await name(page, '连接').click();
    await expect(f.status).toHaveText('已连接');
    const bar = f.shell.getByRole('toolbar', { name: '按键条' }), keys = [name(bar, 'Esc'), name(bar, 'Tab'), bar.locator('.workspace-shell-keyboard')];
    for (const key of keys) await expectFinger(key, { box: 36, reach: 44, wide: 44, font: '14px' });
    await expectTaps(keys, 44);
  } finally { await f.close(); }
});

test('添加工作空间: the path and 「转到」, the folders, their 「⋯」 and its items', async ({ page }) => {
  await openPhoneApp(page);
  await fromDrawer(page, '添加工作空间');
  const picker = page.getByRole('dialog', { name: '添加工作空间', exact: true }), folder = picker.getByRole('option').filter({ hasText: 'alpha' });
  await expectFinger(picker.getByLabel('目录路径'), { box: 36 });
  await expectFinger(name(picker, '转到'), { box: 36, reach: 44 });
  await expect(folder).toBeVisible();
  expect((await folder.boundingBox())!.height).toBe(40);
  const more = name(folder, '更多操作');
  await expectFinger(more, { box: 32, reach: 40, wide: 40 });
  await expectTaps([name(picker, '转到')], 44);
  await expectTaps([more], 40);
  await more.tap();
  for (const item of await folder.locator('.workspace-add-row-menu').getByRole('button').all()) await expectFinger(item, { box: 44 });
  await fits(page);
});

for (const turned of [false, true]) test(`a dialog's foot${turned ? ', the phone turned sideways' : ''}: its buttons, and two rows of them${turned ? ' @phone-390-only' : ''}`, async ({ page }) => {
  if (turned) await page.setViewportSize({ width: 844, height: 390 });
  await openPhoneApp(page);
  if (!turned) await name(page, '会话导航').click();
  await drawer(page).locator('summary[aria-label*="Claude 历史"]').first().tap();
  await drawer(page).getByRole('menuitem', { name: /删除/ }).first().tap();
  const dialog = page.getByRole('dialog', { name: /删除会话/ }), foot = dialog.locator('.desktop-dialog-footer'), keys = await foot.getByRole('button').all();
  expect(keys).toHaveLength(2);
  for (const key of keys) await expectFinger(key, { ...button, font: '12px' });
  expect((await name(dialog, '关闭').boundingBox())!.height).toBe(28);
  await foot.evaluate(node => { node.style.paddingInlineStart = '75%'; });
  await twoRows(keys);
  await expectTaps(keys, 44);
});
