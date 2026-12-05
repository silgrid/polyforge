// carries: apps/client/src/renderer/FileEditor.tsx, apps/client/src/renderer/file-edit.ts, apps/client/src/renderer/file-edit.css, apps/client/src/renderer/file-view.css, apps/client/src/renderer/FileView.tsx
// The files panel's editor on a phone browser, once per phone width (playwright.config.ts phone-*): 编辑 opens it (the
// phone's files page reads a file first, M-FILES), the text is 16 px (no zoom on focus), 「保存」 saves, the file reopens
// with the new text, a change elsewhere offers 重新载入 and 仍然覆盖, and a file the host may not replace stays read-only
// with no 编辑; lines do not wrap (owner 12-04, as on the desktop), the text
// starts right of the line numbers however it is focused or typed into, and scrolls sideways under them
// (file-edit.spec.ts: the desktop).
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { editableHost, gutterEdges, version } from './file-edit-fixture.ts';
import type { HostFile } from './file-edit-fixture.ts';

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const view = (page: Page) => explorer(page).locator('.file-view');
/** The phone editor's header says so (desktop: the bar's ● mark). */
const unsaved = (page: Page) => view(page).getByText('有未保存的修改', { exact: true });

/** Opens `name` from the tree, leaving an open file (and its clean editor) first. */
async function open(page: Page, name: string) {
  for (const leave of ['完成', '返回文件列表']) {
    const button = explorer(page).getByRole('button', { name: leave, exact: true });
    if (await button.isVisible()) await button.tap();
  }
  await explorer(page).getByRole('navigation', { name: '项目文件树' }).getByRole('button', { name, exact: true }).click();
  await expect(explorer(page).getByRole('heading', { name, level: 2, exact: true })).toBeVisible();
}

/** Connects to the fixture host and opens the files panel of the seeded Pi session. */
async function filesPanel(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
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
  await filesPanel(page);

  await open(page, 'plan.md');
  await view(page).getByRole('button', { name: '编辑', exact: true }).click();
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
  await open(page, 'plan.md');
  await view(page).getByRole('button', { name: '编辑', exact: true }).click();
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
  await expect(view(page).getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
});

// B3b/B3c (dev.30 mobile inventory): focused, the view scrolled sideways by the gutter's width and put the first
// columns under the numbers; scrolled sideways, the text was drawn over them.
test('on a phone lines do not wrap; the text starts right of the line numbers when focused and typed into, and scrolls under them', async ({ page, request }, info) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 844 });
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  const text = ['# 手机适配计划', '', '- 第一步：会话与批准', '- 第二步：工单答复', '', '```sh',
    'npx playwright test -c playwright.config.ts --project=phone-390 test/mobile-file-edit.spec.ts', '```', '',
    '| 页面 | 状态 | 说明 |', '| --- | --- | --- |', '| 文件 | 待定 | 窄屏下的目录树与查看器 |', '| 终端 | 待定 | 软键盘与列宽 |', '',
    '| 设置 | 待定 |'].join('\n');
  const long = 7;
  await editableHost(page, { 'plan.md': { text } });
  await filesPanel(page);
  await open(page, 'plan.md');
  await view(page).getByRole('button', { name: '编辑', exact: true }).click();
  const input = view(page).getByRole('textbox', { name: '编辑 plan.md', exact: true });
  const body = view(page).locator('.file-view-body');
  const width = page.viewportSize()!.width;

  // A phone's Chrome brings the focused field into view about 300 ms after focus (B3b's sideways scroll came then).
  const rightOfGutter = async () => {
    await page.waitForTimeout(1_000);
    const edges = await gutterEdges(view(page), long);
    expect(edges.text).toBeGreaterThanOrEqual(edges.gutter);
    expect(edges.caret).toBeGreaterThanOrEqual(edges.gutter);
    return edges;
  };

  // Tapped where a finger lands, on the first line's text in sight.
  await input.tap({ position: { x: 40, y: 12 } });
  await expect(input).toBeFocused();
  const edges = await rightOfGutter();
  // One row a line: the long line runs on past the view, which scrolls sideways (the page itself does not).
  expect(edges.rows).toBe(15);
  expect(await body.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

  await page.keyboard.press('Control+End');
  await page.keyboard.type(' 对话框 |');
  await expect(unsaved(page)).toBeVisible();
  await rightOfGutter();
  await page.screenshot({ path: info.outputPath(`fileedit-${width}-phone-typed.png`), animations: 'disabled' });

  // Focused from elsewhere (the keyboard, a script): the browser brings the whole field into view.
  await input.blur();
  await body.evaluate(element => { element.scrollLeft = 0; });
  await input.focus();
  await expect(input).toBeFocused();
  await rightOfGutter();

  // Scrolled sideways the long line passes under the numbers, which stay on top of it.
  await body.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await expect.poll(() => body.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  expect((await gutterEdges(view(page), long)).onTop).toBe('gutter');
  await page.screenshot({ path: info.outputPath(`fileedit-${width}-phone-scrolled.png`), animations: 'disabled' });

  // The caret back at a line's start brings that start back right of the numbers.
  await page.keyboard.press('Home');
  await expect.poll(async () => { const { text: start, gutter } = await gutterEdges(view(page), long); return start >= gutter; }).toBe(true);
});
