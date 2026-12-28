import { useLayoutEffect, useSyncExternalStore } from 'react';

/** The operating system, the client apps (setThemeSource) and the AIHub page know only these two. */
export type Scheme = 'light' | 'dark';
/** A palette the page shows (tokens.css); 雾青 is a light one. */
export type Theme = Scheme | 'mist';
/** `system` follows the operating system's light or dark setting and its changes. */
export type ThemeChoice = 'system' | Theme;

/** In the order 设置 › 界面 › 外观 and the top bar's theme menu (ThemeMenu.tsx) both list them. */
export const themeChoices = [['system', '跟随系统'], ['light', '浅色'], ['mist', '雾青'], ['dark', '深色']] as const satisfies
  readonly (readonly [ThemeChoice, string])[];
export const isThemeChoice = (value: unknown): value is ThemeChoice => themeChoices.some(([choice]) => choice === value);

/** 雾青 is light, so color-scheme, the diagrams' colours and the client apps take it as light. */
export const themeScheme = (theme: Theme): Scheme => theme === 'dark' ? 'dark' : 'light';

/** Each palette's --canvas (tokens.css): what the client apps paint around the page, the Mac window and Android's system bars. */
export const themeCanvas: Readonly<Record<Theme, string>> = { light: '#f7f7f8', mist: '#ecf3f0', dark: '#1e1e20' };

/**
 * setThemeSource's arguments: the apps accept only system, light or dark, so a palette goes as its scheme, with its
 * canvas beside it. 跟随系统 has no canvas: the apps follow the system with their own colours, the same as light's and
 * dark's.
 */
export const appThemeSource = (choice: ThemeChoice): readonly ['system'] | readonly [Scheme, string] =>
  choice === 'system' ? ['system'] : [themeScheme(choice), themeCanvas[choice]];

const darkQuery = '(prefers-color-scheme: dark)';
const systemTheme = (): Theme => matchMedia(darkQuery).matches ? 'dark' : 'light';
function onSystemChange(listener: () => void) {
  const query = matchMedia(darkQuery);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

export function useResolvedTheme(choice: ThemeChoice): Theme;
export function useResolvedTheme(choice: ThemeChoice | undefined): Theme | undefined;
export function useResolvedTheme(choice: ThemeChoice | undefined) {
  const system = useSyncExternalStore(onSystemChange, systemTheme);
  return choice === 'system' ? system : choice;
}

/**
 * On <html data-theme> with its scheme as color-scheme, so the page, ::backdrop and every surface share one token set.
 * Returns the theme it shows.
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
