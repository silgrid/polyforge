// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/SessionMessage.tsx, apps/client/src/renderer/pending-send.ts, apps/client/src/renderer/session-view.css
// On a phone (owner 2026-12-06, polyforge#324), once per phone width (playwright.config.ts phone-*): 发送 empties the
// composer at once and the message stands at the end of the conversation with 正在发送… under it, inside the screen,
// until the host takes it.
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
