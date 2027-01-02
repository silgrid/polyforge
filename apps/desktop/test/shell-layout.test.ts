// carries: packages/ui/src/session/pane-layout.ts, packages/ui/src/kit/shell-preferences.ts, packages/ui/src/kit/client-state.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Session } from '@polyforge/contract';
import {
  collapsedPaneWidth, collapsiblePanes, fileTab, initialPaneLayout, isFileTab, isSessionTab, listPanes, minSize, placePanes, reducePanes,
  restorePaneLayout, rightmostPaneId, savePaneLayout, tabStep, webTab,
} from '@polyforge/ui/session/model';
import type { DividerPlacement, PaneLayout } from '@polyforge/ui/session/model';
import { decodeClientState } from '@polyforge/ui/kit/state';
import { defaultPreferences, fontStackProblem, mergePreferences, rangePreferences, scrollbackProblem, terminalFontFamily, uiScale } from '@polyforge/ui/kit/state';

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

test('replace puts a session in the place of a tab and leaves the view where it is; without that tab it opens in the pane', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: row('c') });
  const tabs = (value: typeof layout) => listPanes(value.tree).map(pane => [pane.tabs.map(tab => tab.id), pane.active]);
  assert.deepEqual(tabs(layout), [[['a', 'b'], 'b'], [['c'], 'c']]);
  const replaced = reducePanes(layout, { type: 'replace', id: 'a', row: row('a2'), pane: layout.selected });
  assert.deepEqual(tabs(replaced), [[['a2', 'b'], 'b'], [['c'], 'c']]);
  assert.deepEqual([replaced.selected, replaced.reveal], [layout.selected, layout.reveal]);
  const shown = reducePanes(replaced, { type: 'replace', id: 'b', row: row('b2'), pane: 1 });
  assert.deepEqual(tabs(shown), [[['a2', 'b2'], 'b2'], [['c'], 'c']]);
  assert.equal(shown.reveal, layout.reveal + 1);
  const reopened = reducePanes(replaced, { type: 'replace', id: 'gone', row: row('d'), pane: 1 });
  assert.deepEqual(tabs(reopened), [[['a2', 'b'], 'b'], [['c', 'd'], 'd']]);
});

test('replace by a session already open leaves one tab of it, and shows it where the old one was looked at', () => {
  const build = (...actions: Parameters<typeof reducePanes>[1][]) => actions.reduce(reducePanes, initialPaneLayout);
  const tabs = (value: ReturnType<typeof build>) => [value.selected, ...listPanes(value.tree).map(pane => [pane.tabs.map(tab => tab.id), pane.active])];
  const open = (id: string) => ({ type: 'open', row: row(id) }) as const, replace = { type: 'replace', id: 'a', row: row('b'), pane: 0 } as const;
  const split = { type: 'split', pane: 0, axis: 'columns' } as const, select = { type: 'select', pane: 0 } as const;
  assert.deepEqual(tabs(build(open('a'), open('b'), open('c'), replace)), [0, [['b', 'c'], 'c']]);
  assert.deepEqual(tabs(build(open('b'), open('c'), open('a'), replace)), [0, [['b', 'c'], 'b']]);
  assert.deepEqual(tabs(build(open('d'), open('a'), split, open('b'), open('c'), replace)), [1, [['d'], 'd'], [['b', 'c'], 'c']]);
  assert.deepEqual(tabs(build(open('d'), open('a'), split, open('b'), open('c'), select, replace)), [1, [['d'], 'd'], [['b', 'c'], 'b']]);
  assert.deepEqual(tabs(build(open('b'), open('a'), split, open('c'), replace)), [1, [['b'], 'b'], [['c'], 'c']]);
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

test('a list refresh leaves a page without tabs as it is', () => {
  const renamed = { type: 'refresh' as const, rows: new Map([['a', { ...row('a'), title: 'renamed' }]]) };
  const opened = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  const closed = reducePanes(opened, { type: 'close-tab', pane: 0, id: 'a' });
  const split = reducePanes(initialPaneLayout, { type: 'split', pane: 0, axis: 'columns' });
  assert.notEqual(closed, initialPaneLayout);
  for (const [name, layout] of Object.entries({ initial: initialPaneLayout, closed, split })) {
    assert.equal(reducePanes(layout, renamed), layout, name);
  }
  const titles = (layout: PaneLayout) => listPanes(reducePanes(layout, renamed).tree).map(pane => pane.tabs.map(tab => tab.title));
  assert.deepEqual(titles(opened), [['renamed']]);
  assert.deepEqual(titles(reducePanes(opened, { type: 'split', pane: 0, axis: 'columns' })), [['renamed'], []]);
  assert.deepEqual(titles(reducePanes(split, { type: 'open', row: row('a') })), [[], ['renamed']]);
});

const web = (port: number, path = '/', title = `端口 ${port}`) =>
  ({ kind: 'web' as const, id: `web:${port}`, base: `/preview/${port}`, path, title, loads: 0 });
const pageTab = (base: string, path: string, title: string) => ({ kind: 'web' as const, id: `web:${base}`, base, path, title, loads: 0 });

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
  const restored = restorePaneLayout(saved, rows('a'))!;
  assert.deepEqual(listPanes(restored.tree)[0].tabs, [row('a'), web(5173, '/about?x=1')]);
  assert.equal(listPanes(restored.tree)[0].active, 'web:5173');
  const refreshed = reducePanes(restored, { type: 'refresh', rows: new Map([['a', { ...row('a'), title: 'renamed' }]]) });
  assert.deepEqual(listPanes(refreshed.tree)[0].tabs.map(tab => tab.title), ['renamed', '端口 5173']);
});

test('a 网页 tab follows its page: path and title change in place; another host\'s path is ignored', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: web(8080) });
  layout = reducePanes(layout, { type: 'open', row: row('a') });
  const moved = reducePanes(layout, { type: 'web-page', id: 'web:8080', path: '/docs/', title: 'Docs' });
  assert.deepEqual(listPanes(moved.tree)[0].tabs[0], web(8080, '/docs/', 'Docs'));
  assert.equal(listPanes(moved.tree)[0].active, 'a', 'the active tab stays');
  for (const path of ['//evil.test/', 'docs', '/a b', '/../5174/', '/%2e%2e/api/sessions']) {
    assert.equal(reducePanes(moved, { type: 'web-page', id: 'web:8080', path, title: 'x' }), moved, path);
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

test('a static page\'s 网页 tab is one per folder or file, saved as web: and its address, and comes back where it was', () => {
  const report = pageTab('/files/acme/%E6%8A%A5%E5%91%8A%201', '/a.html?x=1#b', '报告 1');
  const file = pageTab('/files/acme/plan.html', '', 'plan.html');
  const home = pageTab('/files/acme', '/', 'acme');
  assert.deepEqual(webTab('/files/acme/%E6%8A%A5%E5%91%8A%201/a.html?x=1#b'), report);
  let layout = initialPaneLayout;
  for (const tab of [row('a'), report, file, home, pageTab('/files/other/%E6%8A%A5%E5%91%8A%201', '', '报告 1'), web(5173)]) {
    layout = reducePanes(layout, { type: 'open', row: tab });
  }
  layout = reducePanes(layout, { type: 'open', row: webTab('/files/acme/%E6%8A%A5%E5%91%8A%201/b.html')! });
  assert.equal(listPanes(layout.tree)[0].active, report.id);
  const saved = JSON.parse(JSON.stringify(savePaneLayout(layout)));
  assert.deepEqual(saved.tree.tabs, ['a', 'web:/files/acme/%E6%8A%A5%E5%91%8A%201/a.html?x=1#b', 'web:/files/acme/plan.html', 'web:/files/acme/',
    'web:/files/other/%E6%8A%A5%E5%91%8A%201', 'web:5173/']);
  const [restored] = listPanes(restorePaneLayout(saved, rows('a'))!.tree);
  assert.deepEqual(restored.tabs, listPanes(layout.tree)[0].tabs);
  assert.equal(restored.active, report.id);
});

test('a 网页 tab opened again loads anew where it is or at the new address; its page stays under its base', () => {
  const tab = pageTab('/files/acme/report', '/', 'report');
  const layout = reducePanes(initialPaneLayout, { type: 'open', row: tab });
  const web = (value: typeof layout) => listPanes(value.tree)[0].tabs[0];
  const again = reducePanes(layout, { type: 'web-page', id: tab.id, path: '/', reload: true });
  assert.deepEqual(web(again), { ...tab, loads: 1 });
  assert.deepEqual(web(reducePanes(again, { type: 'web-page', id: tab.id, path: '/b.html', reload: true })), { ...tab, path: '/b.html', loads: 2 });
  assert.deepEqual(web(reducePanes(layout, { type: 'web-page', id: tab.id, path: '/b.html', title: 'B' })), { ...tab, path: '/b.html', title: 'B' });
  for (const path of ['/../other/', '/%2e%2e/other/', '-other/', '/a%2fb', '//x/', '/a b', '/a.pdf']) {
    assert.equal(reducePanes(layout, { type: 'web-page', id: tab.id, path, reload: true }), layout, path);
  }
});

test('a saved static page address that is none, or not in its resolved form, is dropped', () => {
  const saved = { tree: { kind: 'pane', id: 0, tabs: ['web:/files/acme', 'web:/files/acme/../x/', 'web:/files/acme/report/%2e%2e/x/',
    'web:/files/acme/report/a%2fb', 'web:/files/acme/a%5cb/', 'web:/files/acme/re port/', 'web:/files//report/', 'web:/files/acme/报告/',
    'web:/files/acme/plan.pdf', 'web:/preview/5173/', 'web:/api/sessions', 'web:/files/acme/report/', 'web:/files/acme/report/b.html'],
    active: 'web:/files/acme/report' }, selected: 0, nextId: 1 };
  const [pane] = listPanes(restorePaneLayout(saved, rows())!.tree);
  assert.deepEqual(pane.tabs, [pageTab('/files/acme/report', '/', 'report')]);
  assert.equal(pane.active, 'web:/files/acme/report');
});

test('a file tab opens in the selected pane, jumps across collapsed panes, and disambiguates duplicate names', () => {
  const docs = fileTab('/fixture/docs/README.md')!;
  const gmi = fileTab('/fixture/gmi-ws/README.md')!;
  assert.deepEqual(docs, { kind: 'file', id: 'file:/fixture/docs/README.md', path: '/fixture/docs/README.md', title: 'README.md' });
  assert.equal(isFileTab(docs), true);
  assert.equal(isSessionTab(docs), false);
  for (const bad of ['', '/', 'relative/a.md', '/work/docs/', '/work/../secret', '/work/./a.md', '/work//a.md', '/work/\0a', `/${'a'.repeat(4096)}`]) {
    assert.equal(fileTab(bad), undefined, bad);
  }

  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: docs });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: gmi });
  const titles = (value: PaneLayout) => listPanes(value.tree).map(pane => pane.tabs.map(tab => tab.title));
  assert.deepEqual(titles(layout), [['a', 'README.md · docs'], ['README.md · gmi-ws']]);

  let deeper = reducePanes(layout, { type: 'open', row: fileTab('/a/src/index.ts')!, pane: 0 });
  deeper = reducePanes(deeper, { type: 'open', row: fileTab('/b/src/index.ts')!, pane: 1 });
  deeper = reducePanes(deeper, { type: 'open', row: fileTab('/a/lib/index.ts')!, pane: 0 });
  deeper = reducePanes(deeper, { type: 'open', row: fileTab('/b/lib/index.ts')!, pane: 1 });
  assert.deepEqual(titles(deeper), [
    ['a', 'README.md · docs', 'index.ts · a/src', 'index.ts · a/lib'],
    ['README.md · gmi-ws', 'index.ts · b/src', 'index.ts · b/lib'],
  ]);
  const restoredDeeper = restorePaneLayout(JSON.parse(JSON.stringify(savePaneLayout(deeper))), rows('a'))!;
  assert.deepEqual(titles(restoredDeeper), titles(deeper));
  const afterCloseDeeper = reducePanes(deeper, { type: 'close-tab', pane: 1, id: 'file:/b/src/index.ts' });
  assert.deepEqual(titles(afterCloseDeeper), [
    ['a', 'README.md · docs', 'index.ts · src', 'index.ts · a/lib'],
    ['README.md · gmi-ws', 'index.ts · b/lib'],
  ]);

  const collapsed = reducePanes(layout, { type: 'collapse', pane: 0 });
  assert.equal(listPanes(collapsed.tree)[0].collapsed, true);
  const jumped = reducePanes(collapsed, { type: 'open', row: fileTab('/fixture/docs/README.md')! });
  assert.equal(jumped.selected, 0);
  assert.equal(listPanes(jumped.tree)[0].collapsed, undefined);
  assert.equal(listPanes(jumped.tree)[0].active, 'file:/fixture/docs/README.md');
  assert.deepEqual(listPanes(jumped.tree).map(pane => pane.tabs.map(tab => tab.id)),
    [['a', 'file:/fixture/docs/README.md'], ['file:/fixture/gmi-ws/README.md']]);

  const afterClose = reducePanes(jumped, { type: 'close-tab', pane: 1, id: 'file:/fixture/gmi-ws/README.md' });
  assert.deepEqual(titles(afterClose), [['a', 'README.md'], []]);
  const refreshed = reducePanes(afterClose, { type: 'refresh', rows: new Map([['a', { ...row('a'), title: 'renamed' }]]) });
  assert.deepEqual(titles(refreshed), [['renamed', 'README.md'], []]);
});

test('file tabs move, split, collapse, merge, rename and close by prefix across panes', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: fileTab('/work/docs/README.md')! });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: fileTab('/work/docs/sub/api.md')!, pane: 1 });
  layout = reducePanes(layout, { type: 'open', row: fileTab('/work/docs-extra/note.md')!, pane: 1 });
  layout = reducePanes(layout, { type: 'open', row: fileTab('/other/README.md')!, pane: 1 });

  const moved = reducePanes(layout, { type: 'move', id: 'file:/work/docs/README.md', pane: 1, index: 0 });
  assert.deepEqual(listPanes(moved.tree)[1].tabs.map(tab => tab.title),
    ['README.md · docs', 'api.md', 'note.md', 'README.md · other']);

  const split = reducePanes(moved, { type: 'split', pane: 1, axis: 'rows' });
  const inThird = reducePanes(split, { type: 'move', id: 'file:/other/README.md', pane: 3, index: 0 });
  assert.equal(listPanes(inThird.tree).length, 3);
  assert.deepEqual(listPanes(inThird.tree)[2].tabs.map(tab => tab.id), ['file:/other/README.md']);
  const splitAndMerged = reducePanes(inThird, { type: 'merge', pane: 3 });
  assert.equal(listPanes(splitAndMerged.tree).length, 2);
  assert.equal(splitAndMerged.selected, 1);
  assert.deepEqual(listPanes(splitAndMerged.tree)[1].tabs.map(tab => tab.id),
    ['file:/work/docs/README.md', 'file:/work/docs/sub/api.md', 'file:/work/docs-extra/note.md', 'file:/other/README.md']);
  assert.equal(listPanes(splitAndMerged.tree)[1].active, 'file:/work/docs/README.md');

  const collapsed = reducePanes(moved, { type: 'collapse', pane: 1 });
  assert.equal(listPanes(collapsed.tree)[1].collapsed, true);
  assert.equal(collapsed.selected, 0);
  assert.equal(listPanes(collapsed.tree)[1].active, 'file:/work/docs/README.md');
  const expanded = reducePanes(collapsed, { type: 'expand', pane: 1 });
  assert.equal(listPanes(expanded.tree)[1].collapsed, undefined);
  assert.equal(expanded.selected, 1);
  assert.equal(listPanes(expanded.tree)[1].active, 'file:/work/docs/README.md');

  const activeApi = reducePanes(expanded, { type: 'open', row: fileTab('/work/docs/sub/api.md')! });
  const renamedFile = reducePanes(activeApi, { type: 'rename-file', from: '/work/docs/sub/api.md', to: '/work/docs/sub/guide.md' });
  assert.equal(listPanes(renamedFile.tree)[1].active, 'file:/work/docs/sub/guide.md');
  assert.deepEqual(listPanes(renamedFile.tree)[1].tabs.map(tab => [tab.id, tab.title]), [
    ['file:/work/docs/README.md', 'README.md · docs'],
    ['file:/work/docs/sub/guide.md', 'guide.md'],
    ['file:/work/docs-extra/note.md', 'note.md'],
    ['file:/other/README.md', 'README.md · other'],
  ]);

  const renamedDir = reducePanes(renamedFile, { type: 'rename-file', from: '/work/docs', to: '/work/guides' });
  assert.equal(listPanes(renamedDir.tree)[1].active, 'file:/work/guides/sub/guide.md');
  assert.deepEqual(listPanes(renamedDir.tree)[1].tabs.map(tab => [tab.id, tab.title]), [
    ['file:/work/guides/README.md', 'README.md · guides'],
    ['file:/work/guides/sub/guide.md', 'guide.md'],
    ['file:/work/docs-extra/note.md', 'note.md'],
    ['file:/other/README.md', 'README.md · other'],
  ]);

  const closedOne = reducePanes(renamedDir, { type: 'close-files', prefix: '/work/docs-extra/note.md' });
  assert.deepEqual(listPanes(closedOne.tree)[1].tabs.map(tab => tab.id),
    ['file:/work/guides/README.md', 'file:/work/guides/sub/guide.md', 'file:/other/README.md']);

  const closedDir = reducePanes(closedOne, { type: 'close-files', prefix: '/work/guides' });
  assert.deepEqual(listPanes(closedDir.tree)[1].tabs.map(tab => [tab.id, tab.title]),
    [['file:/other/README.md', 'README.md']]);
  assert.equal(listPanes(closedDir.tree)[1].active, 'file:/other/README.md');
  assert.equal(reducePanes(closedDir, { type: 'close-files', prefix: '/work/none' }), closedDir);
  assert.equal(reducePanes(closedDir, { type: 'rename-file', from: '/work/none', to: '/work/other' }), closedDir);
});

test('renaming onto an already open file closes the old tab of that name and keeps the renamed one in place', () => {
  let same = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  same = reducePanes(same, { type: 'open', row: fileTab('/work/target.md')! });
  same = reducePanes(same, { type: 'open', row: fileTab('/work/old.md')! });
  const sameMerged = reducePanes(same, { type: 'rename-file', from: '/work/old.md', to: '/work/target.md' });
  assert.deepEqual(listPanes(sameMerged.tree)[0].tabs.map(tab => tab.id), ['a', 'file:/work/target.md']);
  assert.equal(listPanes(sameMerged.tree)[0].active, 'file:/work/target.md');

  let cross = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  cross = reducePanes(cross, { type: 'open', row: fileTab('/work/old.md')! });
  cross = reducePanes(cross, { type: 'split', pane: 0, axis: 'columns' });
  cross = reducePanes(cross, { type: 'open', row: fileTab('/work/target.md')!, pane: 1 });
  cross = reducePanes(cross, { type: 'open', row: row('b'), pane: 1 });
  cross = reducePanes(cross, { type: 'collapse', pane: 1 });
  cross = reducePanes(cross, { type: 'select', pane: 0 });
  const crossMerged = reducePanes(cross, { type: 'rename-file', from: '/work/old.md', to: '/work/target.md' });
  const [left, right] = listPanes(crossMerged.tree);
  assert.deepEqual(left.tabs.map(tab => tab.id), ['a', 'file:/work/target.md']);
  assert.equal(left.active, 'file:/work/target.md');
  assert.deepEqual(right.tabs.map(tab => tab.id), ['b']);
  assert.equal(right.active, 'b');
  assert.equal(right.collapsed, true);
  assert.equal(crossMerged.selected, 0);

  let dirCross = reducePanes(initialPaneLayout, { type: 'open', row: fileTab('/work/docs/a.md')! });
  dirCross = reducePanes(dirCross, { type: 'split', pane: 0, axis: 'columns' });
  dirCross = reducePanes(dirCross, { type: 'open', row: fileTab('/work/guides/a.md')!, pane: 1 });
  dirCross = reducePanes(dirCross, { type: 'open', row: row('b'), pane: 1 });
  const dirMerged = reducePanes(dirCross, { type: 'rename-file', from: '/work/docs', to: '/work/guides' });
  assert.deepEqual(listPanes(dirMerged.tree).map(pane => [pane.tabs.map(tab => tab.id), pane.active]), [
    [['file:/work/guides/a.md'], 'file:/work/guides/a.md'],
    [['b'], 'b'],
  ]);

  let both = reducePanes(initialPaneLayout, { type: 'open', row: fileTab('/new/b.md')! });
  both = reducePanes(both, { type: 'open', row: fileTab('/old/a.md')! });
  both = reducePanes(both, { type: 'split', pane: 0, axis: 'columns' });
  both = reducePanes(both, { type: 'open', row: fileTab('/old/b.md')!, pane: 1 });
  both = reducePanes(both, { type: 'select', pane: 0 });
  const bothRenamed = reducePanes(both, { type: 'rename-file', from: '/old', to: '/new' });
  assert.equal(bothRenamed.selected, 0);
  assert.deepEqual(listPanes(bothRenamed.tree).map(pane => [pane.tabs.map(tab => tab.id), pane.active]), [
    [['file:/new/a.md'], 'file:/new/a.md'],
    [['file:/new/b.md'], 'file:/new/b.md'],
  ]);
});

test('file tabs persist as file:<path> and restore with pane placement, active tab and disambiguated titles', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: fileTab('/fixture/docs/README.md')! });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: fileTab('/fixture/gmi-ws/README.md')!, pane: 1 });
  const saved = JSON.parse(JSON.stringify(savePaneLayout(layout)));
  assert.deepEqual(saved.tree.first.tabs, ['a', 'file:/fixture/docs/README.md']);
  assert.equal(saved.tree.first.active, 'file:/fixture/docs/README.md');
  assert.deepEqual(saved.tree.second.tabs, ['file:/fixture/gmi-ws/README.md']);
  assert.equal(saved.tree.second.active, 'file:/fixture/gmi-ws/README.md');

  const restored = restorePaneLayout(saved, rows('a'))!;
  const panes = listPanes(restored.tree);
  assert.deepEqual(panes.map(pane => pane.tabs), [
    [row('a'), { kind: 'file', id: 'file:/fixture/docs/README.md', path: '/fixture/docs/README.md', title: 'README.md · docs' }],
    [{ kind: 'file', id: 'file:/fixture/gmi-ws/README.md', path: '/fixture/gmi-ws/README.md', title: 'README.md · gmi-ws' }],
  ]);
  assert.deepEqual(panes.map(pane => pane.active), ['file:/fixture/docs/README.md', 'file:/fixture/gmi-ws/README.md']);
});

test('malformed file entries are skipped on restore while valid ones remain', () => {
  const saved = {
    tree: {
      kind: 'pane', id: 0,
      tabs: ['file:', 'file:/', 'file:relative/a.md', 'file:/work/docs/', 'file:/work/../etc/passwd',
        'file:/work/./a.md', 'file:/work//a.md', 'file:/work/\0a', `file:/${'a'.repeat(4096)}`,
        'file:/work/valid.md', 'file:/work/valid.md'],
      active: 'file:relative/a.md',
    },
    selected: 0, nextId: 1,
  };
  const [pane] = listPanes(restorePaneLayout(saved, rows())!.tree);
  assert.deepEqual(pane.tabs, [{ kind: 'file', id: 'file:/work/valid.md', path: '/work/valid.md', title: 'valid.md' }]);
  assert.equal(pane.active, 'file:/work/valid.md');
});

test('a tab opened after another goes right beside it; one already open stays where it is', () => {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'open', row: row('p') });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  layout = reducePanes(layout, { type: 'open', row: row('c'), after: 'p' });
  layout = reducePanes(layout, { type: 'open', row: row('a'), after: 'p' });
  layout = reducePanes(layout, { type: 'open', row: row('d'), after: 'gone' });
  assert.deepEqual(listPanes(layout.tree)[0].tabs.map(tab => tab.id), ['a', 'p', 'c', 'b', 'd']);
});

function twoPanes(first: string[], second: string[]) {
  let layout = initialPaneLayout;
  for (const id of first) layout = reducePanes(layout, { type: 'open', row: row(id) });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  for (const id of second) layout = reducePanes(layout, { type: 'open', row: row(id), pane: 1 });
  return layout;
}
const shown = (layout: PaneLayout) => listPanes(layout.tree).map(pane => [pane.tabs.map(tab => tab.id).join(' '), pane.active]);
const back = (layout: PaneLayout) =>
  restorePaneLayout(JSON.parse(JSON.stringify(savePaneLayout(layout))), rows('a', 'b', 'c', 'd', 'e'))!;

test('a tab moves within its pane and to another', () => {
  const layout = twoPanes(['a', 'b', 'c'], ['d', 'e']);
  for (const [id, index, order] of [['c', 0, 'c a b'], ['a', 2, 'b a c'], ['a', 3, 'b c a'], ['b', 1, 'a b c'], ['b', 2, 'a b c']] as const) {
    const moved = reducePanes(layout, { type: 'move', id, pane: 0, index });
    assert.deepEqual(shown(moved), [[order, id], ['d e', 'e']], `${id} to ${index}`);
    assert.equal(moved.selected, 0);
    assert.equal(moved.reveal, layout.reveal + 1);
    assert.deepEqual(shown(back(moved)), shown(moved));
  }
  const on = reducePanes(layout, { type: 'open', row: row('b') });
  const crossed = reducePanes(on, { type: 'move', id: 'b', pane: 1, index: 1 });
  assert.deepEqual(shown(crossed), [['a c', 'c'], ['d b e', 'b']]);
  assert.equal(shown(reducePanes(on, { type: 'close-tab', pane: 0, id: 'b' }))[0][1], 'c');
  assert.equal(crossed.selected, 1);
  assert.deepEqual(shown(back(crossed)), shown(crossed));
  assert.deepEqual(shown(reducePanes(layout, { type: 'move', id: 'a', pane: 1, index: 2 })), [['b c', 'c'], ['d e a', 'a']]);
});

test('the last tab moved away leaves its pane empty', () => {
  const emptied = reducePanes(twoPanes(['a'], ['d']), { type: 'move', id: 'a', pane: 1, index: 0 });
  assert.deepEqual(shown(emptied), [['', undefined], ['a d', 'a']]);
  assert.deepEqual(shown(back(emptied)), shown(emptied));
  const returned = reducePanes(emptied, { type: 'move', id: 'd', pane: 0, index: 0 });
  assert.deepEqual(shown(returned), [['d', 'd'], ['a', 'a']]);
  assert.equal(returned.selected, 0);
});

test('a keyboard step goes on into the next pane', () => {
  const panes = listPanes(twoPanes(['a', 'b'], ['d', 'e']).tree);
  assert.deepEqual(tabStep(panes, 0, 0, 1), { pane: 0, index: 2 });
  assert.deepEqual(tabStep(panes, 0, 1, -1), { pane: 0, index: 0 });
  assert.deepEqual(tabStep(panes, 0, 1, 1), { pane: 1, index: 0 });
  assert.deepEqual(tabStep(panes, 1, 0, -1), { pane: 0, index: 2 });
  assert.equal(tabStep(panes, 0, 0, -1), undefined);
  assert.equal(tabStep(panes, 1, 1, 1), undefined);
  assert.equal(tabStep(panes.slice(0, 1), 0, 1, 1), undefined);
});

test('malformed or oversized layouts are ignored', () => {
  const pane = (id: number) => ({ kind: 'pane', id, tabs: [] });
  const split = (id: number, first: object, second: object) => ({ kind: 'split', id, axis: 'rows', ratio: 50, even: true, first, second });
  for (const tree of [null, 'pane', { kind: 'pane', id: -1, tabs: [] }, { kind: 'pane', id: 0 },
    split(1, pane(0), pane(0)), { ...split(1, pane(0), pane(2)), ratio: 100 },
    split(1, pane(0), split(3, pane(2), split(5, pane(4), split(7, pane(6), pane(8)))))]) {
    assert.equal(restorePaneLayout({ tree, selected: 0, nextId: 1 }, rows()), undefined);
  }
  assert.equal(restorePaneLayout(undefined, rows()), undefined);
});

test('a layout whose columns were resized past the single divider limits comes back whole', () => {
  let layout = initialPaneLayout;
  for (let i = 0; i < 3; i++) layout = reducePanes(layout, { type: 'split', pane: listPanes(layout.tree)[0].id, axis: 'columns' });
  const wide = { width: 3603, minPaneWidth: 600 };
  const dividers = () => placePanes(layout.tree, wide.width, 800, 600).filter((item): item is DividerPlacement => 'resizable' in item);
  const panes = listPanes(layout.tree).map(pane => pane.id);
  const push = (index: number) => {
    layout = reducePanes(layout, { type: 'resize', split: dividers()[index].node.id, ratio: 95, ...wide });
  };
  layout = reducePanes(layout, { type: 'collapse', pane: panes[0], ...wide });
  push(2);
  push(1);
  layout = reducePanes(layout, { type: 'collapse', pane: panes[1], ...wide });
  push(2);
  assert.ok(layout.tree.kind === 'split' && layout.tree.ratio > 94);
  const restored = restorePaneLayout(JSON.parse(JSON.stringify(savePaneLayout(layout))), rows('a', 'b', 'c', 'd'));
  assert.deepEqual(restored?.tree, layout.tree);
});

function threeColumns() {
  let layout = reducePanes(initialPaneLayout, { type: 'open', row: row('a') });
  layout = reducePanes(layout, { type: 'split', pane: 0, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: row('b') });
  layout = reducePanes(layout, { type: 'split', pane: 1, axis: 'columns' });
  layout = reducePanes(layout, { type: 'open', row: row('c') });
  return layout;
}

const paneWidths = (layout: PaneLayout, width: number, minPaneWidth: number) =>
  placePanes(layout.tree, width, 800, minPaneWidth)
    .filter((item): item is Extract<typeof item, { node: { kind: 'pane' } }> => item.node.kind === 'pane')
    .map(item => Math.round(item.rect.width));

test('collapsing splits freed width by shown widths, allows resize within open bounds, and restores exact widths', () => {
  const layout = threeColumns();
  const [p0, p1, p2] = listPanes(layout.tree).map(pane => pane.id);
  assert.deepEqual([...collapsiblePanes(layout.tree)], [p0, p1, p2]);
  assert.equal(rightmostPaneId(layout.tree), p2);

  const beforeEqual = paneWidths(layout, 2402, 600);
  assert.deepEqual(beforeEqual, [800, 800, 800]);
  const collapsedMid = reducePanes(layout, { type: 'collapse', pane: p1, width: 2402, minPaneWidth: 600 });
  assert.deepEqual(paneWidths(collapsedMid, 2402, 600), [1182, collapsedPaneWidth, 1182]);
  assert.deepEqual(paneWidths(reducePanes(collapsedMid, { type: 'expand', pane: p1 }), 2402, 600), beforeEqual);

  const rootSplit = layout.tree.kind === 'split' ? layout.tree.id : -1;
  const clampedEqual = reducePanes(layout, { type: 'resize', split: rootSplit, ratio: 43 });
  assert.deepEqual(paneWidths(clampedEqual, 1802, 600), [600, 600, 600]);
  const collapsedClampedEqual = reducePanes(clampedEqual, { type: 'collapse', pane: p1, width: 1802, minPaneWidth: 600 });
  assert.deepEqual(paneWidths(collapsedClampedEqual, 1802, 600), [882, collapsedPaneWidth, 882]);
  assert.deepEqual(paneWidths(reducePanes(collapsedClampedEqual, { type: 'expand', pane: p1 }), 1802, 600), [600, 600, 600]);
  const nudged = reducePanes(collapsedClampedEqual, { type: 'resize', split: rootSplit, ratio: 55, width: 1802, minPaneWidth: 600 });
  assert.deepEqual(paneWidths(nudged, 1802, 600), [970, collapsedPaneWidth, 794]);

  const clampedSkewed = reducePanes(layout, { type: 'resize', split: rootSplit, ratio: 60 });
  assert.deepEqual(paneWidths(clampedSkewed, 2402, 600), [1200, 600, 600]);
  const collapsedSkewed = reducePanes(clampedSkewed, { type: 'collapse', pane: p1, width: 2402, minPaneWidth: 600 });
  assert.deepEqual(paneWidths(collapsedSkewed, 2402, 600), [1576, collapsedPaneWidth, 788]);
  assert.deepEqual(paneWidths(reducePanes(collapsedSkewed, { type: 'expand', pane: p1 }), 2402, 600), [1200, 600, 600]);
});

test('collapsed strips subtract from minimum width and divider drag uses visible share within 20 to 80', () => {
  const layout = threeColumns();
  const [p0, p1, p2] = listPanes(layout.tree).map(pane => pane.id);
  const collapsedMid = reducePanes(layout, { type: 'collapse', pane: p1, width: 3600, minPaneWidth: 600 });
  assert.equal(minSize(layout.tree, 'columns', 600), 600 * 3 + 2);
  assert.equal(minSize(collapsedMid.tree, 'columns', 600), 600 * 2 + collapsedPaneWidth + 2);
  assert.deepEqual(paneWidths(collapsedMid, minSize(collapsedMid.tree, 'columns', 600), 600), [600, collapsedPaneWidth, 600]);

  const dividers = (state: PaneLayout, width = 3600) => placePanes(state.tree, width, 800, 600)
    .filter((item): item is DividerPlacement => 'resizable' in item);
  const initial = dividers(collapsedMid);
  assert.equal(initial.length, 2);
  assert.deepEqual(initial.map(item => [item.resizable, item.hitSide]), [[true, 'left'], [false, 'right']]);
  assert.equal(Math.round(initial[0].share), 50);

  const atMin = reducePanes(collapsedMid, { type: 'resize', split: initial[0].node.id, ratio: 10, width: 3600, minPaneWidth: 600 });
  assert.equal(Math.round(dividers(atMin)[0].share), 20);
  const restoredAtMin = restorePaneLayout(JSON.parse(JSON.stringify(savePaneLayout(atMin))), rows('a', 'b', 'c'))!;
  assert.equal(Math.round(dividers(restoredAtMin)[0].share), 20);

  const atMax = reducePanes(collapsedMid, { type: 'resize', split: initial[0].node.id, ratio: 95, width: 3600, minPaneWidth: 600 });
  assert.equal(Math.round(dividers(atMax)[0].share), 80);

  const atSixty = reducePanes(collapsedMid, { type: 'resize', split: initial[0].node.id, ratio: 60, width: 3600, minPaneWidth: 600 });
  const after = paneWidths(atSixty, 3600, 600);
  assert.equal(after[1], collapsedPaneWidth);
  assert.ok(Math.abs(after[0] / (after[0] + after[2]) - 0.6) < 0.01);

  const twoCollapsed = reducePanes(collapsedMid, { type: 'collapse', pane: p0, width: 3600, minPaneWidth: 600 });
  assert.deepEqual(dividers(twoCollapsed).map(item => item.resizable), [false, false]);
  assert.equal(reducePanes(twoCollapsed, { type: 'collapse', pane: p2, width: 3600, minPaneWidth: 600 }), twoCollapsed);
});

test('resizing a divider with a min-locked sibling moves smoothly in the requested direction', () => {
  let four = reducePanes(initialPaneLayout, { type: 'split', pane: 0, axis: 'columns' });
  four = reducePanes(four, { type: 'split', pane: 0, axis: 'columns' });
  four = reducePanes(four, { type: 'split', pane: 1, axis: 'columns' });
  const rootId = four.tree.kind === 'split' ? four.tree.id : -1;
  const leftSplitId = four.tree.kind === 'split' && four.tree.first.kind === 'split' ? four.tree.first.id : -1;
  const rightMost = listPanes(four.tree).at(-1)!.id;
  four = reducePanes(four, { type: 'resize', split: rootId, ratio: 50 });
  four = reducePanes(four, { type: 'resize', split: leftSplitId, ratio: 80 });
  const collapsed = reducePanes(four, { type: 'collapse', pane: rightMost });
  const beforeWidths = paneWidths(collapsed, 2239, 600);
  assert.deepEqual(beforeWidths, [985, 600, 615, collapsedPaneWidth]);
  const rootBefore = placePanes(collapsed.tree, 2239, 800, 600)
    .find((item): item is DividerPlacement => 'resizable' in item && item.node.id === rootId)!;
  assert.equal(Math.round(rootBefore.share), 72);

  const step1 = reducePanes(collapsed, { type: 'resize', split: rootId, ratio: rootBefore.share - 5, width: 2239, minPaneWidth: 600 });
  const afterStep1 = paneWidths(step1, 2239, 600);
  assert.deepEqual(afterStep1, [874, 600, 726, collapsedPaneWidth]);

  const rootAfter1 = placePanes(step1.tree, 2239, 800, 600)
    .find((item): item is DividerPlacement => 'resizable' in item && item.node.id === rootId)!;
  assert.equal(Math.round(rootAfter1.share), 67);
  const step2 = reducePanes(step1, { type: 'resize', split: rootId, ratio: rootAfter1.share - 5, width: 2239, minPaneWidth: 600 });
  const afterStep2 = paneWidths(step2, 2239, 600);
  assert.deepEqual(afterStep2, [764, 600, 836, collapsedPaneWidth]);
});

test('nested columns inside a row split keep local widths and dividers between two strips do not overhang', () => {
  let nested = reducePanes(initialPaneLayout, { type: 'split', pane: 0, axis: 'columns' });
  nested = reducePanes(nested, { type: 'split', pane: 1, axis: 'rows' });
  nested = reducePanes(nested, { type: 'split', pane: 1, axis: 'columns' });
  const beforeNested = paneWidths(nested, 2000, 600);
  nested = reducePanes(nested, { type: 'collapse', pane: 0, width: 2000, minPaneWidth: 600 });
  const widths = paneWidths(nested, 2000, 600);
  assert.equal(widths[0], collapsedPaneWidth);
  assert.equal(widths[1], widths[2]);
  assert.equal(widths[1] + widths[2] + 1, 2000 - collapsedPaneWidth - 1);
  assert.deepEqual(paneWidths(reducePanes(nested, { type: 'expand', pane: 0 }), 2000, 600), beforeNested);
  const innerDivider = placePanes(nested.tree, 2000, 800, 600)
    .filter((item): item is DividerPlacement => 'resizable' in item && item.node.axis === 'columns' && item.resizable)[0];
  assert.ok(innerDivider);
  const resized = reducePanes(nested, { type: 'resize', split: innerDivider.node.id, ratio: 60, width: 2000, minPaneWidth: 600 });
  const resizedWidths = paneWidths(resized, 2000, 600);
  assert.ok(resizedWidths[1] > resizedWidths[2] + 300);

  let four = reducePanes(initialPaneLayout, { type: 'split', pane: 0, axis: 'columns' });
  four = reducePanes(four, { type: 'split', pane: 0, axis: 'columns' });
  four = reducePanes(four, { type: 'split', pane: 1, axis: 'columns' });
  const [, midLeft, midRight] = listPanes(four.tree).map(pane => pane.id);
  let bothMidCollapsed = reducePanes(four, { type: 'collapse', pane: midLeft });
  bothMidCollapsed = reducePanes(bothMidCollapsed, { type: 'collapse', pane: midRight });
  const center = placePanes(bothMidCollapsed.tree, 2000, 800, 600)
    .filter((item): item is DividerPlacement => 'resizable' in item && item.resizable);
  assert.equal(center.length, 1);
  assert.equal(center[0].hitSide, 'none');
});

test('collapse rules forbid single panes, stacked rows, and the last open pane; actions keep an open selected pane', () => {
  assert.equal(reducePanes(initialPaneLayout, { type: 'collapse', pane: 0 }), initialPaneLayout);

  const stacked = reducePanes(reducePanes(initialPaneLayout, { type: 'open', row: row('a') }), { type: 'split', pane: 0, axis: 'rows' });
  assert.deepEqual([...collapsiblePanes(stacked.tree)], []);
  assert.equal(rightmostPaneId(stacked.tree), undefined);
  assert.equal(reducePanes(stacked, { type: 'collapse', pane: 0 }), stacked);

  const mixed = reducePanes(reducePanes(initialPaneLayout, { type: 'split', pane: 0, axis: 'columns' }), { type: 'split', pane: 1, axis: 'rows' });
  assert.deepEqual([...collapsiblePanes(mixed.tree)], [0]);
  assert.equal(rightmostPaneId(mixed.tree), undefined);

  const three = threeColumns();
  const [p0, p1, p2] = listPanes(three.tree).map(pane => pane.id);
  const selectedP1 = reducePanes(three, { type: 'select', pane: p1 });
  const collapsedP1 = reducePanes(selectedP1, { type: 'collapse', pane: p1 });
  assert.notEqual(collapsedP1.selected, p1);
  assert.equal(listPanes(collapsedP1.tree).find(pane => pane.id === collapsedP1.selected)?.collapsed, undefined);

  const openedInCollapsed = reducePanes(collapsedP1, { type: 'open', row: row('b') });
  assert.equal(openedInCollapsed.selected, p1);
  assert.equal(listPanes(openedInCollapsed.tree).find(pane => pane.id === p1)?.collapsed, undefined);

  const selectedCollapsed = reducePanes(collapsedP1, { type: 'select', pane: p1 });
  assert.equal(selectedCollapsed.selected, p1);
  assert.equal(listPanes(selectedCollapsed.tree).find(pane => pane.id === p1)?.collapsed, undefined);

  const movedToCollapsed = reducePanes(collapsedP1, { type: 'move', id: 'a', pane: p1, index: 1 });
  assert.equal(movedToCollapsed.selected, p1);
  assert.equal(listPanes(movedToCollapsed.tree).find(pane => pane.id === p1)?.collapsed, undefined);
  assert.deepEqual(listPanes(movedToCollapsed.tree).find(pane => pane.id === p1)?.tabs.map(tab => tab.id), ['b', 'a']);

  const closedInCollapsed = reducePanes(collapsedP1, { type: 'close-tab', pane: p1, id: 'b' });
  assert.equal(closedInCollapsed.selected, collapsedP1.selected);
  assert.equal(listPanes(closedInCollapsed.tree).find(pane => pane.id === p1)?.collapsed, true);

  const mergedRight = reducePanes(three, { type: 'merge', pane: p2 });
  assert.equal(rightmostPaneId(mergedRight.tree), p1);

  const twoCols = reducePanes(reducePanes(initialPaneLayout, { type: 'open', row: row('a') }), { type: 'split', pane: 0, axis: 'columns' });
  const collapsedLeft = reducePanes(twoCols, { type: 'collapse', pane: 0 });
  const closedLastOpen = reducePanes(collapsedLeft, { type: 'merge', pane: 1 });
  assert.equal(listPanes(closedLastOpen.tree).length, 1);
  assert.equal(listPanes(closedLastOpen.tree)[0].collapsed, undefined);
  assert.equal(closedLastOpen.selected, 0);

  const mergedCollapsed = reducePanes(collapsedP1, { type: 'merge', pane: p1 });
  assert.equal(listPanes(mergedCollapsed.tree).length, 2);
  assert.equal(listPanes(mergedCollapsed.tree).find(pane => pane.id === mergedCollapsed.selected)?.collapsed, undefined);
});

test('collapsed state persists across save and restore, while old layouts without it restore open', () => {
  const three = threeColumns();
  const [p0, p1] = listPanes(three.tree).map(pane => pane.id);
  const collapsed = reducePanes(three, { type: 'collapse', pane: p1 });
  const saved = JSON.parse(JSON.stringify(savePaneLayout(collapsed)));
  const restored = restorePaneLayout(saved, rows('a', 'b', 'c'))!;
  assert.deepEqual(listPanes(restored.tree).map(pane => Boolean(pane.collapsed)), [false, true, false]);
  assert.equal(restored.selected, collapsed.selected);

  const legacy = {
    tree: {
      kind: 'split', id: 2, axis: 'columns', ratio: 50, even: true,
      first: { kind: 'pane', id: 0, tabs: ['a'], active: 'a' },
      second: { kind: 'pane', id: 1, tabs: ['b'], active: 'b' },
    },
    selected: 1, nextId: 3,
  };
  const fromLegacy = restorePaneLayout(legacy, rows('a', 'b'))!;
  assert.deepEqual(listPanes(fromLegacy.tree).map(pane => Boolean(pane.collapsed)), [false, false]);

  const allCollapsed = {
    tree: {
      kind: 'split', id: 2, axis: 'columns', ratio: 50, even: true,
      first: { kind: 'pane', id: 0, tabs: ['a'], active: 'a', collapsed: true },
      second: { kind: 'pane', id: 1, tabs: ['b'], active: 'b', collapsed: true },
    },
    selected: 1, nextId: 3,
  };
  const recovered = restorePaneLayout(allCollapsed, rows('a', 'b'))!;
  assert.equal(listPanes(recovered.tree).some(pane => !pane.collapsed), true);
  assert.equal(listPanes(recovered.tree).find(pane => pane.id === recovered.selected)?.collapsed, undefined);
  assert.equal(p0, 0);
});

test('preferences keep known values only', () => {
  assert.deepEqual(mergePreferences(defaultPreferences, { chatFontSize: '18', chatContentWidth: 'wide', compact: 'yes', paneMinWidth: '1200' }),
    { ...defaultPreferences, chatFontSize: '18', paneMinWidth: '1200' });
  assert.deepEqual(mergePreferences(defaultPreferences, null), defaultPreferences);
  assert.deepEqual(mergePreferences(defaultPreferences, { chatSendKey: 'modifier', compact: true }),
    { ...defaultPreferences, chatSendKey: 'modifier', compact: true });
  assert.equal(defaultPreferences.chatShowThinking, true);
  assert.deepEqual(mergePreferences(defaultPreferences, { chatShowThinking: false }), { ...defaultPreferences, chatShowThinking: false });
  assert.deepEqual(mergePreferences(defaultPreferences, { chatShowThinking: 'no' }), defaultPreferences);
});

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
  assert.equal(mergePreferences({ ...defaultPreferences, chatFontSize: '17' }, { chatFontSize: '25' }).chatFontSize, '17');
});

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

test('every px font size in the renderer styles follows --pf-ui-scale, except the conversation text\'s', () => {
  const root = new URL('../src/renderer/', import.meta.url);
  const conversation = new Set(['session-markdown.css', 'markdown-diagram.css']);
  const sheets = styles(root).filter(name => !conversation.has(name.split('/').at(-1)!));
  assert.ok(sheets.length > 40);
  const fixed = sheets.flatMap(name => readFileSync(new URL(name, root), 'utf8').replaceAll('var(--pf-ui-min-font, 0px)', '').split('\n')
    .flatMap((line, index) => !line.includes('var(--pf-chat-font-size') && /(?<![\w-])font(-size)?:[^;]*?(?<![\w.])\d+(\.\d+)?px(?! \* var\(--pf-ui-scale, 1\)\))/.test(line) ? [`${name}:${index + 1}`] : []));
  assert.deepEqual(fixed, []);
});

test('only tokens.css and the launcher name a font stack', () => {
  const root = new URL('../src/', import.meta.url);
  const text = (name: string) => readFileSync(new URL(name, root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const strays = styles(root).filter(name => !/tokens\.css$|launcher\/style\.css$/.test(name)).flatMap(name => text(name).split('\n')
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

function styles(root: URL) {
  const ui = new URL('../../../packages/ui/src/', import.meta.url);
  return [root, ui].flatMap(dir => (readdirSync(dir, { recursive: true }) as string[])
    .filter(name => name.endsWith('.css')).map(name => dir === root ? name : new URL(name, dir).href));
}
