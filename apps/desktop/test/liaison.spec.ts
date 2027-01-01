// carries: packages/ui/src/messaging/Liaison.tsx, packages/ui/src/messaging/liaison.css, packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/messaging/parts.tsx, packages/ui/src/messaging/team-messages.css, packages/ui/src/session/LiaisonRows.tsx, packages/contract/src/liaison-letter.ts, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/TurnRail.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/SessionPickPopover.tsx, packages/ui/src/session/ticket-input.ts, packages/ui/src/session/model/session-groups.ts, packages/ui/src/kit/ui/toast.tsx, apps/desktop/src/renderer/session-chooser.tsx, apps/desktop/src/renderer/App.tsx
import { expect as quick, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { chooser, contact, contacts, learn, letterRow, liaisonHost, panel, pending, ran, routeLetters, said, settledList, share, talk, told, unhandled } from './liaison-fixture.ts';
import { passedLine } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { shot } from './run-world.ts';
import { editor } from './agents-fixture.ts';

const expect = quick.configure({ timeout: 20_000 });
const tool = (page: Page) => page.getByRole('button', { name: '团队消息', exact: true });
const head = (page: Page) => unhandled(page).getByRole('button', { name: /^未处理 \d/ });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const toast = (page: Page) => page.locator('.desktop-toast');
const history = (page: Page) => talk(page).getByRole('region', { name: '会话历史' });

const readAgain = (page: Page) => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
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
  await expect(toast(page)).toHaveText('已转给「旧部署」，它会直接回张三。打开');
  await expect(letterRow(page, '张三的「接口联调」')).toHaveCount(0);
  expect(host.passed).toEqual([{ id: 'conv_502', profile: 'public', session: 'deploy', note: '端口是你换的', lastId: 'conv_502-last' }]);

  await letterRow(page, '李四的「周报整理」').getByRole('button', { name: '选会话处理' }).click();
  await chooser(page).getByRole('button', { name: '新建会话' }).click();
  await chooser(page).getByRole('button', { name: /^web-app/ }).click();
  await expect(toast(page)).toHaveText('已转给「回复李四的「周报整理」」，它会直接回李四。打开');
  await expect(letterRow(page, '李四的「周报整理」')).toHaveCount(0);
  expect(host.passed[1]).toEqual({ id: 'conv_week', profile: 'public', session: expect.stringMatching(/^fixture-/), lastId: 'conv_week-last' });
  await expect(rail(page).getByRole('button', { name: /^回复李四的「周报整理」/ })).toBeVisible();

  host.refuses = '这个会话的工作空间没有绑定 AIHub「public」，回不了信。';
  await letterRow(page, '李四的「数据导出」').getByRole('button', { name: '选会话处理' }).click();
  await chooser(page).getByRole('button', { name: /^旧部署/ }).click();
  await expect(chooser(page).getByRole('alert')).toHaveText(host.refuses);
  await expect(letterRow(page, '李四的「数据导出」')).toBeVisible();
});

test('the notice of a passed letter opens the session that has it', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  await letterRow(page, '张三的「接口联调」').getByRole('button', { name: '选会话处理' }).click();
  await chooser(page).getByRole('button', { name: /^旧部署/ }).click();
  await toast(page).getByRole('button', { name: '打开' }).click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'deploy');
});

const settled = '这封信已经转走了，或者办完了。', followed = '又来了一封新信，先看一眼再处理。';
test('an open chooser closes and says so once its letter is gone, or another came after it', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  await letterRow(page, '张三的「接口联调」').getByRole('button', { name: '选会话处理' }).click();
  await expect(chooser(page)).toBeVisible();
  host.letters = pending.slice(1);
  await readAgain(page);
  await expect(chooser(page)).toHaveCount(0);
  await expect(toast(page)).toHaveText(settled);

  await letterRow(page, '李四的「数据导出」').getByRole('button', { name: '选会话处理' }).click();
  await expect(chooser(page)).toBeVisible();
  host.letters = [{ ...pending[1]!, lastId: 'conv_export-2' }];
  await readAgain(page);
  await expect(chooser(page)).toHaveCount(0);
  await expect(toast(page)).toHaveText(followed);
  expect(host.passed).toEqual([]);
});

test('a chooser stays open with its note while the AIHub of its letter cannot be read', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  await letterRow(page, '李四的「周报整理」').getByRole('button', { name: '选会话处理' }).click();
  await chooser(page).getByRole('textbox', { name: '附言' }).fill('写了一半');
  const place = await chooser(page).boundingBox();
  host.letters = [];
  host.index = { hubs: [], missing: [{ profile: 'public', reason: '读取超时。' }] };
  await readAgain(page);
  await expect(talk(page)).toContainText('AIHub「public」没有列全：读取超时。');
  await page.evaluate(() => { dispatchEvent(new Event('resize')); });
  await expect(chooser(page).getByRole('textbox', { name: '附言' })).toHaveValue('写了一半');
  expect(await chooser(page).boundingBox()).toEqual(place);
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height });
  await expect(chooser(page)).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width, height });
  await expect(toast(page)).toHaveCount(0);

  host.letters = pending;
  await chooser(page).getByRole('button', { name: /^旧部署/ }).click();
  await expect(toast(page)).toContainText('已转给「旧部署」');
  expect(host.passed).toEqual([{ id: 'conv_week', profile: 'public', session: 'deploy', note: '写了一半', lastId: 'conv_week-last' }]);
});

test('a letter that is gone by the time the new session is there is not passed to it', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  await page.route('**/api/agent/new', route => { host.letters = pending.slice(1); return route.fallback(); });
  await letterRow(page, '张三的「接口联调」').getByRole('button', { name: '选会话处理' }).click();
  await chooser(page).getByRole('button', { name: '新建会话' }).click();
  await chooser(page).getByRole('button', { name: /^web-app/ }).click();
  await expect(toast(page)).toHaveText(settled);
  await expect(chooser(page)).toHaveCount(0);
  expect(host.passed).toEqual([]);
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
  expect(host.marked).toEqual([{ id: 'conv_502', profile: 'public', done: true, lastId: 'conv_502-last' }, { id: 'conv_502', profile: 'public', done: false, lastId: 'conv_502-last' }]);
  host.letters = [];
  await panel(page).getByRole('button', { name: '刷新团队消息' }).click();
  await expect(unhandled(page)).toHaveCount(0);
  await expect(contact(page)).toHaveAccessibleDescription('都处理完了');
});

test('taking the mark back is offered again when the host refuses it or its answer is lost; a mark whose answer is lost says nothing, and the list tells', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  const zhang = letterRow(page, '张三的「接口联调」');
  await zhang.getByRole('button', { name: '办完了' }).click();
  host.refuses = '现在标不了。';
  await toast(page).getByRole('button', { name: '撤销' }).click();
  await expect(toast(page)).toHaveText('没有撤销：现在标不了。重试');
  host.refuses = undefined;
  await toast(page).getByRole('button', { name: '重试' }).click();
  await expect(zhang).toBeVisible();

  await zhang.getByRole('button', { name: '办完了' }).click();
  await expect(zhang).toHaveCount(0);
  await page.route(/\/api\/agent-rounds\/conv_502\/done/, route => route.abort(), { times: 1 });
  await toast(page).getByRole('button', { name: '撤销' }).click();
  await toast(page).getByRole('button', { name: '重试' }).click();
  await expect(zhang).toBeVisible();
  await expect(toast(page)).toHaveCount(0);

  await page.route(/\/api\/agent-rounds\/conv_502\/done/, async route => {
    host.letters = pending.slice(1);
    await route.abort();
  });
  await zhang.getByRole('button', { name: '办完了' }).click();
  await expect(zhang).toHaveCount(0);
  await expect(toast(page)).toHaveCount(0);
});

test('taking the mark back leaves the letter that came since', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  const zhang = letterRow(page, '张三的「接口联调」');
  await zhang.getByRole('button', { name: '办完了' }).click();
  await expect(zhang).toHaveCount(0);
  host.letters = [{ ...pending[0]!, lastId: 'conv_502-2', texts: ['又断了'] }, ...pending.slice(1)];
  await toast(page).getByRole('button', { name: '撤销' }).click();
  await expect(toast(page)).toContainText('没有撤销：这件事后来又有变化，先看一眼。');
  await toast(page).getByRole('button', { name: '重试' }).click();
  await expect(toast(page)).toContainText('没有撤销：这件事后来又有变化，先看一眼。');
  expect(host.marked).toEqual([{ id: 'conv_502', profile: 'public', done: true, lastId: 'conv_502-last' }]);
});

test('trying a failed mark again leaves the letter that came meanwhile', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending);
  await openLiaison(page);
  await head(page).click();
  const zhang = letterRow(page, '张三的「接口联调」');
  host.refuses = '现在标不了。';
  await zhang.getByRole('button', { name: '办完了' }).click();
  await expect(toast(page)).toHaveText('没有标上：现在标不了。重试');
  host.refuses = undefined;
  host.letters = [{ ...pending[0]!, lastId: 'conv_502-2', texts: ['又断了'] }];
  await toast(page).getByRole('button', { name: '重试' }).click();
  await expect(toast(page)).toContainText(`没有标上：${followed}`);
  await expect(zhang).toContainText('又断了');
  expect(host.marked).toEqual([]);
});

test('a letter says that the liaison is at it, or which session it came back from', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, [{ ...pending[0]!, reading: true }, { ...pending[1]!, returned: { name: '导出脚本', why: 'gone' } }, { ...pending[2]!, gone: '' },
    { ...pending[1]!, id: 'conv_a', returned: { name: '导出脚本', why: 'undelivered' } }, { ...pending[1]!, id: 'conv_b', returned: { name: '导出脚本', why: 'unbound' } },
    { ...pending[1]!, id: 'conv_c', returned: { name: '', why: 'gone' } }, { ...pending[1]!, id: 'conv_d', returned: { name: '', why: 'undelivered' } }]);
  await openLiaison(page);
  await head(page).click();
  await expect(unhandled(page).locator('li small')).toHaveText(['联络员正在看', '「导出脚本」归档或删除了，退了回来', '原来的会话归档或删除了，退了回来', '没送进「导出脚本」，退了回来', '「导出脚本」不再做这个 AIHub 的项目，退了回来',
    '原来的会话归档或删除了，退了回来', '没送进原来的会话，退了回来']);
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
  expect(host.marked).toEqual([{ id: 'msg_here', profile: null, done: true, lastId: 'msg_here-last' }]);
});

test('the liaison is there while the team chat cannot be read', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, pending, { hubs: [], missing: [{ profile: 'public', reason: '404 Not Found' }] });
  await page.route(/\/api\/team-messages\?/, route => route.fulfill({ json: { contacts: [], conversations: [], unavailable: '团队消息现在连不上。' } }));
  await openLiaison(page);
  await expect(contacts(page)).toContainText('团队消息现在连不上。');
  await expect(talk(page)).toContainText('AIHub「public」没有列全：404 Not Found');
  await expect(history(page)).toBeVisible();
});

test('on a host that does not take the teammates\' letters, the talk says which one does', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, [], { hubs: [{ profile: 'public', total: {}, receiver: '办公室' }] });
  await openLiaison(page);
  await expect(talk(page)).toContainText('AIHub「public」：队友的信由主机 办公室 的联络员收。');
  await expect(unhandled(page)).toHaveCount(0);
});

test('back at a project\'s overview, the talk opens where it was, and its turn is found by the overview\'s name', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 560 });
  await liaisonHost(page);
  await routeLetters(page, []);
  await openLiaison(page);
  const turns = talk(page).getByRole('navigation', { name: '会话轮次' }).getByRole('button');
  await expect.poll(() => turns.evaluateAll(all => all.map(turn => turn.getAttribute('aria-label')))).toEqual(
    ['第 1 轮：绑定了项目「web-app」', '第 2 轮：分享链接的权限改好了吗？', '第 3 轮：测试环境的登录接口返回 502，是你们改了端口吗？']);
  await turns.first().click();
  const learned = history(page).locator('.session-message').filter({ hasText: '绑定了项目「web-app」' });
  await expect(learned).toBeFocused();
  await expect(learned).toBeInViewport();
  await history(page).evaluate(thread => { thread.scrollTop = 0; });
  await talk(page).getByRole('button', { name: '返回列表' }).click();
  await contact(page).click();
  await expect(learned).toBeInViewport();
  await expect(turns.first()).toHaveAttribute('aria-current', 'location');
});

test('only what pf reports as passed is shown so, whatever a command is called or how its session was written', async ({ page }) => {
  await liaisonHost(page, { more: [said('user', '再看看', 5), ran(11, "echo 'pf msg pass msg_502 --to agent:deploy@localhost'", 'pf msg pass msg_502 --to agent:deploy@localhost\n'),
    ran(12, 'pf msg pass msg_502 --to agent:nobody@localhost', '转不过去：它不是本机的普通会话，或者已经归档了。', true), ran(13, 'pf msg pass msg_502 --to agent:dep && false', passedLine('msg_502', 'agent:deploy@localhost'), true), said('assistant', '转给旧部署了。', 4)] });
  await routeLetters(page, []);
  await openLiaison(page);
  await expect(history(page).locator('.session-passed')).toHaveText(['已转给「分享权限」打开', '已转给「旧部署」打开']);
});

test('a look at a project that failed half way stays open, with what it said and why it stopped', async ({ page }) => {
  await liaisonHost(page, { more: [learn('ops', '/fixture/ops', 5),
    said('assistant', '我先去读 README。', 4), { role: 'notice', source: 'error', content: [{ type: 'text', text: '模型限流\nrate limited' }], timestamp: Date.now() }] });
  await routeLetters(page, []);
  await openLiaison(page);
  await expect(history(page)).toContainText('我先去读 README。');
  await expect(history(page)).toContainText('绑定了项目「ops」');
  await expect(history(page)).not.toContainText('/fixture/ops');
  await expect(history(page).getByText('已了解')).toHaveCount(1);
});

test('contacts folded on a wide screen are there on a phone, where nothing can unfold them', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, pending);
  await openPanel(page);
  await panel(page).getByRole('button', { name: '收起联系人' }).click();
  await expect(contact(page)).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(contact(page)).toBeVisible();
});

test('what the liaison closed can be read and taken back', async ({ page }) => {
  await liaisonHost(page);
  const host = await routeLetters(page, pending, {}, told);
  await openLiaison(page);
  const closed = settledList(page).getByRole('button', { name: /^它替你了结的/ }), rows = settledList(page).getByRole('listitem');
  await expect(contact(page)).toHaveAccessibleDescription('3 封未处理');
  await expect(closed).toHaveText('它替你了结的 2 封只是告知，已标办完了');
  await expect(closed).toHaveAttribute('aria-expanded', 'false');
  await closed.click();
  await expect(rows).toHaveText([/^monte的「PR 评审」/, /^王五的「权限梳理」/]);
  await expect(rows.first().getByRole('button')).toHaveText([/^monte/, '撤销']);
  await rows.first().getByRole('button', { name: /^monte/ }).click();
  await expect(rows.first()).toContainText('目前没有别的 PR 要评审。');
  await shot(page, '电脑-它替你了结的');

  host.settled = [{ ...told[0]!, lastId: 'conv_merged-newer' }, told[1]!];
  await rows.first().getByRole('button', { name: '撤销' }).click();
  await expect(toast(page)).toContainText('没有撤销');
  await expect(toast(page)).toContainText('这件事后来又有变化，先看一眼。');
  await expect(toast(page).getByRole('button', { name: '重试' })).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await rows.first().getByRole('button', { name: '撤销' }).click();
  await expect(rows).toHaveCount(1);
  expect(host.marked).toEqual([{ id: 'conv_merged', profile: 'public', done: false, lastId: 'conv_merged-last' },
    { id: 'conv_merged', profile: 'public', done: false, lastId: 'conv_merged-newer' }]);
  const back = letterRow(page, 'monte的「PR 评审」');
  await expect(back).toContainText('你撤销的，联络员不再动');
  await expect(letterRow(page, '张三的「接口联调」')).not.toContainText('你撤销的');
  await expect(head(page)).toHaveText('未处理 4');
  await shot(page, '电脑-撤销过的');
  await rows.first().getByRole('button', { name: '撤销' }).click();
  await expect(settledList(page)).toHaveCount(0);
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

test('the liaison stays out of the sidebar, archived and other session lists', async ({ page }) => {
  await liaisonHost(page);
  await routeLetters(page, []);
  await signIn(page);
  await expect(rail(page).getByRole('button', { name: /^分享权限/ })).toBeVisible();
  await expect(rail(page).locator('[data-rail-agent="liaison"]')).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: /智能体的会话都在这里/ })).toContainText('0');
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
  await expect(talk(page)).not.toContainText('正在打开联络员');
  await expect(rail(page).locator('[data-rail-agent="liaison"]')).toHaveCount(0);

  await talk(page).getByRole('button', { name: '编辑' }).click();
  await expect(editor(page).getByRole('heading', { name: '编辑「联络员」' })).toBeVisible();
});

test('a liaison just opened is there though the list of sessions cannot be read', async ({ page }) => {
  await liaisonHost(page, { open: false });
  await routeLetters(page, []);
  await openPanel(page);
  await page.route(/\/api\/sessions(\?|$)/, route => route.fulfill({ status: 500, json: { error: '读不到。' } }));
  await contact(page).click();
  await expect(talk(page).getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
});

test('a liaison opened from here and archived later gives way to a new one', async ({ page }) => {
  await liaisonHost(page, { open: false });
  await routeLetters(page, []);
  const made: string[] = [];
  await page.route('**/api/agent/new', async route => {
    const response = await route.fetch();
    made.push((await response.json() as { sessionId: string }).sessionId);
    await route.fulfill({ response });
  });
  await openLiaison(page);
  await expect(talk(page).getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  expect((await page.request.patch(`/api/sessions/${made[0]}`, { data: { archived: true } })).ok()).toBe(true);
  await expect.poll(() => made.length).toBe(2);
  await expect(talk(page).getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
});
