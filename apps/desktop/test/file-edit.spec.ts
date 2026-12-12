// carries: apps/desktop/src/renderer/FileEditor.tsx, apps/desktop/src/renderer/file-edit.ts, apps/desktop/src/renderer/file-edit.css, apps/desktop/src/renderer/file-view.css, apps/desktop/src/renderer/FileView.tsx, apps/desktop/src/renderer/FileExplorer.tsx, apps/desktop/src/renderer/code-highlight.ts
// The files panel edits a text file in place (owner 12-04, 「像 VS Code 那样」「能编辑」): highlighted, numbered, Tab
// indents, the browser's undo; Ctrl/⌘+S or 「保存」 saves against the version read, a file changed elsewhere offers
// 重新载入 or 仍然覆盖; an unsaved edit is marked on its tab, survives the tab or the session going away, asks before
// its tab closes, and leaving the page asks; other files say why they stay read-only. Desktop widths 1280 and 1440, each
// with the panel at its default width (one column: the tree a tab) and dragged to its widest (the tree beside the file,
// FILEIDE); a phone only reads a file (mobile-files.spec.ts).
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { editableHost, gutterEdges, version } from './file-edit-fixture.ts';
import type { HostFile } from './file-edit-fixture.ts';

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const view = (page: Page) => explorer(page).locator('.file-view');
const editor = (page: Page, name: string) => view(page).getByRole('textbox', { name: `编辑 ${name}`, exact: true });
const layer = (page: Page) => view(page).locator('.file-editor-layer');
const unsaved = (page: Page) => view(page).getByRole('img', { name: '未保存' });
const saveButton = (page: Page) => view(page).getByRole('button', { name: /^(保存|正在保存…)$/ });

/** A file's tab; one with unsaved edits is named with its mark (「a.txt 未保存」). */
const literal = (text: string) => text.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
const tab = (page: Page, name: string) => explorer(page).getByRole('tab', { name: new RegExp(`^${literal(name)}( 未保存)?$`) });

/** Opens a file from the tree: the tree's own tab first in one column, the tree beside the file in two. */
async function open(page: Page, name: string) {
  const treeTab = explorer(page).getByRole('tab', { name: 'work', exact: true });
  if (await treeTab.count()) await treeTab.click();
  await explorer(page).getByRole('navigation', { name: '项目文件树' }).getByRole('button', { name, exact: true }).click();
  await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
}

/** Drags the right panel's handle all the way left: the panel at its widest shows the tree beside the file. */
async function widestPanel(page: Page) {
  const box = (await page.getByRole('separator', { name: '调整右栏宽度', exact: true }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(0, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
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

for (const width of [1280, 1440]) for (const split of [false, true]) test.describe(`${width}px ${split ? 'two columns' : 'one column'}`, () => {
  let files: Record<string, HostFile>;
  let saves: Awaited<ReturnType<typeof editableHost>>;
  test.use({ viewport: { width, height: 900 } });
  test.describe.configure({ timeout: 30_000 });
  test.beforeEach(async ({ page, request }) => {
    // The one-column cases keep the panel at the pre-FILEIDE default width (389 px), below the two-column threshold;
    // the right panel now opens wide enough for two columns at 1280/1440 by default (file-ide.spec.ts).
    expect((await request.post('/__fixture/reset', { data: split ? {} : { clientState: { rightSidebarWidth: 389 } } })).ok()).toBe(true);
    files = hostFiles();
    saves = await editableHost(page, files);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
    await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
    if (split) await widestPanel(page);
    if (split) await expect(explorer(page)).toHaveAttribute('data-layout', 'split');
    else await expect(explorer(page)).not.toHaveAttribute('data-layout');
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
    // The textarea lies on the highlighted text in the same metrics, as large as the text: it never scrolls itself.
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
    // The highlighted layer follows each keystroke.
    expect(await layer(page).textContent()).toBe(`${after}\n`);
    await expect(view(page).locator('.file-code-gutter')).toHaveText('1\n2\n3\n4');
    await page.screenshot({ path: info.outputPath(`fileedit-${width}-${split ? 'split' : 'single'}-unsaved.png`), animations: 'disabled' });
    await page.keyboard.press('Control+s');
    await expect(unsaved(page)).toHaveCount(0);
    await expect(view(page).getByText('已保存', { exact: true })).toBeVisible();
    expect(saves).toEqual([{ path: 'app.ts', text: after, match: `"${version(before)}"`, status: 200 }]);
    expect(files['app.ts'].text).toBe(after);
    await expect(saveButton(page)).toBeDisabled();
    await expect(input).toBeFocused();

    await explorer(page).getByRole('button', { name: '关闭 app.ts', exact: true }).click();
    await open(page, 'app.ts');
    await expect(editor(page, 'app.ts')).toHaveValue(after);
    await page.screenshot({ path: info.outputPath(`fileedit-${width}-${split ? 'split' : 'single'}-saved.png`), animations: 'disabled' });
  });

  test('Tab and Shift+Tab indent, Enter keeps the indentation, undo is the browser\'s, Esc then Tab leaves', async ({ page }) => {
    await open(page, 'app.ts');
    const input = editor(page, 'app.ts');
    await input.focus();
    // On 「  return 42;」: the file indents by two spaces.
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
    // Esc keeps the panel open and the focus; Tab then leaves the editor.
    await page.keyboard.press('Escape');
    await expect(explorer(page)).toBeVisible();
    await expect(input).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(input).not.toBeFocused();
    await expect(input).toHaveValue('export function answer() {\n  return 42;\n  x;\n}\n');
  });

  test('the file view scrolls to keep the caret in sight, down and sideways, never under the line numbers', async ({ page }) => {
    await open(page, 'long.ts');
    const input = editor(page, 'long.ts');
    const body = view(page).locator('.file-view-body');
    await input.focus();
    // Focused, the field wider than the view (its last line) still starts right of the numbers.
    let edges = await gutterEdges(view(page), 1);
    expect(edges.text).toBeGreaterThanOrEqual(edges.gutter);
    expect(edges.caret).toBeGreaterThanOrEqual(edges.gutter);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('End');
    await page.keyboard.type(';');
    await expect.poll(() => body.evaluate(element => [element.scrollTop > 0, element.scrollLeft > 0])).toEqual([true, true]);
    // The caret's line is on screen: its number in the gutter, and the typed character at its end.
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
    // The long line scrolled sideways passes under the numbers, which stay on top; Home brings its start back beside them.
    edges = await gutterEdges(view(page), 201);
    expect(edges.onTop).toBe('gutter');
    expect(edges.rows).toBe(202);
    await page.keyboard.press('Home');
    await expect.poll(async () => { const { text, gutter } = await gutterEdges(view(page), 201); return text >= gutter; }).toBe(true);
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
    // The agent writes the file meanwhile.
    files['notes.md'].text = '# 发布清单\n\n- 别处的改动\n';
    await page.keyboard.press('Control+s');
    const conflict = view(page).getByRole('alert').filter({ hasText: '文件已在别处改动' });
    await expect(conflict).toBeVisible();
    await expect(unsaved(page)).toBeVisible();
    expect(saves.at(-1)?.status).toBe(412);
    expect(files['notes.md'].text).toBe('# 发布清单\n\n- 别处的改动\n');
    await page.screenshot({ path: info.outputPath(`fileedit-${width}-${split ? 'split' : 'single'}-conflict.png`), animations: 'disabled' });
    await conflict.getByRole('button', { name: '仍然覆盖', exact: true }).click();
    await expect(conflict).toHaveCount(0);
    await expect(unsaved(page)).toHaveCount(0);
    expect(saves.at(-1)).toMatchObject({ match: '*', status: 200 });
    expect(files['notes.md'].text).toBe('# 发布清单\n\n- 核对升级章节\n- 我的改动');
    // The rendered preview follows the saved text.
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
    const close = explorer(page).getByRole('button', { name: '关闭 a.txt', exact: true });
    const ask = page.getByRole('dialog', { name: '关闭 a.txt？' });
    await close.click();
    await expect(ask).toContainText('a.txt 有未保存的改动');
    await page.screenshot({ path: info.outputPath(`fileedit-${width}-${split ? 'split' : 'single'}-close-ask.png`), animations: 'disabled' });
    await ask.getByRole('button', { name: '取消', exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(editor(page, 'a.txt')).toHaveValue('alpha\nx');
    // 不保存: the tab goes with its edit; the file opens again as the host has it.
    await close.click();
    await ask.getByRole('button', { name: '不保存', exact: true }).click();
    await expect(tab(page, 'a.txt')).toHaveCount(0);
    await open(page, 'a.txt');
    await expect(editor(page, 'a.txt')).toHaveValue('alpha\n');
    await expect(tab(page, 'a.txt').getByRole('img', { name: '未保存' })).toHaveCount(0);
    expect(saves).toEqual([]);
    // 保存: saved, then closed.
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

  test('Ctrl+S on the tabs saves the shown file; another session keeps the edit and says so', async ({ page }) => {
    await open(page, 'b.txt');
    await editor(page, 'b.txt').focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('1');
    await tab(page, 'b.txt').focus();
    await page.keyboard.press('Control+s');
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toHaveCount(0);
    expect(files['b.txt'].text).toBe('beta\n1');

    await editor(page, 'b.txt').focus();
    await page.keyboard.type('2');
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toBeVisible();
    const sessions = page.getByRole('complementary', { name: '会话导航' });
    await sessions.getByRole('button', { name: 'Claude 历史' }).click();
    await expect(page.getByText('「work」里有 1 个文件的改动未保存：已保留，回到该会话的文件栏即可保存。')).toBeVisible();
    await expect(tab(page, 'b.txt')).toHaveCount(0);
    await sessions.getByRole('button', { name: 'Pi 历史' }).click();
    await expect(tab(page, 'b.txt').getByRole('img', { name: '未保存' })).toBeVisible();
    await tab(page, 'b.txt').click();
    await expect(editor(page, 'b.txt')).toHaveValue('beta\n12');
    expect(files['b.txt'].text).toBe('beta\n1');
  });
});
