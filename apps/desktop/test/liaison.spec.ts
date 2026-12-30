// carries: packages/ui/src/messaging/Liaison.tsx, packages/ui/src/messaging/liaison.css, packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/messaging/parts.tsx, packages/ui/src/messaging/team-messages.css, packages/ui/src/session/LiaisonRows.tsx, packages/ui/src/session/liaison-letters.ts, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/SessionPickPopover.tsx, packages/ui/src/session/ticket-input.ts, packages/ui/src/session/model/session-groups.ts, packages/ui/src/kit/ui/toast.tsx, apps/desktop/src/renderer/session-chooser.tsx, apps/desktop/src/renderer/App.tsx
import { expect as quick, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { chooser, contact, contacts, letterRow, liaisonHost, panel, pending, routeLetters, share, talk, unhandled } from './liaison-fixture.ts';
import { signIn } from './page-fixture.ts';
import { shot } from './run-world.ts';
import { settingsDialog, settingsTab } from './settings-nav.ts';

const expect = quick.configure({ timeout: 20_000 });
const tool = (page: Page) => page.getByRole('button', { name: '团队消息', exact: true });
const head = (page: Page) => unhandled(page).getByRole('button', { name: /^未处理 \d/ });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const toast = (page: Page) => page.locator('.desktop-toast');
const history = (page: Page) => talk(page).getByRole('region', { name: '会话历史' });

async function openPanel(page: Page) {
  await signIn(page);
  await tool(page).click();
  await expect(contact(page)).toBeVisible();
}
async function openLiaison(page: Page) {
  await openPanel(page);
  await contact(page).click();
  await expect(talk(page)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 60_000 });

test('the liaison is the first of the team list, and its talk shows what waits and what it did', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, pending);
  await openPanel(page);
  await expect(panel(page).getByRole('tab')).toHaveCount(0);
  await expect(contacts(page).getByRole('button').nth(1)).toHaveAccessibleName('联络员');
  await expect(contact(page)).toHaveAccessibleDescription('3 封未处理');
  await expect(tool(page)).toHaveAccessibleDescription('3 条未读');
  await contact(page).click();
  await expect(head(page)).toHaveText('未处理 3最近一封：张三的「接口联调」');
  await expect(head(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(history(page)).toContainText('分享链接的权限改好了吗？');
  await expect(history(page)).not.toContainText(/pf |信号|共同的项目|项目概览|请了解项目|liaison\//);
  const learned = history(page).getByRole('button', { name: '绑定了项目「web-app」 已了解' });
  await expect(history(page)).not.toContainText('分享链接：');
  await learned.click();
  await expect(history(page)).toContainText('web-app 是公司的网页端。');
  await learned.click();
  await expect(history(page).locator('.session-passed')).toHaveText('已转给「分享权限」打开');
  await shot(page, '电脑-联络员-收着');

  await head(page).click();
  const zhang = letterRow(page, '张三的「接口联调」');
  await expect(zhang).toContainText('测试环境的登录接口返回 502，是你们改了端口吗？');
  await expect(zhang).not.toContainText('upstream connect error');
  await zhang.getByRole('button', { name: /^张三/ }).click();
  await expect(zhang).toContainText('日志里最后一行是 upstream connect error, port 8080。');
  await shot(page, '电脑-联络员-未处理');

  const box = talk(page).getByRole('textbox', { name: '消息', exact: true });
  await expect(box).toHaveAttribute('placeholder', '和联络员说，比如「这封给旧部署」');
  await box.fill('这封给旧部署');
  await talk(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(history(page).locator('[data-role="user"]').last()).toContainText('这封给旧部署');

  await history(page).locator('.session-passed').getByRole('button', { name: '打开' }).click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', share);
});

test('a letter chosen for a session goes to it at once, with the note, and leaves the list', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  await letterRow(page, '张三的「接口联调」').getByRole('button', { name: '选会话处理' }).click();
  await expect(chooser(page)).toContainText('转交张三的「接口联调」');
  await expect(chooser(page).getByRole('button', { name: /联络员/ })).toHaveCount(0);
  await expect(chooser(page).getByRole('textbox', { name: '附言' })).toHaveAttribute('placeholder', '附言（可以不填）');
  await chooser(page).getByRole('textbox', { name: '附言' }).fill('端口是你换的');
  await shot(page, '电脑-联络员-选会话');
  await chooser(page).getByRole('button', { name: /^旧部署/ }).click();
  await expect(chooser(page)).toHaveCount(0);
  await expect(toast(page)).toHaveText('已转给「旧部署」，它会直接回张三。');
  await expect(letterRow(page, '张三的「接口联调」')).toHaveCount(0);
  expect(host.passed).toEqual([{ id: 'conv_502', profile: 'public', session: 'deploy', note: '端口是你换的' }]);

  await letterRow(page, '李四的「周报整理」').getByRole('button', { name: '选会话处理' }).click();
  await chooser(page).getByRole('button', { name: '新建会话' }).click();
  await chooser(page).getByRole('button', { name: /^web-app/ }).click();
  await expect(toast(page)).toHaveText('已转给「回复李四的「周报整理」」，它会直接回李四。');
  await expect(letterRow(page, '李四的「周报整理」')).toHaveCount(0);
  expect(host.passed[1]).toEqual({ id: 'conv_week', profile: 'public', session: expect.stringMatching(/^fixture-/) });
  await expect(rail(page).getByRole('button', { name: /^回复李四的「周报整理」/ })).toBeVisible();

  host.refuses = '这个会话的工作空间没有绑定 AIHub「public」，回不了信。';
  await letterRow(page, '李四的「数据导出」').getByRole('button', { name: '选会话处理' }).click();
  await chooser(page).getByRole('button', { name: /^旧部署/ }).click();
  await expect(chooser(page).getByRole('alert')).toHaveText(host.refuses);
  await expect(letterRow(page, '李四的「数据导出」')).toBeVisible();
});

test('a letter marked done leaves the list, and undoing brings it back', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  const zhang = letterRow(page, '张三的「接口联调」');
  await zhang.getByRole('button', { name: '办完了' }).click();
  await expect(zhang).toHaveCount(0);
  await expect(contact(page)).toHaveAccessibleDescription('2 封未处理');
  await expect(toast(page)).toContainText('标成办完了，张三那边不会收到回信。');
  await shot(page, '电脑-联络员-办完了');
  await toast(page).getByRole('button', { name: '撤销' }).click();
  await expect(zhang).toBeVisible();
  await expect(toast(page)).toHaveCount(0);
  expect(host.marked).toEqual([{ id: 'conv_502', profile: 'public', done: true }, { id: 'conv_502', profile: 'public', done: false }]);
  host.letters = [];
  await panel(page).getByRole('button', { name: '刷新团队消息' }).click();
  await expect(unhandled(page)).toHaveCount(0);
  await expect(contact(page)).toHaveAccessibleDescription('都处理完了');
});

test('a letter says that the liaison is at it, or which session it came back from', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, [{ ...pending[0]!, reading: true }, { ...pending[1]!, returned: '导出脚本' }, { ...pending[2]!, gone: '' }]);
  await openLiaison(page);
  await head(page).click();
  await expect(unhandled(page).locator('li small')).toHaveText(['联络员正在看', '「导出脚本」归档了，退了回来', '原来的会话归档了，退了回来']);
});

test('the liaison is there on a host with no project of an AIHub', async ({ page }) => {
  await liaisonHost(page, { bound: false });
  const host = await routeLetters(page, [{ id: 'msg_here', from: { mine: true, agent: 'session', name: '分享权限' }, ago: 3, texts: ['要不要保留旧字段？'] }], { hubs: [] });
  await openLiaison(page);
  await expect(contacts(page).getByRole('status')).toBeVisible();
  await head(page).click();
  await expect(letterRow(page, '分享权限')).toContainText('要不要保留旧字段？');
  await letterRow(page, '分享权限').getByRole('button', { name: '办完了' }).click();
  await expect(contact(page)).toHaveAccessibleDescription('都处理完了');
  expect(host.marked).toEqual([{ id: 'msg_here', profile: null, done: true }]);
});

test('the liaison is there while the team chat cannot be read', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, pending, { hubs: [], missing: [{ profile: 'public', reason: 'AIHub「public」连不上。' }] });
  await page.route(/\/api\/team-messages\?/, route => route.fulfill({ json: { contacts: [], conversations: [], unavailable: '团队消息现在连不上。' } }));
  await openLiaison(page);
  await expect(contacts(page)).toContainText('团队消息现在连不上。');
  await expect(talk(page)).toContainText('没有列全：AIHub「public」连不上。');
  await expect(history(page)).toBeVisible();
  await expect(talk(page).getByRole('button', { name: /^权限/ })).toHaveCount(0);
});

test('on a host that does not take the teammates\' letters, the talk says which one does', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, [], { hubs: [{ profile: 'public', total: {}, receiver: '办公室' }] });
  await openLiaison(page);
  await expect(talk(page)).toContainText('队友的信由主机 办公室 的联络员收。');
  await expect(unhandled(page)).toHaveCount(0);
});

test('a chat and the liaison take turns, and a word typed in either is kept', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, pending);
  await openPanel(page);
  await contacts(page).getByRole('button', { name: '张三', exact: true }).first().click();
  const chat = panel(page).getByRole('region', { name: '消息对话', exact: true });
  await chat.getByRole('textbox').fill('没发的话');
  await contact(page).click();
  await expect(chat).toHaveCount(0);
  await expect(contacts(page).locator('[aria-pressed="true"]')).toHaveCount(1);
  await talk(page).getByRole('textbox', { name: '消息', exact: true }).fill('也没发');
  await contacts(page).getByRole('button', { name: '张三', exact: true }).first().click();
  await expect(talk(page)).toHaveCount(0);
  await expect(chat.getByRole('textbox')).toHaveValue('没发的话');
  await contact(page).click();
  await expect(talk(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue('也没发');
  await talk(page).getByRole('button', { name: '返回列表' }).click();
  await expect(contact(page)).toBeFocused();
  await expect(chat).toContainText('从右侧选择联系人或群聊');
});

test('the liaison is in no list of sessions, archived ones included', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, []);
  await signIn(page);
  await expect(rail(page).getByRole('button', { name: /^分享权限/ })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /联络员/ })).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: /已归档/ })).toHaveCount(0);
});

test('the first look opens the liaison, and one that does not start says why and is tried again', async ({ page }) => {
  await liaisonHost(page, { open: false });
  await routeLetters(page, pending);
  let fails = true;
  const made: string[] = [];
  await page.route('**/api/agent/new', route => {
    made.push((route.request().postDataJSON() as { agent: string }).agent);
    return fails ? route.fulfill({ status: 409, json: { error: '没有可用的 Harness，请先在设置中安装' } }) : route.fallback();
  });
  await openLiaison(page);
  await expect(talk(page).getByRole('alert')).toHaveText('没有可用的 Harness，请先在设置中安装');
  await head(page).click();
  await expect(letterRow(page, '张三的「接口联调」')).toBeVisible();
  fails = false;
  await talk(page).getByRole('button', { name: '重试' }).click();
  await expect(talk(page).getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  expect(made).toEqual(['liaison', 'liaison']);
  await expect(rail(page).getByRole('button', { name: /联络员/ })).toHaveCount(0);

  await talk(page).getByRole('button', { name: '设置模型' }).click();
  await expect(settingsTab(page, '默认模型')).toHaveAttribute('aria-selected', 'true');
  await expect(settingsDialog(page).getByRole('region', { name: '联络员的模型', exact: true })).toBeVisible();
});
