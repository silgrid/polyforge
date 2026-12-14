#!/usr/bin/env node
// build.mjs — bundles the TS pf CLI into one ESM file, a Bundle's bin/pf.mjs
// (the Bundle's bin/pf runs it on the release's own Node; CONTRACT appendix
// I): first line `#!/usr/bin/env node` for a checkout's own use (a Bundle
// never runs it by that line), node:* left external, the workspace
// packages bundled from their TypeScript sources (export condition
// "source"), each lane's verb module included through the kernel's glob
// import and initialized only when its verb runs. The version and the
// source commit are stamped like Go's -ldflags -X. The second line opens
// the license notice of the third-party code bundled (third-party.mjs).
//
//   node scripts/build.mjs [--outfile F] [--version V] [--commit C] [--shebang PATH] [--metafile F]
//
// Defaults: dist/bin/pf; version $PF_BUILD_VERSION or "dev"; commit
// $PF_BUILD_COMMIT or "". Prints the output path and its size.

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

// the verb modules present: src/verbs/<dir>/index.ts, each a lazy import (kernel/verbs-index.ts)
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
  // the shebang, then the license notice of the third-party code bundled (third-party.mjs)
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
