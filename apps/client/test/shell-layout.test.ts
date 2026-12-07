// carries: apps/client/src/renderer/pane-layout.ts, apps/client/src/renderer/shell-preferences.ts, apps/client/src/renderer/client-state.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Session } from '../src/shared/contract.ts';
import { initialPaneLayout, listPanes, pageTab, reducePanes, restorePaneLayout, savePaneLayout } from '../src/renderer/pane-layout.ts';
import { decodeClientState } from '../src/renderer/client-state.ts';
import { defaultPreferences, fontStackProblem, mergePreferences, rangePreferences, scrollbackProblem, terminalFontFamily, uiScale } from '../src/renderer/shell-preferences.ts';

const row = (id: string): Session => ({ id, title: id, cwd: '/work', harness: 'pi', archived: false, workspace: null, general: false });
const rows = (...ids: string[]) => new Map(ids.map(id => [id, row(id)]));

test('a saved layout comes back with its splits, tabs and selection', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  layout = reducePanes(layout, { type: 'open', row: row('c') });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  const saved = JSON.parse(JSON.stringify(savePaneLayout(layout)));
  const restored = restorePaneLayout(saved, rows('a', 'b', 'c'))!;
  assert.deepEqual(savePaneLayout(restored), savePaneLayout(layout));
  assert.equal(restored.nextId, layout.nextId);
  const split = reducePanes(restored, { type: 'split', pane: restored.selected, axis: 'rows' });
  assert.equal(new Set(listPanes(split.tree).map(pane => pane.id)).size, 3);
});

test('replace puts a session in the place of a tab and selects it; without that tab it opens in the pane', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: row('c') });
  const tabs = (value: typeof layout) => listPanes(value.tree).map(pane => [pane.tabs.map(tab => tab.id), pane.active]);
  assert.deepEqual(tabs(layout), [[['a', 'b'], 'b'], [['c'], 'c']]);
  const replaced = reducePanes(layout, { type: 'replace', id: 'a', row: row('a2'), pane: layout.selected });
  assert.deepEqual(tabs(replaced), [[['a2', 'b'], 'a2'], [['c'], 'c']]);
  assert.equal(replaced.selected, 0);
  assert.equal(replaced.reveal, layout.reveal + 1);
  const reopened = reducePanes(replaced, { type: 'replace', id: 'gone', row: row('d'), pane: 1 });
  assert.deepEqual(tabs(reopened), [[['a2', 'b'], 'a2'], [['c', 'd'], 'd']]);
});

test('sessions that are gone are skipped and the selection falls back', () => {
  const saved = {
    tree: { kind: 'split', id: 2, axis: 'columns', ratio: 50, even: true,
      first: { kind: 'pane', id: 0, tabs: ['a', 'gone'], active: 'gone' },
      second: { kind: 'pane', id: 1, tabs: ['gone', 'a'], active: 'gone' } },
    selected: 7, nextId: 3,
  };
  const restored = restorePaneLayout(saved, rows('a'))!;
  const panes = listPanes(restored.tree);
  assert.deepEqual(panes.map(pane => [pane.tabs.map(tab => tab.id), pane.active]), [[['a'], 'a'], [[], undefined]]);
  assert.equal(restored.selected, 0);
});

// 网页 tabs (端口, PORTS polyforge#308): literal tabs here, so this file runs against a pane-layout.ts without them too.
const web = (port: number, path = '/', title = `端口 ${port}`) => ({ kind: 'web' as const, id: `web:${port}`, port, path, title });

test('a 网页 tab is saved as web:<port><path>, comes back where it was, and is one per port', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: web(5173, '/about?x=1') });
  layout = reducePanes(layout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: web(5173) });
  const [pane] = listPanes(layout.tree);
  assert.deepEqual(pane.tabs.map(tab => tab.id), ['a', 'web:5173']);
  assert.equal(pane.active, 'web:5173');
  const saved = JSON.parse(JSON.stringify(savePaneLayout(layout)));
  assert.deepEqual(saved.tree.tabs, ['a', 'web:5173/about?x=1']);
  // A dev.31 page looks each saved tab up as a session id: this one names none (session ids are [A-Za-z0-9_-]), so it
  // skips it (pane-layout.ts restorePaneLayout there) and keeps the rest.
  assert.equal(/^[A-Za-z0-9_-]+$/.test(saved.tree.tabs[1]), false);
  const restored = restorePaneLayout(saved, rows('a'))!;
  assert.deepEqual(listPanes(restored.tree)[0].tabs, [row('a'), web(5173, '/about?x=1')]);
  assert.equal(listPanes(restored.tree)[0].active, 'web:5173');
  // A list read refreshes sessions only.
  const refreshed = reducePanes(restored, { type: 'refresh', rows: new Map([['a', { ...row('a'), title: 'renamed' }]]) });
  assert.deepEqual(listPanes(refreshed.tree)[0].tabs.map(tab => tab.title), ['renamed', '端口 5173']);
});

test('a 网页 tab follows its page: path and title change in place; another host\'s path is ignored', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: web(8080) });
  layout = reducePanes(layout, { type: 'open', row: row('a') });
  const moved = reducePanes(layout, { type: 'web-page', id: 'web:8080', path: '/docs/', title: 'Docs' } as never);
  assert.deepEqual(listPanes(moved.tree)[0].tabs[0], web(8080, '/docs/', 'Docs'));
  assert.equal(listPanes(moved.tree)[0].active, 'a', 'the active tab stays');
  for (const path of ['//evil.test/', 'docs', '/a b', '/../5174/', '/%2e%2e/api/sessions']) {
    assert.equal(reducePanes(moved, { type: 'web-page', id: 'web:8080', path, title: 'x' } as never), moved, path);
  }
});

test('malformed 网页 entries are skipped like a gone session', () => {
  const saved = { tree: { kind: 'pane', id: 0, tabs: ['web:0/', 'web:70000/', 'web:5173', 'web:5173//evil.test/', 'web:5173/a b', 'web:5173/../5174/',
    'web:5173/%2e%2e/api/', 'web:3000/', 'web:3000/x'],
    active: 'web:0' }, selected: 0, nextId: 1 };
  const [pane] = listPanes(restorePaneLayout(saved, rows())!.tree);
  assert.deepEqual(pane.tabs, [web(3000)]);
  assert.equal(pane.active, 'web:3000');
});

test('a page tab (数据迁移, 重建环境) is one per page and workspace: opening it again brings it forward, nothing else', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: pageTab('migration', '/srv/ws/alpha') });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  const again = reducePanes(layout, { type: 'open', row: pageTab('migration', '/srv/ws/alpha'), pane: layout.selected });
  const tabs = (value: typeof layout) => listPanes(value.tree).map(pane => [pane.tabs.map(tab => tab.id), pane.active]);
  assert.deepEqual(tabs(again), [[['a', 'migration:/srv/ws/alpha', 'b'], 'migration:/srv/ws/alpha'], [[], undefined]]);
  assert.equal(again.selected, 0);
  // Another workspace, or 重建环境 of the same one, is a tab of its own.
  const more = reducePanes(reducePanes(again, { type: 'open', row: pageTab('rebuild', '/srv/ws/alpha') }), { type: 'open', row: pageTab('migration', '/srv/ws/beta') });
  assert.deepEqual(listPanes(more.tree)[0].tabs.map(tab => tab.title), ['a', '数据迁移 · alpha', 'b', '重建环境 · alpha', '数据迁移 · beta']);
  // The sidebar's names replace the path's last part; a list read leaves page tabs alone.
  const named = reducePanes(more, { type: 'page-names', names: new Map([['/srv/ws/alpha', 'Alpha 项目']]) });
  assert.deepEqual(listPanes(named.tree)[0].tabs.map(tab => tab.title), ['a', '数据迁移 · Alpha 项目', 'b', '重建环境 · Alpha 项目', '数据迁移 · beta']);
  assert.equal(reducePanes(named, { type: 'page-names', names: new Map([['/srv/ws/alpha', 'Alpha 项目']]) }), named);
  const refreshed = reducePanes(named, { type: 'refresh', rows: rows('a', 'b') });
  assert.deepEqual(listPanes(refreshed.tree)[0].tabs.filter(tab => 'kind' in tab), listPanes(named.tree)[0].tabs.filter(tab => 'kind' in tab));
});

test('a tab opened after another goes right beside it; one already open stays where it is', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: pageTab('migration', '/srv/ws/alpha') });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  layout = reducePanes(layout, { type: 'open', row: row('c'), after: 'migration:/srv/ws/alpha' });
  layout = reducePanes(layout, { type: 'open', row: row('a'), after: 'migration:/srv/ws/alpha' });
  layout = reducePanes(layout, { type: 'open', row: row('d'), after: 'gone' });
  assert.deepEqual(listPanes(layout.tree)[0].tabs.map(tab => tab.id), ['a', 'migration:/srv/ws/alpha', 'c', 'b', 'd']);
});

test('a page tab is saved as its id and comes back with the tab; an older page skips it, as it names no session', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: pageTab('migration', '/srv/ws/my space', 'mine') });
  layout = reducePanes(layout, { type: 'open', row: pageTab('rebuild', '/srv/ws/b') });
  const saved = JSON.parse(JSON.stringify(savePaneLayout(layout)));
  assert.deepEqual(saved.tree.tabs, ['a', 'migration:/srv/ws/my space', 'rebuild:/srv/ws/b']);
  assert.equal(saved.tree.active, 'rebuild:/srv/ws/b');
  for (const id of saved.tree.tabs.slice(1)) assert.equal(/^[A-Za-z0-9_-]+$/.test(id), false, id);
  const [pane] = listPanes(restorePaneLayout(saved, rows('a'))!.tree);
  assert.deepEqual(pane.tabs, [row('a'), pageTab('migration', '/srv/ws/my space'), pageTab('rebuild', '/srv/ws/b')]);
  assert.equal(pane.active, 'rebuild:/srv/ws/b');
  // Malformed ones are skipped like a gone session; a page tab twice is kept once.
  const odd = { tree: { kind: 'pane', id: 0, tabs: ['migration:relative', 'migration:', 'export:/srv/ws/b', 'rebuild:/srv/ws/b', 'rebuild:/srv/ws/b',
    `migration:/${'x'.repeat(4_096)}`, 'migration:/a\nb'], active: 'export:/srv/ws/b' }, selected: 0, nextId: 1 };
  const [kept] = listPanes(restorePaneLayout(odd, rows())!.tree);
  assert.deepEqual(kept.tabs.map(tab => tab.id), ['rebuild:/srv/ws/b']);
  assert.equal(kept.active, 'rebuild:/srv/ws/b');
});

test('malformed or oversized layouts are ignored', () => {
  const pane = (id: number) => ({ kind: 'pane', id, tabs: [] });
  const split = (id: number, first: object, second: object) => ({ kind: 'split', id, axis: 'rows', ratio: 50, even: true, first, second });
  for (const tree of [null, 'pane', { kind: 'pane', id: -1, tabs: [] }, { kind: 'pane', id: 0 },
    split(1, pane(0), pane(0)), { ...split(1, pane(0), pane(2)), ratio: 95 },
    split(1, pane(0), split(3, pane(2), split(5, pane(4), split(7, pane(6), pane(8)))))]) {
    assert.equal(restorePaneLayout({ tree, selected: 0, nextId: 1 }, rows()), undefined);
  }
  assert.equal(restorePaneLayout(undefined, rows()), undefined);
});

test('preferences keep known values only', () => {
  assert.deepEqual(mergePreferences(defaultPreferences, { chatFontSize: '18', chatContentWidth: 'wide', compact: 'yes', paneMinWidth: '1200' }),
    { ...defaultPreferences, chatFontSize: '18', paneMinWidth: '1200' });
  assert.deepEqual(mergePreferences(defaultPreferences, null), defaultPreferences);
  assert.deepEqual(mergePreferences(defaultPreferences, { chatSendKey: 'modifier', compact: true }),
    { ...defaultPreferences, chatSendKey: 'modifier', compact: true });  // 显示思考过程: on unless turned off.
  assert.equal(defaultPreferences.chatShowThinking, true);
  assert.deepEqual(mergePreferences(defaultPreferences, { chatShowThinking: false }), { ...defaultPreferences, chatShowThinking: false });
  assert.deepEqual(mergePreferences(defaultPreferences, { chatShowThinking: 'no' }), defaultPreferences);
});

// Owner 12-05: 600–1980 px (it was 280–640). A value saved before reads as the default 640 when it is under 600 (no
// carrying over: plan Q-D); one an older client cannot read (over 640) reads there as its default the same way.
test('the pane minimum width keeps whole 10 px steps from 600 to 1980; an older value under 600 reads as the default', () => {
  assert.deepEqual(rangePreferences.paneMinWidth, { min: 600, max: 1980, step: 10 });
  for (const value of ['600', '640', '1250', '1980']) {
    assert.equal(mergePreferences(defaultPreferences, { paneMinWidth: value }).paneMinWidth, value);
  }
  for (const value of ['280', '380', '590', '1990', '1255', '1250.0', ' 1250', '', 1250, null]) {
    assert.equal(mergePreferences(defaultPreferences, { paneMinWidth: value }).paneMinWidth, '640');
  }
});

test('the chat font size keeps whole px from 12 to 24, as pi-web\'s slider; a saved preset reads as it is', () => {
  for (const value of ['12', '13', '14', '16', '17', '18', '20', '24']) {
    assert.equal(mergePreferences(defaultPreferences, { chatFontSize: value }).chatFontSize, value);
  }
  for (const value of ['11', '25', '0', '14.5', '14.0', ' 14', '14px', '', 14, null]) {
    assert.equal(mergePreferences(defaultPreferences, { chatFontSize: value }).chatFontSize, '14');
  }
  // A refused value keeps the current one, not the default.
  assert.equal(mergePreferences({ ...defaultPreferences, chatFontSize: '17' }, { chatFontSize: '25' }).chatFontSize, '17');
});

// A 高清屏 keeps the design's 12; a 普通屏 starts one px larger (owner 12-04: small text blurred on a 1x screen).
test('界面字号 keeps whole px from 11 to 18 for each kind of screen, 13 on a 普通屏 and 12 on a 高清屏 by default', () => {
  for (const [key, fallback] of [['uiFontSizeStandard', '13'], ['uiFontSizeHighDpi', '12']] as const) {
    assert.equal(defaultPreferences[key], fallback);
    for (const value of ['11', '12', '15', '18']) assert.equal(mergePreferences(defaultPreferences, { [key]: value })[key], value);
    for (const value of ['10', '19', '15.5', ' 15', '', 15, null]) assert.equal(mergePreferences(defaultPreferences, { [key]: value })[key], fallback);
  }
  const both = mergePreferences(defaultPreferences, { uiFontSizeStandard: '15', uiFontSizeHighDpi: '11' });
  assert.deepEqual([both.uiFontSizeStandard, both.uiFontSizeHighDpi], ['15', '11']);
  assert.deepEqual([uiScale(both, false), uiScale(both, true), uiScale(defaultPreferences, false), uiScale(defaultPreferences, true)],
    [1.25, 11 / 12, 13 / 12, 1]);
});

// 界面字号 reaches every interface text through --pf-ui-scale; the conversation's text has 对话字号 instead.
test('every px font size in the renderer styles follows --pf-ui-scale, except the conversation text\'s', () => {
  const root = new URL('../src/renderer/', import.meta.url);
  const conversation = new Set(['session-markdown.css', 'markdown-diagram.css']);
  const sheets = (readdirSync(root, { recursive: true }) as string[]).filter(name => name.endsWith('.css') && !conversation.has(name));
  assert.ok(sheets.length > 40);
  const fixed = sheets.flatMap(name => readFileSync(new URL(name, root), 'utf8').replaceAll('var(--pf-ui-min-font, 0px)', '').split('\n')
    .flatMap((line, index) => !line.includes('var(--pf-chat-font-size') && /(?<![\w-])font(-size)?:[^;]*?(?<![\w.])\d+(\.\d+)?px(?! \* var\(--pf-ui-scale, 1\)\))/.test(line) ? [`${name}:${index + 1}`] : []));
  assert.deepEqual(fixed, []);
});

// Fonts as pi-web's (owner 12-04): the system's UI font first, and code in one stack led by the bundled Noto Sans Mono.
test('the styles take their fonts from style.css: the system font first, code from --pf-font-mono led by Noto Sans Mono', () => {
  const root = new URL('../src/', import.meta.url);
  const sheets = (readdirSync(root, { recursive: true }) as string[]).filter(name => name.endsWith('.css'));
  const text = (name: string) => readFileSync(new URL(name, root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const ui = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;
  const mono = `'Noto Sans Mono', 'JetBrains Mono', 'Fira Code', 'Consolas', ui-monospace, 'PingFang SC', 'Microsoft YaHei', monospace`;
  assert.ok(text('renderer/style.css').includes(`--font: ${ui};`));
  assert.ok(text('renderer/style.css').includes(`--pf-font-mono: ${mono};`));
  assert.ok(text('launcher/style.css').includes(`--font: ${ui};`));
  // Anywhere else a font stack of its own is a stray: Inter, Geist, IBM Plex Mono or a monospace list.
  const strays = sheets.filter(name => !name.endsWith('style.css')).flatMap(name => text(name).split('\n')
    .flatMap((line, index) => /\b(Inter|Geist|IBM Plex|SFMono|Menlo|Consolas|monospace)\b/.test(line) ? [`${name}:${index + 1}`] : []));
  assert.deepEqual(strays, []);
});

test('terminal preferences: 10 000 lines, a blinking block and 13 px by default; only values in range are kept', () => {
  assert.deepEqual([defaultPreferences.terminalScrollback, defaultPreferences.terminalCursorStyle, defaultPreferences.terminalCursorBlink,
    defaultPreferences.terminalFont, defaultPreferences.terminalFontSize], [10_000, 'block', true, 'system', 13]);
  assert.deepEqual(mergePreferences(defaultPreferences, {
    terminalScrollback: 100_000, terminalCursorStyle: 'underline', terminalCursorBlink: false, terminalFont: 'jetbrains-mono',
    terminalFontCustom: ' "Iosevka Term", Menlo ', terminalFontSize: 20,
  }), {
    ...defaultPreferences, terminalScrollback: 100_000, terminalCursorStyle: 'underline', terminalCursorBlink: false,
    terminalFont: 'jetbrains-mono', terminalFontCustom: '"Iosevka Term", Menlo', terminalFontSize: 20,
  });
  for (const patch of [{ terminalScrollback: 999 }, { terminalScrollback: 100_001 }, { terminalScrollback: 1500.5 }, { terminalScrollback: '5000' },
    { terminalFontSize: 10 }, { terminalFontSize: 21 }, { terminalCursorStyle: 'beam' }, { terminalCursorBlink: 'no' }, { terminalFont: 'comic' },
    { terminalFontCustom: 'x; } body { display: none' }, { terminalFontCustom: 7 }]) {
    assert.deepEqual(mergePreferences(defaultPreferences, patch), defaultPreferences, JSON.stringify(patch));
  }
  // Saved on the host, they come back with the rest of the page's state; a value out of range reads as the default.
  assert.deepEqual(decodeClientState({ terminalScrollback: 2000, terminalFontSize: 30, terminalCursorStyle: 'bar' }),
    { terminalScrollback: 2000, terminalFontSize: 13, terminalCursorStyle: 'bar' });
});

test('terminal colours: 默认 unless chosen; a known palette or 跟随界面 is kept, anything else is not', { timeout: 10_000 }, () => {
  assert.equal(defaultPreferences.terminalTheme, 'default');
  for (const choice of ['follow', 'one-dark', 'dracula', 'nord', 'solarized-dark', 'solarized-light', 'gruvbox-dark', 'tokyo-night', 'github-light']) {
    assert.equal(mergePreferences(defaultPreferences, { terminalTheme: choice }).terminalTheme, choice);
  }
  for (const patch of [{ terminalTheme: 'solarized' }, { terminalTheme: 'Dracula' }, { terminalTheme: '' }, { terminalTheme: 7 }, { terminalTheme: null }]) {
    assert.deepEqual(mergePreferences(defaultPreferences, patch), defaultPreferences, JSON.stringify(patch));
  }
  assert.deepEqual(mergePreferences({ ...defaultPreferences, terminalTheme: 'nord' }, { terminalTheme: 'monokai' }).terminalTheme, 'nord');
  // Saved on the host it comes back with the page's state; an unknown one is left out (the default shows).
  assert.deepEqual(decodeClientState({ terminalTheme: 'tokyo-night' }), { terminalTheme: 'tokyo-night' });
  assert.deepEqual(decodeClientState({ terminalTheme: 'monokai' }), { terminalTheme: 'default' });
});

test('a terminal draws with the preset\'s font stack, or a valid custom one ending in the monospace face', () => {
  assert.equal(terminalFontFamily({ terminalFont: 'system', terminalFontCustom: 'Iosevka' }), 'ui-monospace, SFMono-Regular, Menlo, monospace');
  assert.equal(terminalFontFamily({ terminalFont: 'menlo', terminalFontCustom: '' }), 'Menlo, monospace');
  assert.equal(terminalFontFamily({ terminalFont: 'custom', terminalFontCustom: '"Iosevka Term", Menlo' }), '"Iosevka Term", Menlo, monospace');
  assert.equal(terminalFontFamily({ terminalFont: 'custom', terminalFontCustom: 'Iosevka, monospace' }), 'Iosevka, monospace');
  assert.equal(terminalFontFamily({ terminalFont: 'custom', terminalFontCustom: '' }), 'ui-monospace, SFMono-Regular, Menlo, monospace');
  for (const stack of ['"DejaVu Sans Mono", Menlo', "'Sarasa Mono SC', monospace", '更纱黑体 Mono']) assert.equal(fontStackProblem(stack), undefined, stack);
  for (const stack of ['', '   ', 'a;b', 'x { }', 'url(evil)', '"unclosed', 'a\\b', 'x'.repeat(201)]) assert.ok(fontStackProblem(stack), stack);
  assert.equal(scrollbackProblem('1000'), undefined);
  assert.equal(scrollbackProblem('100000'), undefined);
  for (const value of ['999', '100001', '1e4', '10,000', ' 5000', '']) assert.equal(scrollbackProblem(value), '请填写 1000–100000 的整数。', value);
});
