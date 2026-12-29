import { statSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { linesWith, withFile } from './history-tail.ts';

/** `at`: when the row before came, if it has a time; the next answer without `worked` counts from it. */
export type Tally = { messages: number; rounds: number; worked: number; at?: number };
type Count = { path: string; size: number; mtime: number; offset: number; tally: Tally; total?: Tally };

const step = 256 * 1024;

export class MessageCounts {
  private readonly marker: Buffer;
  private readonly add: (line: Buffer, tally: Tally) => void;
  private readonly files = new Map<string, Count>();
  private readonly waiting = new Set<Count>();
  private reading = false;

  constructor(marker: string, add: (line: Buffer, tally: Tally) => void) {
    this.marker = Buffer.from(marker);
    this.add = add;
  }

  of(path: string): Tally | undefined {
    let file;
    try { file = statSync(path, { throwIfNoEntry: false }); }
    catch { return; }
    const { size, mtimeMs: mtime } = file ?? { size: 0, mtimeMs: 0 };
    let count = this.files.get(path);
    if (!count) {
      const tally: Tally = { messages: 0, rounds: 0, worked: 0 };
      this.files.set(path, count = { path, size: 0, mtime: 0, offset: 0, tally, total: size ? undefined : tally });
    }
    if (count.size !== size || count.mtime !== mtime) {
      Object.assign(count, { size, mtime });
      if (count.total !== undefined && !this.waiting.has(count) && size - count.offset <= step) this.read(count);
      else {
        this.waiting.add(count);
        void this.readWaiting();
      }
    }
    return count.total;
  }

  forget(path: string): void {
    const count = this.files.get(path);
    if (!count) return;
    this.files.delete(path);
    this.waiting.delete(count);
  }

  private async readWaiting(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    for (const count of this.waiting) {
      do await setImmediate(); while (this.waiting.has(count) && !this.read(count));
      this.waiting.delete(count);
    }
    this.reading = false;
  }

  private read(count: Count): boolean {
    let last = false;
    try {
      withFile(count.path, fd => {
        if (fd === undefined) { last = true; return; }
        for (let length = step, from = count.offset; count.offset === from && !last; length *= 2) {
          const to = Math.min(count.size, from + length);
          const tally = { ...count.tally };
          count.offset = linesWith(fd, from, to, this.marker, line => this.add(line, tally));
          count.tally = tally;
          last = to === count.size;
        }
      });
    } catch (error) {
      if (typeof (error as NodeJS.ErrnoException).errno === 'number') count.mtime = -1;
      else count.total = undefined;
      return true;
    }
    if (last) count.total = count.tally;
    return last;
  }
}
