// The lease requests this station owns, so a restart can release a grant by its request id. The journal never holds the
// plaintext token or a credential.

import { readFile } from 'node:fs/promises';
import { compact, indent } from '@polyforge/contract/host';
import { WrappedError, writeAsync } from '@polyforge/kernel';
import { responseText } from './target.ts';
import type { LeaseJournalEntry } from './types.ts';

function readEntry(value: unknown): LeaseJournalEntry {
  if (value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a lease journal entry');
  const entry: LeaseJournalEntry = {};
  for (const [key, v] of Object.entries(value)) {
    const name = key.toLowerCase();
    if (name !== 'request_id' && name !== 'kind' && name !== 'key' && name !== 'work_item' && name !== 'cycle') continue;
    if (v === null) continue;
    if (typeof v !== 'string') throw new Error(`invalid lease journal ${name}`);
    entry[name] = v;
  }
  return entry;
}

export class LeaseJournal {
  readonly path: string;
  /** serializes the read-modify-write cycles */
  #tail: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  #locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(fn, fn);
    this.#tail = run.catch(() => {});
    return run;
  }

  /** The same id replaces its entry. */
  add(e: LeaseJournalEntry): Promise<void> {
    if (!/\P{White_Space}/u.test(e.request_id ?? '')) return Promise.reject(new Error('aihubclient: lease journal entry carries no request id'));
    return this.#locked(async () => {
      const entries = await this.#read();
      const i = entries.findIndex((x) => (x.request_id ?? '') === e.request_id);
      if (i >= 0) entries[i] = e;
      else entries.push(e);
      await this.#write(entries);
    });
  }

  remove(requestID: string): Promise<void> {
    return this.#locked(async () => {
      await this.#write((await this.#read()).filter((x) => (x.request_id ?? '') !== requestID));
    });
  }

  /** In insertion order. */
  entries(): Promise<LeaseJournalEntry[]> {
    return this.#locked(() => this.#read());
  }

  async #read(): Promise<LeaseJournalEntry[]> {
    let raw: Buffer;
    try {
      raw = await readFile(this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new WrappedError('aihubclient: read lease journal: ', e);
    }
    const text = responseText(raw);
    if (!/\P{White_Space}/u.test(text)) return [];
    try {
      const rows = JSON.parse(text);
      if (rows === null) return [];
      if (!Array.isArray(rows)) throw new Error('expected a lease journal array');
      return rows.map(readEntry);
    } catch (e) {
      throw new WrappedError(`aihubclient: lease journal ${this.path} is not JSON: `, e);
    }
  }

  async #write(entries: LeaseJournalEntry[]): Promise<void> {
    const rows = entries.map(({ request_id = '', kind = '', key = '', work_item = '', cycle }) =>
      ({ request_id, kind, key, work_item, cycle: cycle || undefined }));
    const raw = Buffer.from(indent(compact(JSON.stringify(rows)), '', '  ') + '\n');
    await writeAsync(this.path, raw, 0o600);
  }
}
