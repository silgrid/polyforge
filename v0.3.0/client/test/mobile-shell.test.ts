import assert from 'node:assert/strict';
import { test } from 'node:test';
import { androidUserAgentToken, backOrder, closeLayers, isAndroidShell, keyboardInset } from '../src/renderer/mobile-shell.ts';
import type { BackLayer } from '../src/renderer/mobile-shell.ts';

const chrome = 'Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0.0.0 Mobile Safari/537.36';

test('the Android shell is the bridge platform first, its user agent token only without one', () => {
  assert.equal(isAndroidShell({ platform: 'android' }, 'Mozilla/5.0'), true);
  // Another app's WebView (wv, Android) is no shell; the Android app appends its own token.
  assert.equal(isAndroidShell(undefined, chrome), false);
  assert.equal(isAndroidShell(undefined, `${chrome} ${androidUserAgentToken}0.1.0`), true);
  // A bridge without a platform (the Mac app) falls back to the user agent; one naming another platform wins over it.
  assert.equal(isAndroidShell({}, 'Mozilla/5.0 (Macintosh) Electron/45'), false);
  assert.equal(isAndroidShell({ platform: 'ios' as 'android' }, `${chrome} ${androidUserAgentToken}0.1.0`), false);
});

test('back tries the drawer, the panel, a detail, the page, then the conversation; the latest layer of a rank first', () => {
  const calls: string[] = [];
  const layer = (rank: BackLayer['rank'], name: string, result?: boolean): BackLayer => ({ rank, close: () => { calls.push(name); return result; } });
  const layers = [layer('session', 'session'), layer('page', 'page'), layer('panel', 'panel'), layer('drawer', 'drawer-1'),
    layer('drawer', 'drawer-2')];
  assert.deepEqual(backOrder(layers).map(item => item.rank), ['drawer', 'drawer', 'panel', 'page', 'session']);
  assert.equal(closeLayers(layers, 'drawer'), true);
  assert.deepEqual(calls, ['drawer-2']);
  // A layer that closes nothing (false) passes the press on; a range stops before its end rank.
  calls.length = 0;
  const declining = [layer('drawer', 'drawer', false), layer('panel', 'panel', false), layer('page', 'page')];
  assert.equal(closeLayers(declining, 'drawer', 'detail'), false);
  assert.deepEqual(calls, ['drawer', 'panel']);
  assert.equal(closeLayers(declining, 'page'), true);
  assert.deepEqual(calls, ['drawer', 'panel', 'page']);
  assert.equal(closeLayers([], 'drawer'), false);
});

test('the keyboard inset counts a covering keyboard only', () => {
  assert.equal(keyboardInset(800, null), 0);
  // The app or the browser shrank the page: the visual viewport is the whole layout viewport.
  assert.equal(keyboardInset(480, { height: 480, offsetTop: 0 }), 0);
  // A browser's address bar moving is no keyboard.
  assert.equal(keyboardInset(800, { height: 744, offsetTop: 0 }), 0);
  assert.equal(keyboardInset(800, { height: 460.4, offsetTop: 0 }), 340);
  // A page scrolled within the visual viewport keeps the same cover.
  assert.equal(keyboardInset(800, { height: 400, offsetTop: 60 }), 340);
});
