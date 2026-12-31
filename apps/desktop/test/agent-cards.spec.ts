// carries: packages/ui/src/session/started-session.ts, packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-turns.ts, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/session-tools.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { letter, parent, review, spawnWorld, tests } from './agent-spawn-fixture.ts';
import { signIn } from './page-fixture.ts';
import { installFakeClock, stepListPoll } from './page-requests.ts';

const pane = (page: Page) => page.getByRole('main', { name: '当前会话' });
const cards = (page: Page) => pane(page).locator('details[data-kind="agent"]');
const states = (page: Page) => cards(page).locator('.session-tool-status');
const fold = (page: Page) => pane(page).getByRole('button', { name: /^过程详情/ }).first();
const line = (page: Page, title: string) => pane(page).locator('.session-notice-row').filter({ hasText: title });
const post = async (page: Page, path: string, data: object) => expect((await page.request.post(`/__fixture/${path}`, { data })).ok()).toBe(true);
const afterListPoll = { timeout: 15_000 };
const minute = 60_000;

async function open(page: Page, world: object) {
  await post(page, 'reset', world);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '修登录超时 Claude Code', exact: true }).click();
  await expect(pane(page).getByText('两个都派出去了')).toBeVisible();
}

async function handBack(page: Page, id: string, name: string, words: string, answer: string) {
  await post(page, 'emit', { id: parent, event: { type: 'agent_start' } });
  await page.reload();
  await expect.poll(async () => JSON.stringify(await (await page.request.get('/__fixture/streams')).json())).toContain(parent);
  await post(page, 'emit', { id: parent, history: letter(`result:${id}`, id, name, words, 0), event: { type: 'message_end' } });
  await post(page, 'release', { id: parent, reply: { role: 'assistant', content: [{ type: 'text', text: answer }], timestamp: Date.now() } });
  await expect(pane(page).getByText(answer)).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 860 } });

test('each session started has a card below the commands that did it: mark, name, state; it opens to the panel of the session, also after a reload', async ({ page }) => {
  await open(page, spawnWorld({ reviewing: true }));
  for (const again of [false, true]) {
    if (again) await page.reload();
    await expect(cards(page)).toHaveText([/^看登录超时的改动运行中/, /^手机宽度跑测试运行中/]);
    await expect(cards(page).locator('summary [data-harness]')).toHaveCount(2);
    expect(await cards(page).locator('summary [data-harness]').evaluateAll(marks => marks.map(mark => mark.getAttribute('data-harness')))).toEqual(['pi', 'codex']);
    await expect(pane(page).getByRole('region', { name: '子 agent' })).toHaveCount(1);
  }
  await fold(page).click();
  await expect(fold(page)).toHaveAccessibleName(/2 次工具调用 · 2 个子 agent/);
  await expect(cards(page)).toHaveCount(2);
  await expect(pane(page).locator('details.session-tool .session-tool-label')).toHaveText([/pf agent start 代码审查/, /pf agent start --harness codex/, '看登录超时的改动', '手机宽度跑测试']);
  await cards(page).first().locator('summary').click();
  await expect(cards(page).first()).toContainText('还没有结论。');
  const card = cards(page).last();
  await card.locator('summary').click();
  await expect(card).toContainText('普通会话 · Codex');
  await expect(card).toContainText('还没有结论。');
  await card.getByRole('button', { name: '查看详情' }).click();
  const panel = page.getByRole('dialog', { name: '子 agent 详情' });
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('手机宽度跑测试');
  await expect(panel.getByRole('button', { name: '打开完整会话' })).toBeVisible();
});

test('a card keeps its latest conclusion after the session moves on, and hides it while the session runs again', async ({ page }) => {
  await installFakeClock(page);
  const world = spawnWorld({ testing: 'done' });
  const now = Date.now();
  world.sessions[0]!.context.push(letter('result:reply-1', tests, '手机宽度跑测试', '都过了。', 2));
  world.sessions[0]!.context.push({ role: 'assistant', content: [{ type: 'text', text: '已回复。' }], timestamp: now - minute });
  world.lastMessageAt = { ...world.lastMessageAt, [tests]: now - 30_000 };
  await open(page, world);
  await fold(page).click();
  await expect(line(page, '手机宽度跑测试')).toHaveCount(1);
  const card = cards(page).filter({ hasText: '手机宽度跑测试' });
  await expect(card.locator('.session-tool-status')).toHaveText('已结束');
  await expect(card).toContainText('都过了。');
  await post(page, 'emit', { id: tests, event: { type: 'agent_start' } });
  await stepListPoll(page);
  await expect(card.locator('.session-tool-status')).toHaveText('运行中', afterListPoll);
  await expect(card).not.toContainText('都过了。');
});

test('a card changes by itself as its session ends; the group goes into the fold once all are done, and a conclusion leads to its own card there', async ({ page }) => {
  await installFakeClock(page);
  await open(page, spawnWorld({ reviewing: true }));
  await post(page, 'release', { id: tests });
  await stepListPoll(page);
  await expect(states(page)).toHaveText(['运行中', '已结束'], afterListPoll);
  await handBack(page, tests, '手机宽度跑测试', '390 宽 **全过**。', '手机宽度没有问题。');
  await expect(states(page)).toHaveText(['运行中', '已完成']);
  await post(page, 'release', { id: review });
  await stepListPoll(page);
  await expect(cards(page)).toHaveCount(0, afterListPoll);
  await handBack(page, review, '看登录超时的改动', '出错停下了：额度用完了', '审查没有做完。');
  await pane(page).getByRole('button', { name: /已唤醒/ }).last().click();
  await line(page, '手机宽度跑测试').getByRole('button', { name: '定位' }).click();
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(states(page)).toHaveText(['失败', '已完成']);
  const card = cards(page).filter({ hasText: '手机宽度跑测试' });
  await expect(card.locator('summary')).toBeFocused();
  await card.locator('summary').click();
  await expect(card.locator('strong')).toHaveText('全过');
});

test('cards of what is not loaded yet come with the older page, once; until then a conclusion has its mark and leads nowhere, never to a command that names the session', async ({ page }) => {
  const world = spawnWorld({ testing: 'done' }), [from] = world.sessions, [asked, first, second, ...rest] = from!.context;
  const named = { type: 'tool', toolKey: '9a1f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e12', toolName: 'Bash', args: { command: 'pf agent show', run_in_background: true }, ended: true, isError: false, output: `session ${review}` };
  Object.assign(from!, { context: [...rest, named, letter('result:letter-3', review, '看登录超时的改动', '再看一遍，没有了。')] });
  await open(page, world);
  await post(page, 'row', { id: parent, older: [asked, first, second] });
  const { promise: loaded, resolve: load } = Promise.withResolvers<void>();
  await page.route(/before=fixture-tail/, async route => { await loaded; await route.fallback(); });
  await page.reload();
  await pane(page).getByRole('button', { name: /等 2 项/ }).click();
  await expect(line(page, '看登录超时的改动').last().locator('[data-harness]')).toHaveAttribute('data-harness', 'pi');
  await expect(cards(page)).toHaveCount(0);
  await expect(pane(page).getByRole('button', { name: '定位' })).toHaveCount(0);
  load();
  await expect(pane(page).getByText('让 Pi 的代码审查看一下这次改动')).toBeVisible();
  await fold(page).click();
  await expect(states(page)).toHaveText(['已完成', '已结束']);
  await expect(pane(page).getByRole('button', { name: '定位' })).toHaveCount(2);
  await pane(page).getByRole('button', { name: '定位' }).last().click();
  await expect(cards(page).first().locator('summary')).toBeFocused();
});

test('a wake that started two, one of which failed, and was not answered keeps only the line that failed outside its fold', async ({ page }) => {
  const world = spawnWorld({ testing: 'done' }), from = world.sessions[0]!, [asked, first, second, said] = from.context;
  Object.assign(from, { context: [asked, said, letter('result:letter-0', 'price', '价格表支持多币种', '看完了。', 5.8), first, second,
    letter('result:letter-1', review, '看登录超时的改动', '没有问题。', 0.9), letter('result:letter-2', tests, '手机宽度跑测试', '出错停下了：额度用完了', 0.8)] });
  Object.assign(asked!, { timestamp: Date.now() - 8 * 60_000 });
  Object.assign(said!, { timestamp: Date.now() - 7 * 60_000 });
  Object.assign(world.sessions[3]!, { startedBy: parent, createdAt: Date.now() - 3 * 3_600_000 });
  await open(page, world);
  await expect(line(page, '手机宽度跑测试')).toContainText('失败');
  await expect(cards(page)).toHaveCount(0);
  await pane(page).getByRole('button', { name: /等 3 项/ }).click();
  await expect(states(page)).toHaveText(['已完成', '失败']);
});

test('after a change of the Harness and an edit of the first message since, each card is on its side of the line', async ({ page }) => {
  const world = spawnWorld({ reviewing: true, archived: ['before'] }), [from, reviewing] = world.sessions, ago = (minutes: number) => Date.now() - minutes * 60_000;
  const say = (role: string, text: string, minutes: number) => ({ role, content: [{ type: 'text', text }], timestamp: ago(minutes) });
  world.sessions.push({ ...from!, id: 'before', harness: 'pi', handedTo: parent, createdAt: ago(20), context: [say('user', '先看改动', 19), say('assistant', '两个都派出去了', 17)] } as typeof from & object);
  Object.assign(from!, { continues: 'before', createdAt: ago(10), context: [say('user', '改成只看提示', 1), say('assistant', '好。', 0.5)] });
  Object.assign(reviewing!, { createdAt: ago(18) });
  await open(page, world);
  const tops = await Promise.all([cards(page).first(), pane(page).getByText('从这里起用 Claude Code'), cards(page).last(), pane(page).getByText('改成只看提示')].map(async part => (await part.boundingBox())!.y));
  expect(tops).toEqual(tops.toSorted((a, b) => a - b));
});

test('after the first message is edited, which cuts all before it, the cards stay on top', async ({ page }) => {
  await open(page, spawnWorld());
  await post(page, 'row', { id: parent, context: [{ role: 'user', content: [{ type: 'text', text: '改成只看提示' }], timestamp: Date.now() }] });
  await page.reload();
  await expect(cards(page)).toHaveCount(2);
  const top = (await cards(page).first().boundingBox())!, said = (await pane(page).getByText('改成只看提示').boundingBox())!;
  expect(top.y).toBeLessThan(said.y);
});
