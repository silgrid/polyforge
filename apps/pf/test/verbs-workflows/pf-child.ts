// pf-child.ts — pf from source as a child process: bench.ts spawns it with
// node --conditions=source and an environment of temp directories only; the exit code is main's process.exitCode.
import { main } from '../../src/main.ts';

await main(process.argv.slice(2));
