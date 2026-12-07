// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/SessionMessage.tsx, apps/client/src/renderer/pending-send.ts, apps/client/src/renderer/session-view.css, apps/client/src/renderer/send-queue.ts
// On a phone (owner 2026-12-06, polyforge#324), once per phone width (playwright.config.ts phone-*): 发送 empties the
// composer at once and the message stands at the end of the conversation with 正在发送… under it, inside the screen,
// until the host takes it. A message sent into a turn Claude started by itself waits under it with 「这一轮结束后自动发送」
// and goes once when that turn ends. A message the history holds before the page's stream does shows once.
import { expect, test } from '@playwright/test';
import { openComposerSession } from './composer-layout.ts';

test.describe.configure({ timeout: 60_000 });

test('on a phone the sent message shows at once with 正在发送… under it, and once after the echo', async ({ page, request }) => {
  await openComposerSession(page, request);
  // The prompt is held, as a slow link or a cold runtime holds it.
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (route.request().postDataJSON()?.type === 'prompt') await held;
    return route.fallback();
  });
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.fill('手机上发的消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(composer).toHaveValue('');
  const sent = page.getByRole('region', { name: '会话历史' }).getByRole('article').filter({ hasText: '手机上发的消息' });
  const state = sent.getByRole('status');
  await expect(state).toHaveText('正在发送…');
  await expect(state).toBeInViewport();
  const width = page.viewportSize()!.width;
  const box = (await state.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  release();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await expect(sent).toHaveCount(1);
  await expect(state).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});

test('on a phone a message refused by Claude\'s own turn waits in view and goes once when the turn ends', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const prompts: string[] = [];
  page.on('request', sent => {
    if (sent.method() !== 'POST' || !/\/api\/agent\/seed-claude$/.test(sent.url())) return;
    const body = sent.postDataJSON() as { type?: string; message?: string; streamingBehavior?: string } | null;
    if (body?.type === 'prompt' && body.message === '手机上插的话') prompts.push(body.streamingBehavior ? 'steer' : 'prompt');
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  const state = page.locator('.session-state');
  const release = async () => expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  // A turn of the user's opens the session's watch; Claude's own turn starts after it (background work woke it).
  await composer.fill('先跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state).toHaveText('运行中');
  await release();
  await expect(state).toHaveText('空闲');
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await expect(state).toHaveText('运行中');

  await composer.fill('手机上插的话');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  const sent = page.getByRole('region', { name: '会话历史' }).locator('article[data-pending]').filter({ hasText: '手机上插的话' });
  const line = sent.getByRole('status');
  await expect(line).toHaveText(/这一轮结束后自动发送/);
  await expect(line).toBeInViewport();
  const width = page.viewportSize()!.width;
  const box = (await line.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  await expect(sent.getByRole('button', { name: '取消发送', exact: true })).toBeInViewport();
  await expect(page.getByRole('alert')).toHaveCount(0);

  await release();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await expect(page.locator('article[data-pending]')).toHaveCount(0);
  await release();
  await expect(state).toHaveText('空闲');
  await expect(page.getByRole('region', { name: '会话历史' }).getByRole('article').filter({ hasText: '手机上插的话' })).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(prompts).toEqual(['steer', 'prompt']);
});

test('on a phone a sent message the history holds before the stream does shows once, after the answer before it', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { lagEcho: true } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  const thread = page.getByRole('region', { name: '会话历史' });
  await expect(thread.getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('手机上只显示一次');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  // The held echo goes, then a delta: once the delta shows, the page has handled the echo.
  expect((await request.post('/__fixture/lag-flush', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '已接上' } } } })).ok()).toBe(true);
  await expect(page.locator('[data-streaming]')).toContainText('已接上');
  const texts = async () => thread.getByRole('article').allInnerTexts();
  const once = async () => {
    const list = await texts();
    expect(list.filter(text => text.includes('手机上只显示一次'))).toHaveLength(1);
    expect(list.findIndex(text => text.includes('手机上只显示一次'))).toBeGreaterThan(list.findIndex(text => text.includes('Claude 历史回答')));
  };
  await once();
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await once();
});
