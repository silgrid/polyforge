// input.ts — how a verb reads a value that may come from stdin or a file
// (polyforge#286 dev.29 C1 and C5, one copy since CDEDUP; Go:
// internal/polyforge/cli/verbs_aihub.go readValueOrStdin over ctx.Stdin).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { errnoText } from '../transport/uds.ts';
import type { CliContext } from '../kernel/context.ts';

type Input = Pick<CliContext, 'stdin' | 'cwd'>;

/** The invocations whose stdin was read (Go's io.Reader: a second ReadAll answers nothing). */
const drained = new WeakSet<Input>();

/** Go io.ReadAll(ctx.Stdin): the whole input the first time, empty after. */
export function readStdin(cli: Input): Buffer {
  if (drained.has(cli)) return Buffer.alloc(0);
  drained.add(cli);
  return cli.stdin.readAll();
}

/**
 * Go readValueOrStdin: "-" reads all stdin, "@path" reads the file (a path
 * relative to the working directory; Go's *PathError text on failure), any
 * other value is the literal.
 */
export function readValueOrStdin(cli: Input, v: string): string {
  if (v === '-') return readStdin(cli).toString('utf8');
  if (v.startsWith('@')) {
    const path = v.slice(1);
    // os.ReadFile("") fails to open; a directory opens, then fails to read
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
