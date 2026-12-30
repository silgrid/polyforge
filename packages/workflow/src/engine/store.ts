import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import type { LedgerEntry, Run } from '../model/run.ts';

export function runDir(root: string, wi: string): string {
  const entry = join(root, wi);
  return lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(entry) : entry;
}

export class Store {
  readonly #root: string;
  readonly #dir: (wi: string) => string;
  constructor(root: string, dir: (wi: string) => string) {
    this.#root = root;
    this.#dir = dir;
    mkdirSync(root, { recursive: true });
  }

  dir(wi: string): string {
    return this.#dir(wi);
  }

  runs(): string[] {
    return readdirSync(this.#root, { withFileTypes: true })
      .filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.includes('.quarantined.')).map(e => e.name);
  }

  ledger(wi: string): LedgerEntry[] {
    const path = join(this.dir(wi), 'ledger.jsonl');
    if (!existsSync(path)) return [];
    const bytes = readFileSync(path);
    const size = bytes.lastIndexOf(10) + 1;
    if (size < bytes.length) truncateSync(path, size);
    if (!size) return [];
    const entries: LedgerEntry[] = bytes.toString('utf8', 0, size - 1).split('\n').map(line => JSON.parse(line));
    const opened = entries[0]?.change;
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
    const file = join(this.dir(run.wi), 'run.json'), bytes = Buffer.from(JSON.stringify(run) + '\n');
    if (existsSync(file) && readFileSync(file).equals(bytes)) return;
    write(file, bytes, 0o600);
  }
}
