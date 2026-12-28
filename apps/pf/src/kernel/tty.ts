import { isatty } from 'node:tty';
import { readSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { Writer } from './flag.ts';

/** A pipe, a file and /dev/null are not terminals. */
export function termiosOK(fd: number): boolean {
  return isatty(fd);
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Retried while a non-blocking fd has nothing yet; 0 = end of input. */
function readSome(fd: number, buf: Buffer): number {
  for (;;) {
    try {
      return readSync(fd, buf, 0, buf.length, null);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EAGAIN') {
        pause(5);
        continue;
      }
      if (code === 'EOF') return 0;
      throw e;
    }
  }
}

export function readAllFd(fd: number): Buffer {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    const n = readSome(fd, buf);
    if (n === 0) return Buffer.concat(chunks);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
}

/** One line up to "\n" or the end of input, without its line ending. */
export function readOneLine(fd: number): string {
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  for (;;) {
    if (readSome(fd, one) === 0) break;
    bytes.push(one[0]!);
    if (one[0] === 0x0a) break;
  }
  return Buffer.from(bytes).toString('utf8').replace(/[\r\n]+$/, '');
}

/** One line with echo off; the terminal's settings are restored on every return. */
export function readSecretLine(fd: number, stderr: Writer): string {
  const saved = spawnSync('stty', ['-g'], { stdio: [fd, 'pipe', 'ignore'], encoding: 'utf8' });
  if (saved.status !== 0) throw new Error(`stty -g: ${saved.error?.message ?? `exit ${saved.status}`}`);
  const off = spawnSync('stty', ['-echo'], { stdio: [fd, 'ignore', 'ignore'] });
  if (off.status !== 0) throw new Error(`stty -echo: ${off.error?.message ?? `exit ${off.status}`}`);
  try {
    stderr.write('api_key (input hidden): ');
    const line = readOneLine(fd);
    stderr.write('\n');
    return line;
  } finally {
    spawnSync('stty', [saved.stdout.trim()], { stdio: [fd, 'ignore', 'ignore'] });
  }
}
