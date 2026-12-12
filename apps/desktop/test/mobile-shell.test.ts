import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backOrder, closeLayers, keyboardInset, onPhone, shellPlatform, shellUserAgentTokens } from '../src/renderer/mobile-shell.ts';
import type { BackLayer } from '../src/renderer/mobile-shell.ts';
import type { ClientAppBridge } from '../src/shared/client-app-bridge.ts';

const chrome = 'Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0.0.0 Mobile Safari/537.36';
// WKWebView's own user agent, then applicationNameForUserAgent (V/ios/App/Sources/WebHost.swift).
const webkit = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const iphone = `${webkit} Mobile/15E148 ${shellUserAgentTokens.ios}0.3.0 (12)`;

test('a phone app is the bridge platform first, its user agent token only without one', () => {
  assert.equal(shellPlatform({ platform: 'android' }, 'Mozilla/5.0'), 'android');
  assert.equal(shellPlatform({ platform: 'ios' }, 'Mozilla/5.0'), 'ios');
  // Another app's WebView (wv, Android; a plain WKWebView or Safari on an iPhone) is no shell; each app appends its token.
  assert.equal(shellPlatform(undefined, chrome), undefined);
  assert.equal(shellPlatform(undefined, `${webkit} Mobile/15E148 Safari/604.1`), undefined);
  assert.equal(shellPlatform(undefined, `${chrome} ${shellUserAgentTokens.android}0.1.0`), 'android');
  assert.equal(shellPlatform(undefined, iphone), 'ios');
  // The token is exact: no other spelling counts.
  assert.equal(shellPlatform(undefined, `${webkit} PolyforgeiOS/0.3.0`), undefined);
  // A bridge without a platform (the Mac app) falls back to the user agent; one naming a platform wins over it, and
  // an unknown one is no phone app.
  assert.equal(shellPlatform({}, 'Mozilla/5.0 (Macintosh) Electron/45'), undefined);
  assert.equal(shellPlatform({ platform: 'ios' }, `${chrome} ${shellUserAgentTokens.android}0.1.0`), 'ios');
  assert.equal(shellPlatform({ platform: 'android' }, iphone), 'android');
  assert.equal(shellPlatform({ platform: 'windows' as ClientAppBridge['platform'] }, iphone), undefined);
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

test('a level inside the panel (the files panel\'s file, its editor) goes back before the panel closes, after the drawer', () => {
  const calls: string[] = [];
  const layer = (rank: BackLayer['rank'], name: string): BackLayer => ({ rank, close: () => { calls.push(name); } });
  // The panel's layer registered after the level's (React runs a child's effects first): the level still goes first.
  const layers = [layer('panel-level', 'file'), layer('panel', 'panel'), layer('drawer', 'drawer')];
  assert.deepEqual(backOrder(layers).map(item => item.rank), ['drawer', 'panel-level', 'panel']);
  assert.equal(closeLayers(layers.slice(0, 2), 'drawer', 'detail'), true);
  assert.deepEqual(calls, ['file']);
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

test('a visual viewport WebKit panned down leaves less to lift: the lifted content ends at the keyboard as seen', () => {
  // iPhone 15 (844 pt), a 336 pt keyboard: WebKit panned 120 pt to the composer; once the page scrolled back, all 336.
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
