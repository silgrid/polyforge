// store.ts — Go: internal/polyforge/task/store.go (polyforge#286 dev.29 E8, TS-SPLIT F21).
//
// The local, atomic, bounded report store: one task's metadata and report is one JSON document
// <dataDir>/task-reports/<id>.json (0600), written through the shared atomic primitive (temp file + fsync + rename),
// so a reader sees no report or a complete one. Pruned oldest-first to the newest RetentionMaxEntries and the last
// RetentionAgeMs. Nothing is uploaded. The bytes are Go's encoding/json of task.Task (task.ts descriptors).

import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { parseRFC3339Nano } from '@polyforge/pf-core/capsule';
import { decode, marshal } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { RetentionAgeMs, RetentionMaxEntries, Task } from './task.ts';

/** The report store root under the station's data dir. */
export const ReportsDirName = 'task-reports';

/** Go's zero time.Time as Unix nanoseconds: an absent or unparsable created_at sorts as it. */
const zeroTimeNs = -62135596800n * 1_000_000_000n;

/** A record's created_at as Unix nanoseconds (Go compares time.Time instants, never the text). */
export function createdNs(t: Task): bigint {
  return (t.created_at ? parseRFC3339Nano(t.created_at) : null) ?? zeroTimeNs;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isNotExist(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Go Store: the task report store. */
export class Store {
  readonly #dir: string;

  /** Go NewStore: the store under <dataDir>/task-reports. */
  constructor(dataDir: string) {
    this.#dir = join(dataDir, ReportsDirName);
  }

  /** The store's root path. */
  dir(): string {
    return this.#dir;
  }

  #path(id: string): string {
    return join(this.#dir, id + '.json');
  }

  /** Go Save: writes t atomically at <dir>/<id>.json (0600); rejects (PfError, no code) on an empty id or a write failure. */
  async save(t: Task): Promise<void> {
    if (t.id === '') throw new PfError('', 'task report: empty id');
    let raw: string;
    try {
      raw = marshal(Task, t);
    } catch (err) {
      throw new PfError('', `task report ${t.id}: ${errText(err)}`, undefined, { cause: err });
    }
    try {
      await writeAsync(this.#path(t.id), Buffer.from(raw), 0o600);
    } catch (err) {
      throw new PfError('', `task report ${t.id}: ${errText(err)}`, undefined, { cause: err });
    }
  }

  /** Go Load: one stored task, null when no report exists (never written, or pruned); an unreadable one rejects. */
  async load(id: string): Promise<Task | null> {
    let raw: string;
    try {
      raw = await readFile(this.#path(id), 'utf8');
    } catch (err) {
      if (isNotExist(err)) return null;
      throw err;
    }
    try {
      return decode(Task, raw);
    } catch (err) {
      throw new PfError('', `task report ${id}: unreadable: ${errText(err)}`, undefined, { cause: err });
    }
  }

  /** Go List: every stored task, oldest first (created_at, then id); a missing store is empty; temp and non-JSON entries are skipped. */
  async list(): Promise<Task[]> {
    let ents;
    try {
      ents = await readdir(this.#dir, { withFileTypes: true });
    } catch (err) {
      if (isNotExist(err)) return [];
      throw err;
    }
    // Go's os.ReadDir answers the entries sorted by name
    const names = ents
      .filter((e) => !e.isDirectory() && e.name.endsWith('.json') && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const out: Task[] = [];
    for (const name of names) {
      const t = await this.load(name.slice(0, -'.json'.length));
      if (t !== null) out.push(t);
    }
    return out.sort((a, b) => {
      const ca = createdNs(a);
      const cb = createdNs(b);
      if (ca === cb) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      return ca < cb ? -1 : 1;
    });
  }

  /** Go Prune: removes reports beyond the newest 50 and the last 7 days (a zero created_at is the oldest); answers how many went. */
  async prune(now: Date): Promise<number> {
    const tasks = (await this.list()).reverse(); // newest first: the rank is the count bound
    const nowNs = BigInt(now.getTime()) * 1_000_000n;
    const ageNs = BigInt(RetentionAgeMs) * 1_000_000n;
    let removed = 0;
    for (const [i, t] of tasks.entries()) {
      const created = createdNs(t);
      const tooOld = created === zeroTimeNs || nowNs - created > ageNs;
      const tooMany = i >= RetentionMaxEntries;
      if (!tooOld && !tooMany) continue;
      try {
        await rm(this.#path(t.id));
      } catch (err) {
        if (!isNotExist(err)) throw err;
      }
      removed++;
    }
    return removed;
  }
}
