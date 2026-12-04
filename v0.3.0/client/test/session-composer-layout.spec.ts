// carries: v0.3.0/client/src/renderer/SessionView.tsx, v0.3.0/client/src/renderer/SessionAttachments.tsx, v0.3.0/client/src/renderer/SessionModelControls.tsx, v0.3.0/client/src/renderer/session-view.css, v0.3.0/client/src/renderer/session-model-controls.css, v0.3.0/client/src/renderer/session-markdown.css
// The desktop has the same composer as the phones (owner 2026-12-03): composer-layout.ts.
import { expect, test } from '@playwright/test';
import { checkComposer, checkTables, composerShots, openComposerSession } from './composer-layout.ts';

for (const width of [1280, 1440]) {
  test(`at ${width}px the state sits above the composer box, the box holds only the textarea and 发送, the tools are a slim row under it`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 860 });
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
    // A running turn: 引导 and 后续消息 join 停止 in the box.
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('[data-streaming]')).toBeVisible();
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('再看一下表格');
    const inBox = page.locator('.session-composer-box');
    for (const name of ['引导', '后续消息', '停止']) await expect(inBox.getByRole('button', { name, exact: true })).toBeVisible();
    await composerShots(page, info, 'mui-running');
    expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  });
}
