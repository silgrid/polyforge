import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const block = 64 * 1024;

/** One open file, so a rewrite through a rename between two reads cannot mix two files. */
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

export function linesBackward(fd: number, visit: (line: Buffer, start: number) => boolean | void, end = fstatSync(fd).size): number {
  let position = end;
  let complete: number | undefined;
  let pieces: Buffer[] = [];
  while (position > 0) {
    const start = Math.max(0, position - block);
    const buffer = readAt(fd, position - start, start);
    position = start;
    let until = buffer.length;
    while (until > 0) {
      const newline = buffer.lastIndexOf(10, until - 1);
      if (newline < 0) break;
      if (complete === undefined) complete = start + newline + 1;
      else if (visit(Buffer.concat([buffer.subarray(newline + 1, until), ...pieces]), start + newline + 1) === false) return complete;
      pieces = [];
      until = newline;
    }
    if (complete !== undefined && until > 0) pieces.unshift(buffer.subarray(0, until));
  }
  if (complete !== undefined) visit(Buffer.concat(pieces), 0);
  return complete ?? 0;
}

export function lastLineStarting(fd: number, prefix: Buffer, end: number): number | undefined {
  const needle = Buffer.concat([Buffer.from('\n'), prefix]);
  for (let position = end; position > 0;) {
    const start = Math.max(0, position - block);
    const buffer = readAt(fd, Math.min(end, position + needle.length) - start, start);
    const found = buffer.lastIndexOf(needle);
    if (found >= 0) return start + found + 1;
    if (start === 0 && buffer.subarray(0, prefix.length).equals(prefix)) return 0;
    position = start;
  }
  return undefined;
}

export function linesWith(fd: number, from: number, to: number, marker: Buffer, visit: (line: Buffer) => void): number {
  let carry = Buffer.alloc(0);
  let position = from;
  while (position < to) {
    const buffer = readAt(fd, Math.min(block, to - position), position);
    if (!buffer.length) break;
    position += buffer.length;
    const data = carry.length ? Buffer.concat([carry, buffer]) : buffer;
    const whole = data.lastIndexOf(10) + 1;
    let at = data.indexOf(marker);
    while (at >= 0 && at < whole) {
      const start = data.lastIndexOf(10, at) + 1;
      const end = data.indexOf(10, at);
      visit(data.subarray(start, end));
      at = data.indexOf(marker, end + 1);
    }
    carry = Buffer.from(data.subarray(whole));
  }
  return position - carry.length;
}
