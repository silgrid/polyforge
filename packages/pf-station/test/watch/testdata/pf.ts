// pf.ts — runs C6's TS pf CLI from source in a child process (e2e.test.ts): the parent hands it a sealed environment
// (HOME, XDG_* and PF_DAEMON_SOCKET under the test's temp dir), so no real cli.toml or station is ever read.
import { run } from '../../../../../apps/pf/src/kernel/index.ts';

const stdin = { fd: 0, readAll: () => Buffer.alloc(0) };
process.exitCode = await run(process.argv.slice(2), { stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() } as Parameters<typeof run>[1]);
