// carries: apps/client/src/renderer/ui/theme.ts, apps/client/src/renderer/client-state.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeClientState } from '../src/renderer/client-state.ts';
import { appThemeSource, isThemeChoice, themeScheme } from '../src/renderer/ui/theme.ts';

test('雾青 (pi-web\'s mist) is a theme choice the page saves and reads back', { timeout: 10_000 }, () => {
  assert.deepEqual(decodeClientState({ theme: 'mist' }), { theme: 'mist' });
  for (const choice of ['system', 'light', 'mist', 'dark']) assert.equal(isThemeChoice(choice), true, choice);
  // pi-web's other palettes (松夜 among them) are not this page's: an unknown value keeps the default, 跟随系统.
  for (const value of ['pine', 'Mist', 'auto', '', 1, null]) {
    assert.equal(isThemeChoice(value), false, String(value));
    assert.deepEqual(decodeClientState({ theme: value }), {}, String(value));
  }
});

test('雾青 is a light scheme: color-scheme, diagrams and the client apps treat it as light', { timeout: 10_000 }, () => {
  assert.equal(themeScheme('mist'), 'light');
  assert.equal(themeScheme('light'), 'light');
  assert.equal(themeScheme('dark'), 'dark');
  // The Mac, Android and iOS apps accept only system, light or dark (window-chrome.ts isThemeSource, ShellPolicy.kt,
  // Bridge.swift) and throw on anything else: 雾青 reaches them as light.
  assert.equal(appThemeSource('mist'), 'light');
  assert.equal(appThemeSource('light'), 'light');
  assert.equal(appThemeSource('dark'), 'dark');
  assert.equal(appThemeSource('system'), 'system');
});
