import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import type { LedgerEntry, Run } from './model.ts';

export class Store {
  readonly #root: string;
  constructor(root: string) {
    this.#root = root;
    mkdirSync(root, { recursive: true });
  }

  dir(wi: string): string {
    if (!wi || /[/\\]/.test(wi) || wi === '.' || wi === '..') throw new Error('Invalid work item');
    return join(this.#root, wi);
  }

  tickets(): string[] {
    return readdirSync(this.#root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  }

  ledger(wi: string): LedgerEntry[] {
    const path = join(this.dir(wi), 'ledger.jsonl');
    if (!existsSync(path)) return [];
    const bytes = readFileSync(path);
    // The newline commits a record. Never append onto a torn UTF-8 suffix.
    const size = bytes.lastIndexOf(10) + 1;
    if (size < bytes.length) truncateSync(path, size);
    if (!size) return [];
    return bytes.toString('utf8', 0, size - 1).split('\n').map(line => JSON.parse(line));
  }

  append(wi: string, entry: LedgerEntry) {
    const dir = this.dir(wi);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'ledger.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600, flush: true });
  }

  snapshot(run: Run) {
    write(join(this.dir(run.wi), 'run.json'), Buffer.from(JSON.stringify(run) + '\n'), 0o600);
  }
}
