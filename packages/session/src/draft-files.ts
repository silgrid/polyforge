import { readdirSync, readFileSync } from 'node:fs';
import { failure } from '@polyforge/kernel';

function unlessMissing<Found, Missing>(read: () => Found, missing: Missing): Found | Missing {
  try { return read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing;
    throw error;
  }
}

export const namesIn = (dir: string): string[] => unlessMissing(() => readdirSync(dir), []);
export const textIn = (file: string): string | undefined => unlessMissing(() => readFileSync(file, 'utf8'), undefined);

export function draftNamed(id: unknown, names: string[]): string {
  const found = names.find(name => name === id);
  if (!found) throw failure(404, '这份草稿已经不在了。');
  return found;
}
