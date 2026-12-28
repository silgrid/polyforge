import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { errnoText } from '../transport/uds.ts';
import type { CliContext } from '../kernel/context.ts';

type Input = Pick<CliContext, 'stdin' | 'cwd'>;

/** The invocations whose stdin was read: a second read answers nothing. */
const drained = new WeakSet<Input>();

export function readStdin(cli: Input): Buffer {
  if (drained.has(cli)) return Buffer.alloc(0);
  drained.add(cli);
  return cli.stdin.readAll();
}

/** "-" reads all stdin, "@path" the file (relative to the working directory); any other value is the literal. */
export function readValueOrStdin(cli: Input, v: string): string {
  if (v === '-') return readStdin(cli).toString('utf8');
  if (v.startsWith('@')) {
    const path = v.slice(1);
    // an empty path fails to open; a directory opens, then fails to read
    if (path === '') throw readError(path, { code: 'ENOENT' });
    try {
      return readFileSync(resolve(cli.cwd, path)).toString('utf8');
    } catch (e) {
      throw readError(path, e);
    }
  }
  return v;
}

export function readError(path: string, cause: unknown): Error {
  const { code, syscall } = cause as NodeJS.ErrnoException;
  if (!code) return cause instanceof Error ? cause : new Error(String(cause));
  const op = code === 'EISDIR' || syscall === 'read' ? 'read' : syscall === 'stat' || syscall === 'lstat' ? syscall : 'open';
  return Object.assign(new Error(`${op} ${path}: ${errnoText(code)}`, { cause }), { code });
}
