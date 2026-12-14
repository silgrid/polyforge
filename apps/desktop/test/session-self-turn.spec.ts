// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SendQueueList.tsx, packages/ui/src/session/pending-send.ts, packages/ui/src/session/send-queue.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Request } from '@playwright/test';

// A message sent into a turn Claude started by itself (woken by background work) is refused by the host. It waits in the
// send queue, its row saying nothing, with 编辑 and 撤销; once the turn ends it goes as the next prompt, once — also after a reload
// while it waited — and no refusal stays above the composer.
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const state = (page: Page) => page.locator('.session-state');
const queued = (page: Page, text: string) => page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: text });

const emit = async (request: APIRequestContext, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event } })).ok()).toBe(true);
const release = async (request: APIRequestContext) =>
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);

/** The prompts the page posts to the Claude session with `text`, each `steer` or `prompt`. */
function watchPrompts(page: Page, text: string) {
  const seen: string[] = [];
  page.on('request', (request: Request) => {
    if (request.method() !== 'POST' || !/\/api\/agent\/seed-claude$/.test(request.url())) return;
    const body = request.postDataJSON() as { type?: string; message?: string; streamingBehavior?: string } | null;
    if (body?.type === 'prompt' && body.message === text) seen.push(body.streamingBehavior ? 'steer' : 'prompt');
  });
  return seen;
}

async function openClaude(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(thread(page).getByText('Claude 历史回答', { exact: true })).toBeVisible();
}

/**
 * A turn of the user's starts background work and ends; Claude's own turn starts when that work ends (it woke Claude),
 * and the user sends `text` into it.
 */
async function sendIntoOwnTurn(page: Page, request: APIRequestContext, text: string) {
  await composer(page).fill('用后台任务跑一下');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await emit(request, { type: 'agent_start' });
  await expect(state(page)).toHaveText('运行中');
  await composer(page).fill(text);
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(composer(page)).toHaveValue('');
  return queued(page, text);
}

// Each case's own budget: a shared, loaded machine (BRIEF: every case states its timeout).
test.describe.configure({ timeout: 60_000 });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a message refused by Claude\'s own turn waits, goes once when the turn ends, and leaves no notice', async ({ page, request }) => {
  await openClaude(page);
  const prompts = watchPrompts(page, '顺便看下日志');
  const sent = await sendIntoOwnTurn(page, request, '顺便看下日志');
  await expect(sent).toHaveAttribute('data-state', 'held');
  await expect(sent.getByRole('status')).toHaveCount(0);
  await expect(sent.getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  // The composer is free meanwhile.
  await composer(page).fill('第二条');

  await release(request);
  // The turn ended: the message goes as the next prompt, and the conversation shows it once, no state under it.
  await expect(state(page)).toHaveText('运行中');
  await expect(thread(page).getByRole('article').filter({ hasText: '顺便看下日志' })).toHaveCount(1);
  await expect(thread(page).locator('article[data-pending]')).toHaveCount(0);
  await expect(sent).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await expect(page.getByText('自行发起')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(thread(page).getByRole('article').filter({ hasText: '顺便看下日志' })).toHaveCount(1);
  expect(prompts).toEqual(['steer', 'prompt']);
  expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
  await expect(composer(page)).toHaveValue('第二条');
});

test('a waiting message kept across a reload still goes once when the turn ends', async ({ page, request }) => {
  await openClaude(page);
  const prompts = watchPrompts(page, '刷新后也只发一次');
  const sent = await sendIntoOwnTurn(page, request, '刷新后也只发一次');
  await expect(sent).toHaveAttribute('data-state', 'held');
  await expect(sent.getByRole('status')).toHaveCount(0);

  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(state(page)).toHaveText('运行中');
  const again = queued(page, '刷新后也只发一次');
  await expect(again).toHaveAttribute('data-state', 'held');
  await expect(again.getByRole('status')).toHaveCount(0);
  // Running still: it has not gone again.
  expect(prompts).toEqual(['steer']);

  await release(request);
  await expect(thread(page).getByRole('article').filter({ hasText: '刷新后也只发一次' })).toHaveCount(1);
  await expect(again).toHaveCount(0);
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(thread(page).getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await expect(thread(page).getByRole('article').filter({ hasText: '刷新后也只发一次' })).toHaveCount(1);
  expect(prompts).toEqual(['steer', 'prompt']);
});

test('编辑 puts a waiting message back in the composer, and nothing goes when the turn ends', async ({ page, request }) => {
  await openClaude(page);
  const prompts = watchPrompts(page, '算了先不发');
  const sent = await sendIntoOwnTurn(page, request, '算了先不发');
  await sent.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(sent).toHaveCount(0);
  await expect(composer(page)).toHaveValue('算了先不发');
  await release(request);
  await expect(state(page)).toHaveText('空闲');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(composer(page)).toHaveValue('算了先不发');
  expect(prompts).toEqual(['steer']);
  expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
});
