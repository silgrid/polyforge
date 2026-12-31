import { readdirSync, readFileSync, statSync } from 'node:fs';
import { object as record } from '@polyforge/contract';
import { errorText, failure } from '@polyforge/kernel';

function unlessMissing<Found, Missing>(read: () => Found, missing: Missing): Found | Missing {
  try { return read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing;
    throw error;
  }
}

export const namesIn = (dir: string): string[] => unlessMissing(() => readdirSync(dir), []);
export const textIn = (file: string): string | undefined => unlessMissing(() => readFileSync(file, 'utf8'), undefined);
export const born = (path: string): number => statSync(path).birthtimeMs;
export const unreadable = (problem: string) => failure(400, `设置读不出来：${problem}。`);

export function parseObject(file: string, raw: string): Record<string, unknown> {
  let parsed: Record<string, unknown> | undefined;
  try { parsed = record(JSON.parse(raw)); }
  catch (error) { throw failure(400, `${file} 不是有效的 JSON（${errorText(error)}）。`); }
  if (!parsed) throw failure(400, `${file} 不是有效的 JSON（要写成一个对象）。`);
  return parsed;
}

export function draftNamed(id: unknown, names: string[]): string {
  const found = names.find(name => name === id);
  if (!found) throw failure(404, '这份草稿已经不在了。');
  return found;
}
