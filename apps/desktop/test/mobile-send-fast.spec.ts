// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/pending-send.ts, packages/ui/src/session/session-view.css, packages/ui/src/session/send-queue.ts
// On a phone (owner 2026-12-06, polyforge#324), once per phone width (playwright.config.ts phone-*): 发送 empties the
// composer at once and the message stands at the end of the conversation with 正在发送… under it, inside the screen,
// until the host takes it. A message sent into a turn Claude started by itself waits in the send queue, its 编辑 and
// 撤销 in view, and goes once when that turn ends. A message the history holds before the page's stream does shows once.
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
  const sent = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '手机上插的话' });
  // Waiting for the turn's end as it should: no words, its 编辑 and 撤销 in view.
  await expect(sent).toHaveAttribute('data-state', 'held');
  await expect(sent.getByRole('status')).toHaveCount(0);
  const width = page.viewportSize()!.width;
  for (const name of ['编辑', '撤销']) {
    const button = sent.getByRole('button', { name, exact: true });
    await expect(button).toBeInViewport();
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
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

test('on a phone a sent message the history holds before the stream does shows once, after the answer before it @phone-390-only', async ({ page, request }) => {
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

test('on a phone the send queue stays in view above the composer, rows inside the screen, the composer still reachable', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.fill('先跑一轮');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  // Claude takes steers into its queue and echoes each only when it starts on it.
  await page.route(/\/api\/agent\/seed-claude$/, route => route.request().postDataJSON()?.streamingBehavior
    ? route.fulfill({ json: { success: true, data: null } }) : route.fallback());
  for (const text of ['第一条引导', '第二条引导', '第三条引导', '第四条引导', '第五条引导', '第六条引导']) {
    await composer.fill(text);
    await page.getByRole('button', { name: '引导', exact: true }).click();
  }
  // Claude has no follow-up queue: the page keeps this one for the turn's end.
  await composer.fill('结束后再说');
  await page.getByRole('button', { name: '排队', exact: true }).click();
  const queue = page.getByRole('region', { name: '待发送', exact: true });
  const rows = queue.getByRole('listitem');
  await expect(rows).toHaveCount(7);
  await expect(rows.first()).toHaveAttribute('data-state', 'delivered');
  await expect(rows.first().getByRole('status')).toHaveCount(0);
  await expect(rows.last()).toHaveAttribute('data-state', 'held');
  await expect(rows.last().getByRole('status')).toHaveCount(0);
  const width = page.viewportSize()!.width;
  const box = (await queue.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  // Only the rows scroll: the composer and its buttons stay on the screen.
  expect(box.height).toBeLessThanOrEqual(page.viewportSize()!.height * 0.25 + 60);
  await expect(composer).toBeInViewport();
  await expect(page.getByRole('button', { name: '排队', exact: true })).toBeInViewport();
  await rows.last().scrollIntoViewIfNeeded();
  await expect(rows.last().getByRole('button', { name: '编辑', exact: true })).toBeInViewport();
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
});
