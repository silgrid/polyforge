import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync, PfError, errorText } from '@polyforge/kernel';
import { instantNanos } from '../record-time.ts';
import { decode, marshal } from '@polyforge/contract/host';
import { RetentionAgeMs, RetentionMaxEntries, Task } from './task.ts';

export const ReportsDirName = 'task-reports';

const zeroTimeNs = -62135596800n * 1_000_000_000n;

export function createdNs(t: Task): bigint {
  return (t.created_at ? instantNanos(t.created_at) : null) ?? zeroTimeNs;
}

export class Store {
  readonly #dir: string;

  constructor(dataDir: string) {
    this.#dir = join(dataDir, ReportsDirName);
  }

  dir(): string {
    return this.#dir;
  }

  #path(id: string): string {
    return join(this.#dir, id + '.json');
  }

  async save(t: Task): Promise<void> {
    if (t.id === '') throw new PfError('', 'task report: empty id');
    let raw: string;
    try {
      raw = marshal(Task, t);
    } catch (err) {
      throw new PfError('', `task report ${t.id}: ${errorText(err)}`, undefined, { cause: err });
    }
    try {
      await writeAsync(this.#path(t.id), Buffer.from(raw), 0o600);
    } catch (err) {
      throw new PfError('', `task report ${t.id}: ${errorText(err)}`, undefined, { cause: err });
    }
  }

  async load(id: string): Promise<Task | null> {
    let raw: string;
    try {
      raw = await readFile(this.#path(id), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      return decode(Task, raw);
    } catch (err) {
      throw new PfError('', `task report ${id}: unreadable: ${errorText(err)}`, undefined, { cause: err });
    }
  }

  async list(): Promise<Task[]> {
    let ents;
    try {
      ents = await readdir(this.#dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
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

  async prune(now: Date): Promise<number> {
    const tasks = (await this.list()).reverse();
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
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      removed++;
    }
    return removed;
  }
}
