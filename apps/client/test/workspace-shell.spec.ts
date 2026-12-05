// carries: apps/client/src/renderer/WorkspaceShell.tsx apps/client/src/renderer/workspace-shell.css apps/workstation/service/workspace-shell.ts apps/workstation/service/event-stream.ts apps/client/src/shared/page-stream.ts apps/client/src/renderer/settings/SettingsVersionPopover.tsx apps/client/src/renderer/settings/SettingsInterface.tsx apps/client/src/renderer/shell-preferences.ts apps/client/src/renderer/clipboard.ts apps/workstation/service/client-state.ts apps/client/src/renderer/terminal-themes.ts apps/client/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { selectWord, station, supported } from './workspace-shell-station.ts';
import type { Station } from './workspace-shell-station.ts';

test('the terminal panel starts a terminal in the workspace root when shown; tabs run side by side and keep running while hidden or another session is selected', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    await expect(f.shell).toBeVisible();
    await expect(f.shell.getByText('连接主机后可使用终端。')).toBeVisible();
    expect(f.requests).toEqual([]);
    await page.getByRole('button', { name: '连接' }).click();
    // Shown and connected: 「终端 1」 starts by itself, in the workspace root (the open names no session); HOME is the
    // host's own.
    await expect(f.tab(1)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
    expect(f.opened().map(body => Object.keys(body).sort())).toEqual([['channel', 'cols', 'rows', 'type']]);
    await expect(f.tab(1)).toHaveAttribute('title', 'Fixture · 工作空间根目录 · 运行中');
    const where = `PWD=${f.root}| HOME=${f.home}|`;
    await f.command('printf \'PWD=%s| HOME=%s|\\n\' "$PWD" "$HOME"');
    await expect(f.screen).toContainText(where);

    // 「+」 starts another in the workspace root; each tab has its own terminal.
    await expect(f.shell.getByRole('button', { name: '新建终端', exact: true })).toHaveAttribute('title', '新建终端（工作空间根目录）');
    await f.shell.getByRole('button', { name: '新建终端', exact: true }).click();
    await expect(f.tab(2)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
    await f.command("printf 'SECOND_%s\\n' TAB");
    await expect(f.screen).toContainText('SECOND_TAB');
    await f.tab(1).click();
    await expect(f.screen).toContainText(where);
    await expect(f.screen).not.toContainText('SECOND_TAB');

    // Collapsing the panel or selecting another session leaves them running: nothing closes, nothing reopens.
    await f.shell.getByRole('button', { name: '关闭终端栏' }).click();
    await expect(f.shell).toBeHidden();
    await page.getByRole('button', { name: '会话二' }).click();
    await page.getByRole('button', { name: '打开终端' }).click();
    await expect(f.tab(1)).toHaveAttribute('aria-selected', 'true');
    await expect(f.screen).toContainText(where);
    expect(f.closes()).toEqual([]);
    expect(f.opened()).toHaveLength(2);

    // 「+」's menu starts one in the workspace root or in the selected session's directory.
    await f.shell.locator('summary[aria-label="新建终端的位置"]').click();
    await expect(f.shell.getByRole('menuitem')).toHaveText(['在工作空间根目录新建终端', '在会话目录新建终端']);
    await f.shell.getByRole('menuitem', { name: '在会话目录新建终端' }).click();
    await expect(f.tab(3)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
    expect(f.opened().at(-1)?.session).toBe(f.ids.two);
    await f.command('pwd');
    await expect(f.screen).toContainText(f.second);

    // Four at most: 「+」 and the menu wait for a closed tab.
    await f.shell.getByRole('button', { name: '新建终端', exact: true }).click();
    await expect(f.tab(4)).toHaveAttribute('aria-selected', 'true');
    const add = f.shell.getByRole('button', { name: '新建终端', exact: true });
    await expect(add).toBeDisabled();
    await expect(add).toHaveAttribute('title', '每个页面最多 4 个终端');
    await f.shell.locator('summary[aria-label="新建终端的位置"]').click();
    await expect(f.shell.getByRole('menuitem', { name: '在会话目录新建终端' })).toBeDisabled();
    await page.screenshot({ path: info.outputPath('shell-four-tabs.png') });
    await page.keyboard.press('Escape');
    const fourth = f.opened().at(-1)!.channel;
    await f.shell.getByRole('button', { name: '关闭终端 4（结束其中的进程）' }).click();
    await expect.poll(() => f.closes()).toEqual([fourth]);
    await expect(f.tab(4)).toHaveCount(0);
    await expect(add).toBeEnabled();

    // An ended terminal keeps its tab until it is restarted, in the same place, on a new channel.
    await f.tab(3).click();
    await f.command('exit 7');
    await expect(f.status).toHaveText('终端已退出（7）。');
    await expect(f.tab(3).locator('.workspace-shell-dot')).toHaveAttribute('data-status', 'exited');
    await f.shell.getByRole('button', { name: '重新启动' }).click();
    await expect(f.status).toHaveText('已连接');
    expect(f.opened().at(-1)?.session).toBe(f.ids.two);
    expect(new Set(f.opened().map(body => body.channel)).size).toBe(f.opened().length);
    // Every terminal ran on the page's one event stream.
    expect(f.streams()).toBe(1);
  } finally {
    await f.close();
  }
});

test('a dropped stream: the terminal shows it is reconnecting, comes back with its output, and a reloaded page attaches it again', async ({ page, context }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  const attaches = () => f.requests.filter(([action, body]) => action === 'shell' && body.type === 'attach').map(([, body]) => body);
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await f.command("printf 'BEFORE_%s\\n' DROP");
    await expect(f.screen).toContainText('BEFORE_DROP');
    // Output the terminal writes while the page is offline waits on the host.
    await f.command("printf 'SLEEP_%s\\n' STARTED; sleep 2; printf 'DURING_%s\\n' DROP");
    await expect(f.screen).toContainText('SLEEP_STARTED');
    // The network goes: the page's stream is cut and nothing reaches the host until it is back.
    await context.setOffline(true);
    expect(f.dropStreams()).toBe(1);
    // The page's one connection bar says so (ConnectionBar.tsx, after 3 s); the panel only marks its tab.
    await expect(f.status).toHaveText('正在连接…');
    await expect(f.tab(1).locator('.workspace-shell-dot')).toHaveAttribute('aria-label', '正在重新连接');
    await expect(f.shell.getByText(/连接已断开|正在重新连接/)).toHaveCount(0);
    await expect(page.locator('.connection-bar')).toHaveText(/^网络断开，正在重连…/);
    await expect(page.locator('.connection-bar')).toHaveAttribute('data-sources', /\bterminal\b/);
    await page.screenshot({ path: info.outputPath('shell-reconnecting.png') });
    await context.setOffline(false);
    await expect(f.status).toHaveText('已连接', { timeout: 20_000 });
    await expect(page.locator('.connection-bar')).toHaveText('已重新连接');
    await expect(f.screen).toContainText('DURING_DROP');
    expect(attaches().at(-1)).toMatchObject({ type: 'attach', since: expect.any(Number) });
    expect(attaches().at(-1)!.since).toBeGreaterThan(0);
    // Nothing came twice, and the terminal takes input again.
    expect((await f.screen.textContent())!.match(/BEFORE_DROP/g)).toHaveLength(1);
    await f.command("printf 'AFTER_%s\\n' DROP");
    await expect(f.screen).toContainText('AFTER_DROP');
    expect(f.opened()).toHaveLength(1);

    // A reload keeps the terminal: the page attaches it again from the host's buffer instead of starting one.
    await page.reload();
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await expect(f.screen).toContainText('AFTER_DROP');
    expect(attaches().at(-1)).toMatchObject({ since: 0 });
    expect(f.opened()).toHaveLength(1);
    await f.command("printf 'RELOADED_%s\\n' PAGE");
    await expect(f.screen).toContainText('RELOADED_PAGE');
    // Closing the tab stops it at once, naming it on the host.
    const host = attaches().at(-1)!.terminal;
    await f.shell.getByRole('button', { name: '关闭终端 1（结束其中的进程）' }).click();
    await expect.poll(() => f.requests.filter(([action]) => action === 'close').at(-1)?.[1]).toMatchObject({ terminal: host });
    await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/workstation/terminals')).json()).running)).toBe(0);

    // A terminal the host no longer runs (a restarted host, or one detached more than 30 minutes) says so after a reload.
    await page.evaluate(() => sessionStorage.setItem('polyforge.workspace-shell.Fixture',
      JSON.stringify([{ n: 3, host: '00000000-0000-4000-8000-000000000000' }])));
    await page.reload();
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('终端已结束：主机已重启，或断开超过 30 分钟。');
    await expect(f.tab(3).locator('.workspace-shell-dot')).toHaveAttribute('data-status', 'exited');
    await f.shell.getByRole('button', { name: '重新启动' }).click();
    await expect(f.status).toHaveText('已连接');
    expect(f.opened()).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('an update asks before it closes the running terminals; closing the last tab leaves 「新建终端」', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  // The desktop client's bridge: each update notes how many terminals still ran when it started.
  await page.addInitScript(() => {
    const updates: number[] = [];
    Object.assign(window, { fixtureUpdates: updates, polyforgeLocalWorkstation: { async update() {
      const response = await fetch('/api/workstation/terminals');
      updates.push((await response.json()).running);
    } } });
  });
  const f = await station(page);
  const updates = () => page.evaluate(() => (window as unknown as { fixtureUpdates: number[] }).fixtureUpdates);
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await page.locator('nav button[aria-haspopup="dialog"]').click();
    const version = page.getByRole('dialog', { name: 'Bundle 版本' });
    await expect(version.getByRole('status')).toHaveText('可更新到 0.3.0-dev.20');
    // 「更新到 X」 asks first (K6), then the running terminals are named.
    const update = async () => {
      await version.getByRole('button', { name: '更新到 0.3.0-dev.20', exact: true }).click();
      await version.getByRole('button', { name: '确认更新', exact: true }).click();
    };
    await update();
    await expect(version.getByRole('alert')).toHaveText('有 1 个终端在运行，更新会关闭它们。');
    await page.screenshot({ path: info.outputPath('update-confirm.png') });
    // 取消 leaves them running and starts nothing.
    await version.getByRole('button', { name: '取消', exact: true }).click();
    await expect(version.getByRole('alert')).toHaveCount(0);
    expect(await updates()).toEqual([]);
    expect(f.requests.filter(([action]) => action === 'DELETE')).toEqual([]);
    await expect(f.status).toHaveText('已连接');

    await update();
    await version.getByRole('button', { name: '关闭终端并更新', exact: true }).click();
    // The host closed them before the update began.
    await expect.poll(updates).toEqual([0]);
    expect(f.requests.filter(([action]) => action === 'GET' || action === 'DELETE').map(([action]) => action)).toEqual(['GET', 'GET', 'DELETE', 'GET']);
    await expect(f.status).toHaveText('主机更新前已关闭终端。');
    await expect(f.tab(1).locator('.workspace-shell-dot')).toHaveAttribute('data-status', 'exited');
    // Nothing runs any more: the next update starts once confirmed.
    await update();
    await expect.poll(updates).toEqual([0, 0]);
    await expect(version.getByRole('alert')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // The last tab closed: no terminal starts by itself, even when the panel is shown again.
    await f.shell.getByRole('button', { name: '关闭终端 1（结束其中的进程）' }).click();
    await expect(f.shell.getByRole('tab')).toHaveCount(0);
    await f.shell.getByRole('button', { name: '关闭终端栏' }).click();
    await page.getByRole('button', { name: '打开终端' }).click();
    await expect(f.shell.getByText('没有打开的终端', { exact: false })).toBeVisible();
    expect(f.opened()).toHaveLength(1);
    await f.shell.locator('.workspace-shell-empty').getByRole('button', { name: '新建终端' }).click();
    await expect(f.tab(2)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
  } finally {
    await f.close();
  }
});

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test('the cursor shows and blinks under the page\'s CSP, and comes back when the panel is shown again', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    // xterm's rules reach the page although the CSP refuses its <style> elements: the cursor is a cell wide and blinks in
    // its colour, the rows keep their spaces and their monospace font.
    await expect(f.cursor).toHaveClass(/xterm-cursor-blink/);
    await expect(f.cursor).toHaveClass(/xterm-cursor-block/);
    // Polled like the colour below: the classes come with xterm's first render, the cell metrics (its dimension style and
    // letter spacing) may settle a frame later; without the styles bridged past the CSP the width stays 0 and this fails.
    await expect.poll(() => f.cursor.evaluate(cell => cell.getBoundingClientRect().width)).toBeGreaterThan(4);
    await expect.poll(() => f.cursor.evaluate(cell => getComputedStyle(cell).backgroundColor)).toBe('rgb(139, 186, 255)');
    expect(await f.rows.evaluate(rows => [getComputedStyle(rows).whiteSpace, getComputedStyle(rows).fontFamily]))
      .toEqual(['pre', 'ui-monospace, SFMono-Regular, Menlo, monospace']);
    await page.screenshot({ path: info.outputPath('cursor.png') });

    // Away, the cursor is an outline; shown again, the terminal takes the keyboard and its cursor blinks.
    await f.shell.getByRole('button', { name: '关闭终端栏' }).click();
    await page.getByRole('button', { name: '打开终端' }).click();
    await expect(f.shell.locator('.workspace-shell-run:not([hidden]) .xterm-helper-textarea')).toBeFocused();
    await expect(f.cursor).toHaveClass(/xterm-cursor-blink/);
    await f.command("printf 'TYPED_%s\\n' AFTER");
    await expect(f.screen).toContainText('TYPED_AFTER');
  } finally {
    await f.close();
  }
});

test('⌘C / Ctrl+C copy a selection, Ctrl+C without one interrupts, ⌘V / Ctrl+V paste, and the right-click menu copies, pastes, selects and clears', async ({ page, context }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await station(page);
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await f.command("printf 'COPY_%s\\n' ME");
    await expect(f.screen).toContainText('COPY_ME');

    // Ctrl+C copies the selection, sends nothing, and clears it, so the next Ctrl+C interrupts.
    await selectWord(page, f, 'COPY_ME');
    const sent = f.inputs().length;
    await page.keyboard.press('Control+C');
    await expect.poll(() => clipboard(page)).toBe('COPY_ME');
    await expect(f.selection).toHaveCount(0);
    // ⌘C copies as well and keeps the selection.
    await page.evaluate(() => navigator.clipboard.writeText('stale'));
    await selectWord(page, f, 'COPY_ME');
    await page.keyboard.press('Meta+C');
    await expect.poll(() => clipboard(page)).toBe('COPY_ME');
    await expect(f.selection.first()).toBeVisible();
    expect(f.inputs().slice(sent)).toEqual([]);

    // Without a selection Ctrl+C is the terminal's interrupt: the sleep ends at once.
    await f.area.click({ position: { x: 40, y: 200 } });
    await expect(f.selection).toHaveCount(0);
    await f.command('sleep 30');
    await page.keyboard.press('Control+C');
    await f.command("printf 'AFTER_%s\\n' INTERRUPT");
    await expect(f.screen).toContainText('AFTER_INTERRUPT');
    expect(f.inputs()).toContain('\u0003');

    // Ctrl+V pastes through the browser's paste event; the key itself is not sent.
    await page.evaluate(() => navigator.clipboard.writeText('PASTED_BY_KEY'));
    const before = f.inputs().length;
    await page.keyboard.type('echo ');
    await page.keyboard.press('Control+V');
    await page.keyboard.press('Enter');
    await expect(f.rows.locator(':scope > div').filter({ hasText: /^PASTED_BY_KEY\s*$/ })).toHaveCount(1);
    expect(f.inputs().slice(before).join('')).not.toContain('\u0016');

    // The right-click menu: 复制 waits for a selection, 全选 makes one of the whole history, 复制 copies it.
    const menu = f.shell.getByRole('menu', { name: '终端菜单' });
    await f.area.click({ button: 'right', position: { x: 60, y: 120 } });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText(['复制⌘C', '粘贴⌘V', '全选', '清屏'].map(text => text.replace('⌘', process.platform === 'darwin' ? '⌘' : 'Ctrl+')));
    await expect(menu.getByRole('menuitem', { name: '复制' })).toBeDisabled();
    await expect(menu.getByRole('menuitem', { name: '粘贴' })).toBeFocused();
    await page.screenshot({ path: info.outputPath('context-menu.png') });
    await menu.getByRole('menuitem', { name: '全选' }).click();
    await expect(menu).toBeHidden();
    await f.area.click({ button: 'right', position: { x: 60, y: 120 } });
    await menu.getByRole('menuitem', { name: '复制' }).click();
    await expect.poll(() => clipboard(page)).toContain('COPY_ME');
    expect(await clipboard(page)).toContain('AFTER_INTERRUPT');
    // Esc closes it back to the terminal.
    await f.area.click({ button: 'right', position: { x: 60, y: 120 } });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(f.shell.locator('.workspace-shell-run:not([hidden]) .xterm-helper-textarea')).toBeFocused();

    // 粘贴 reads the clipboard into the terminal.
    await page.evaluate(() => navigator.clipboard.writeText('PASTED_BY_MENU'));
    await f.area.click({ position: { x: 40, y: 200 } });
    await page.keyboard.type('echo ');
    await f.area.click({ button: 'right', position: { x: 60, y: 120 } });
    await menu.getByRole('menuitem', { name: '粘贴' }).click();
    await expect(f.screen).toContainText('echo PASTED_BY_MENU');
    await page.keyboard.press('Enter');
    await expect(f.rows.locator(':scope > div').filter({ hasText: /^PASTED_BY_MENU\s*$/ })).toHaveCount(1);

    // 清屏 clears the screen and the history; the prompt stays.
    await f.area.click({ button: 'right', position: { x: 60, y: 120 } });
    await menu.getByRole('menuitem', { name: '清屏' }).click();
    await expect(f.rows).not.toContainText('COPY_ME');
    await expect(f.rows).not.toContainText('PASTED_BY_MENU');
    await f.command("printf 'CLEARED_%s\\n' OK");
    await expect(f.screen).toContainText('CLEARED_OK');
  } finally {
    await f.close();
  }
});

test('outside a secure context ⌘C / Ctrl+C copy through the fallback, Ctrl+V still pastes, and the menu\'s 粘贴 names the keys', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  // As over plain HTTP on another address: no navigator.clipboard; what document.execCommand('copy') copies is kept.
  await page.addInitScript(() => {
    delete (Navigator.prototype as { clipboard?: unknown }).clipboard;
    Object.defineProperty(window, 'isSecureContext', { value: false });
    const copied: string[] = [];
    (window as unknown as { __copied: string[] }).__copied = copied;
    const exec = Document.prototype.execCommand;
    Document.prototype.execCommand = function (this: Document, command: string, ...rest: [boolean?, string?]) {
      const area = document.activeElement;
      if (command === 'copy' && area instanceof HTMLTextAreaElement) copied.push(area.value.slice(area.selectionStart, area.selectionEnd));
      return exec.call(this, command, ...rest);
    };
  });
  const f = await station(page);
  const copied = () => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
  try {
    expect(await page.evaluate(() => ['clipboard' in navigator, isSecureContext])).toEqual([false, false]);
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await f.command("printf 'PLAIN_%s\\n' HTTP");
    await selectWord(page, f, 'PLAIN_HTTP');
    await page.keyboard.press('Control+C');
    await expect.poll(copied).toEqual(['PLAIN_HTTP']);
    // The copy kept the keyboard in the terminal, and the browser's paste event carries what it copied.
    await page.keyboard.type('echo AGAIN_');
    await page.keyboard.press('Control+V');
    await page.keyboard.press('Enter');
    await expect(f.rows.locator(':scope > div').filter({ hasText: /^AGAIN_PLAIN_HTTP\s*$/ })).toHaveCount(1);

    await f.area.click({ button: 'right', position: { x: 60, y: 120 } });
    const paste = f.shell.getByRole('menu', { name: '终端菜单' }).getByRole('menuitem', { name: '粘贴' });
    await expect(paste).toBeDisabled();
    await expect(paste).toHaveAttribute('title', /请按 (⌘V|Ctrl\+V) 粘贴/);
  } finally {
    await f.close();
  }
});

test('the menu\'s 粘贴 reads the clipboard first and names the keys only when the read is refused', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  // As in a Mac app whose host sessions refuse every permission (0.3.0-dev.22 and before): navigator.clipboard is
  // there, readText rejects.
  await page.addInitScript(() => {
    const reads: string[] = [];
    (window as unknown as { __reads: string[] }).__reads = reads;
    Clipboard.prototype.readText = function () {
      reads.push('read');
      return Promise.reject(new DOMException('Read permission denied.', 'NotAllowedError'));
    };
  });
  const f = await station(page);
  const reads = () => page.evaluate(() => (window as unknown as { __reads: string[] }).__reads.length);
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await f.area.click({ position: { x: 40, y: 200 } });
    await page.keyboard.type('echo REFUSED_');
    await expect(f.screen).toContainText('echo REFUSED_');
    const sent = f.inputs().length;
    await f.area.click({ button: 'right', position: { x: 60, y: 120 } });
    const paste = f.shell.getByRole('menu', { name: '终端菜单' }).getByRole('menuitem', { name: '粘贴' });
    await expect(paste).toBeEnabled();
    await expect(paste).not.toHaveAttribute('title');
    expect(await reads()).toBe(0);
    await paste.click();
    // The read was tried, then the keys are named; nothing went to the terminal.
    await expect(f.shell.getByRole('alert')).toHaveText(/^浏览器不允许读取剪贴板，请按 (⌘V|Ctrl\+V) 粘贴。$/);
    expect(await reads()).toBe(1);
    expect(f.inputs().slice(sent)).toEqual([]);
  } finally {
    await f.close();
  }
});

/** Pastes `text` into the shown terminal the way the browser's paste event delivers it. */
async function pasteText(f: Station, text: string) {
  await f.shell.locator('.workspace-shell-run:not([hidden]) .xterm-helper-textarea').evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

test('a paste over the terminal\'s input cap is refused whole: nothing of it is sent, and the note says so', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    // The resize sent on ready is still queued when the paste comes (as on a loaded machine): its finishing later does
    // not take the note away.
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    let resized!: () => void;
    const resizeDone = new Promise<void>(resolve => { resized = resolve; });
    await page.route(/\/api\/stream\/[\w-]+\/shell$/, async route => {
      if (route.request().postDataJSON().type !== 'resize') return route.continue();
      await gate;
      await route.continue();
      resized();
    });
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    const sent = f.inputs().length;
    await pasteText(f, `echo ${'x'.repeat(70_000)}\necho SHOULD_NOT_RUN\n`);
    const note = f.shell.locator('.workspace-shell-run:not([hidden])').getByRole('alert');
    await expect(note).toHaveText('一次输入超过终端的输入上限（64 KB），未发送；请分段粘贴。');
    open();
    await resizeDone;
    await page.waitForTimeout(500);
    await expect(note).toHaveText('一次输入超过终端的输入上限（64 KB），未发送；请分段粘贴。');
    expect(f.inputs().slice(sent)).toEqual([]);
  } finally {
    await f.close();
  }
});

test('「终端输入队列已满」 goes away once the queue has drained', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    let gate: Promise<void> | undefined;
    await page.route(/\/api\/stream\/[\w-]+\/shell$/, async route => {
      if (route.request().postDataJSON().type === 'input') await gate;
      return route.continue();
    });
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    let open!: () => void;
    gate = new Promise(resolve => { open = resolve; });
    // Two pastes under the cap each, held by the host: the second one no longer fits the queue.
    await pasteText(f, `: ${'a'.repeat(40_000)}`);
    await pasteText(f, `: ${'b'.repeat(30_000)}`);
    const note = f.shell.locator('.workspace-shell-run:not([hidden])').getByRole('alert');
    await expect(note).toHaveText(/终端输入队列已满/);
    open();
    gate = undefined;
    await expect(note).toHaveCount(0);
  } finally {
    await f.close();
  }
});

test('设置 → 界面 → 终端: history, cursor and font apply to the running terminal at once, refit it, and are kept for the next page', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  // The first line of the terminal's history: Shift+PageUp, a page at a time, until the screen stops moving.
  const top = async () => {
    await f.shell.locator('.workspace-shell-run:not([hidden]) .xterm-helper-textarea').focus();
    let shown: string | undefined;
    for (let pages = 0; pages < 200; pages++) {
      await page.keyboard.press('Shift+PageUp');
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const first = (await f.rows.locator(':scope > div').first().textContent())?.trim();
      if (first === shown) break;
      shown = first;
    }
    return shown;
  };
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    // 10 000 lines by default: 3 000 lines leave the command at the top of the history.
    await f.command("seq -f 'LINE%g' 1 3000");
    await expect(f.screen).toContainText('LINE3000');
    expect(await top()).toContain('seq -f');

    await page.getByRole('button', { name: '设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '终端', exact: true }).click();
    const history = settings.getByRole('textbox', { name: '历史行数' });
    await expect(history).toHaveValue('10000');
    await expect(settings.getByRole('radio', { name: '方块' })).toBeChecked();
    await expect(settings.getByRole('switch', { name: '光标闪烁' })).toBeChecked();
    await expect(settings.getByRole('combobox', { name: '字体', exact: true })).toHaveValue('system');
    await expect(settings.getByRole('slider', { name: '字号' })).toHaveValue('13');
    await history.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('shell-settings.png') });

    // A value out of range is refused in place; 1 000 drops the oldest lines of the running terminal.
    await history.fill('500');
    await history.press('Enter');
    await expect(settings.getByRole('alert')).toHaveText('请填写 1000–100000 的整数。');
    await history.fill('1000');
    await history.press('Enter');
    await expect(settings.getByRole('status', { name: '已保存' })).toBeVisible();

    await settings.getByRole('radio', { name: '竖线' }).check();
    await settings.getByRole('switch', { name: '光标闪烁' }).uncheck();
    // A bigger size fits fewer columns: the host's terminal is resized at once.
    const before = f.sizes().at(-1)!;
    // 字号 is a slider (C10): it writes once it comes to rest.
    await settings.getByRole('slider', { name: '字号' }).fill('18');
    await expect.poll(() => f.sizes().at(-1)!.cols).toBeLessThan(before.cols);
    expect(f.sizes().at(-1)!.rows).toBeLessThan(before.rows);
    await expect.poll(() => f.rows.evaluate(rows => getComputedStyle(rows).fontSize)).toBe('18px');
    await settings.getByRole('combobox', { name: '字体', exact: true }).selectOption('menlo');
    await expect.poll(() => f.rows.evaluate(rows => getComputedStyle(rows).fontFamily)).toBe('Menlo, monospace');
    // A custom stack: one that could leave the style rule is refused; a font list is taken, ending in the monospace face.
    await settings.getByRole('combobox', { name: '字体', exact: true }).selectOption('custom');
    const custom = settings.getByRole('textbox', { name: '自定义字体' });
    await custom.fill('Iosevka; } body { display: none');
    await custom.press('Enter');
    await expect(settings.getByRole('alert')).toHaveText('只能填写字体名称（可加引号），多个用逗号分隔。');
    await custom.fill('"DejaVu Sans Mono", Menlo');
    await custom.press('Enter');
    await expect.poll(() => f.rows.evaluate(rows => getComputedStyle(rows).fontFamily)).toBe('"DejaVu Sans Mono", Menlo, monospace');
    await page.screenshot({ path: info.outputPath('shell-settings-changed.png') });
    await page.keyboard.press('Escape');
    await expect(settings).toBeHidden();

    // Typing brings the screen back from the history's top to the prompt.
    await f.command("printf 'BAR_%s\\n' CURSOR");
    await expect(f.screen).toContainText('BAR_CURSOR');
    await expect(f.cursor).toHaveClass(/xterm-cursor-bar/);
    await expect(f.cursor).not.toHaveClass(/xterm-cursor-blink/);
    const oldest = await top();
    expect(oldest).toMatch(/^LINE\d+$/);
    expect(Number(oldest!.slice(4))).toBeGreaterThan(1900);

    // Saved on the host: the next page reads them back, and its terminal starts with them.
    await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/client-state')).json()).state)).toMatchObject({
      terminalScrollback: 1000, terminalCursorStyle: 'bar', terminalCursorBlink: false, terminalFont: 'custom',
      terminalFontCustom: '"DejaVu Sans Mono", Menlo', terminalFontSize: 18,
    });
    await page.reload();
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await expect.poll(() => f.rows.evaluate(rows => [getComputedStyle(rows).fontSize, getComputedStyle(rows).fontFamily]))
      .toEqual(['18px', '"DejaVu Sans Mono", Menlo, monospace']);
    await expect(f.cursor).toHaveClass(/xterm-cursor-bar/);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '终端', exact: true }).click();
    await expect(settings.getByRole('textbox', { name: '历史行数' })).toHaveValue('1000');
    await expect(settings.getByRole('textbox', { name: '自定义字体' })).toHaveValue('"DejaVu Sans Mono", Menlo');
  } finally {
    await f.close();
  }
});

test('设置 → 界面 → 终端 → 主题: a palette repaints the running terminal and its panel at once, is kept for the next page, and 跟随界面 follows the page\'s theme', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  test.setTimeout(90_000);
  const f = await station(page);
  // The terminal's screen and text, the panel around it, and a word printed in ANSI red.
  const red = f.rows.locator('span', { hasText: 'RED_WORD' }).last();
  const colors = async () => ({
    screen: await f.shell.locator('.workspace-shell-run:not([hidden]) .xterm-scrollable-element').evaluate(node => getComputedStyle(node).backgroundColor),
    text: await f.rows.evaluate(rows => getComputedStyle(rows).color),
    panel: await f.shell.evaluate(node => getComputedStyle(node).backgroundColor),
    red: await red.evaluate(word => getComputedStyle(word).color),
  });
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const go = (name: string) => settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name, exact: true }).click();
  const themes = settings.getByRole('group', { name: /^主题/ });
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await f.command("printf '\\033[31m%s\\033[0m\\n' RED_WORD");
    await expect(f.screen).toContainText('RED_WORD');
    // 默认: the colours the terminal always had, xterm's own red.
    await expect.poll(colors).toEqual({ screen: 'rgb(23, 28, 36)', text: 'rgb(220, 224, 230)', panel: 'rgb(23, 28, 36)', red: 'rgb(204, 0, 0)' });

    await page.getByRole('button', { name: '设置', exact: true }).click();
    await go('终端');
    await expect(themes.getByRole('radio', { name: '默认', exact: true })).toBeChecked();
    await expect(themes.getByRole('radio')).toHaveCount(10);
    await themes.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('terminal-themes-settings.png') });
    // The previews' text is 11px or more (ui-type.spec.ts) and every line fits its preview: nothing is cut off.
    expect(await themes.locator('.pf-terminal-theme-preview > span').evaluateAll(lines =>
      lines.filter(line => parseFloat(getComputedStyle(line).fontSize) < 11 || line.scrollWidth > line.clientWidth).length)).toBe(0);
    await themes.getByText('Dracula', { exact: true }).click();
    await expect(themes.getByRole('status', { name: '已保存' })).toBeVisible();
    await expect.poll(colors).toEqual({ screen: 'rgb(40, 42, 54)', text: 'rgb(248, 248, 242)', panel: 'rgb(40, 42, 54)', red: 'rgb(255, 85, 85)' });
    await page.keyboard.press('Escape');
    await expect(settings).toBeHidden();
    await page.screenshot({ path: info.outputPath('terminal-dracula.png') });
    await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/client-state')).json()).state.terminalTheme)).toBe('dracula');

    // Saved on the host: the next page's terminal starts in it.
    await page.reload();
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await f.command("printf '\\033[31m%s\\033[0m\\n' RED_WORD");
    await expect(f.screen).toContainText('RED_WORD');
    await expect.poll(colors).toEqual({ screen: 'rgb(40, 42, 54)', text: 'rgb(248, 248, 242)', panel: 'rgb(40, 42, 54)', red: 'rgb(255, 85, 85)' });

    // 跟随界面: GitHub Light while the page is light (跟随系统 on a light system), 默认 once 外观 turns it dark.
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await go('终端');
    await expect(themes.getByRole('radio', { name: 'Dracula', exact: true })).toBeChecked();
    await themes.getByText('跟随界面', { exact: true }).click();
    await expect.poll(colors).toEqual({ screen: 'rgb(255, 255, 255)', text: 'rgb(31, 35, 40)', panel: 'rgb(255, 255, 255)', red: 'rgb(207, 34, 46)' });
    await page.keyboard.press('Escape');
    await page.screenshot({ path: info.outputPath('terminal-follow-light.png') });
    // The panel's own colours follow: an ended terminal's note and 重新启动 are drawn from the palette.
    await f.command('exit');
    const restart = f.shell.getByRole('button', { name: '重新启动' });
    await expect(restart).toBeVisible();
    expect(await restart.evaluate(button => getComputedStyle(button).color)).toBe('rgb(31, 35, 40)');
    await page.screenshot({ path: info.outputPath('terminal-follow-light-exited.png') });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await go('外观');
    await settings.getByText('深色', { exact: true }).click();
    await expect.poll(colors).toEqual({ screen: 'rgb(23, 28, 36)', text: 'rgb(220, 224, 230)', panel: 'rgb(23, 28, 36)', red: 'rgb(204, 0, 0)' });
    expect(await restart.evaluate(button => getComputedStyle(button).color)).toBe('rgb(226, 234, 247)');
    await go('终端');
    await page.keyboard.press('Escape');
    await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/client-state')).json()).state))
      .toMatchObject({ terminalTheme: 'follow', theme: 'dark' });
  } finally {
    await f.close();
  }
});
