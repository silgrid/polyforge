// carries: apps/client/src/renderer/terminal-themes.ts, apps/client/src/renderer/workspace-shell.css, apps/client/src/renderer/app-shell.css
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ansiKeys, followPalette, terminalPanelStyle, terminalTheme, terminalThemeChoices, terminalThemes } from '../src/renderer/terminal-themes.ts';

const hex = /^#[0-9a-f]{6}([0-9a-f]{2})?$/;

test('设置 lists 默认, 跟随界面 and the eight palettes, in that order', { timeout: 10_000 }, () => {
  assert.deepEqual(terminalThemeChoices.map(([, label]) => label), ['默认', '跟随界面', 'One Dark', 'Dracula', 'Nord', 'Solarized Dark',
    'Solarized Light', 'Gruvbox Dark', 'Tokyo Night', 'GitHub Light']);
  assert.deepEqual(terminalThemeChoices.map(([choice]) => choice), ['default', 'follow', 'one-dark', 'dracula', 'nord', 'solarized-dark',
    'solarized-light', 'gruvbox-dark', 'tokyo-night', 'github-light']);
});

test('every palette gives xterm its screen, cursor, selection and all 16 ANSI colours', { timeout: 10_000 }, () => {
  for (const [name, { colors }] of Object.entries(terminalThemes)) {
    for (const key of ['foreground', 'background', 'cursor', 'cursorAccent', 'selectionBackground', ...ansiKeys] as const) {
      assert.match(colors[key], hex, `${name}.${key}`);
    }
    // An opaque screen: the panel around it mixes its colours from these two.
    assert.match(colors.background, /^#[0-9a-f]{6}$/, name);
    assert.match(colors.foreground, /^#[0-9a-f]{6}$/, name);
  }
});

test('默认 is the terminal as it was: its screen, cursor and selection, xterm\'s own ANSI colours and the panel\'s old colours', { timeout: 10_000 }, () => {
  const { colors } = terminalThemes.default;
  assert.deepEqual([colors.background, colors.foreground, colors.cursor, colors.selectionBackground, colors.cursorAccent],
    ['#171c24', '#dce0e6', '#8bbaff', '#394f73', '#000000']);
  // xterm.js's defaults (ThemeService DEFAULT_ANSI_COLORS), which the terminal drew before it had a palette.
  assert.deepEqual(ansiKeys.map(key => colors[key]), ['#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
    '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec']);
  assert.equal(colors.selectionForeground, undefined);
  assert.deepEqual(terminalPanelStyle(terminalThemes.default), {
    '--pf-term-bg': '#171c24', '--pf-term-fg': '#dce0e6', '--pf-term-muted': '#bbc6d6', '--pf-term-line': '#323b49',
    '--pf-term-button': '#232c39', '--pf-term-button-hover': '#303e52', '--pf-term-button-line': '#4e5c71',
    '--pf-term-button-text': '#e2eaf7', '--pf-term-focus': '#8bbaff',
  });
});

test('跟随界面 takes GitHub Light on 浅色 and 雾青 and 默认 on 深色; a palette shows on every page', { timeout: 10_000 }, () => {
  assert.equal(followPalette('light'), 'github-light');
  assert.equal(followPalette('mist'), 'github-light');
  assert.equal(followPalette('dark'), 'default');
  assert.equal(terminalTheme('follow', 'mist'), terminalThemes['github-light']);
  assert.equal(terminalTheme('follow', 'dark'), terminalThemes.default);
  for (const page of ['light', 'mist', 'dark'] as const) assert.equal(terminalTheme('dracula', page), terminalThemes.dracula);
});

test('a palette without panel colours has them mixed from its text into its background, the focus ring in its cursor\'s colour', { timeout: 10_000 }, () => {
  const style = terminalPanelStyle(terminalThemes.nord) as Record<string, string>;
  assert.equal(style['--pf-term-bg'], '#2e3440');
  assert.equal(style['--pf-term-fg'], '#d8dee9');
  assert.equal(style['--pf-term-muted'], 'color-mix(in srgb, #d8dee9 80%, #2e3440)');
  assert.equal(style['--pf-term-line'], 'color-mix(in srgb, #d8dee9 18%, #2e3440)');
  assert.equal(style['--pf-term-button-text'], '#d8dee9');
  assert.equal(style['--pf-term-focus'], '#d8dee9');
});

test('the panel takes the palette\'s colours: no terminal colour is written in its styles', { timeout: 10_000 }, () => {
  const sheet = (name: string) => readFileSync(new URL(`../src/renderer/${name}`, import.meta.url), 'utf8');
  const old = /#(171c24|dce0e6|8bbaff|394f73|323b49|bbc6d6|4e5c71|232c39|e2eaf7|303e52)\b/i;
  for (const name of ['workspace-shell.css', 'app-shell.css']) {
    const lines = sheet(name).split('\n').flatMap((line, index) => old.test(line) ? [`${name}:${index + 1}`] : []);
    assert.deepEqual(lines, []);
  }
  assert.match(sheet('app-shell.css'), /\.shell-shell-panel \{ background: var\(--pf-term-bg\); color: var\(--pf-term-fg\); \}/);
  assert.match(sheet('workspace-shell.css'), /\.xterm-viewport \{ background-color: var\(--pf-term-bg\); \}/);
});
