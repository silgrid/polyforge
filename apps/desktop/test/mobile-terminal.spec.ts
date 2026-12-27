// carries: packages/ui/src/files/WorkspaceShell.tsx, packages/ui/src/files/workspace-shell.css, packages/ui/src/files/terminal-keys.ts, packages/ui/src/kit/SidePanelTabs.tsx, packages/ui/src/kit/side-panel-tabs.css, packages/ui/src/kit/terminal-themes.ts, apps/desktop/src/renderer/settings-view.css
// The Shell panel on a phone: geometry runs at each width, keyboard and stream state at 390; mounted by itself
// (workspace-shell-fixture.tsx) while the phone apps still hide its entry: the key bar and its sticky Ctrl and Alt,
// none of whose buttons takes the keyboard from the terminal; the long-press menu and its 「选择文字」 (the buffer as text
// a finger selects); 粘贴 through the app's readClipboard; A−/A+ in the 44 px tab bar; the 30-minute banner; a
// double-tapped word that does not eat the next composed word and a selection that outlives the
// keyboard opening and closing (defect B); 设置 › 终端 › 主题's previews and a tap on one.
// workspace-shell.spec.ts: the desktop, unchanged.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { CDPSession, Locator, Page } from '@playwright/test';
import { expectFinger } from './finger-target.ts';
import { selectWord, station, supported } from './workspace-shell-station.ts';
import type { Station } from './workspace-shell-station.ts';

test.describe.configure({ timeout: 60_000 });

const run = (f: Station) => f.shell.locator('.workspace-shell-run:not([hidden])');
const input = (f: Station) => run(f).locator('.xterm-helper-textarea');
const bar = (f: Station) => run(f).getByRole('toolbar', { name: '按键条' });
const key = (f: Station, name: string) => bar(f).getByRole('button', { name, exact: true });
/** The status line between the terminal and the key bar. */
const hint = (f: Station) => run(f).locator('.workspace-shell-hint');
const menu = (f: Station) => f.shell.getByRole('menu', { name: '终端菜单' });
const item = (f: Station, name: string) => menu(f).getByRole('menuitem', { name, exact: true });
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
/** 「选择文字」's view over the run, and its text. */
const snapshot = (f: Station) => run(f).getByRole('region', { name: '选择文字' });
const snapshotText = (f: Station) => snapshot(f).locator('pre');
/** A phone app's back button or gesture (workspace-shell-fixture.tsx hands it to mobile-shell.ts handleBack). */
const back = (page: Page) => page.evaluate(() => (window as unknown as { shellFixtureBack: () => boolean }).shellFixtureBack());

/** Runs `text` as a command and waits until the host has its Enter: what is sent after is the next key's. */
async function typed(f: Station, text: string) {
  const before = f.inputs().length;
  await f.command(text);
  await expect.poll(() => f.inputs().slice(before).at(-1)).toBe('\r');
}

async function connect(page: Page, f: Station) {
  await page.getByRole('button', { name: '连接' }).click();
  await expect(f.status).toHaveText('已连接');
  await expect(input(f)).toBeFocused();
}

/** A finger held on `target` at `position` for 700 ms, as the browser delivers it (touch, no mouse). */
async function longPress(page: Page, target: Locator, position: { x: number; y: number }) {
  const box = (await target.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const point = { x: box.x + position.x, y: box.y + position.y };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await page.waitForTimeout(700);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** An IME composing `steps` one after another (as Gboard composes a word) and committing the last. */
async function compose(cdp: CDPSession, steps: string[]) {
  for (const text of steps) await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await cdp.send('Input.insertText', { text: steps.at(-1)! });
}

test('the key bar sends Esc, Tab, the arrows and | ~ / -, by the cursor key mode, and keeps the keyboard on the terminal @phone-390-only', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    await connect(page, f);
    await expect(bar(f).getByRole('button')).toHaveText(['Esc', 'Tab', 'Ctrl', 'Alt', '↑', '↓', '←', '→', '|', '~', '/', '-', '粘贴', '']);
    for (const button of await bar(f).getByRole('button').all()) await expectFinger(button, { box: 36, reach: 44, wide: 44, font: '14px' });
    const sent = f.inputs().length;
    for (const name of ['Esc', 'Tab', '上', '下', '右', '左', '|', '~', '/', '-']) await key(f, name).tap();
    await expect.poll(() => f.inputs().slice(sent)).toEqual(['\x1b', '\t', '\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '|', '~', '/', '-']);
    // No tap took the focus: the soft keyboard stays up.
    await expect(input(f)).toBeFocused();

    // An application in cursor key mode (less, vim) gets SS3 arrows.
    await page.keyboard.press('Control+U');
    await f.command("printf '\\033[?1h'; printf 'MODE_%s\\n' SET");
    await expect(f.screen).toContainText('MODE_SET');
    const before = f.inputs().length;
    await key(f, '上').tap();
    await expect.poll(() => f.inputs().slice(before)).toEqual(['\x1bOA']);
    await key(f, 'Ctrl').tap();
    await page.screenshot({ path: info.outputPath(`terminal-${page.viewportSize()!.width}-keybar.png`), animations: 'disabled' });
    await key(f, 'Ctrl').tap();

    // 「收起键盘」 lets the keyboard go; the keys still send, and 「打开键盘」 brings it back.
    await key(f, '收起键盘').tap();
    await expect(input(f)).not.toBeFocused();
    const hidden = f.inputs().length;
    await key(f, 'Esc').tap();
    await expect.poll(() => f.inputs().slice(hidden)).toEqual(['\x1b']);
    await expect(input(f)).not.toBeFocused();
    await key(f, '打开键盘').tap();
    await expect(input(f)).toBeFocused();
  } finally {
    await f.close();
  }
});

test('a sticky Ctrl or Alt applies to the next key only: a keyboard\'s key, typed text, a composed word or a bar key @phone-390-only', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  const cdp = await page.context().newCDPSession(page);
  try {
    await connect(page, f);
    await typed(f, 'sleep 30');
    await key(f, 'Ctrl').tap();
    await expect(key(f, 'Ctrl')).toHaveAttribute('aria-pressed', 'true');
    await expect(hint(f)).toHaveText('Ctrl 已按下，作用于下一个键');
    await expect(input(f)).toBeFocused();
    // A key with its own keydown (a hardware keyboard, the iPhone's soft keyboard).
    let sent = f.inputs().length;
    await page.keyboard.press('c');
    await expect.poll(() => f.inputs().slice(sent)).toEqual(['\x03']);
    await expect(key(f, 'Ctrl')).toHaveAttribute('aria-pressed', 'false');
    await expect(hint(f)).toHaveText('已发送 Ctrl+C');
    await f.command("printf 'AFTER_%s\\n' CTRL");
    await expect(f.screen).toContainText('AFTER_CTRL');

    // Typed text without a keydown of its own (a soft keyboard's insertText): its first character takes the modifier.
    await key(f, 'Ctrl').tap();
    sent = f.inputs().length;
    await page.keyboard.insertText('u');
    await expect.poll(() => f.inputs().slice(sent)).toEqual(['\x15']);
    await expect(key(f, 'Ctrl')).toHaveAttribute('aria-pressed', 'false');

    // A composed word (Gboard composes even one letter): Ctrl+C goes at the first letter, the committed word without it.
    await typed(f, 'sleep 30');
    await key(f, 'Ctrl').tap();
    sent = f.inputs().length;
    await cdp.send('Input.imeSetComposition', { text: 'c', selectionStart: 1, selectionEnd: 1 });
    await expect.poll(() => f.inputs().slice(sent)).toEqual(['\x03']);
    await cdp.send('Input.insertText', { text: 'c' });
    await f.command("printf 'AFTER_%s\\n' COMPOSED");
    await expect(f.screen).toContainText('AFTER_COMPOSED');
    expect(f.inputs().slice(sent).join('')).not.toContain('c\r');

    // Alt and Ctrl on the bar's own keys; tapping a modifier again lets it go.
    sent = f.inputs().length;
    await key(f, 'Alt').tap();
    await key(f, '左').tap();
    await key(f, 'Ctrl').tap();
    await key(f, '上').tap();
    await expect.poll(() => f.inputs().slice(sent)).toEqual(['\x1b[1;3D', '\x1b[1;5A']);
    await expect(hint(f)).toHaveText('已发送 Ctrl+↑');
    await key(f, 'Alt').tap();
    await key(f, 'Alt').tap();
    await expect(key(f, 'Alt')).toHaveAttribute('aria-pressed', 'false');
    sent = f.inputs().length;
    await page.keyboard.press('b');
    await expect.poll(() => f.inputs().slice(sent)).toEqual(['b']);
    await expect(input(f)).toBeFocused();
  } finally {
    await cdp.detach();
    await f.close();
  }
});

test('a long press opens the terminal menu at the finger: copy, paste, select all, copy what is shown, clear; the keyboard stays @phone-390-only', async ({ page, context }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await station(page);
  try {
    await connect(page, f);
    await f.command("printf 'MENU_%s\\n' ROW");
    await expect(f.screen).toContainText('MENU_ROW');
    await longPress(page, f.area, { x: 60, y: 60 });
    await expect(menu(f).getByRole('menuitem')).toHaveText(['复制', '粘贴', '全选', '复制全部可见内容', '选择文字', '清屏']);
    await expect(item(f, '复制')).toBeDisabled();
    await expect(input(f)).toBeFocused();
    await page.screenshot({ path: info.outputPath(`terminal-${page.viewportSize()!.width}-menu.png`), animations: 'disabled' });
    for (const button of await menu(f).getByRole('menuitem').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // 全选, then 复制: the selection outlives the menu, and the keyboard never moved.
    await item(f, '全选').tap();
    await expect(menu(f)).toBeHidden();
    await expect(f.selection.first()).toBeVisible();
    await expect(input(f)).toBeFocused();
    await longPress(page, f.area, { x: 60, y: 60 });
    await item(f, '复制').tap();
    await expect.poll(() => clipboard(page)).toContain('MENU_ROW');
    await expect(hint(f)).toHaveText(/^已复制 \d+ 行$/);

    // 复制全部可见内容: the rows on the screen, trailing blanks dropped; a finger cannot drag a selection.
    await page.evaluate(() => navigator.clipboard.writeText('stale'));
    await longPress(page, f.area, { x: 60, y: 60 });
    await item(f, '复制全部可见内容').tap();
    await expect.poll(() => clipboard(page)).toContain('MENU_ROW');
    const shown = await clipboard(page);
    expect(shown).not.toMatch(/\n\s*$/);
    await expect(hint(f)).toHaveText(`已复制 ${shown.split('\n').length} 行`);
    await expect(input(f)).toBeFocused();

    // A tap elsewhere closes it.
    await longPress(page, f.area, { x: 60, y: 60 });
    await expect(menu(f)).toBeVisible();
    await page.getByRole('button', { name: '会话二' }).tap();
    await expect(menu(f)).toBeHidden();
  } finally {
    await f.close();
  }
});

test('「选择文字」 shows the whole buffer as a snapshot of plain text the system selects: 复制所选, 复制全部; back and 关闭 close it @phone-390-only', async ({ page, context }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await station(page);
  const long = `LONG_${'x'.repeat(150)}_END`;
  try {
    await connect(page, f);
    // More rows than the screen holds (the first ones go to the scrollback), and a line wider than the terminal: xterm
    // wraps it over several rows.
    await f.command("seq -f 'ROW_%02g' 1 60");
    await expect(f.screen).toContainText('ROW_60');
    await f.command("printf 'LONG_%s_END\\n' $(printf 'x%.0s' $(seq 1 150))");
    await expect(f.screen).toContainText('x_END');
    // A job that prints once the view is open (the trigger file appears): the view is a snapshot, without it.
    const trigger = join(f.root, 'snapshot-trigger');
    await f.command(`(while [ ! -e ${trigger} ]; do sleep 0.1; done; printf 'LATER_%s\\n' OUT) &`);

    await longPress(page, f.area, { x: 60, y: 60 });
    await item(f, '选择文字').tap();
    await expect(snapshot(f)).toBeVisible();
    await expect(menu(f)).toBeHidden();
    await expect(snapshot(f)).toContainText('快照');
    // The scrollback and the screen, the wrapped line whole; plain text the system selects (its handles, its 复制).
    await expect(snapshotText(f)).toContainText('ROW_01');
    await expect(snapshotText(f)).toContainText(long);
    expect(await snapshotText(f).evaluate(element => getComputedStyle(element).userSelect)).toBe('text');
    // It opens at the bottom, and the keyboard went: what is typed cannot reach the terminal under it.
    expect(await snapshotText(f).evaluate(element => element.scrollHeight > element.clientHeight
      && element.scrollTop + element.clientHeight >= element.scrollHeight - 2)).toBe(true);
    await expect(input(f)).not.toBeFocused();
    await writeFile(trigger, '');
    await expect(f.screen).toContainText('LATER_OUT');
    await expect(snapshotText(f)).not.toContainText('LATER_OUT');
    await page.screenshot({ path: info.outputPath(`terminal-${page.viewportSize()!.width}-select-text.png`), animations: 'disabled' });

    // 复制所选: what the finger selected, ROW_02 to ROW_04.
    await snapshotText(f).evaluate(element => {
      const node = element.firstChild!;
      const text = node.textContent!;
      getSelection()!.setBaseAndExtent(node, text.indexOf('ROW_02'), node, text.indexOf('ROW_04') + 'ROW_04'.length);
    });
    await snapshot(f).getByRole('button', { name: '复制所选', exact: true }).tap();
    await expect.poll(() => clipboard(page)).toBe('ROW_02\nROW_03\nROW_04');
    await expect(snapshot(f).locator('.workspace-shell-hint')).toHaveText('已复制 3 行');

    // 复制全部: the whole snapshot.
    await page.evaluate(() => navigator.clipboard.writeText('stale'));
    await snapshot(f).getByRole('button', { name: '复制全部', exact: true }).tap();
    await expect.poll(() => clipboard(page)).toContain('ROW_01');
    const all = await clipboard(page);
    expect(all).toBe(await snapshotText(f).textContent());
    expect(all).toContain(long);
    expect(all).not.toMatch(/\n\s*$/);
    await expect(snapshot(f).locator('.workspace-shell-hint')).toHaveText(`已复制 ${all.split('\n').length} 行`);

    // The back gesture closes it; the keyboard comes back, as the terminal had it when the view opened, and what is
    // typed goes to the terminal again.
    expect(await back(page)).toBe(true);
    await expect(snapshot(f)).toBeHidden();
    await expect(input(f)).toBeFocused();
    await page.keyboard.type("printf 'TYPED_%s\\n' AFTER");
    await page.keyboard.press('Enter');
    await expect(f.rows.locator(':scope > div').filter({ hasText: /^TYPED_AFTER\s*$/ })).toHaveCount(1);

    // With the keyboard down: a new snapshot (what came since is in it), 复制所选 with nothing selected says so, and
    // 关闭 leaves the keyboard down.
    await key(f, '收起键盘').tap();
    await expect(input(f)).not.toBeFocused();
    await longPress(page, f.area, { x: 60, y: 60 });
    await item(f, '选择文字').tap();
    await expect(snapshotText(f)).toContainText('LATER_OUT');
    await snapshot(f).getByRole('button', { name: '复制所选', exact: true }).tap();
    await expect(snapshot(f).locator('.workspace-shell-hint')).toHaveText('没有选中文字：先长按文字选中一段。');
    await snapshot(f).getByRole('button', { name: '关闭', exact: true }).tap();
    await expect(snapshot(f)).toBeHidden();
    await expect(input(f)).not.toBeFocused();
    await expect(f.screen).toContainText('LATER_OUT');
  } finally {
    await f.close();
  }
});

test('「选择文字」 shows the last 5000 rows of a longer buffer and says so; 复制全部 still copies the whole buffer @phone-390-only', async ({ page, context }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  test.setTimeout(90_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await station(page);
  try {
    await connect(page, f);
    // 6000 rows, within the default scrollback (10 000): a view of them all would lay out every one (B19).
    await f.command("seq -f 'ROW_%04g' 1 6000");
    await expect(f.screen).toContainText('ROW_6000');
    await longPress(page, f.area, { x: 60, y: 60 });
    await item(f, '选择文字').tap();
    await expect(snapshot(f)).toBeVisible();
    await expect(snapshot(f).getByRole('note')).toHaveText(/^只显示最后 5000 行（共 \d+ 行），「复制全部」复制全部内容。$/);
    const shown = (await snapshotText(f).textContent())!.split('\n');
    expect(shown).toHaveLength(5000);
    await expect(snapshotText(f)).toContainText('ROW_6000');
    await expect(snapshotText(f)).not.toContainText('ROW_0001');
    await snapshot(f).getByRole('button', { name: '复制全部', exact: true }).tap();
    await expect.poll(() => clipboard(page)).toContain('ROW_0001\nROW_0002');
    expect(await clipboard(page)).toContain('ROW_6000');
  } finally {
    await f.close();
  }
});

test('a double-tapped word no longer eats the next composed word (defect A) @phone-390-only', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  const cdp = await page.context().newCDPSession(page);
  try {
    await connect(page, f);
    await f.command("printf 'alpha-%s\\n' one");
    await expect(f.rows.locator(':scope > div').filter({ hasText: /^alpha-one\s*$/ })).toHaveCount(1);
    // xterm puts a selection on Linux (Android included) into its input field, selected, for the primary selection.
    await selectWord(page, f, 'alpha-one');
    await expect(input(f)).toBeFocused();
    const sent = f.inputs().length;
    await compose(cdp, ['e', 'ec', 'ech', 'echo']);
    await compose(cdp, [' ']);
    await compose(cdp, ['o', 'ok']);
    await page.keyboard.press('Enter');
    await expect.poll(() => f.inputs().slice(sent).join('')).toBe('echo ok\r');
    await expect(f.rows.locator(':scope > div').filter({ hasText: /^ok\s*$/ })).toHaveCount(1);
  } finally {
    await cdp.detach();
    await f.close();
  }
});

test('a selection outlives the keyboard opening and closing, and is copied after (defect B) @phone-390-only', async ({ page, context }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await station(page);
  const width = page.viewportSize()!.width;
  try {
    await connect(page, f);
    await f.command("printf 'KEEP_%s\\n' ME");
    await selectWord(page, f, 'KEEP_ME');
    const rows = f.sizes().at(-1)!.rows;
    // The keyboard opens: the Android app shrinks the page by its height (adjustResize), the terminal loses rows.
    await page.setViewportSize({ width, height: 480 });
    await expect.poll(() => f.sizes().at(-1)!.rows).toBeLessThan(rows);
    await expect(f.selection.first()).toBeVisible();
    // It closes again.
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => f.sizes().at(-1)!.rows).toBe(rows);
    await expect(f.selection.first()).toBeVisible();
    await longPress(page, f.area, { x: 60, y: 60 });
    await item(f, '复制').tap();
    await expect.poll(() => clipboard(page)).toBe('KEEP_ME');
  } finally {
    await f.close();
  }
});

test('粘贴 reads the clipboard through the phone app; without the app and the browser\'s read it names the keyboard\'s own clipboard @phone-390-only', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  // The app's bridge (M-BRIDGE's readClipboard), as the Android app of dev.30 offers it.
  await page.addInitScript(() => {
    const reads: string[] = [];
    Object.assign(window, { __reads: reads, polyforgeClient: { async readClipboard() {
      reads.push('read');
      return { text: 'FROM_APP', truncated: false };
    } } });
    Clipboard.prototype.readText = () => Promise.reject(new DOMException('Read permission denied.', 'NotAllowedError'));
  });
  const f = await station(page);
  try {
    await connect(page, f);
    await page.keyboard.type('echo ');
    await key(f, '粘贴').tap();
    await expect(f.screen).toContainText('echo FROM_APP');
    await page.keyboard.press('Enter');
    await expect(f.rows.locator(':scope > div').filter({ hasText: /^FROM_APP\s*$/ })).toHaveCount(1);
    expect(await page.evaluate(() => (window as unknown as { __reads: string[] }).__reads.length)).toBe(1);
    await expect(input(f)).toBeFocused();

    // An app without readClipboard (before dev.30), and a browser that refuses the read: the keyboard's clipboard.
    await page.evaluate(() => { delete (window as { polyforgeClient?: unknown }).polyforgeClient; });
    const sent = f.inputs().length;
    await longPress(page, f.area, { x: 60, y: 60 });
    await expect(item(f, '粘贴')).toBeEnabled();
    await item(f, '粘贴').tap();
    await expect(run(f).getByRole('alert')).toHaveText('无法读取剪贴板，请用输入法自带的剪贴板粘贴。');
    expect(f.inputs().slice(sent)).toEqual([]);
  } finally {
    await f.close();
  }
});

test('A−/A+ in the 44 px tab bar resize this panel\'s text between 10 and 20 px, naming size and columns, without saving it @phone-390-only', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    await connect(page, f);
    expect((await f.shell.locator('.side-tabs-head').boundingBox())!.height).toBe(44);
    for (const name of ['新建终端', '缩小字号', '放大字号', '关闭终端栏']) {
      expect((await f.shell.getByRole('button', { name, exact: true }).boundingBox())!.height, name).toBeGreaterThanOrEqual(44);
    }
    const before = f.sizes().at(-1)!;
    await f.shell.getByRole('button', { name: '放大字号' }).tap();
    await expect.poll(() => f.sizes().at(-1)!.cols).toBeLessThan(before.cols);
    await expect(hint(f)).toHaveText(`字号 14 · 约 ${f.sizes().at(-1)!.cols} 列`);
    await expect.poll(() => f.rows.evaluate(rows => getComputedStyle(rows).fontSize)).toBe('14px');
    await expect(input(f)).toBeFocused();
    for (let i = 0; i < 4; i++) await f.shell.getByRole('button', { name: '缩小字号' }).tap();
    await expect(hint(f)).toHaveText(/^字号 10 · 约 \d+ 列$/);
    await expect(f.shell.getByRole('button', { name: '缩小字号' })).toBeDisabled();
    // Only this display: the host's preferences keep their size.
    const state = await page.evaluate(async () => (await (await fetch('/api/client-state')).json()).state);
    expect(state?.terminalFontSize ?? 13).toBe(13);
  } finally {
    await f.close();
  }
});

test('a dropped stream shows 「已断开 · 30 分钟内重新连上可接着用」 and 「重新连接」 attaches it again at once @phone-390-only', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  const attaches = () => f.requests.filter(([action, body]) => action === 'shell' && body.type === 'attach');
  try {
    await connect(page, f);
    await f.command("printf 'BEFORE_%s\\n' DROP");
    await expect(f.screen).toContainText('BEFORE_DROP');
    // The host refuses the attaches for a while: the page tries again after 0.25, 1, 2, 4 s ….
    let refuse = true;
    await page.route(/\/api\/stream\/[\w-]+\/shell$/, route => refuse && route.request().postDataJSON().type === 'attach' ? route.abort() : route.continue());
    expect(f.dropStreams()).toBe(1);
    await expect(f.status).toHaveText('已断开 · 30 分钟内重新连上可接着用');
    await expect(f.tab(1).locator('.workspace-shell-dot')).toHaveAttribute('data-status', 'connecting');
    await page.screenshot({ path: info.outputPath(`terminal-${page.viewportSize()!.width}-lost.png`), animations: 'disabled' });
    // Past the third try the next one is 4 s away; 「重新连接」 does not wait for it.
    await expect.poll(() => attaches().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    refuse = false;
    await run(f).getByRole('button', { name: '重新连接' }).tap();
    await expect(f.status).toHaveText('已连接', { timeout: 3_000 });
    await f.command("printf 'AFTER_%s\\n' DROP");
    await expect(f.screen).toContainText('AFTER_DROP');
  } finally {
    await f.close();
  }
});

test('设置 › 终端 › 主题 on a phone: the previews run under the label, two or more to a row, and a tap repaints the terminal', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    await connect(page, f);
    await page.getByRole('button', { name: '设置', exact: true }).tap();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    const themes = settings.getByRole('group', { name: /^主题/ });
    await themes.scrollIntoViewIfNeeded();
    // Across the row under its label, with room for at least two previews side by side, each a finger's height.
    const row = (await themes.boundingBox())!;
    const options = themes.locator('.pf-terminal-theme-options');
    const grid = (await options.boundingBox())!;
    const label = (await themes.locator('xpath=..').locator('.pf-set-row-label').boundingBox())!;
    expect(grid.y).toBeGreaterThanOrEqual(label.y + label.height - 1);
    expect(grid.width).toBeGreaterThan(row.width * 0.9);
    const previews = await options.locator('.pf-terminal-theme-preview').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect())
      .map(({ top, height, width }) => ({ top: Math.round(top), height, width })));
    expect(previews).toHaveLength(10);
    expect(previews[1].top).toBe(previews[0].top);
    for (const preview of previews) expect(preview.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath('phone-terminal-themes.png') });
    // The previews' text is 11px or more (ui-type.spec.ts) and every line fits its preview: nothing is cut off.
    expect(await themes.locator('.pf-terminal-theme-preview > span').evaluateAll(lines =>
      lines.filter(line => parseFloat(getComputedStyle(line).fontSize) < 11 || line.scrollWidth > line.clientWidth).length)).toBe(0);
    await themes.getByText('Nord', { exact: true }).tap();
    await expect(themes.getByRole('radio', { name: 'Nord', exact: true })).toBeChecked();
    await expect(themes.getByRole('status', { name: '已保存' })).toBeVisible();
    await expect.poll(() => f.rows.evaluate(rows => getComputedStyle(rows).color)).toBe('rgb(216, 222, 233)');
    await expect.poll(() => f.shell.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgb(46, 52, 64)');
    await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/client-state')).json()).state.terminalTheme)).toBe('nord');
  } finally {
    await f.close();
  }
});
