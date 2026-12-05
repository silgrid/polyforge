import { useLayoutEffect, useSyncExternalStore } from 'react';

/** A colour scheme. The operating system, the client apps (setThemeSource) and the AIHub page know only these two. */
export type Scheme = 'light' | 'dark';
/** A palette the page shows (style.css): light, dark, or 雾青, pi-web's mist (pi-web lib/theme.ts), a light one. */
export type Theme = Scheme | 'mist';
/** The owner's choice: `system` follows the operating system's light or dark setting and its changes. */
export type ThemeChoice = 'system' | Theme;

const choices: readonly unknown[] = ['system', 'light', 'mist', 'dark'] satisfies ThemeChoice[];
export const isThemeChoice = (value: unknown): value is ThemeChoice => choices.includes(value);

/** A palette's scheme: 雾青 is light, so color-scheme, the diagrams' colours and the client apps take it as light. */
export const themeScheme = (theme: Theme): Scheme => theme === 'dark' ? 'dark' : 'light';

/** A light palette: what the top bar's switch goes back to from 深色. */
export type LightTheme = Exclude<Theme, 'dark'>;

/**
 * What the top bar's switch saves: a light palette shown goes to 深色 and is remembered; 深色 goes back to the light
 * palette last shown or chosen (`lastLight`), 浅色 when there is none — so 雾青 → 深色 → 雾青, not 浅色.
 */
export function themeSwitch(shown: Theme, lastLight: LightTheme | undefined): { theme: Theme; lightTheme?: LightTheme } {
  return shown === 'dark' ? { theme: lastLight ?? 'light' } : { theme: 'dark', lightTheme: shown };
}

/** What a choice in 设置 saves: a light palette is also remembered for the top bar's switch. */
export function themeChoiceUpdate(choice: ThemeChoice): { theme: ThemeChoice; lightTheme?: LightTheme } {
  return choice === 'light' || choice === 'mist' ? { theme: choice, lightTheme: choice } : { theme: choice };
}

/** What the client apps learn of a choice: they accept only system, light or dark, so a palette goes as its scheme. */
export const appThemeSource = (choice: ThemeChoice): 'system' | Scheme => choice === 'system' ? 'system' : themeScheme(choice);

const darkQuery = '(prefers-color-scheme: dark)';
const systemTheme = (): Theme => matchMedia(darkQuery).matches ? 'dark' : 'light';
function onSystemChange(listener: () => void) {
  const query = matchMedia(darkQuery);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

/** The theme a choice shows now; `system` is read from matchMedia and follows its changes. */
export function useResolvedTheme(choice: ThemeChoice): Theme;
export function useResolvedTheme(choice: ThemeChoice | undefined): Theme | undefined;
export function useResolvedTheme(choice: ThemeChoice | undefined) {
  const system = useSyncExternalStore(onSystemChange, systemTheme);
  return choice === 'system' ? system : choice;
}

/**
 * Puts the theme on <html data-theme> with its scheme as color-scheme, so the page, ::backdrop and every surface share
 * one token set, and returns the theme it shows.
 */
export function useDocumentTheme(choice: ThemeChoice): Theme {
  const theme = useResolvedTheme(choice);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = themeScheme(theme);
  }, [theme]);
  return theme;
}
