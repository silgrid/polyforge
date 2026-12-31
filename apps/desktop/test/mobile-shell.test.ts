import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backOrder, closeLayers, keyboardInset, onPhone } from '@polyforge/ui/kit/browser';
import type { BackLayer } from '@polyforge/ui/kit/browser';

test('back tries the drawer, the panel, a detail, the page, then the conversation; the latest layer of a rank first', () => {
  const calls: string[] = [];
  const layer = (rank: BackLayer['rank'], name: string, result?: boolean): BackLayer => ({ rank, close: () => { calls.push(name); return result; } });
  const layers = [layer('session', 'session'), layer('page', 'page'), layer('panel', 'panel'), layer('drawer', 'drawer-1'),
    layer('drawer', 'drawer-2')];
  assert.deepEqual(backOrder(layers).map(item => item.rank), ['drawer', 'drawer', 'panel', 'page', 'session']);
  assert.equal(closeLayers(layers, 'drawer'), true);
  assert.deepEqual(calls, ['drawer-2']);
  calls.length = 0;
  const declining = [layer('drawer', 'drawer', false), layer('panel', 'panel', false), layer('page', 'page')];
  assert.equal(closeLayers(declining, 'drawer', 'detail'), false);
  assert.deepEqual(calls, ['drawer', 'panel']);
  assert.equal(closeLayers(declining, 'page'), true);
  assert.deepEqual(calls, ['drawer', 'panel', 'page']);
  assert.equal(closeLayers([], 'drawer'), false);
});

test('a level inside the panel (the files panel\'s file, its editor) goes back before the panel closes, after the drawer', () => {
  const calls: string[] = [];
  const layer = (rank: BackLayer['rank'], name: string): BackLayer => ({ rank, close: () => { calls.push(name); } });
  const layers = [layer('panel-level', 'file'), layer('panel', 'panel'), layer('drawer', 'drawer')];
  assert.deepEqual(backOrder(layers).map(item => item.rank), ['drawer', 'panel-level', 'panel']);
  assert.equal(closeLayers(layers.slice(0, 2), 'drawer', 'detail'), true);
  assert.deepEqual(calls, ['file']);
});

test('back closes the terminal after a drawer and before an open file', () => {
  const calls: string[] = [];
  const layer = (rank: BackLayer['rank'], name: string): BackLayer => ({ rank, close: () => { calls.push(name); } });
  const layers = [layer('panel', 'files'), layer('panel-level', 'file'), layer('terminal', 'terminal'), layer('drawer', 'drawer')];
  assert.deepEqual(backOrder(layers).map(item => item.rank), ['drawer', 'terminal', 'panel-level', 'panel']);
  assert.equal(closeLayers(layers.slice(0, 3), 'drawer', 'detail'), true);
  assert.deepEqual(calls, ['terminal']);
});

test('the keyboard inset counts a covering keyboard only', () => {
  assert.equal(keyboardInset(800, null), 0);
  assert.equal(keyboardInset(480, { height: 480, offsetTop: 0 }), 0);
  assert.equal(keyboardInset(800, { height: 744, offsetTop: 0 }), 0);
  assert.equal(keyboardInset(800, { height: 460.4, offsetTop: 0 }), 340);
  assert.equal(keyboardInset(800, { height: 400, offsetTop: 60 }), 340);
});

test('a visual viewport WebKit panned down leaves less to lift: the lifted content ends at the keyboard as seen', () => {
  assert.equal(keyboardInset(844, { height: 508, offsetTop: 120 }), 216);
  assert.equal(keyboardInset(844, { height: 508, offsetTop: 0 }), 336);
  assert.equal(keyboardInset(844, { height: 844, offsetTop: 0 }), 0);
});

test('without a phone app a browser is a phone at the phone layout, the stylesheets\' query', { timeout: 10_000 }, () => {
  const asked: string[] = [];
  const browser = (matches: boolean) => ({ matchMedia: (query: string) => { asked.push(query); return { matches }; } }) as unknown as Window;
  assert.equal(onPhone(browser(true)), true);
  assert.equal(onPhone(browser(false)), false);
  assert.deepEqual([...new Set(asked)], ['(max-width: 700px) and (pointer: coarse)']);
});
