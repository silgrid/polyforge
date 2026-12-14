import type { ThemeChoice } from './ui/theme.ts';
import { terminalThemeChoices } from './terminal-themes.ts';

export type SettingsPreferences = {
  /** `system` follows the operating system's light or dark setting. */
  theme?: ThemeChoice;
  /** Whole px (rangePreferences below), kept as its digits as the presets were. */
  chatFontSize?: `${number}`;
  /** 界面字号: the sidebar title's whole px, kept apart for a 普通屏 and a 高清屏 (uiFontSizeKey below). */
  uiFontSizeStandard?: `${number}`;
  uiFontSizeHighDpi?: `${number}`;
  chatContentWidth?: 'narrow' | 'moderate' | 'tiled';
  chatSendKey?: 'enter' | 'modifier';
  /** Whole px in 10 px steps (rangePreferences below), kept as its digits as the presets were. */
  paneMinWidth?: `${number}`;
  compact?: boolean;
  /** 显示思考过程: a reply's thinking summary above its text; off, only 「思考中」 while the model thinks. */
  chatShowThinking?: boolean;
  /** The Shell panel's terminals (terminal-themes.ts): lines each keeps, its cursor, its font and its colours. */
  terminalScrollback?: number;
  terminalCursorStyle?: 'block' | 'bar' | 'underline';
  terminalCursorBlink?: boolean;
  /** A preset font, or `custom`: terminalFontCustom's font stack. */
  terminalFont?: 'system' | 'menlo' | 'sf-mono' | 'jetbrains-mono' | 'fira-code' | 'cascadia-code' | 'custom';
  terminalFontCustom?: string;
  terminalFontSize?: number;
  /** The terminals' colours (terminal-themes.ts): a palette, or `follow`, which takes one by the page's theme. */
  terminalTheme?: 'default' | 'follow' | 'one-dark' | 'dracula' | 'nord' | 'solarized-dark' | 'solarized-light' | 'gruvbox-dark'
    | 'tokyo-night' | 'github-light';
};

type TerminalKey = 'terminalScrollback' | 'terminalCursorStyle' | 'terminalCursorBlink' | 'terminalFont' | 'terminalFontCustom' | 'terminalFontSize'
  | 'terminalTheme';
/** The Shell panel's terminals (WorkspaceShell.tsx), set under 设置 › 界面 › 终端. */
export type TerminalPreferences = Required<Pick<SettingsPreferences, TerminalKey>>;
export type TerminalFont = TerminalPreferences['terminalFont'];

// The workstation keeps these with the rest of the page's UI state (see client-state.ts).
export type ShellPreferences = Required<Pick<SettingsPreferences, 'chatFontSize' | 'uiFontSizeStandard' | 'uiFontSizeHighDpi' |
  'chatContentWidth' | 'chatSendKey' | 'paneMinWidth' | 'compact' | 'chatShowThinking'>> & TerminalPreferences;

/** Lines each terminal keeps above its screen, and the font sizes it takes. */
export const scrollbackRange = { min: 1_000, max: 100_000 } as const;
export const terminalFontSizes = { min: 11, max: 20 } as const;
/**
 * The preferences set with a slider in 设置 › 界面 (InlineRange), kept as their digits: whole px from min in steps.
 * 对话字号 is pi-web's (12–24, step 1); 界面字号 is the sidebar title's size (11–18), one for each kind of screen;
 * 窗格最小宽度 is 600–1980 px (owner 12-05; it was 280–640, a stored value outside the range reads as the default) in
 * pi-web's 10 px steps.
 */
export const rangePreferences = {
  chatFontSize: { min: 12, max: 24, step: 1 },
  uiFontSizeStandard: { min: 11, max: 18, step: 1 },
  uiFontSizeHighDpi: { min: 11, max: 18, step: 1 },
  paneMinWidth: { min: 600, max: 1980, step: 10 },
} as const;
export type RangePreference = keyof typeof rangePreferences;
const maxFontStack = 200;

/** The preset fonts: a name and its font stack. A font the machine lacks falls back to its monospace face. */
export const terminalFonts: Record<Exclude<TerminalFont, 'custom'>, readonly [string, string]> = {
  system: ['系统等宽', 'ui-monospace, SFMono-Regular, Menlo, monospace'],
  menlo: ['Menlo', 'Menlo, monospace'],
  'sf-mono': ['SF Mono', '"SF Mono", SFMono-Regular, ui-monospace, monospace'],
  'jetbrains-mono': ['JetBrains Mono', '"JetBrains Mono", monospace'],
  'fira-code': ['Fira Code', '"Fira Code", monospace'],
  'cascadia-code': ['Cascadia Code', '"Cascadia Code", monospace'],
};

// The defaults match the rendering before these preferences existed (the terminal's colours are the palette 默认), except
// the terminal history (owner: 10 000 lines) and 界面字号 on a 普通屏, one px over the design's 12 (owner 12-04: its small
// text read as blurred on a 1x screen).
export const defaultPreferences: ShellPreferences = {
  chatFontSize: '14', uiFontSizeStandard: '13', uiFontSizeHighDpi: '12',
  chatContentWidth: 'tiled', chatSendKey: 'enter', paneMinWidth: '640', compact: false, chatShowThinking: true,
  terminalScrollback: 10_000, terminalCursorStyle: 'block', terminalCursorBlink: true, terminalFont: 'system',
  terminalFontCustom: '', terminalFontSize: 13, terminalTheme: 'default',
};

const choices = {
  chatContentWidth: ['narrow', 'moderate', 'tiled'],
  chatSendKey: ['enter', 'modifier'],
  terminalCursorStyle: ['block', 'bar', 'underline'],
  terminalFont: [...Object.keys(terminalFonts), 'custom'],
  terminalTheme: terminalThemeChoices.map(([choice]) => choice),
} as const;

const within = (value: unknown, range: { min: number; max: number }): value is number =>
  Number.isInteger(value) && (value as number) >= range.min && (value as number) <= range.max;

/** Why a history length typed in 设置 is refused, if it is. */
export function scrollbackProblem(value: string): string | undefined {
  if (!/^\d+$/.test(value) || !within(Number(value), scrollbackRange)) return `请填写 ${scrollbackRange.min}–${scrollbackRange.max} 的整数。`;
}

/**
 * Why a custom font stack is refused, if it is: font names, quoted or not, separated by commas. It goes into the
 * terminal's style rules, so nothing that could end or open a rule (`;{}()<>\` …) is taken.
 */
export function fontStackProblem(value: string): string | undefined {
  const stack = value.trim();
  if (!stack) return '请填写字体名称，多个用逗号分隔。';
  if (stack.length > maxFontStack) return `字体不能超过 ${maxFontStack} 个字符。`;
  // eslint-disable-next-line no-control-regex
  if (/[;{}()<>\\/:@!*\u0000-\u001f\u007f]/.test(stack) || (stack.split('"').length - 1) % 2 || (stack.split("'").length - 1) % 2) {
    return '只能填写字体名称（可加引号），多个用逗号分隔。';
  }
}

/** The font stack a terminal draws with: the preset's, or the custom one ending in the monospace face. */
export function terminalFontFamily(preferences: Pick<TerminalPreferences, 'terminalFont' | 'terminalFontCustom'>): string {
  const custom = preferences.terminalFontCustom.trim();
  if (preferences.terminalFont !== 'custom') return terminalFonts[preferences.terminalFont][1];
  if (!custom || fontStackProblem(custom)) return terminalFonts.system[1];
  return /(^|,)\s*monospace\s*$/.test(custom) ? custom : `${custom}, monospace`;
}

export function terminalPreferences(state: TerminalPreferences): TerminalPreferences {
  const { terminalScrollback, terminalCursorStyle, terminalCursorBlink, terminalFont, terminalFontCustom, terminalFontSize, terminalTheme } = state;
  return { terminalScrollback, terminalCursorStyle, terminalCursorBlink, terminalFont, terminalFontCustom, terminalFontSize, terminalTheme };
}

/** Keeps only known values; anything else falls back to the current value. */
export function mergePreferences(current: ShellPreferences, patch: unknown): ShellPreferences {
  if (!patch || typeof patch !== 'object') return current;
  const values = patch as Record<string, unknown>;
  const next = { ...current };
  for (const [key, allowed] of Object.entries(choices) as [keyof typeof choices, readonly string[]][]) {
    const value = values[key];
    if (typeof value === 'string' && allowed.includes(value)) Object.assign(next, { [key]: value });
  }
  if (typeof values.compact === 'boolean') next.compact = values.compact;
  if (typeof values.chatShowThinking === 'boolean') next.chatShowThinking = values.chatShowThinking;
  if (typeof values.terminalCursorBlink === 'boolean') next.terminalCursorBlink = values.terminalCursorBlink;
  if (within(values.terminalScrollback, scrollbackRange)) next.terminalScrollback = values.terminalScrollback;
  if (within(values.terminalFontSize, terminalFontSizes)) next.terminalFontSize = values.terminalFontSize;
  for (const [key, range] of Object.entries(rangePreferences) as [RangePreference, typeof rangePreferences[RangePreference]][]) {
    const raw = values[key];
    const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : undefined;
    if (within(value, range) && (value - range.min) % range.step === 0) next[key] = `${value}`;
  }
  const custom = values.terminalFontCustom;
  if (typeof custom === 'string' && (custom === '' || !fontStackProblem(custom))) next.terminalFontCustom = custom.trim();
  return next;
}

/** The 界面字号 kept for this kind of screen: a 高清屏 (devicePixelRatio ≥ 1.5, screen-density.ts) or a 普通屏. */
export const uiFontSizeKey = (highDpi: boolean) => highDpi ? 'uiFontSizeHighDpi' : 'uiFontSizeStandard';

/** How much the interface text grows: 界面字号 over the sidebar title's design size, 12 px. */
export const uiScale = (preferences: Pick<ShellPreferences, 'uiFontSizeStandard' | 'uiFontSizeHighDpi'>, highDpi: boolean) =>
  Number(preferences[uiFontSizeKey(highDpi)]) / 12;

/**
 * Publishes the display preferences that styles outside the shell read: the conversation's text size and width
 * (session-view.css), and the interface text's scale, which every other px font size multiplies (style.css).
 */
export function applyDocumentPreferences(preferences: ShellPreferences, highDpi: boolean) {
  const root = document.documentElement;
  root.style.setProperty('--pf-chat-font-size', `${preferences.chatFontSize}px`);
  root.style.setProperty('--pf-ui-scale', `${uiScale(preferences, highDpi)}`);
  root.dataset.chatWidth = preferences.chatContentWidth;
}
