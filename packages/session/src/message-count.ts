// How many messages each session's history.jsonl holds, for the session list. The list is read every few seconds and a
// history may be hundreds of MB, so its first count runs behind the answers, a block at a time, and from then on only
// the rows appended since are read.
import { statSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { linesWith, withFile } from './history-tail.ts';

/** `total`: the messages of the whole file, once it is counted; `messages`: those before byte `offset`. */
type Count = { path: string; size: number; mtime: number; offset: number; messages: number; total?: number };

/** What one turn of the event loop reads. */
const step = 256 * 1024;

export class MessageCounts {
  private readonly marker: Buffer;
  private readonly counts: (line: Buffer) => boolean;
  private readonly files = new Map<string, Count>();
  private readonly waiting = new Set<Count>();
  private reading = false;

  /** `counts` answers whether a row is a message; it is asked about the rows that contain `marker`. */
  constructor(marker: string, counts: (line: Buffer) => boolean) {
    this.marker = Buffer.from(marker);
    this.counts = counts;
  }

  /** The messages in the history at `path`, none without a file; undefined while they are not counted, or cannot be. */
  of(path: string): number | undefined {
    let file;
    try { file = statSync(path, { throwIfNoEntry: false }); }
    catch { return; }
    const { size, mtimeMs: mtime } = file ?? { size: 0, mtimeMs: 0 };
    let count = this.files.get(path);
    if (!count) this.files.set(path, count = { path, size: 0, mtime: 0, offset: 0, messages: 0, total: size ? undefined : 0 });
    if (count.size !== size || count.mtime !== mtime) {
      Object.assign(count, { size, mtime });
      // The few rows of a reply are read at once, so the list shows them with the reply's end.
      if (count.total !== undefined && !this.waiting.has(count) && size - count.offset <= step) this.read(count);
      else {
        this.waiting.add(count);
        void this.readWaiting();
      }
    }
    return count.total;
  }

  /** Forgets the history at `path`: it is gone, or was rewritten rather than appended to. */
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

  /** Counts the next block of `count`'s file; answers whether that was the last. */
  private read(count: Count): boolean {
    let last = false;
    try {
      withFile(count.path, fd => {
        if (fd === undefined) { last = true; return; }
        // A row longer than the block is read whole.
        for (let length = step, from = count.offset; count.offset === from && !last; length *= 2) {
          const to = Math.min(count.size, from + length);
          let messages = 0;
          count.offset = linesWith(fd, from, to, this.marker, line => { if (this.counts(line)) messages++; });
          count.messages += messages;
          last = to === count.size;
        }
      });
    } catch (error) {
      // A read the system refused (too many open files, say) goes again with the next list; a row that does not parse
      // never will, so its file waits for a change.
      if (typeof (error as NodeJS.ErrnoException).errno === 'number') count.mtime = -1;
      else count.total = undefined;
      return true;
    }
    if (last) count.total = count.messages;
    return last;
  }
}
