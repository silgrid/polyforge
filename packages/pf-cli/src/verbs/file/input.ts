// input.ts — how `pf file`'s sub-actions read their input (polyforge#286
// dev.29 C1; Go: internal/polyforge/cli/cli.go subFlags, and
// verbs_aihub.go readValueOrStdin).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GoPathError } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/context.ts';
import { FlagSet } from '../../kernel/flag.ts';

/** Go subFlags: the flag set "pf <name>" of one sub-action, its errors and usage on the CLI's stderr. */
export function subFlags(cli: CliContext, name: string): FlagSet {
  return new FlagSet('pf ' + name, cli.stderr);
}

/** The invocations whose stdin was read (Go's io.Reader: a second ReadAll answers nothing). */
const drained = new WeakSet<CliContext>();

/** Go io.ReadAll(ctx.Stdin): the whole input the first time, empty after. */
export function readStdin(cli: CliContext): Buffer {
  if (drained.has(cli)) return Buffer.alloc(0);
  drained.add(cli);
  return cli.stdin.readAll();
}

/**
 * Go readValueOrStdin: "-" reads all stdin, "@path" reads the file (a path
 * relative to the working directory; Go's *PathError text on failure), any
 * other value is the literal.
 */
export function readValueOrStdin(cli: CliContext, v: string): string {
  if (v === '-') return readStdin(cli).toString('utf8');
  if (v.startsWith('@')) {
    const path = v.slice(1);
    if (path === '') throw new GoPathError('open', path, 'ENOENT');
    try {
      return readFileSync(resolve(cli.cwd, path)).toString('utf8');
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (typeof err?.code !== 'string') throw e;
      throw new GoPathError(err.syscall === 'read' ? 'read' : 'open', path, err.code, err.errno);
    }
  }
  return v;
}

/** Go's %v of a []string: "[a b c]". */
export function goList(xs: readonly string[]): string {
  return '[' + xs.join(' ') + ']';
}
