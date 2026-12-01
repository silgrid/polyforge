// carries: v0.3.0/client/src/renderer/pane-layout.ts, v0.3.0/client/src/renderer/shell-preferences.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '../src/shared/contract.ts';
import { initialPaneLayout, listPanes, reducePanes, restorePaneLayout, savePaneLayout } from '../src/renderer/pane-layout.ts';
import { defaultPreferences, mergePreferences } from '../src/renderer/shell-preferences.ts';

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
  assert.deepEqual(mergePreferences(defaultPreferences, { chatFontSize: '18', chatContentWidth: 'wide', compact: 'yes', paneMinWidth: '280' }),
    { ...defaultPreferences, chatFontSize: '18', paneMinWidth: '280' });
  assert.deepEqual(mergePreferences(defaultPreferences, null), defaultPreferences);
  assert.deepEqual(mergePreferences(defaultPreferences, { chatSendKey: 'modifier', compact: true }),
    { ...defaultPreferences, chatSendKey: 'modifier', compact: true });
});
