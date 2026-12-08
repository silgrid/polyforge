#!/usr/bin/env node
// build-station.mjs — the station component's code as one esbuild bundle (polyforge#286 dev.29, A1 H1, CONTRACT
// 附录 D): the station runs from station/station.mjs, its engine and every workspace package inside it, instead of
// service/*.ts by type stripping (26 MB more RSS and twice the start time, A1 §2) and without node_modules (a Bundle
// has none, and Node refuses to strip types under node_modules). Two entries, each one ESM file with node:* external:
//   station.mjs   service/src.ts: the station process (launcher/components.mjs runs it);
//   hub-key.mjs   service/hub-key.ts: the library calls the launcher makes to bind the built-in AIHub's key into the
//                 default Cell (hub.mjs bindHubKey; O-a: `pf cell rotate-key` has no CLI verb any more) and, from
//                 dev.31, to probe whether the hub still accepts it (probeHubKey, the 401 reissue).
// The workspace packages resolve to their TypeScript sources (export condition "source"); __PF_VERSION__ and
// __PF_COMMIT__ are stamped as bin/pf's build stamps them (packages/pf-cli/scripts/build.mjs), so the station's
// /status reports the version `bin/pf --json version` does (launcher statusReady compares them).
//
// The files the station finds beside its own sources stay where they were: a module of service/ at <rel> that reads
// import.meta.url gets the URL of station/<rel> in the Bundle (adapters/pi.ts → station/adapters/pi.ts, whose
// ../pi-extensions/ is station/pi-extensions/), so package.mjs ships those files (adapters/*.mjs and *.py, the Pi
// extensions, the skills) at the same paths. import.meta.main is true only in an entry. Any other import.meta use, an
// import.meta.url outside service/ (its file is not in a Bundle), an import esbuild cannot resolve, or a dynamic
// import of a computed specifier (it would resolve against station/ at run time) fails the build — but one: the pf
// kernel's source-mode verb loading (pf-cli kernel/command.ts), which never runs here because kernel/verbs-index.ts is
// replaced by the table of the verb modules present, as bin/pf's build replaces it (packages/pf-cli/scripts/build.mjs).
//
//   node build-station.mjs --out DIR [--version V] [--commit C] [--metafile F]
//
// Defaults: version $PF_BUILD_VERSION or "dev", commit $PF_BUILD_COMMIT or "", the default feedback intake
// $PF_BUILD_FEEDBACK_ENDPOINT or "" (as bin/pf's build). Needs the
// repository's dependencies (npm ci at the root: esbuild). Prints each output path and its size. The output does not
// depend on the working directory or the checkout's place: esbuild works from the repository root, so its module
// comments name sources relative to it.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { alias, notice } from '../../../packages/pf-cli/scripts/third-party.mjs';

const here = dirname(fileURLToPath(import.meta.url));
/** The repository root: esbuild's working directory, so the bundle's module comments name sources relative to it. */
const repo = resolve(here, '..', '..', '..');
export const service = resolve(here, '..', 'service');
/** Output file → entry module under service/. */
export const STATION_ENTRIES = Object.freeze({ 'station.mjs': 'src.ts', 'hub-key.mjs': 'hub-key.ts' });

const loaders = { '.ts': 'ts', '.mts': 'ts', '.mjs': 'js', '.js': 'js' };

const metaPattern = /\bimport\.meta(\.\w+)/g;
// A dynamic import whose specifier is not a string literal (a comment's "import(" followed by a name counts too).
const computedImport = /\bimport\(\s*[A-Za-z_$]/;
const pfKernel = join(repo, 'packages', 'pf-cli', 'src', 'kernel');
/** The modules allowed a computed dynamic import (see the header). */
const computedAllowed = new Set([join(pfKernel, 'command.ts')]);

/** kernel/verbs-index.ts as bin/pf's build writes it: one lazy import per src/verbs/<dir>/index.ts present. */
function verbsIndex() {
  const verbs = join(pfKernel, '..', 'verbs');
  const dirs = existsSync(verbs) ? readdirSync(verbs, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(verbs, d.name, 'index.ts'))).map(d => d.name).sort() : [];
  return `export const verbModules = {${dirs.map(d => `${JSON.stringify(d)}: () => import(${JSON.stringify(`../verbs/${d}/index.ts`)})`).join(', ')}};\n`;
}

/**
 * The esbuild plugin that keeps the sources meaning what they meant in the source tree (see the header): rewrites
 * import.meta.url of a service/ module to its station/ URL and import.meta.main of a non-entry module to false, writes
 * the pf kernel's verb table, and refuses what the bundle could not serve.
 */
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
        const rel = relative(root, args.path);
        const inService = !rel.startsWith('..') && !rel.split(sep).includes('node_modules');
        const contents = text.replace(metaPattern, (match, property) => {
          if (property === '.url' && inService) return `new URL(${JSON.stringify(`./${rel.split(sep).join('/')}`)}, import.meta.url).href`;
          if (property === '.main') return entryFiles.has(args.path) ? match : 'false';
          errors.push({ text: `${match} in ${args.path}: the station bundle keeps only service/'s import.meta.url and import.meta.main` });
          return match;
        });
        return errors.length ? { errors } : { contents, loader };
      });
    },
  };
}

/**
 * Builds the station's files into OUT; returns {file: bytes}. `root` and `entries` (output file → entry under root)
 * default to service/ and STATION_ENTRIES (tests give their own).
 */
export async function buildStation({ out, version = 'dev', commit = '', feedbackEndpoint = process.env.PF_BUILD_FEEDBACK_ENDPOINT || '', metafile,
  root = service, entries = STATION_ENTRIES } = {}) {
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
    // the license notice of the third-party code bundled (packages/pf-cli/scripts/third-party.mjs)
    banner: { js: notice() },
    // The page's 反馈 runs pf feedback in this bundle: the same default intake as bin/pf's build.
    define: { __PF_VERSION__: JSON.stringify(version), __PF_COMMIT__: JSON.stringify(commit),
      __PF_FEEDBACK_ENDPOINT__: JSON.stringify(feedbackEndpoint) },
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
