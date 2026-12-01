// A first-paint cache of the page's theme choice, kept in userData so the next start can colour the launcher and the
// workstation window before any page has loaded. The setting itself lives in the workstation's client-state: once the
// page loads it calls setThemeSource again and overrides this value, so the cache is not a second setting.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isThemeSource } from './window-chrome.ts';
import type { ThemeSource } from './window-chrome.ts';

/** The cache file under userData; it holds exactly one of 'system', 'light' or 'dark'. */
export const THEME_SOURCE_FILE = 'theme-source';

/** The cached choice; a missing, unreadable or malformed file means 'system'. */
export function readThemeSource(directory: string): ThemeSource {
  try {
    const text = readFileSync(join(directory, THEME_SOURCE_FILE), 'utf8');
    return isThemeSource(text) ? text : 'system';
  } catch {
    return 'system';
  }
}

/** Replaces the file in one rename, so a crash leaves the old value or the new one, never a torn one. */
export function writeThemeSource(directory: string, theme: ThemeSource): void {
  const file = join(directory, THEME_SOURCE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, theme);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Reads the cache once; `save` rewrites it only when the choice changes (the page re-sends it on every load). */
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
