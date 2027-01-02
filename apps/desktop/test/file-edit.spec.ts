// carries: packages/ui/src/files/FileEditor.tsx, packages/ui/src/files/file-edit.ts, packages/ui/src/files/file-edit.css, packages/ui/src/files/file-view.css, packages/ui/src/files/FileView.tsx, packages/ui/src/files/FileTreePopover.tsx, apps/desktop/src/renderer/useDesktopFiles.ts, apps/desktop/src/renderer/pages/DesktopFiles.tsx, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/kit/code-highlight.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { editableHost, gutterEdges, version } from './file-edit-fixture.ts';
import type { HostFile } from './file-edit-fixture.ts';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const fileButton = (page: Page) => rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true });
const popover = (page: Page) => page.getByRole('dialog', { name: '文件', exact: true });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const view = (page: Page) => selected(page).locator('.file-view');
const editor = (page: Page, name: string) => view(page).getByRole('textbox', { name: `编辑 ${name}`, exact: true });
const layer = (page: Page) => view(page).locator('.file-editor-layer');
const unsaved = (page: Page) => view(page).getByRole('img', { name: '未保存' });
const saveButton = (page: Page) => view(page).getByRole('button', { name: /^(保存|正在保存…)$/ });

const literal = (text: string) => text.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
const tab = (page: Page, name: string) => selected(page).locator('.pane-tab[data-kind="file"]').getByRole('tab', { name: new RegExp(`^${literal(name)}( 未保存)?$`) });

async function open(page: Page, name: string) {
  if (!(await popover(page).isVisible())) await fileButton(page).click();
  await popover(page).getByRole('navigation', { name: '项目文件树' }).getByRole('button', { name, exact: true }).click();
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
}

function hostFiles(): Record<string, HostFile> {
  return {
    'app.ts': { text: 'export function answer() {\n  return 42;\n}\n' },
    'notes.md': { text: '# 发布清单\n\n- 核对升级章节\n' },
    'win.txt': { text: '第一行\r\n第二行\r\n' },
    'a.txt': { text: 'alpha\n' },
    'b.txt': { text: 'beta\n' },
    'big.log': { text: 'x'.repeat(1_000), truncated: true },
    'locked.txt': { text: 'not mine', writable: false },
    'mixed.txt': { text: 'one\r\ntwo\n' },
    'blob.bin': { text: '', binary: true },
    'long.ts': { text: `${Array.from({ length: 200 }, (_, index) => `const line${index} = ${index};`).join('\n')}\nconst wide = '${'w'.repeat(400)}';\n` },
  };
}

test.describe('1280px pane file editor', () => {
  let files: Record<string, HostFile>;
  let saves: Awaited<ReturnType<typeof editableHost>>;
  test.use({ viewport: { width: 1280, height: 900 } });
  test.describe.configure({ timeout: 30_000 });
  test.beforeEach(async ({ page, request }) => {
    expect((await request.post('/__fixture/reset', { data: { clientState: { conversationPanel: 'closed' } } })).ok()).toBe(true);
    files = hostFiles();
    saves = await editableHost(page, files);
    await signIn(page);
    await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  });

  test('the file view scrolls to keep the caret in sight, down and sideways, never under the line numbers', async ({ page }) => {
    await open(page, 'long.ts');
    const input = editor(page, 'long.ts');
    const body = view(page).locator('.file-view-body');
    await input.focus();
    let edges = await gutterEdges(view(page), 1);
    expect(edges.text).toBeGreaterThanOrEqual(edges.gutter);
    expect(edges.caret).toBeGreaterThanOrEqual(edges.gutter);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('End');
    await page.keyboard.type(';');
    await expect.poll(() => body.evaluate(element => [element.scrollTop > 0, element.scrollLeft > 0])).toEqual([true, true]);
    await expect(view(page).locator('.file-code-gutter')).toBeInViewport();
    const caret = await input.evaluate((element: HTMLTextAreaElement) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const lines = element.value.slice(0, element.selectionStart).split('\n');
      const top = box.top + parseFloat(style.paddingTop) + (lines.length - 1) * parseFloat(style.lineHeight);
      return { top, bottom: top + parseFloat(style.lineHeight) };
    });
    const visible = await body.evaluate(element => { const { top, bottom } = element.getBoundingClientRect(); return { top, bottom }; });
    expect(caret.top).toBeGreaterThanOrEqual(visible.top);
    expect(caret.bottom).toBeLessThanOrEqual(visible.bottom);
    expect(await input.evaluate(element => [element.scrollTop, element.scrollLeft])).toEqual([0, 0]);
    edges = await gutterEdges(view(page), 201);
    expect(edges.onTop).toBe('gutter');
    expect(edges.rows).toBe(202);
    await page.keyboard.press('Home');
    await expect.poll(async () => { const { text, gutter } = await gutterEdges(view(page), 201); return text >= gutter; }).toBe(true);
  });

  test('a code file opens as a highlighted editor; Ctrl+S saves against the version read; reopened it has the new text', async ({ page }, info) => {
    await open(page, 'app.ts');
    const input = editor(page, 'app.ts');
    const before = files['app.ts'].text;
    await expect(input).toHaveValue(before);
    await expect(layer(page)).toHaveAttribute('data-highlighted', 'true');
    await expect(layer(page).locator('.token.keyword').first()).toHaveText('export');
    await expect(view(page).locator('.file-code-gutter')).toHaveText('1\n2\n3\n4');
    await expect(saveButton(page)).toBeDisabled();
    const metrics = (selector: string) => view(page).locator(selector).evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontFamily, style.fontSize, style.lineHeight, style.paddingTop, style.paddingLeft, style.whiteSpace, style.tabSize];
    });
    expect(await metrics('.file-editor-input')).toEqual(await metrics('.file-editor-layer'));
    expect(await input.evaluate(element => [element.scrollHeight <= element.clientHeight, element.scrollWidth <= element.clientWidth]))
      .toEqual([true, true]);
    expect(await input.evaluate(element => getComputedStyle(element).color)).toBe('rgba(0, 0, 0, 0)');

    await input.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('export const more = 1;');
    const after = `${before}export const more = 1;`;
    await expect(input).toHaveValue(after);
    await expect(unsaved(page)).toBeVisible();
    expect(await layer(page).textContent()).toBe(`${after}\n`);
    await expect(view(page).locator('.file-code-gutter')).toHaveText('1\n2\n3\n4');
    await page.screenshot({ path: info.outputPath('fileedit-1280-unsaved.png'), animations: 'disabled' });
    await page.keyboard.press('Control+s');
    await expect(unsaved(page)).toHaveCount(0);
    await expect(view(page).getByText('已保存', { exact: true })).toBeVisible();
    expect(saves).toEqual([{ path: 'app.ts', text: after, match: `"${version(before)}"`, status: 200 }]);
    expect(files['app.ts'].text).toBe(after);
    await expect(saveButton(page)).toBeDisabled();
    await expect(input).toBeFocused();

    await selected(page).getByRole('button', { name: '关闭 app.ts', exact: true }).click();
    await open(page, 'app.ts');
    await expect(editor(page, 'app.ts')).toHaveValue(after);
    await page.screenshot({ path: info.outputPath('fileedit-1280-saved.png'), animations: 'disabled' });
  });

  test('an unsaved edit stays while its tab is away; leaving the page asks first, and not once saved', async ({ page }) => {
    await open(page, 'a.txt');
    await editor(page, 'a.txt').focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('未保存的一行');
    await open(page, 'b.txt');
    await expect(editor(page, 'b.txt')).toHaveValue('beta\n');
    await tab(page, 'a.txt').click();
    await expect(editor(page, 'a.txt')).toHaveValue('alpha\n未保存的一行');
    await expect(unsaved(page)).toBeVisible();
    expect(saves).toEqual([]);

    const asked: string[] = [];
    page.on('dialog', dialog => {
      asked.push(dialog.type());
      void dialog.dismiss();
    });
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => asked).toEqual(['beforeunload']);
    expect(page.isClosed()).toBe(false);
    await editor(page, 'a.txt').focus();
    await page.keyboard.press('Control+s');
    await expect(unsaved(page)).toHaveCount(0);
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => page.isClosed()).toBe(true);
    expect(asked).toEqual(['beforeunload']);
  });

  test('Tab and Shift+Tab indent, Enter keeps the indentation, undo is the browser\'s, Esc then Tab leaves', async ({ page }) => {
    await open(page, 'app.ts');
    const input = editor(page, 'app.ts');
    await input.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Home');
    await page.keyboard.press('Tab');
    await expect(input).toHaveValue('export function answer() {\n    return 42;\n}\n');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(input).toHaveValue('export function answer() {\nreturn 42;\n}\n');
    await page.keyboard.press('Control+z');
    await expect(input).toHaveValue('export function answer() {\n  return 42;\n}\n');
    await page.keyboard.press('Control+z');
    await expect(input).toHaveValue('export function answer() {\n    return 42;\n}\n');
    await page.keyboard.press('Control+Shift+z');
    await expect(input).toHaveValue('export function answer() {\n  return 42;\n}\n');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('x;');
    await expect(input).toHaveValue('export function answer() {\n  return 42;\n  x;\n}\n');
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(input).not.toBeFocused();
    await expect(input).toHaveValue('export function answer() {\n  return 42;\n  x;\n}\n');
  });

  test('a CRLF file is edited with LF and saved with CRLF again; 「保存」 saves too', async ({ page }) => {
    await open(page, 'win.txt');
    const input = editor(page, 'win.txt');
    await expect(input).toHaveValue('第一行\n第二行\n');
    await input.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('第三行');
    await saveButton(page).click();
    await expect(unsaved(page)).toHaveCount(0);
    expect(saves.map(save => [save.text, save.status])).toEqual([['第一行\r\n第二行\r\n第三行', 200]]);
  });

  test('a file changed elsewhere: the save says so; 仍然覆盖 writes over it, 重新载入 shows it', async ({ page }, info) => {
    await open(page, 'notes.md');
    await view(page).getByRole('group', { name: '显示方式' }).getByRole('button', { name: '源码', exact: true }).click();
    const input = editor(page, 'notes.md');
    await input.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('- 我的改动');
    files['notes.md'].text = '# 发布清单\n\n- 别处的改动\n';
    await page.keyboard.press('Control+s');
    const conflict = view(page).getByRole('alert').filter({ hasText: '文件已在别处改动' });
    await expect(conflict).toBeVisible();
    await expect(unsaved(page)).toBeVisible();
    expect(saves.at(-1)?.status).toBe(412);
    expect(files['notes.md'].text).toBe('# 发布清单\n\n- 别处的改动\n');
    await page.screenshot({ path: info.outputPath('fileedit-1280-conflict.png'), animations: 'disabled' });
    await conflict.getByRole('button', { name: '仍然覆盖', exact: true }).click();
    await expect(conflict).toHaveCount(0);
    await expect(unsaved(page)).toHaveCount(0);
    expect(saves.at(-1)).toMatchObject({ match: '*', status: 200 });
    expect(files['notes.md'].text).toBe('# 发布清单\n\n- 核对升级章节\n- 我的改动');
    await view(page).getByRole('button', { name: '预览', exact: true }).click();
    await expect(view(page).getByRole('listitem').last()).toHaveText('我的改动');
    await view(page).getByRole('button', { name: '源码', exact: true }).click();

    await input.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('！');
    files['notes.md'].text = '# 另一个人的版本\n';
    await saveButton(page).click();
    await expect(conflict).toBeVisible();
    await conflict.getByRole('button', { name: '重新载入', exact: true }).click();
    await expect(conflict).toHaveCount(0);
    await expect(editor(page, 'notes.md')).toHaveValue('# 另一个人的版本\n');
    await expect(unsaved(page)).toHaveCount(0);
    expect(files['notes.md'].text).toBe('# 另一个人的版本\n');
  });

  test('save failure or disconnect keeps the unsaved mark on the tab and blocks save-and-close until a retry succeeds', async ({ page }) => {
    await open(page, 'a.txt');
    await editor(page, 'a.txt').focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('changed');
    await expect(tab(page, 'a.txt').getByRole('img', { name: '未保存' })).toBeVisible();

    let mode: 'fail' | 'abort' | undefined = 'fail';
    await page.route(/\/api\/sessions\/[^/?]+\/file-text\?/, route => {
      if (mode === 'abort') return route.abort('failed');
      if (mode === 'fail') return route.fulfill({ status: 500, json: { error: 'disk error' } });
      return route.fallback();
    });

    await saveButton(page).click();
    await expect(view(page).locator('.file-view-save-failure')).toContainText('HTTP 500');
    await expect(tab(page, 'a.txt').getByRole('img', { name: '未保存' })).toBeVisible();

    mode = 'abort';
    await selected(page).getByRole('button', { name: '关闭 a.txt', exact: true }).click();
    const ask = page.getByRole('dialog', { name: '关闭 a.txt？' });
    await ask.getByRole('button', { name: '保存', exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(tab(page, 'a.txt')).toBeVisible();
    await expect(tab(page, 'a.txt').getByRole('img', { name: '未保存' })).toBeVisible();
    await expect(view(page).locator('.file-view-save-failure')).toContainText('无法连接主机');

    mode = undefined;
    await saveButton(page).click();
    await expect(view(page).locator('.file-view-save-failure')).toHaveCount(0);
    await expect(tab(page, 'a.txt').getByRole('img', { name: '未保存' })).toHaveCount(0);
    expect(files['a.txt'].text).toBe('alpha\nchanged');
  });

  test('a file the editor cannot write whole says why and stays read-only', async ({ page }) => {
    for (const [name, reason] of [
      ['big.log', '超过 256 KB 的文件只读。'],
      ['locked.txt', '主机不能改写此文件（无写入权限、有其他硬链接或会话只读），只读。'],
      ['mixed.txt', '文件混用了 CRLF 与 LF 换行，只读。'],
    ] as const) {
      await open(page, name);
      await expect(view(page).getByText(reason, { exact: true })).toBeVisible();
      await expect(view(page).getByRole('textbox')).toHaveCount(0);
      await expect(saveButton(page)).toHaveCount(0);
    }
    await open(page, 'blob.bin');
    await expect(view(page).getByText('二进制文件（2 KB），不预览。')).toBeVisible();
    await expect(view(page).getByRole('textbox')).toHaveCount(0);
    await expect(saveButton(page)).toHaveCount(0);
  });

  test('a tab with unsaved edits is marked and asks before it closes: 取消 keeps it, 不保存 drops the edit, 保存 saves', async ({ page }, info) => {
    await open(page, 'a.txt');
    await editor(page, 'a.txt').focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('x');
    await expect(tab(page, 'a.txt').getByRole('img', { name: '未保存' })).toBeVisible();
    const close = selected(page).getByRole('button', { name: '关闭 a.txt', exact: true });
    const ask = page.getByRole('dialog', { name: '关闭 a.txt？' });
    await close.click();
    await expect(ask).toContainText('a.txt 有未保存的改动');
    await page.screenshot({ path: info.outputPath('fileedit-1280-close-ask.png'), animations: 'disabled' });
    await ask.getByRole('button', { name: '取消', exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(editor(page, 'a.txt')).toHaveValue('alpha\nx');
    await close.click();
    await ask.getByRole('button', { name: '不保存', exact: true }).click();
    await expect(tab(page, 'a.txt')).toHaveCount(0);
    await open(page, 'a.txt');
    await expect(editor(page, 'a.txt')).toHaveValue('alpha\n');
    await expect(tab(page, 'a.txt').getByRole('img', { name: '未保存' })).toHaveCount(0);
    expect(saves).toEqual([]);
    await editor(page, 'a.txt').focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('y');
    await close.click();
    await ask.getByRole('button', { name: '保存', exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(tab(page, 'a.txt')).toHaveCount(0);
    expect(files['a.txt'].text).toBe('alpha\ny');
    expect(saves.map(save => save.status)).toEqual([200]);
  });

  test('Ctrl+S on the tabs or inside the floating file tree saves the shown file; an edit stays in its tab when another session is opened', async ({ page }) => {
    await open(page, 'b.txt');
    await editor(page, 'b.txt').focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('1');
    await tab(page, 'b.txt').focus();
    await page.keyboard.press('Control+s');
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toHaveCount(0);
    expect(files['b.txt'].text).toBe('beta\n1');

    await editor(page, 'b.txt').focus();
    await page.keyboard.type('!');
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toBeVisible();
    await fileButton(page).click();
    await expect(popover(page)).toBeVisible();
    await popover(page).getByRole('button', { name: 'b.txt', exact: true }).focus();
    await page.keyboard.press('Control+s');
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toHaveCount(0);
    expect(files['b.txt'].text).toBe('beta\n1!');
    await expect(popover(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover(page)).toHaveCount(0);

    await editor(page, 'b.txt').focus();
    await page.keyboard.type('2');
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toBeVisible();
    await rail(page).getByRole('button', { name: 'Claude 历史' }).click();
    await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toBeVisible();
    await expect(page.locator('.desktop-toast')).toHaveCount(0);
    await tab(page, 'b.txt').click();
    await expect(editor(page, 'b.txt')).toHaveValue('beta\n1!2');
    expect(files['b.txt'].text).toBe('beta\n1!');
  });
});
