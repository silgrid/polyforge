// run.ts — one pf invocation (polyforge#286 dev.29 C0; Go:
// internal/polyforge/cli/cli.go Run, exitCode, renderError,
// refuseConnectionOverride, warnInheritedConnectionEnv). Exit codes:
// 0 success; 1 a client-class failure (local validation, a sub-action's
// flag or argument error, a 4xx answer, a transport failure); 2 a
// server-class failure (a 5xx answer), an unknown verb, and a parse error
// of the global or the verb's own flag set.

import type { CliContext, Reader } from './context.ts';
import type { Command } from './command.ts';
import type { Writer } from './flag.ts';

/** The process I/O and environment a run sees (the binary: fds 0/1/2, process.env, process.cwd()). */
export interface RunIO {
  stdin: Reader;
  stdout: Writer;
  stderr: Writer;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now?: () => Date;
}

/** Test seams: the verb table (default: the kernel's). */
export interface RunOptions {
  commands?: readonly Command[];
}

/** cli.go Run: argv without the program name → the exit code. */
export async function run(argv: readonly string[], io: RunIO, opts: RunOptions = {}): Promise<number> {
  throw new Error('unimplemented: run');
}

/** cli.go exitCode: 2 for a PfError whose code is 5xx, else 1. */
export function exitCode(err: unknown): number {
  throw new Error('unimplemented: exitCode');
}

/** cli.go renderError: "pf: CODE: detail" / "pf: <message>"; under --json a PfError is its envelope line instead. */
export function renderError(cli: Pick<CliContext, 'json' | 'stderr'>, err: unknown): void {
  throw new Error('unimplemented: renderError');
}

/** cli.go localRepairVerbs: the local verbs that ignore an inherited PF_SERVER/PF_API_KEY with a notice. */
export const localRepairVerbs: readonly string[] = ['config', 'profile', 'doctor', 'init', 'migrate', 'version'];
