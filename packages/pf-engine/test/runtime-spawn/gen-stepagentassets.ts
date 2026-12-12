// gen-stepagentassets.ts — writes src/runtime/spawn/stepagentassets.ts from the step agent's built-in resources under
// packages/pf-engine/stepagentassets (polyforge#286 dev.29 D1c; until dev.29 GS the Go pf embedded the same tree,
// internal/polyforge/runtime/stepagentassets). The station is one esbuild bundle and the tests run the TypeScript by
// type stripping, so the resources travel as a generated data module: every file of the embed set (embedPatterns,
// the Go embed's patterns unchanged), keyed by its slash-separated path under the stepagentassets dir, sorted by path,
// its UTF-8 content as a string literal.
//
// Run from anywhere (paths resolve from this file): env -u NODE_ENV node packages/pf-engine/test/runtime-spawn/gen-stepagentassets.ts
// stepagentassets.test.ts imports embedSet / renderStepAgentAssets from here and fails while the module drifts.

import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..', '..');

/** The step agent's built-in resources. */
export const assetsDir = join(repoRoot, 'packages', 'pf-engine', 'stepagentassets');
const guardRoot = join(repoRoot, 'packages', 'harness', 'stepagentassets');
const assetRoot = (rel: string) => rel.startsWith('extensions/guard/') ? guardRoot : assetsDir;
const assetPath = (rel: string) => join(assetRoot(rel), rel);
/** The generated module. */
export const generatedModule = join(repoRoot, 'packages', 'pf-engine', 'src', 'runtime', 'spawn', 'stepagentassets.ts');

/**
 * The embed set's patterns over assetsDir (the Go embed's `//go:embed` line, file for file): the subagent extension
 * whole, the guard's sources (its node test files are deliberately left out: the step agent directory carries only
 * index.ts and rules.ts, and since polyforge#286 dev.31 access.ts and match.ts — the step's access and the station's
 * command matcher, a byte copy of harness/src/access/match.ts) and the worker agent.
 */
export const embedPatterns: readonly string[] = ['extensions/subagent/*', 'extensions/guard/index.ts', 'extensions/guard/rules.ts',
  'extensions/guard/access.ts', 'extensions/guard/match.ts', 'agents/worker.md'];

/** path.Match for one path element: `*` and `?` (a character class is refused rather than half-implemented). */
function segmentRegExp(seg: string): RegExp {
  if (/[[\\]/.test(seg)) throw new Error(`gen-stepagentassets: unsupported embed pattern element ${seg}`);
  const body = seg.replace(/[.+^${}()|]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp('^' + body + '$');
}

/**
 * The embed set over assetsDir: each pattern globbed element by element; a matched regular file is embedded, a
 * matched directory contributes its subtree except names beginning with "." or "_" (go:embed's rule without `all:`).
 * A pattern matching nothing or a non-regular file is an error.
 */
export async function embedSet(): Promise<Map<string, Buffer>> {
  const files = new Set<string>();
  const addTree = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(assetsDir, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
      const child = rel + '/' + e.name;
      if (e.isDirectory()) await addTree(child);
      else if (e.isFile()) files.add(child);
      else throw new Error(`gen-stepagentassets: cannot embed irregular file ${child}`);
    }
  };
  for (const pattern of embedPatterns) {
    const root = assetRoot(pattern);
    let matches = [''];
    for (const seg of pattern.split('/')) {
      const re = segmentRegExp(seg);
      const next: string[] = [];
      for (const rel of matches) {
        let names: string[];
        try {
          names = (await readdir(join(root, rel))).sort();
        } catch {
          continue; // a file where a directory element was expected matches nothing
        }
        for (const n of names) if (re.test(n)) next.push(rel === '' ? n : rel + '/' + n);
      }
      matches = next;
    }
    if (matches.length === 0) throw new Error(`gen-stepagentassets: pattern ${pattern} matches no file`);
    for (const rel of matches) {
      const st = await stat(assetPath(rel));
      if (st.isDirectory()) await addTree(rel);
      else if (st.isFile()) files.add(rel);
      else throw new Error(`gen-stepagentassets: cannot embed irregular file ${rel}`);
    }
  }
  const out = new Map<string, Buffer>();
  for (const rel of [...files].sort()) out.set(rel, await readFile(assetPath(rel)));
  return out;
}

/** The generated module's text for an embed set. Content that is not valid UTF-8 cannot be a string and is refused. */
export function renderStepAgentAssets(assets: ReadonlyMap<string, Buffer>): string {
  const rows: string[] = [];
  for (const [rel, raw] of [...assets].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const text = raw.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(raw)) throw new Error(`gen-stepagentassets: ${rel} is not valid UTF-8`);
    rows.push(`  [${JSON.stringify(rel)}, ${JSON.stringify(text)}],`);
  }
  return [
    '// stepagentassets.ts — GENERATED by packages/pf-engine/test/runtime-spawn/gen-stepagentassets.ts from',
    '// packages/{pf-engine,harness}/stepagentassets (embedPatterns). Do not edit by hand: change the files',
    '// there, then run `env -u NODE_ENV node packages/pf-engine/test/runtime-spawn/gen-stepagentassets.ts`;',
    '// test/runtime-spawn/stepagentassets.test.ts fails while this module and the embed set differ.',
    '//',
    '// The step agent directory\'s built-in resources (stepagentdir.ts): slash-separated path under the stepagentassets',
    '// dir → the file\'s UTF-8 content, sorted by path.',
    '',
    'export const stepAgentAssets: ReadonlyMap<string, string> = new Map<string, string>([',
    ...rows,
    ']);',
    '',
  ].join('\n');
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await writeFile(generatedModule, renderStepAgentAssets(await embedSet()));
  process.stdout.write(`wrote ${generatedModule}\n`);
}
