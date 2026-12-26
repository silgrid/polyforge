// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionAttachments.tsx, packages/ui/src/kit/AttachmentList.tsx, packages/ui/src/kit/image-attachments.ts, packages/ui/src/kit/attachment-list.css, packages/ui/src/kit/model-controls.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/model-controls.css, packages/ui/src/kit/session-markdown.css, packages/ui/src/kit/mobile-shell.ts
// The desktop has the same composer as the phones (owner 2026-12-03): composer-layout.ts.
import { expect, test } from '@playwright/test';
import { checkComposer, checkTables, composerShots, openComposerSession } from './composer-layout.ts';

test('at 1280px the state sits above the composer box, the box holds only the textarea and 发送, the tools are a slim row under it', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await openComposerSession(page, request);
  await composerShots(page, info, 'mui-session');
  // No avatar on the desktop either (pi-web, owner 2026-12-03): the turn's head is its small 「pi/glm-5.3」 line.
  await expect(page.locator('.session-turn-head').first().getByRole('heading')).toHaveText('pi/glm-5.3');
  await expect(page.locator('.session-avatar')).toHaveCount(0);
  await checkComposer(page, { box: 50, total: 110 });
  await checkTables(page);
  // Keyboard: Tab goes from the message to 发送, then along the row under the box; a picker opens from the keyboard.
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('草稿');
  for (const name of ['发送', '添加附件', '选择模型']) {
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name, exact: true })).toBeFocused();
  }
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listbox', { name: '选择模型' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '选择模型', exact: true })).toBeFocused();
  // A running turn: 引导 and 排队 join 停止 in the box.
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('再看一下表格');
  const inBox = page.locator('.session-composer-box');
  for (const name of ['引导', '排队', '停止']) await expect(inBox.getByRole('button', { name, exact: true })).toBeVisible();
  await composerShots(page, info, 'mui-running');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});

// On a phone Enter only breaks the line (owner 2026-12-05): in a phone app that holds wider than the phone layout too, a
// phone turned sideways. The browser case is session-composer.spec.ts.
test('in the Android app turned sideways Enter breaks the line and continues the list; only 发送 sends', async ({ page, request }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'polyforgeClient', {
    value: Object.freeze({ platform: 'android', version: '0.1.0-test', onBack() { return () => {}; } }) }));
  await page.setViewportSize({ width: 844, height: 390 });
  const prompts: string[] = [];
  page.on('request', item => {
    if (item.method() === 'POST' && item.url().endsWith('/api/agent/seed-pi') && item.postDataJSON()?.type === 'prompt') prompts.push(item.postDataJSON().message);
  });
  await openComposerSession(page, request);
  const draft = page.getByRole('textbox', { name: '消息', exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await expect(send).toHaveAttribute('title', '发送');
  await draft.pressSequentially('- a');
  await draft.press('Enter');
  await expect(draft).toHaveValue('- a\n- ');
  await draft.press('Enter');
  await expect(draft).toHaveValue('- a\n');
  expect(prompts).toEqual([]);
  await draft.pressSequentially('b');
  await send.click();
  await expect.poll(() => prompts).toEqual(['- a\nb']);
});
