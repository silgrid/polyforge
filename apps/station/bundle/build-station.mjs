#!/usr/bin/env node
// Builds the station as one ESM file, every workspace package inside it: type stripping cost 26 MB more RSS and twice
// the start time, and a Bundle has no node_modules.
// A module that reads import.meta.url gets the URL of station/<rel>, as if it stayed at its place in the source tree,
// so package.mjs ships the files it opens at the same paths.
// The build fails on any other import.meta use, an import esbuild cannot resolve, and a dynamic import of a computed
// specifier (it would resolve against station/ at run time).
// Usage: node build-station.mjs --out DIR [--version V] [--commit C] [--metafile F]; the defaults are $PF_BUILD_VERSION
// or "dev", and $PF_BUILD_COMMIT or "".
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { alias, notice } from '../../../tools/third-party.mjs';

const here = dirname(fileURLToPath(import.meta.url));
/** The repository root: esbuild's working directory, so the bundle's module comments name sources relative to it. */
const repo = resolve(here, '..', '..', '..');
export const service = resolve(repo, 'apps/station/src');
export const session = join(repo, 'packages', 'session', 'src');
/** Output file → entry module under apps/station/src. */
export const STATION_ENTRIES = Object.freeze({ 'station.mjs': 'src.ts' });

const loaders = { '.ts': 'ts', '.mts': 'ts', '.mjs': 'js', '.js': 'js' };

const metaPattern = /\bimport\.meta(\.\w+)/g;
// A dynamic import whose specifier is not a string literal (a comment's "import(" followed by a name counts too).
const computedImport = /\bimport\(\s*[A-Za-z_$]/;
const pfKernel = join(repo, 'apps', 'pf', 'src', 'kernel');
/** The pf kernel's source-mode verb loading never runs here: verbsIndex() replaces kernel/verbs-index.ts. */
const computedAllowed = new Set([join(pfKernel, 'command.ts')]);

/** kernel/verbs-index.ts as bin/pf's build writes it: one lazy import per src/verbs/<dir>/index.ts present. */
function verbsIndex() {
  const verbs = join(pfKernel, '..', 'verbs');
  const dirs = existsSync(verbs) ? readdirSync(verbs, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(verbs, d.name, 'index.ts'))).map(d => d.name).sort() : [];
  return `export const verbModules = {${dirs.map(d => `${JSON.stringify(d)}: () => import(${JSON.stringify(`../verbs/${d}/index.ts`)})`).join(', ')}};\n`;
}

/** Refuses what the bundle could not serve. import.meta.main becomes false in every module but an entry. */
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
        const adapter = args.path.startsWith(join(session, 'adapters') + sep);
        const rel = relative(adapter ? session : root, args.path);
        const inService = !rel.startsWith('..') && !rel.split(sep).includes('node_modules');
        const contents = text.replace(metaPattern, (match, property) => {
          if (property === '.url' && inService) return `new URL(${JSON.stringify(`./${rel.split(sep).join('/')}`)}, import.meta.url).href`;
          if (property === '.main') return entryFiles.has(args.path) ? match : 'false';
          errors.push({ text: `${match} in ${args.path}: the station bundle keeps only service/'s and session adapters' import.meta.url and import.meta.main` });
          return match;
        });
        return errors.length ? { errors } : { contents, loader };
      });
    },
  };
}

/** Returns {file: bytes}. `root` and `entries` (output file → entry under root) are there for tests. */
export async function buildStation({ out, version = 'dev', commit = '', metafile, root = service, entries = STATION_ENTRIES } = {}) {
  mkdirSync(out, { recursive: true });
  // Loaded here, not at the top: package.mjs and its tests import this module's names without needing esbuild.
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: Object.entries(entries).map(([file, entry]) => ({ in: join(root, entry), out: file.replace(/\.mjs$/, '') })),
    outdir: out,
    outExtension: { '.js': '.mjs' },
    // Not the caller's: the bytes are the same from any directory and any checkout (bundle-check rebuilds and compares).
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
    // An unresolved or unanalysable dynamic import is a module missing at run time: refuse it.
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
