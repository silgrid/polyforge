// A first-paint cache, not a second setting: the page's client-state holds the theme, and a loaded page calls setThemeSource
// again and overrides this value.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@polyforge/kernel';
import { isThemeSource } from '../shared/window-chrome.ts';
import type { ThemeSource } from '../shared/window-chrome.ts';

/** Holds exactly one of 'system', 'light' or 'dark'. */
export const THEME_SOURCE_FILE = 'theme-source';

/** A missing, unreadable or malformed file means 'system'. */
export function readThemeSource(directory: string): ThemeSource {
  try {
    const text = readFileSync(join(directory, THEME_SOURCE_FILE), 'utf8');
    return isThemeSource(text) ? text : 'system';
  } catch {
    return 'system';
  }
}

export function writeThemeSource(directory: string, theme: ThemeSource): void {
  writeFileAtomic(join(directory, THEME_SOURCE_FILE), theme, { mode: 0o666 & ~process.umask() });
}

/** `save` writes only when the choice changes, as the page re-sends it on every load. */
export function themeSourceCache(directory: string) {
  let saved = readThemeSource(directory);
  return {
    initial: saved,
    save(theme: ThemeSource) {
      if (theme === saved) return;
      writeThemeSource(directory, theme);
      saved = theme;
    },
  };
}
