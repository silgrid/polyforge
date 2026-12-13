import { build } from 'esbuild';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { alias, notice } from '../pf/scripts/third-party.mjs';

export function buildHostop(outfile, plugins = []) {
  return build({ entryPoints: [fileURLToPath(new URL('./main.ts', import.meta.url))], outfile: resolve(outfile),
    bundle: true, platform: 'node', target: 'node24', format: 'esm', legalComments: 'none',
    alias, banner: { js: notice() }, plugins });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [outfile, ...extra] = process.argv.slice(2);
  if (!outfile || extra.length) {
    process.stderr.write('usage: node apps/hostop/build.mjs <output-file>\n');
    process.exitCode = 2;
  } else await buildHostop(outfile);
}
