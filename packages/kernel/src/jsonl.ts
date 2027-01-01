import { appendFileSync, readFileSync, truncateSync } from 'node:fs';

export function readRows<T>(file: string): T[] {
  let data: Buffer;
  try {
    data = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
  const end = data.lastIndexOf(10) + 1;
  if (end < data.length) truncateSync(file, end);
  return data
    .toString('utf8', 0, end)
    .split('\n')
    .filter(line => line)
    .map(line => JSON.parse(line) as T);
}

export function appendRow(file: string, row: unknown): void {
  appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600, flush: true });
}
