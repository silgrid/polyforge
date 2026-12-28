#!/usr/bin/env node
// Usage: node scripts/build.mjs [--outfile F] [--version V] [--commit C] [--shebang PATH] [--metafile F]

import { build } from 'esbuild';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { alias, notice } from '../../../tools/third-party.mjs';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    outfile: { type: 'string', default: join(pkg, 'dist', 'bin', 'pf') },
    version: { type: 'string', default: process.env.PF_BUILD_VERSION || 'dev' },
    commit: { type: 'string', default: process.env.PF_BUILD_COMMIT || '' },
    shebang: { type: 'string', default: '/usr/bin/env node' },
    metafile: { type: 'string' },
  },
});
const outfile = resolve(values.outfile);

const verbsDir = join(pkg, 'src', 'verbs');
const dirs = existsSync(verbsDir) ? readdirSync(verbsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(verbsDir, d.name, 'index.ts'))).map((d) => d.name).sort() : [];
const verbsIndex = {
  name: 'pf-verbs-index',
  setup(b) {
    b.onLoad({ filter: /[\\/]kernel[\\/]verbs-index\.ts$/ }, () => ({
      loader: 'ts',
      resolveDir: join(pkg, 'src', 'kernel'),
      contents: `export const verbModules = {${dirs.map((d) => `${JSON.stringify(d)}: () => import(${JSON.stringify(`../verbs/${d}/index.ts`)})`).join(', ')}};\n`,
    }));
  },
};
mkdirSync(dirname(outfile), { recursive: true });
const result = await build({
  entryPoints: [join(pkg, 'src', 'main.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  conditions: ['source'],
  alias,
  define: { __PF_VERSION__: JSON.stringify(values.version), __PF_COMMIT__: JSON.stringify(values.commit) },
  banner: { js: `#!${values.shebang}\n${notice()}` },
  footer: { js: 'boot();\nawait main(process.argv.slice(2));' },
  minifyWhitespace: true,
  minifySyntax: true,
  legalComments: 'none',
  metafile: values.metafile !== undefined,
  logLevel: 'warning',
  plugins: [verbsIndex],
});
if (values.metafile) writeFileSync(values.metafile, JSON.stringify(result.metafile));
chmodSync(outfile, 0o755);
process.stdout.write(`${outfile} ${statSync(outfile).size} bytes; verb modules: ${dirs.join(', ') || '(none)'}\n`);
