import {
  closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export function readIfPresent(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}

export function syncPath(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  // A contender may see the directory before its creator has synced the parent.
  syncPath(dirname(path));
}

export function durableRename(from: string, to: string): void {
  renameSync(from, to);
  syncPath(dirname(to));
}

export function replaceJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  durableRename(tmp, path);
}

export function completeLines(data: Buffer): Buffer {
  return data.subarray(0, data.lastIndexOf(10) + 1);
}

export function appendJsonLine(path: string, value: unknown): void {
  const fd = openSync(path, 'a+', 0o600);
  try {
    const data = readFileSync(fd);
    const end = completeLines(data).length;
    // A killed writer can leave a partial record. Never truncate a visible line.
    if (end !== data.length) ftruncateSync(fd, end);
    writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncPath(dirname(path));
}
