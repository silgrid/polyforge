#!/usr/bin/env node
// build.mjs — bundles the TS pf CLI into bin/pf (polyforge#286 dev.29 C0;
// CONTRACT appendix D1): one ESM file, first line the image's node
// (`#!/opt/polyforge/node/bin/node`), node:* left external, the workspace
// packages bundled from their TypeScript sources (export condition
// "source"), each lane's verb module included through the kernel's glob
// import and initialized only when its verb runs. The version and the
// source commit are stamped like Go's -ldflags -X. The second line opens
// the license notice of the third-party code bundled (third-party.mjs).
//
//   node scripts/build.mjs [--outfile F] [--version V] [--commit C] [--feedback-endpoint URL] [--shebang PATH] [--metafile F]
//
// Defaults: dist/bin/pf; version $PF_BUILD_VERSION or "dev"; commit
// $PF_BUILD_COMMIT or ""; the default intake of `pf feedback`
// $PF_BUILD_FEEDBACK_ENDPOINT or "" (none: reports wait in the outbox).
// Prints the output path and its size.

import { build } from 'esbuild';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { alias, notice } from './third-party.mjs';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    outfile: { type: 'string', default: join(pkg, 'dist', 'bin', 'pf') },
    version: { type: 'string', default: process.env.PF_BUILD_VERSION || 'dev' },
    commit: { type: 'string', default: process.env.PF_BUILD_COMMIT || '' },
    'feedback-endpoint': { type: 'string', default: process.env.PF_BUILD_FEEDBACK_ENDPOINT || '' },
    shebang: { type: 'string', default: '/opt/polyforge/node/bin/node' },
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
  define: {
    __PF_VERSION__: JSON.stringify(values.version),
    __PF_COMMIT__: JSON.stringify(values.commit),
    __PF_FEEDBACK_ENDPOINT__: JSON.stringify(values['feedback-endpoint']),
  },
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
