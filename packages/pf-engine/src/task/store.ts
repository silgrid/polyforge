// store.ts — Go: internal/polyforge/task/store.go (polyforge#286 dev.29 E8, TS-SPLIT F21).
//
// The local, atomic, bounded report store: one task's metadata and report is one JSON document
// <dataDir>/task-reports/<id>.json (0600), written through the shared atomic primitive (temp file + fsync + rename),
// so a reader sees no report or a complete one. Pruned oldest-first to the newest RetentionMaxEntries and the last
// RetentionAgeMs. Nothing is uploaded. The bytes are Go's encoding/json of task.Task (task.ts descriptors).

import { join } from 'node:path';
import type { Task } from './task.ts';

/** The report store root under the station's data dir. */
export const ReportsDirName = 'task-reports';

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

  /** Go Save: writes t atomically at <dir>/<id>.json (0600); rejects (PfError, no code) on an empty id or a write failure. */
  save(t: Task): Promise<void> {
    void t;
    throw new Error('unimplemented: Store.save');
  }

  /** Go Load: one stored task, null when no report exists (never written, or pruned); an unreadable one rejects. */
  load(id: string): Promise<Task | null> {
    void id;
    throw new Error('unimplemented: Store.load');
  }

  /** Go List: every stored task, oldest first (created_at, then id); a missing store is empty; temp and non-JSON entries are skipped. */
  list(): Promise<Task[]> {
    throw new Error('unimplemented: Store.list');
  }

  /** Go Prune: removes reports beyond the newest 50 and the last 7 days (a zero created_at is the oldest); answers how many went. */
  prune(now: Date): Promise<number> {
    void now;
    throw new Error('unimplemented: Store.prune');
  }
}
