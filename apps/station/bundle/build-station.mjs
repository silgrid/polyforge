#!/usr/bin/env node
// Usage: node build-station.mjs --out DIR [--version V] [--commit C] [--metafile F]
// The bundle keeps each module's import.meta.url as if it stayed in the source tree, so package.mjs ships the files it opens there.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { alias, notice } from '../../../tools/third-party.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
export const service = resolve(repo, 'apps/station/src');
export const session = join(repo, 'packages', 'session', 'src');
export const engine = join(repo, 'packages', 'workflow', 'src', 'engine');
export const STATION_ENTRIES = Object.freeze({ 'station.mjs': 'src.ts' });

const loaders = { '.ts': 'ts', '.mts': 'ts', '.mjs': 'js', '.js': 'js' };

const metaPattern = /\bimport\.meta(\.\w+)/g;
const computedImport = /\bimport\(\s*[A-Za-z_$]/;
const pfKernel = join(repo, 'apps', 'pf', 'src', 'kernel');
const computedAllowed = new Set([join(pfKernel, 'command.ts')]);

function verbsIndex() {
  const verbs = join(pfKernel, '..', 'verbs');
  const dirs = existsSync(verbs) ? readdirSync(verbs, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(verbs, d.name, 'index.ts'))).map(d => d.name).sort() : [];
  return `export const verbModules = {${dirs.map(d => `${JSON.stringify(d)}: () => import(${JSON.stringify(`../verbs/${d}/index.ts`)})`).join(', ')}};\n`;
}

/** import.meta.main becomes false in every bundled module but an entry. */
export function stationSourcesPlugin(root, entries) {
  const entryFiles = new Set(entries.map(entry => resolve(root, entry)));
  return {
    name: 'station-sources',
    setup(b) {
      b.onLoad({ filter: /\.(?:[cm]?ts|[cm]?js)$/ }, args => {
        if (args.path === join(pfKernel, 'verbs-index.ts')) return { contents: verbsIndex(), loader: 'ts', resolveDir: pfKernel };
        const text = readFileSync(args.path, 'utf8');
        const loader = loaders[extname(args.path)] ?? 'js';
        const errors = [];
        if (computedImport.test(text) && !computedAllowed.has(args.path)) {
          errors.push({ text: `${args.path}: a dynamic import of a computed specifier, which the station bundle cannot serve` });
        }
        if (!text.includes('import.meta.')) return errors.length ? { errors } : { contents: text, loader };
        const [base = root] = [[session, 'adapters'], [join(engine, '..'), 'engine']].find(([dir, part]) => args.path.startsWith(join(dir, part) + sep)) ?? [];
        const rel = relative(base, args.path);
        const inService = !rel.startsWith('..') && !rel.split(sep).includes('node_modules');
        const contents = text.replace(metaPattern, (match, property) => {
          if (property === '.url' && inService) return `new URL(${JSON.stringify(`./${rel.split(sep).join('/')}`)}, import.meta.url).href`;
          if (property === '.main') return entryFiles.has(args.path) ? match : 'false';
          errors.push({ text: `${match} in ${args.path}: the station bundle keeps only service/'s, session adapters' and the workflow engine's import.meta.url and import.meta.main` });
          return match;
        });
        return errors.length ? { errors } : { contents, loader };
      });
    },
  };
}

export async function buildStation({ out, version = 'dev', commit = '', metafile, root = service, entries = STATION_ENTRIES } = {}) {
  mkdirSync(out, { recursive: true });
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: Object.entries(entries).map(([file, entry]) => ({ in: join(root, entry), out: file.replace(/\.mjs$/, '') })),
    outdir: out,
    outExtension: { '.js': '.mjs' },
    absWorkingDir: repo,
    bundle: true,
    splitting: false,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    conditions: ['source'],
    alias,
    banner: { js: notice() },
    define: { __PF_VERSION__: JSON.stringify(version), __PF_COMMIT__: JSON.stringify(commit) },
    legalComments: 'none',
    metafile: true,
    logLevel: 'silent',
    plugins: [stationSourcesPlugin(root, Object.values(entries))],
  });
  if (result.warnings.length) {
    const unbundled = result.warnings.filter(warning => /import|require/.test(warning.text));
    if (unbundled.length) throw new Error(`station bundle: ${unbundled.map(warning => `${warning.location?.file ?? ''}: ${warning.text}`).join('; ')}`);
  }
  for (const file of Object.keys(entries)) {
    // esbuild's __require shim: a CommonJS require() that throws in an ESM file at run time.
    if (readFileSync(join(out, file), 'utf8').includes('Dynamic require of')) throw new Error(`station bundle: ${file} carries a require() it cannot serve in ESM`);
  }
  if (metafile) writeFileSync(metafile, JSON.stringify(result.metafile));
  return Object.fromEntries(Object.keys(entries).map(file => [file, statSync(join(out, file)).size]));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    out: { type: 'string' }, version: { type: 'string', default: process.env.PF_BUILD_VERSION || 'dev' },
    commit: { type: 'string', default: process.env.PF_BUILD_COMMIT || '' }, metafile: { type: 'string' },
  } });
  if (!values.out) {
    process.stderr.write('usage: node build-station.mjs --out DIR [--version V] [--commit C] [--metafile F]\n');
    process.exit(2);
  }
  try {
    const out = resolve(values.out);
    for (const [file, size] of Object.entries(await buildStation({ ...values, out }))) process.stdout.write(`${join(out, file)} ${size} bytes\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
