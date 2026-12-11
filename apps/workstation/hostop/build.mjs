import { build } from 'esbuild';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [outfile, ...extra] = process.argv.slice(2);
if (!outfile || extra.length) {
  process.stderr.write('usage: node apps/workstation/hostop/build.mjs <output-file>\n');
  process.exitCode = 2;
} else {
  await build({ entryPoints: [fileURLToPath(new URL('./main.ts', import.meta.url))], outfile: resolve(outfile),
    bundle: true, platform: 'node', target: 'node24', format: 'esm', legalComments: 'none' });
}
