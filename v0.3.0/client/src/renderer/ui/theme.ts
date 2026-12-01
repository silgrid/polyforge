import { useLayoutEffect, useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';
/** The owner's choice: `system` follows the operating system's light or dark setting and its changes. */
export type ThemeChoice = 'system' | Theme;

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
 * Puts the theme on <html data-theme> with its color-scheme, so the page, ::backdrop and every surface share one token
 * set, and returns the theme it shows.
 */
export function useDocumentTheme(choice: ThemeChoice): Theme {
  const theme = useResolvedTheme(choice);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  }, [theme]);
  return theme;
}
