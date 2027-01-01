import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import type { LaneSnapshot, LedgerEntry, Run } from '../model/run.ts';

export function runDir(root: string, runId: string): string {
  const entry = join(root, runId);
  return lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(entry) : entry;
}

export class Store {
  readonly #root: string;
  readonly #dir: (runId: string) => string;
  readonly #reopen?: (lane: LaneSnapshot, dir: string) => void;
  constructor(root: string, dir: (runId: string) => string, reopen?: (lane: LaneSnapshot, dir: string) => void) {
    this.#root = root;
    this.#dir = dir;
    this.#reopen = reopen;
    mkdirSync(root, { recursive: true });
  }

  dir(runId: string): string {
    return this.#dir(runId);
  }

  runs(): string[] {
    return readdirSync(this.#root, { withFileTypes: true })
      .filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.includes('.quarantined.')).map(e => e.name);
  }

  ledger(runId: string): LedgerEntry[] {
    const path = join(this.dir(runId), 'ledger.jsonl');
    if (!existsSync(path)) return [];
    const bytes = readFileSync(path);
    const size = bytes.lastIndexOf(10) + 1;
    if (size < bytes.length) truncateSync(path, size);
    if (!size) return [];
    const entries: LedgerEntry[] = bytes.toString('utf8', 0, size - 1).split('\n').map(line => JSON.parse(line));
    const opened = entries[0]?.change;
    if (opened?.kind === 'run.opened') this.#reopen?.(opened.lane, this.dir(runId));
    return entries;
  }

  append(runId: string, entry: LedgerEntry) {
    const dir = this.dir(runId);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'ledger.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600, flush: true });
  }

  pending(runId: string): { seq: number; steps: string[]; settings: Run['settings'] } | undefined {
    const file = join(this.#root, '.overrides', runId);
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  }

  defer(run: Run, steps: string[]) {
    const { wi: runId, seq, settings } = run;
    write(join(this.#root, '.overrides', runId), Buffer.from(JSON.stringify({ seq, steps, settings })), 0o600);
  }

  clearPending(runId: string) {
    rmSync(join(this.#root, '.overrides', runId), { force: true });
  }

  snapshot(run: Run) {
    const file = join(this.dir(run.wi), 'run.json'), bytes = Buffer.from(JSON.stringify(run) + '\n');
    if (existsSync(file) && readFileSync(file).equals(bytes)) return;
    write(file, bytes, 0o600);
  }
}
