// main.ts — bin/pf's entry (polyforge#286 dev.29 C0; Go: cmd/pf/main.go).
// `pf aihub …` is handed to the built-in AIHub binary by process.execve
// (same pid, CONTRACT D2) before anything else loads; everything else is
// the CLI (kernel/run.ts). scripts/build.mjs bundles this file into bin/pf
// (shebang node, one ESM file) and calls main(process.argv.slice(2)).

import { enableCompileCache } from 'node:module';
import { readFileSync, fstatSync } from 'node:fs';
import { forwardAihub } from './kernel/aihub.ts';
import { run } from './kernel/run.ts';

/** fd 0 as the invocation's stdin (read whole on demand; Go's ctx.Stdin). */
const stdin = {
  fd: 0,
  readAll(): Buffer {
    try {
      return readFileSync(0);
    } catch (e) {
      // a closed or absent stdin reads as empty (Go: io.ReadAll on a closed fd answers its error; verbs read "" then)
      if ((e as NodeJS.ErrnoException).code === 'EAGAIN' || (e as NodeJS.ErrnoException).code === 'EBADF' || (e as NodeJS.ErrnoException).code === 'EOF') return Buffer.alloc(0);
      throw e;
    }
  },
};

/** The bin entry: the exit code is process.exitCode (no process.exit: stdout drains first). */
export async function main(argv: readonly string[]): Promise<void> {
  if (argv[0] === 'aihub') {
    const err = forwardAihub(process.argv[1]!, argv.slice(1), process.env);
    process.stderr.write(`pf: aihub: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  void fstatSync;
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
