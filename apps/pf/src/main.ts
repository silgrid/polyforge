// main.ts — bin/pf's entry (Go: cmd/pf/main.go).
// `pf aihub …` is handed to the built-in AIHub binary by process.execve
// (same pid, CONTRACT D2) before anything else loads; everything else is
// the CLI (kernel/run.ts). scripts/build.mjs bundles this file into bin/pf
// (shebang node, one ESM file) and calls main(process.argv.slice(2)).

import { enableCompileCache } from 'node:module';
import { forwardAihub } from './kernel/aihub.ts';
import { run } from './kernel/run.ts';
import { readAllFd } from './kernel/tty.ts';

/** fd 0 as the invocation's stdin (read whole on demand; Go's ctx.Stdin). */
const stdin = { fd: 0, readAll: () => readAllFd(0) };

/** The bin entry: the exit code is process.exitCode (no process.exit: stdout drains first). */
export async function main(argv: readonly string[]): Promise<void> {
  if (argv[0] === 'aihub') {
    const err = forwardAihub(process.argv[1]!, argv.slice(1), process.env);
    process.stderr.write(`pf: aihub: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  // A reader that is gone (`pf … | head`) ends the command quietly; any other write error still fails the run.
  // Not before the hand-over above: touching stdout makes a pipe non-blocking for the AIHub binary too.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
    process.exit(0);
  });
  process.exitCode = await run(argv, { stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() });
}

/** Called by the bundle's footer (bin/pf), before main: Node's on-disk code cache for what loads after. */
export function boot(): void {
  try {
    enableCompileCache();
  } catch {
    // a read-only or unwritable cache dir: run uncached
  }
}
