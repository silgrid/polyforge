// carries: packages/ui/src/messaging/SystemNotices.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/TurnRail.tsx, packages/ui/src/session/SessionTools.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/test/turn-list.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { backToList, bell, popover, routeNotices, row, unsent } from './system-notices-fixture.ts';
import { atTop, count, host as history, message, rowOf, thread } from './turn-list.ts';

test.use({ viewport: { width: 1440, height: 900 } });

const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const title = '「登录页改版」信没送到';
const atEnd = (page: Page) => expect.poll(() => thread(page).evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(80);
const card = (page: Page) => thread(page).locator('details[data-tool-key="00000000-0000-4000-8000-000000009999"]');

async function start(page: Page, sessions: object[] = [], archived: string[] = []) {
  expect((await page.request.post('/__fixture/reset', { data: { sessions: sessions.map(row => ({ cwd: '/fixture/work', ...row })), archived } })).ok()).toBe(true);
  const { state } = await history(page);
  const say = (n: number, change: object) => { const at = state.rows.findIndex(([entry]) => entry === rowOf(n)); state.rows[at] = [rowOf(n), { ...state.rows[at]![1], ...change }]; };
  const sent = (n: number, letter: string) => { state.rows[state.rows.findIndex(([entry]) => entry === rowOf(n)) + 1]![1] = { type: 'tool',
    toolKey: '00000000-0000-4000-8000-000000009999', toolName: 'Bash', args: { command: 'pf msg send' }, ended: true, isError: false, output: `sent ${letter}` }; };
  return { state, say, sent };
}
const visit = async (page: Page) => { await bell(page).click(); await row(page, title).click(); };

for (const kind of ['undelivered', 'refused']) test(`the turn that told the session its letter was ${kind} is reached in content not loaded yet, past a later mention of the letter`, async ({ page }) => {
  await routeNotices(page, [unsent('seed-pi', 'msg_lost')]);
  const { state, say } = await start(page);
  say(3, { requestId: `${kind}:msg_lost` });
  say(38, { content: [{ type: 'text', text: '那封 msg_lost 后来怎么样了？' }] });
  await signIn(page);
  await visit(page);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect(message(page, 3)).toBeInViewport();
  await atTop(page, 3);
  expect(state.requests.some(search => search.includes(`from=${rowOf(3)}`))).toBe(true);

  await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
  await atEnd(page);
  await visit(page);
  await atTop(page, 3);
  await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
  await atEnd(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(message(page, count)).toHaveCount(0);
  await page.getByRole('tablist', { name: '会话标签' }).getByRole('tab', { name: /^Pi 历史/ }).click();
  await expect(message(page, count)).toBeAttached();
  await atEnd(page);
});

test('a letter only the command that sent it names opens that command\'s card', async ({ page }) => {
  await routeNotices(page, [unsent('seed-pi', 'msg_here')]);
  const { state, sent } = await start(page);
  sent(40, 'msg_here');
  state.rows.at(-1)![1] = { role: 'assistant', content: [{ type: 'text', text: 'msg_here 已经发了。' }] };
  await signIn(page);
  await visit(page);
  await expect(card(page)).toHaveAttribute('open', '');
  await expect(card(page).locator('summary')).toBeInViewport();
});

test('a letter nothing loaded names leaves the session at its latest', async ({ page }) => {
  await routeNotices(page, [unsent('seed-pi', 'msg_none')]);
  await start(page);
  await signIn(page);
  await visit(page);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect(message(page, count)).toBeAttached();
  await atEnd(page);
});

test('a session handed over opens the one that took over, and one sent out by a session opens too', async ({ page }) => {
  await routeNotices(page, [unsent('before', 'msg_1'), unsent('sent', 'msg_2', { title: '「看网关」信没送到' })]);
  await start(page, [{ id: 'before', name: '登录页改版', handedTo: 'after' }, { id: 'after', name: '登录页改版 2' }, { id: 'sent', name: '看网关', startedBy: 'after' }], ['before']);
  await signIn(page);
  await visit(page);
  await expect(selected(page)).toHaveAttribute('data-session', 'after');
  await bell(page).click();
  await row(page, '「看网关」信没送到').click();
  await expect(selected(page)).toHaveAttribute('data-session', 'sent');
});

test('a session whose history cannot be read at first still goes to the letter once 重试 reads it', async ({ page }) => {
  await routeNotices(page, [unsent('seed-pi', 'msg_lost')]);
  const { say } = await start(page);
  say(3, { requestId: 'undelivered:msg_lost' });
  let fails = true;
  await page.route(/\/api\/sessions\/seed-pi\?/, route => fails ? route.fulfill({ status: 500, json: { error: '历史文件读不出来' } }) : route.fallback());
  await signIn(page);
  await visit(page);
  await expect(selected(page)).toContainText('历史文件读不出来');
  fails = false;
  await selected(page).getByRole('button', { name: '重试', exact: true }).click();
  await expect(message(page, 3)).toBeInViewport();
  await atTop(page, 3);
});

test('a session that is gone shows the letter in the popover', async ({ page }) => {
  await routeNotices(page, [unsent('gone', 'msg_1', { place: undefined, why: '写信的会话已经不在了，打不开。' })]);
  await start(page);
  await signIn(page);
  await visit(page);
  await expect(popover(page)).toContainText('写信的会话已经不在了，打不开。');
  await expect(popover(page)).toContainText('「登录页改版」写给「接口联调」');
  await expect(popover(page)).toContainText('接口的字段定了吗？');
  await expect(selected(page)).not.toHaveAttribute('data-session', 'gone');
  await backToList(page).click();
  await expect(popover(page).getByRole('listitem')).toHaveCount(1);
});
