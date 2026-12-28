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

interface ReadOptions {
  /** what is read, before an error */
  what?: string;
  /** bytes of stdin at most */
  maxStdin?: number;
  /** false: "-" and "@path" alone are accepted */
  inline?: boolean;
}

/** "-" reads stdin, "@path" the file (relative to the working directory); any other value is the literal. */
export function readValueOrStdin(cli: Input, v: string, { what = '', maxStdin, inline = true }: ReadOptions = {}): string {
  if (v === '-') return readStdin(cli).toString('utf8', 0, maxStdin);
  if (v.startsWith('@')) {
    const path = v.slice(1);
    try {
      return readFileSync(resolve(cli.cwd, path), 'utf8');
    } catch (e) {
      const err = readError(path, e);
      throw what === '' ? err : new Error(`${what}: ${err.message}`, { cause: e });
    }
  }
  if (!inline) throw new Error(`${what} is @file (or - for stdin), not inline text`);
  return v;
}

/** The positionals as one text: a single "-" or "@path" is read, words are joined. */
export function readWords(cli: Input, words: readonly string[], options?: ReadOptions): string {
  const [first = ''] = words;
  return words.length === 1 && (first === '-' || first.startsWith('@')) ? readValueOrStdin(cli, first, options) : words.join(' ');
}

function readError(path: string, cause: unknown): Error {
  const { code, syscall } = cause as NodeJS.ErrnoException;
  if (!code) return cause instanceof Error ? cause : new Error(String(cause));
  const op = code === 'EISDIR' || syscall === 'read' ? 'read' : syscall === 'stat' || syscall === 'lstat' ? syscall : 'open';
  return Object.assign(new Error(`${op} ${path}: ${errnoText(code)}`, { cause }), { code });
}
