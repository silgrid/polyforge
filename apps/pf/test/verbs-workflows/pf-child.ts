// bench.ts spawns this from source; the exit code is main's process.exitCode.
import { main } from '../../src/main.ts';

await main(process.argv.slice(2));
