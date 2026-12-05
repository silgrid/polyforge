// carries: apps/client/src/renderer/ui/theme.ts, apps/client/src/renderer/client-state.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decodeClientState } from '../src/renderer/client-state.ts';
import { appThemeSource, isThemeChoice, themeCanvas, themeChoiceUpdate, themeScheme, themeSwitch } from '../src/renderer/ui/theme.ts';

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
  // Bridge.swift) and throw on anything else: 雾青 reaches them as light, with its own canvas beside it (the Mac window
  // and Android's system bars take it; an app without it ignores the second argument).
  assert.deepEqual(appThemeSource('mist'), ['light', '#ecf3f0']);
  assert.deepEqual(appThemeSource('light'), ['light', '#f7f7f8']);
  assert.deepEqual(appThemeSource('dark'), ['dark', '#1e1e20']);
  // 跟随系统: the apps follow the system with their own colours, which are these.
  assert.deepEqual(appThemeSource('system'), ['system']);
});

test('the canvas each palette hands the client apps is its --canvas in style.css', { timeout: 10_000 }, () => {
  const css = readFileSync('src/renderer/style.css', 'utf8');
  const canvas = (selector: string) => {
    const block = css.slice(css.indexOf(`${selector} {`));
    return /--canvas: (#[0-9a-f]{6});/.exec(block.slice(0, block.indexOf('\n}')))?.[1];
  };
  assert.deepEqual(themeCanvas, { light: canvas(':root'), mist: canvas("[data-theme='mist']"), dark: canvas("[data-theme='dark']") });
  for (const value of Object.values(themeCanvas)) assert.match(value, /^#[0-9a-f]{6}$/);
});

test('the top bar\'s switch goes back to the light palette last shown or chosen: 雾青 stays 雾青', { timeout: 10_000 }, () => {
  // A light palette shown goes to dark, and is remembered.
  assert.deepEqual(themeSwitch('mist', undefined), { theme: 'dark', lightTheme: 'mist' });
  assert.deepEqual(themeSwitch('light', 'mist'), { theme: 'dark', lightTheme: 'light' });
  // Dark goes back to the remembered one, 浅色 when none is.
  assert.deepEqual(themeSwitch('dark', 'mist'), { theme: 'mist' });
  assert.deepEqual(themeSwitch('dark', 'light'), { theme: 'light' });
  assert.deepEqual(themeSwitch('dark', undefined), { theme: 'light' });
  // A choice in 设置 that is a light palette is remembered too; 跟随系统 and 深色 leave the memory as it is.
  assert.deepEqual(themeChoiceUpdate('mist'), { theme: 'mist', lightTheme: 'mist' });
  assert.deepEqual(themeChoiceUpdate('light'), { theme: 'light', lightTheme: 'light' });
  assert.deepEqual(themeChoiceUpdate('dark'), { theme: 'dark' });
  assert.deepEqual(themeChoiceUpdate('system'), { theme: 'system' });
  // The memory is saved with the client state and read back; anything else is dropped.
  assert.deepEqual(decodeClientState({ lightTheme: 'mist' }), { lightTheme: 'mist' });
  assert.deepEqual(decodeClientState({ lightTheme: 'light' }), { lightTheme: 'light' });
  for (const value of ['dark', 'system', 'pine', 1, null]) assert.deepEqual(decodeClientState({ lightTheme: value }), {}, String(value));
});
