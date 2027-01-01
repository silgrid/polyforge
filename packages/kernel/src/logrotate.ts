import { copyFileSync, renameSync, statSync, truncateSync } from 'node:fs';

export function rotateLogIfOversize(file: string, limit: number): void {
  try {
    if (statSync(file).size > limit) renameSync(file, `${file}.1`);
  } catch {}
}

export function rotateLogWhileRunning(file: string, limit: number): void {
  try {
    if (statSync(file).size > limit) {
      copyFileSync(file, `${file}.1`);
      truncateSync(file, 0);
    }
  } catch {}
}
