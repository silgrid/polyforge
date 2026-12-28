// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/session/pending-send.ts
// 「引导」 and 「排队」 show only while a turn runs. The page holds an 排队, Pi's as Claude's, and sends it as the next message
// once the turn ends.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const steer = (page: Page) => page.locator('.session-composer-box').getByRole('button', { name: '引导', exact: true });
const followUp = (page: Page) => page.locator('.session-composer-box').getByRole('button', { name: '排队', exact: true });
const message = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });

async function open(page: Page, title: RegExp) {
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: title }).click();
}

const nextPrompt = (page: Page) => page.waitForRequest(request => request.method() === 'POST' && /\/api\/agent\//.test(request.url()) &&
  request.postDataJSON()?.type === 'prompt').then(request => request.postDataJSON() as { message: string; streamingBehavior?: string });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a running Pi turn offers 引导 and 排队 beside 停止, 排队 going once the turn ends; an idle session shows neither', async ({ page, request }) => {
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
  await expect(steer(page)).toBeDisabled();
  await expect(followUp(page)).toBeDisabled();
  await expect(steer(page)).toHaveAttribute('title', '在当前回复及其工具调用完成后送达（Enter）');
  await expect(followUp(page)).toHaveAttribute('title', '这一轮结束后发送（Alt+Enter）');

  await message(page).fill('先看日志');
  let sent = nextPrompt(page);
  await steer(page).click();
  expect(await sent).toMatchObject({ message: '先看日志', streamingBehavior: 'steer' });
  await expect(message(page)).toHaveValue('');

  // 排队 waits in the page for the turn's end, as Claude's does, then goes as the next message.
  await message(page).fill('然后更新文档');
  await followUp(page).click();
  await expect(message(page)).toHaveValue('');
  const queued = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '然后更新文档' });
  await expect(queued).toHaveAttribute('data-state', 'held');
  sent = nextPrompt(page);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  expect(await sent).toEqual({ type: 'prompt', message: '然后更新文档' });
  await expect(queued).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(steer(page)).toHaveCount(0);
  await expect(followUp(page)).toHaveCount(0);
});
