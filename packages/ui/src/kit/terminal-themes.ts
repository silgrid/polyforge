import type { CSSProperties } from 'react';
import type { ITheme } from '@xterm/xterm';
import type { SettingsPreferences } from './shell-preferences.ts';
import { themeScheme } from './ui/theme.ts';
import type { Theme } from './ui/theme.ts';

export type TerminalThemeChoice = NonNullable<SettingsPreferences['terminalTheme']>;
export type TerminalPalette = Exclude<TerminalThemeChoice, 'follow'>;
type Colors = Required<Pick<ITheme, 'foreground' | 'background' | 'cursor' | 'cursorAccent' | 'selectionBackground' | 'black' | 'red' |
  'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'white' | 'brightBlack' | 'brightRed' | 'brightGreen' | 'brightYellow' | 'brightBlue' |
  'brightMagenta' | 'brightCyan' | 'brightWhite'>> & Pick<ITheme, 'selectionForeground'>;
type Panel = { muted: string; line: string; button: string; buttonHover: string; buttonLine: string; buttonText: string };
export type TerminalThemeSpec = { label: string; colors: Colors; panel?: Panel };

export const ansiKeys = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen',
  'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'] as const satisfies readonly (keyof Colors)[];

// NOTICE names each palette's upstream, copyright and licence: change both together.
// Tokyo Night (folke/tokyonight.nvim, Apache-2.0) is modified: recast here as an object.
// Solarized's Dark brightBlack and Light brightWhite differ from upstream, whose equal the background.
export const terminalThemes: Readonly<Record<TerminalPalette, TerminalThemeSpec>> = {
  default: {
    label: '默认',
    colors: {
      background: '#171c24', foreground: '#dce0e6', cursor: '#8bbaff', cursorAccent: '#000000', selectionBackground: '#394f73',
      black: '#2e3436', red: '#cc0000', green: '#4e9a06', yellow: '#c4a000', blue: '#3465a4', magenta: '#75507b', cyan: '#06989a',
      white: '#d3d7cf', brightBlack: '#555753', brightRed: '#ef2929', brightGreen: '#8ae234', brightYellow: '#fce94f',
      brightBlue: '#729fcf', brightMagenta: '#ad7fa8', brightCyan: '#34e2e2', brightWhite: '#eeeeec',
    },
    panel: { muted: '#bbc6d6', line: '#323b49', button: '#232c39', buttonHover: '#303e52', buttonLine: '#4e5c71', buttonText: '#e2eaf7' },
  },
  'one-dark': {
    label: 'One Dark',
    colors: {
      background: '#282c34', foreground: '#abb2bf', cursor: '#528bff', cursorAccent: '#282c34', selectionBackground: '#abb2bf30',
      black: '#3f4451', red: '#e05561', green: '#8cc265', yellow: '#d18f52', blue: '#4aa5f0', magenta: '#c162de', cyan: '#42b3c2',
      white: '#d7dae0', brightBlack: '#4f5666', brightRed: '#ff616e', brightGreen: '#a5e075', brightYellow: '#f0a45d',
      brightBlue: '#4dc4ff', brightMagenta: '#de73ff', brightCyan: '#4cd1e0', brightWhite: '#e6e6e6',
    },
  },
  dracula: {
    label: 'Dracula',
    colors: {
      background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36', selectionBackground: '#44475a',
      black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd',
      white: '#f8f8f2', brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5',
      brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff',
    },
  },
  nord: {
    label: 'Nord',
    colors: {
      background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440', selectionBackground: '#4c566a',
      black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0',
      white: '#e5e9f0', brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4',
    },
  },
  'solarized-dark': {
    label: 'Solarized Dark',
    colors: {
      background: '#002b36', foreground: '#839496', cursor: '#839496', cursorAccent: '#073642', selectionBackground: '#073642',
      selectionForeground: '#93a1a1',
      black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198',
      white: '#eee8d5', brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
      brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3',
    },
  },
  'solarized-light': {
    label: 'Solarized Light',
    colors: {
      background: '#fdf6e3', foreground: '#657b83', cursor: '#657b83', cursorAccent: '#eee8d5', selectionBackground: '#eee8d5',
      selectionForeground: '#586e75',
      black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198',
      white: '#eee8d5', brightBlack: '#002b36', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
      brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#93a1a1',
    },
  },
  'gruvbox-dark': {
    label: 'Gruvbox Dark',
    colors: {
      background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828', selectionBackground: '#665c54',
      black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921', blue: '#458588', magenta: '#b16286', cyan: '#689d6a',
      white: '#a89984', brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f',
      brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2',
    },
  },
  'tokyo-night': {
    label: 'Tokyo Night',
    colors: {
      background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26', selectionBackground: '#283457',
      selectionForeground: '#c0caf5',
      black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff',
      white: '#a9b1d6', brightBlack: '#414868', brightRed: '#ff899d', brightGreen: '#9fe044', brightYellow: '#faba4a',
      brightBlue: '#8db0ff', brightMagenta: '#c7a9ff', brightCyan: '#a4daff', brightWhite: '#c0caf5',
    },
  },
  'github-light': {
    label: 'GitHub Light',
    colors: {
      background: '#ffffff', foreground: '#1f2328', cursor: '#0969da', cursorAccent: '#ffffff', selectionBackground: '#0969da33',
      black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#4d2d00', blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83',
      white: '#6e7781', brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#633c01',
      brightBlue: '#218bff', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f',
    },
  },
};

export const terminalThemeChoices: readonly (readonly [TerminalThemeChoice, string])[] = [
  ['default', terminalThemes.default.label], ['follow', '跟随界面'],
  ...Object.entries(terminalThemes).filter(([key]) => key !== 'default').map(([key, spec]) => [key as TerminalPalette, spec.label] as const),
];

export const followPalette = (page: Theme): TerminalPalette => themeScheme(page) === 'light' ? 'github-light' : 'default';

export function terminalTheme(choice: TerminalThemeChoice, page: Theme): TerminalThemeSpec {
  return terminalThemes[choice === 'follow' ? followPalette(page) : choice];
}

export function terminalPanelStyle({ colors, panel }: TerminalThemeSpec): CSSProperties {
  const mix = (percent: number) => `color-mix(in srgb, ${colors.foreground} ${percent}%, ${colors.background})`;
  const { muted, line, button, buttonHover, buttonLine, buttonText } = panel ?? {
    muted: mix(80), line: mix(18), button: mix(7), buttonHover: mix(14), buttonLine: mix(35), buttonText: colors.foreground,
  };
  return {
    '--pf-term-bg': colors.background, '--pf-term-fg': colors.foreground, '--pf-term-muted': muted, '--pf-term-line': line,
    '--pf-term-button': button, '--pf-term-button-hover': buttonHover, '--pf-term-button-line': buttonLine,
    '--pf-term-button-text': buttonText, '--pf-term-focus': colors.cursor,
  } as CSSProperties;
}
