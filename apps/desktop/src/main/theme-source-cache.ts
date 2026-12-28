import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@polyforge/kernel';
import { isThemeSource } from '../shared/window-chrome.ts';
import type { ThemeSource } from '../shared/window-chrome.ts';

export const THEME_SOURCE_FILE = 'theme-source';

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
