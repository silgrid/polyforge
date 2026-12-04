// tty.ts — the terminal facts a verb asks (polyforge#286 dev.29 C0; Go:
// internal/polyforge/cli/isatty_linux.go termiosOK, secret_linux.go
// readSecretLine, config_write.go readOneLine) and the whole-stdin read.

import { isatty } from 'node:tty';
import { readSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { Writer } from './flag.ts';

/** Go termiosOK: fd is an interactive terminal (a pipe, a file and /dev/null are not). */
export function termiosOK(fd: number): boolean {
  return isatty(fd);
}

/** Sleeps the thread briefly (a non-blocking fd with no data yet). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** One read of fd, retried while a non-blocking fd has nothing yet; 0 = end of input. */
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

/** Go io.ReadAll(fd). */
export function readAllFd(fd: number): Buffer {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    const n = readSome(fd, buf);
    if (n === 0) return Buffer.concat(chunks);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
}

/** Go readOneLine: one line (up to "\n" or the end of input), "\r\n" trimmed from its end. */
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

/**
 * Go readSecretLine: one line from a terminal with echo off (the api_key
 * input), the prompt and the closing newline on stderr; the terminal's
 * settings are restored on every return (stty -g / stty <saved>).
 */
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
