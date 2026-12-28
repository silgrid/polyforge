import { enableCompileCache } from 'node:module';
import { forwardAihub } from './kernel/aihub.ts';
import { run } from './kernel/run.ts';
import { readAllFd } from './kernel/tty.ts';

const stdin = { fd: 0, readAll: () => readAllFd(0) };

export async function main(argv: readonly string[]): Promise<void> {
  if (argv[0] === 'aihub') {
    const err = forwardAihub(process.argv[1]!, argv.slice(1), process.env);
    process.stderr.write(`pf: aihub: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  // Not before the hand-over above: touching stdout makes a pipe non-blocking for the AIHub binary too.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
    process.exit(0);
  });
  process.exitCode = await run(argv, { stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() });
}

export function boot(): void {
  try {
    enableCompileCache();
  } catch {}
}
