// main.ts — bin/pf's entry (polyforge#286 dev.29 C0; Go: cmd/pf/main.go).
// `pf aihub …` is handed to the built-in AIHub binary by process.execve
// (same pid, argv = the original's less "pf"); everything else is the CLI
// (kernel/run.ts). scripts/build.mjs bundles this file into bin/pf.

/** The bin entry: the exit code is process.exitCode (no process.exit: stdout drains first). */
export async function main(argv: readonly string[]): Promise<void> {
  throw new Error('unimplemented: main');
}
