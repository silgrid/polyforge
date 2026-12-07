// Reads a session's history.jsonl a block at a time, so that a page costs the rows it shows and not the whole file.
// Only complete lines count: a line without its newline is a row an append (or a crash) left unfinished.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const block = 64 * 1024;

/**
 * Runs `use` with the file open for reading (one open file, so a rewrite through a rename between two of its reads
 * cannot mix two files); `use` gets undefined when there is no such file.
 */
export function withFile<T>(path: string, use: (fd: number | undefined) => T): T {
  let fd: number;
  try { fd = openSync(path, 'r'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return use(undefined);
  }
  try { return use(fd); }
  finally { closeSync(fd); }
}

function readAt(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const count = readSync(fd, buffer, done, length - done, position + done);
    if (count === 0) return buffer.subarray(0, done);
    done += count;
  }
  return buffer;
}

/** The file's size and the length of its complete lines (up to and including its last newline). */
export function completeLength(fd: number): { size: number; complete: number } {
  const { size } = fstatSync(fd);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - block);
    const newline = readAt(fd, end - start, start).lastIndexOf(10);
    if (newline >= 0) return { size, complete: start + newline + 1 };
    end = start;
  }
  return { size, complete: 0 };
}

/**
 * Visits the file's complete lines from the last to the first, each without its newline and with the byte offset it
 * starts at, until `visit` answers false. Answers the length of the complete lines.
 */
export function linesBackward(fd: number, visit: (line: Buffer, start: number) => boolean | void): number {
  let position = fstatSync(fd).size;
  let complete: number | undefined;
  // The line being gathered, its parts in file order; a line may span several blocks.
  let pieces: Buffer[] = [];
  while (position > 0) {
    const start = Math.max(0, position - block);
    const buffer = readAt(fd, position - start, start);
    position = start;
    let end = buffer.length;
    while (end > 0) {
      const newline = buffer.lastIndexOf(10, end - 1);
      if (newline < 0) break;
      if (complete === undefined) complete = start + newline + 1;
      else if (visit(Buffer.concat([buffer.subarray(newline + 1, end), ...pieces]), start + newline + 1) === false) return complete;
      pieces = [];
      end = newline;
    }
    if (complete !== undefined && end > 0) pieces.unshift(buffer.subarray(0, end));
  }
  // The first line, which no newline precedes.
  if (complete !== undefined) visit(Buffer.concat(pieces), 0);
  return complete ?? 0;
}

/** Visits the complete lines that start at or after byte `from` (a line's start) and end before byte `to`, in order. */
export function linesForward(fd: number, from: number, to: number, visit: (line: Buffer) => void): void {
  let carry = Buffer.alloc(0);
  for (let position = from; position < to;) {
    const buffer = readAt(fd, Math.min(block, to - position), position);
    if (!buffer.length) return;
    position += buffer.length;
    const data = carry.length ? Buffer.concat([carry, buffer]) : buffer;
    let start = 0;
    for (let newline = data.indexOf(10); newline >= 0; newline = data.indexOf(10, start)) {
      visit(data.subarray(start, newline));
      start = newline + 1;
    }
    carry = Buffer.from(data.subarray(start));
  }
}
