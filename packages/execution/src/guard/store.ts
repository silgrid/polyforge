import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync } from 'node:fs';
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
    return readdirSync(this.#root, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.includes('.quarantined.')).map(e => e.name);
  }

  ledger(wi: string): LedgerEntry[] {
    const path = join(this.dir(wi), 'ledger.jsonl');
    if (!existsSync(path)) return [];
    const bytes = readFileSync(path);
    // The newline commits a record. Never append onto a torn UTF-8 suffix.
    const size = bytes.lastIndexOf(10) + 1;
    if (size < bytes.length) truncateSync(path, size);
    if (!size) return [];
    const entries: LedgerEntry[] = bytes.toString('utf8', 0, size - 1).split('\n').map(line => JSON.parse(line));
    const opened = entries[0]?.change;
    // The clone location belongs to this station, not the author of the first entry.
    if (opened?.kind === 'run.opened' && Array.isArray(opened.lane.repos)) {
      for (const repo of opened.lane.repos) repo.dir = join(this.dir(wi), 'repos', repo.name);
    }
    return entries;
  }

  append(wi: string, entry: LedgerEntry) {
    const dir = this.dir(wi);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'ledger.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600, flush: true });
  }

  // The capsule is sealed and will be replaced by the next checkout.
  pending(wi: string): { seq: number; steps: string[]; settings: Run['settings'] } | undefined {
    const file = join(this.#root, '.overrides', wi);
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  }

  defer(run: Run, steps: string[]) {
    const { wi, seq, settings } = run;
    write(join(this.#root, '.overrides', wi), Buffer.from(JSON.stringify({ seq, steps, settings })), 0o600);
  }

  clearPending(wi: string) {
    rmSync(join(this.#root, '.overrides', wi), { force: true });
  }

  snapshot(run: Run) {
    write(join(this.dir(run.wi), 'run.json'), Buffer.from(JSON.stringify(run) + '\n'), 0o600);
  }
}
