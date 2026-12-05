// carries: apps/client/src/renderer/FileEditor.tsx, apps/client/src/renderer/file-edit.ts, apps/client/src/renderer/file-edit.css, apps/client/src/renderer/FileView.tsx
// The files panel's editor on a phone browser, once per phone width (playwright.config.ts phone-*): the text is 16 px
// (no zoom on focus), 「保存」 saves, the file reopens with the new text, a change elsewhere offers 重新载入 and 仍然覆盖,
// and a file the host may not replace stays read-only (file-edit.spec.ts: the desktop).
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { editableHost, version } from './file-edit-fixture.ts';
import type { HostFile } from './file-edit-fixture.ts';

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const view = (page: Page) => explorer(page).locator('.file-view');
const unsaved = (page: Page) => view(page).getByRole('img', { name: '未保存' });

async function open(page: Page, name: string) {
  await explorer(page).getByRole('tab', { name: 'work', exact: true }).click();
  await explorer(page).getByRole('button', { name, exact: true }).click();
  await expect(explorer(page).getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
}

test.describe.configure({ timeout: 40_000 });

test('on a phone a text file is edited at 16 px, saved with 「保存」, reopened as saved; a conflict and a read-only file', async ({ page, request }, info) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 844 });
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  const files: Record<string, HostFile> = {
    'plan.md': { text: '# 计划\n\n- 第一步\n' },
    'locked.txt': { text: 'not mine', writable: false },
  };
  const saves = await editableHost(page, files);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();

  await open(page, 'plan.md');
  await view(page).getByRole('button', { name: '源码', exact: true }).click();
  const input = view(page).getByRole('textbox', { name: '编辑 plan.md', exact: true });
  await expect(input).toHaveValue('# 计划\n\n- 第一步\n');
  expect(await input.evaluate(element => getComputedStyle(element).fontSize)).toBe('16px');
  expect(await view(page).locator('.file-editor-layer').evaluate(element => getComputedStyle(element).fontSize)).toBe('16px');
  await input.tap();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('- 第二步');
  await expect(unsaved(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath(`fileedit-${page.viewportSize()!.width}-phone-unsaved.png`), animations: 'disabled' });
  await view(page).getByRole('button', { name: '保存', exact: true }).tap();
  await expect(unsaved(page)).toHaveCount(0);
  expect(saves).toEqual([{ path: 'plan.md', text: '# 计划\n\n- 第一步\n- 第二步', match: `"${version('# 计划\n\n- 第一步\n')}"`, status: 200 }]);
  await explorer(page).getByRole('button', { name: '关闭 plan.md', exact: true }).tap();
  await open(page, 'plan.md');
  await view(page).getByRole('button', { name: '源码', exact: true }).click();
  await expect(view(page).getByRole('textbox', { name: '编辑 plan.md', exact: true })).toHaveValue('# 计划\n\n- 第一步\n- 第二步');

  // Changed elsewhere: both choices are on screen.
  await view(page).getByRole('textbox', { name: '编辑 plan.md', exact: true }).tap();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('！');
  files['plan.md'].text = '# 别人的计划\n';
  await view(page).getByRole('button', { name: '保存', exact: true }).tap();
  const conflict = view(page).getByRole('alert').filter({ hasText: '文件已在别处改动' });
  for (const name of ['重新载入', '仍然覆盖']) await expect(conflict.getByRole('button', { name, exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath(`fileedit-${page.viewportSize()!.width}-phone-conflict.png`), animations: 'disabled' });
  await conflict.getByRole('button', { name: '重新载入', exact: true }).tap();
  await expect(view(page).getByRole('textbox', { name: '编辑 plan.md', exact: true })).toHaveValue('# 别人的计划\n');

  await open(page, 'locked.txt');
  await expect(view(page).getByText('主机不能改写此文件（无写入权限、有其他硬链接或会话只读），只读。', { exact: true })).toBeVisible();
  await expect(view(page).getByRole('textbox')).toHaveCount(0);
});
