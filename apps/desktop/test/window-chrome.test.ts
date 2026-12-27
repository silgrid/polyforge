import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { IpcRenderer } from 'electron';
import {
  exposedWindowChrome, isThemeSource, isWindowCanvas, themeSourceSetter, TRAFFIC_LIGHT_POSITION, TRAFFIC_LIGHT_ROW_HEIGHT,
  WINDOW_FULL_SCREEN, WINDOW_FULL_SCREEN_CHANGED, WINDOW_GLASS_RAIL, WINDOW_THEME_SOURCE, windowBackground, windowChrome,
  windowOptions,
} from '../src/main/window-chrome.ts';

// A stand-in for ipcRenderer: records what the preload sends and lets the test play the main process.
function fakeIpc(fullScreen: unknown = false) {
  const sent: unknown[][] = [];
  const ipc = Object.assign(new EventEmitter(), {
    send(channel: string, ...args: unknown[]) { sent.push([channel, ...args]); },
    sendSync(channel: string) { sent.push([channel]); return channel === WINDOW_FULL_SCREEN ? fullScreen : undefined; },
  });
  return { ipc: ipc as unknown as IpcRenderer & EventEmitter, sent };
}

test('the macOS client windows inset their title bar and centre the traffic lights in the brand row', () => {
  // One set of options for the launcher and the workstation window: their traffic lights sit at the same place.
  assert.deepEqual(windowOptions('darwin', false), {
    title: 'Polyforge', backgroundColor: '#f7f7f8', titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 16 },
    vibrancy: 'under-window', visualEffectState: 'active',
  });
  // AppKit's buttons are 16 high: the same gap above and below them in the 48-px top of the brand block, where its mark
  // and name centre (app-shell.css --shell-lights-height), and the launcher's top strip of the same height; the toolbar
  // beside the brand block stays 42.
  assert.equal(TRAFFIC_LIGHT_ROW_HEIGHT, 48);
  const shell = readFileSync(new URL('../src/renderer/app-shell.css', import.meta.url), 'utf8');
  assert.match(shell, /^\s*--shell-lights-height: 48px;$/m);
  assert.match(shell, /^\s*--shell-toolbar-height: 42px;$/m);
  assert.match(readFileSync(new URL('../src/launcher/style.css', import.meta.url), 'utf8'), /^\s*grid-template-rows: 48px /m);
  assert.equal(2 * TRAFFIC_LIGHT_POSITION.y + 16, TRAFFIC_LIGHT_ROW_HEIGHT);
});

test('the preload reports the traffic lights width Electron reserves for them, on macOS only', () => {
  // x inset + three 14-px buttons 6 apart + x inset (WindowButtonsProxy getButtonsContainerBounds).
  assert.deepEqual(windowChrome('darwin'), { titleBar: 'inset', trafficLights: { width: 12 + 54 + 12 } });
  for (const platform of ['linux', 'win32', 'freebsd']) assert.equal(windowChrome(platform), undefined);
});

test('other platforms keep the system title bar for both windows', () => {
  for (const platform of ['linux', 'win32']) {
    const options = windowOptions(platform, false);
    assert.deepEqual(options, { title: 'Polyforge', backgroundColor: '#f7f7f8' });
    assert.equal('titleBarStyle' in options || 'trafficLightPosition' in options || 'visualEffectState' in options, false);
  }
});

test('every window title is fixed and never carries the workstation address', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const dark of [false, true]) assert.equal(windowOptions(platform, dark).title, 'Polyforge');
    assert.equal(windowOptions(platform, false, 'Polyforge Dev').title, 'Polyforge Dev');
  }
});

test('the window background follows the system theme, or the canvas of the page shown', () => {
  assert.equal(windowBackground(false), '#f7f7f8');
  assert.equal(windowBackground(true), '#1e1e20');
  assert.equal(windowBackground(false, '#ecf3f0'), '#ecf3f0');
  assert.equal(windowBackground(true, undefined), '#1e1e20');
  assert.deepEqual(windowOptions('darwin', true), {
    title: 'Polyforge', backgroundColor: '#1e1e20', titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 16 },
    vibrancy: 'under-window', visualEffectState: 'active',
  });
  assert.deepEqual(windowOptions('linux', true), { title: 'Polyforge', backgroundColor: '#1e1e20' });
});

test('the Mac windowChrome carries the full-screen state at page load and every later change', () => {
  const { ipc, sent } = fakeIpc(true);
  const chrome = exposedWindowChrome('darwin', ipc);
  assert.ok(chrome);
  assert.deepEqual([chrome.titleBar, chrome.trafficLights, chrome.fullScreen], ['inset', { width: 78 }, true]);
  assert.deepEqual(sent, [[WINDOW_FULL_SCREEN]]);
  assert.equal(exposedWindowChrome('darwin', fakeIpc(undefined).ipc)?.fullScreen, false);

  const seen: boolean[] = [];
  const stop = chrome.onFullScreenChange(fullScreen => seen.push(fullScreen));
  ipc.emit(WINDOW_FULL_SCREEN_CHANGED, {}, false);
  ipc.emit(WINDOW_FULL_SCREEN_CHANGED, {}, true);
  ipc.emit(WINDOW_FULL_SCREEN_CHANGED, {}, 'yes');
  stop();
  ipc.emit(WINDOW_FULL_SCREEN_CHANGED, {}, false);
  assert.deepEqual(seen, [false, true, false]);
  assert.equal(ipc.listenerCount(WINDOW_FULL_SCREEN_CHANGED), 0);
});

test('the Mac page asks for its glass sidebar, and nothing is sent until it does', () => {
  const { ipc, sent } = fakeIpc();
  const chrome = exposedWindowChrome('darwin', ipc);
  assert.deepEqual(sent, [[WINDOW_FULL_SCREEN]]);
  chrome?.glassRail?.();
  assert.deepEqual(sent, [[WINDOW_FULL_SCREEN], [WINDOW_GLASS_RAIL]]);
});

test('off macOS there is no windowChrome and the preload asks the main process nothing', () => {
  for (const platform of ['linux', 'win32']) {
    const { ipc, sent } = fakeIpc(true);
    assert.equal(exposedWindowChrome(platform, ipc), undefined);
    assert.deepEqual(sent, []);
  }
});

test('setThemeSource forwards only system, light or dark', () => {
  for (const value of ['system', 'light', 'dark']) assert.equal(isThemeSource(value), true);
  const invalid = ['System', 'auto', '', ' dark', null, undefined, 1, true, {}, ['dark'], new String('dark')];
  for (const value of invalid) assert.equal(isThemeSource(value), false);

  const { ipc, sent } = fakeIpc();
  const setThemeSource = themeSourceSetter(ipc);
  setThemeSource('dark');
  setThemeSource('system');
  for (const value of invalid) assert.throws(() => setThemeSource(value as never), TypeError);
  assert.deepEqual(sent, [[WINDOW_THEME_SOURCE, 'dark', undefined], [WINDOW_THEME_SOURCE, 'system', undefined]]);
});

test('setThemeSource carries the page\'s canvas, a #rrggbb colour, and drops anything else', () => {
  for (const value of ['#ecf3f0', '#F7F7F8', '#1e1e20']) assert.equal(isWindowCanvas(value), true, value);
  const invalid = ['ecf3f0', '#ecf3f', '#ecf3f00', '#ecf3fg', 'red', 'rgb(236 243 240)', '', null, undefined, 1, {}, new String('#ecf3f0')];
  for (const value of invalid) assert.equal(isWindowCanvas(value), false, String(value));

  const { ipc, sent } = fakeIpc();
  const setThemeSource = themeSourceSetter(ipc);
  // 雾青: light, with its canvas.
  setThemeSource('light', '#ecf3f0');
  for (const value of invalid) setThemeSource('light', value as never);
  assert.deepEqual(sent, [[WINDOW_THEME_SOURCE, 'light', '#ecf3f0'], ...invalid.map(() => [WINDOW_THEME_SOURCE, 'light', undefined])]);
  assert.throws(() => setThemeSource('mist' as never, '#ecf3f0'), TypeError);
});
