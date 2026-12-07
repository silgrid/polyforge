// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-view.css, apps/client/src/renderer/pending-send.ts
// 「引导」 and 「后续消息」 (owner 2026-12-03, pi-web ChatInput's steer / follow-up): in the composer box next to 停止, only
// while a turn runs, for both Harnesses. Pi queues a follow-up itself (adapters/pi.ts deliver); Claude has no queue for
// one (adapters/claude.ts deliver), so the page holds it and sends it once the turn ends.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const steer = (page: Page) => page.locator('.session-composer-box').getByRole('button', { name: '引导', exact: true });
const followUp = (page: Page) => page.locator('.session-composer-box').getByRole('button', { name: '后续消息', exact: true });
const message = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });

async function open(page: Page, title: RegExp) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: title }).click();
}

/** The next prompt the page sends, with how it asks to be delivered. */
const nextPrompt = (page: Page) => page.waitForRequest(request => request.method() === 'POST' && /\/api\/agent\//.test(request.url()) &&
  request.postDataJSON()?.type === 'prompt').then(request => request.postDataJSON() as { message: string; streamingBehavior?: string });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a running Pi turn offers 引导 and 后续消息 beside 停止; an idle session shows neither', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await expect(message(page)).toBeVisible();
  await expect(steer(page)).toHaveCount(0);
  await expect(followUp(page)).toHaveCount(0);

  await message(page).fill('开始');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(steer(page)).toBeVisible();
  await expect(followUp(page)).toBeVisible();
  await expect(page.locator('.session-composer-box').getByRole('button', { name: '停止', exact: true })).toBeVisible();
  // Nothing to deliver yet.
  await expect(steer(page)).toBeDisabled();
  await expect(followUp(page)).toBeDisabled();
  await expect(steer(page)).toHaveAttribute('title', '在当前回复及其工具调用完成后送达（Enter）');
  await expect(followUp(page)).toHaveAttribute('title', '在 Agent 完成后排队此消息（Alt+Enter）');

  await message(page).fill('先看日志');
  let sent = nextPrompt(page);
  await steer(page).click();
  expect(await sent).toMatchObject({ message: '先看日志', streamingBehavior: 'steer' });
  await expect(message(page)).toHaveValue('');

  await message(page).fill('然后更新文档');
  sent = nextPrompt(page);
  await followUp(page).click();
  expect(await sent).toMatchObject({ message: '然后更新文档', streamingBehavior: 'followUp' });
  await expect(message(page)).toHaveValue('');

  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(steer(page)).toHaveCount(0);
  await expect(followUp(page)).toHaveCount(0);
});

test('a running Claude turn takes 引导 into the turn, and 后续消息 once the turn ends', async ({ page, request }) => {
  await open(page, /^Claude 历史/);
  await message(page).fill('开始');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await message(page).fill('顺便看下日志');
  await expect(steer(page)).toBeEnabled();
  await expect(followUp(page)).toBeEnabled();
  await expect(followUp(page)).toHaveAttribute('title', '这一轮结束后发送（Alt+Enter）');
  const sent = nextPrompt(page);
  await steer(page).click();
  expect(await sent).toMatchObject({ message: '顺便看下日志', streamingBehavior: 'steer' });
  // The follow-up waits in the page for the turn's end, then goes as the next message.
  await message(page).fill('结束后再总结');
  await followUp(page).click();
  const queued = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '结束后再总结' });
  await expect(queued.getByRole('status')).toHaveText('本轮结束后发送');
  const after = nextPrompt(page);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  expect(await after).toEqual({ type: 'prompt', message: '结束后再总结' });
  await expect(queued).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(steer(page)).toHaveCount(0);
  await expect(followUp(page)).toHaveCount(0);
});
