// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionAttachments.tsx, packages/ui/src/kit/AttachmentList.tsx, packages/ui/src/kit/image-attachments.ts, packages/ui/src/kit/attachment-list.css, packages/ui/src/kit/model-controls.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/model-controls.css, packages/ui/src/kit/session-markdown.css
// The session view on a phone (owner 2026-12-03, a Xiaomi at ~412 px), once per phone width (playwright.config.ts
// phone-*): replies run edge to edge without the avatar, the one composer (composer-layout.ts) and compact tables.
import { expect, test } from '@playwright/test';
import { checkComposer, checkTables, checkUnclipped, composerShots, composerSize, openComposerSession } from './composer-layout.ts';

test('on a phone replies run edge to edge, the composer is the slim one and tables keep normal rows', async ({ page, request }, info) => {
  await openComposerSession(page, request);
  await composerShots(page, info, 'mui-session');

  // No avatar (pi-web, owner 2026-12-03): the small 「pi/glm-5.3」 line over the reply, which starts where it starts.
  const head = page.locator('.session-turn-head').first();
  await expect(head.getByRole('heading')).toHaveText('pi/glm-5.3');
  await expect(page.locator('.session-avatar')).toHaveCount(0);
  expect(parseFloat(await head.getByRole('heading').evaluate(el => getComputedStyle(el).fontSize))).toBeLessThanOrEqual(13);
  const name = (await head.getByRole('heading').boundingBox())!;
  const reply = (await page.locator('.session-message[data-role="assistant"] .session-message-body').first().boundingBox())!;
  expect(Math.abs(reply.x - name.x)).toBeLessThanOrEqual(1);
  const column = (await page.locator('.session-dock-column').boundingBox())!;
  expect(Math.abs(reply.x - column.x)).toBeLessThanOrEqual(1);

  await checkComposer(page, { box: 58, total: 130 });
  await checkTables(page);

  // A running turn: 引导, 排队 and 停止 stay in the box, under the text when they do not fit beside it.
  const message = page.getByRole('textbox', { name: '消息', exact: true });
  await message.fill('继续整理');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await message.fill('再看一下表格');
  const inBox = page.locator('.session-composer-box');
  for (const name of ['引导', '排队', '停止']) await expect(inBox.getByRole('button', { name, exact: true })).toBeInViewport();
  // As tall as the textarea's row, 36 px (mobile-composer-compact.spec.ts).
  expect((await inBox.getByRole('button', { name: '停止', exact: true }).boundingBox())!.height).toBe(composerSize.button.touch);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await checkUnclipped(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await composerShots(page, info, 'mui-running');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});
