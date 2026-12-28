import { useLayoutEffect, useSyncExternalStore } from 'react';

export type Scheme = 'light' | 'dark';
export type Theme = Scheme | 'mist';
export type ThemeChoice = 'system' | Theme;

export const themeChoices = [['system', '跟随系统'], ['light', '浅色'], ['mist', '雾青'], ['dark', '深色']] as const satisfies
  readonly (readonly [ThemeChoice, string])[];
export const isThemeChoice = (value: unknown): value is ThemeChoice => themeChoices.some(([choice]) => choice === value);

export const themeScheme = (theme: Theme): Scheme => theme === 'dark' ? 'dark' : 'light';

/** Must equal each palette's --canvas (tokens.css). */
export const themeCanvas: Readonly<Record<Theme, string>> = { light: '#f7f7f8', mist: '#ecf3f0', dark: '#1e1e20' };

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

export function useDocumentTheme(choice: ThemeChoice): Theme {
  const theme = useResolvedTheme(choice);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = themeScheme(theme);
  }, [theme]);
  return theme;
}
