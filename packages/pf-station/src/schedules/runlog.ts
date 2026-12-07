// runlog.ts — this host's record of its schedule runs: one JSON line per run in <data-dir>/schedules/runs.jsonl,
// appended (a crash loses at most the line being written, and a torn last line is skipped on read), trimmed to the
// newest KeepRuns lines once it holds twice as many. It feeds the per-day limit and `pf ops schedules`; nothing
// outside this host reads it.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import type { RunRecord } from './runner.ts';

export const RunLogFile = join('schedules', 'runs.jsonl');
export const KeepRuns = 2000;

export class RunLog {
  readonly #path: string;
  #lines = -1;
  #chain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.#path = join(dataDir, RunLogFile);
  }

  get path(): string {
    return this.#path;
  }

  /** read: every readable record, oldest first ([] when the log is absent). */
  async read(): Promise<RunRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const out: RunRecord[] = [];
    for (const line of raw.split('\n')) {
      if (line === '') continue;
      try {
        const r = JSON.parse(line) as RunRecord;
        if (typeof r?.schedule === 'string' && typeof r.result === 'string') out.push(r);
      } catch {
        // a torn line (a crash mid-append)
      }
    }
    return out;
  }

  /** append: one record, serialized with the other appends; the trim runs in the same turn. */
  append(r: RunRecord): Promise<void> {
    const next = this.#chain.then(async () => {
      await mkdir(join(this.#path, '..'), { recursive: true });
      await appendFile(this.#path, JSON.stringify(r) + '\n', { mode: 0o644 });
      if (this.#lines < 0) this.#lines = (await this.read()).length;
      else this.#lines++;
      if (this.#lines >= 2 * KeepRuns) {
        const keep = (await this.read()).slice(-KeepRuns);
        await writeAsync(this.#path, Buffer.from(keep.map((x) => JSON.stringify(x) + '\n').join('')), 0o644);
        this.#lines = keep.length;
      }
    });
    this.#chain = next.catch(() => {});
    return next;
  }
}

/** firedToday: the runs of name in project that fired on the UTC day holding now. */
export function firedToday(runs: readonly RunRecord[], name: string, project: string, now: Date): number {
  const day = now.toISOString().slice(0, 10);
  return runs.filter((r) => r.schedule === name && r.project === project && r.result === 'fired' && r.at.slice(0, 10) === day).length;
}
