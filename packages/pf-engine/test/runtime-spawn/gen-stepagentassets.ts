// gen-stepagentassets.ts — writes src/runtime/spawn/stepagentassets.ts, the station's twin of Go's stepagentassets
// embed (internal/polyforge/runtime/stepagentassets, polyforge#286 dev.29 D1c). The station is one esbuild bundle and
// the tests run the TypeScript by type stripping, so the step agent's built-in resources travel as a generated data
// module: every file of the go:embed set in assets.go, keyed by its slash-separated path under the stepagentassets dir,
// sorted by path, its UTF-8 content as a string literal.
//
// Run from anywhere (paths resolve from this file): env -u NODE_ENV node packages/pf-engine/test/runtime-spawn/gen-stepagentassets.ts
// stepagentassets.test.ts imports goEmbedSet / renderStepAgentAssets from here and fails while the module drifts.

import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..', '..');

/** The Go embed tree (assets.go and the embedded files). */
export const goAssetsDir = join(repoRoot, 'internal', 'polyforge', 'runtime', 'stepagentassets');
/** The generated module. */
export const generatedModule = join(repoRoot, 'packages', 'pf-engine', 'src', 'runtime', 'spawn', 'stepagentassets.ts');

/** The //go:embed patterns of assets.go, in source order. Quoted patterns are refused (none exist; never guessed). */
export async function goEmbedPatterns(): Promise<string[]> {
  const src = await readFile(join(goAssetsDir, 'assets.go'), 'utf8');
  const patterns: string[] = [];
  for (const line of src.split('\n')) {
    const m = /^\/\/go:embed\s+(.*)$/.exec(line.trim());
    if (m === null) continue;
    for (const p of m[1]!.trim().split(/\s+/)) {
      if (/["`]/.test(p) || p.startsWith('all:')) throw new Error(`gen-stepagentassets: unsupported go:embed pattern ${p}`);
      patterns.push(p);
    }
  }
  if (patterns.length === 0) throw new Error('gen-stepagentassets: assets.go carries no //go:embed pattern');
  return patterns;
}

/** path.Match for one path element: `*` and `?` (a character class is refused rather than half-implemented). */
function segmentRegExp(seg: string): RegExp {
  if (/[[\\]/.test(seg)) throw new Error(`gen-stepagentassets: unsupported go:embed pattern element ${seg}`);
  const body = seg.replace(/[.+^${}()|]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp('^' + body + '$');
}

/**
 * The go:embed file set over goAssetsDir: each pattern globbed element by element; a matched regular file is embedded,
 * a matched directory contributes its subtree except names beginning with "." or "_" (Go's rule without `all:`).
 * A pattern matching nothing or a non-regular file is an error, as it is for the Go build.
 */
export async function goEmbedSet(): Promise<Map<string, Buffer>> {
  const files = new Set<string>();
  const addTree = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(goAssetsDir, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
      const child = rel + '/' + e.name;
      if (e.isDirectory()) await addTree(child);
      else if (e.isFile()) files.add(child);
      else throw new Error(`gen-stepagentassets: cannot embed irregular file ${child}`);
    }
  };
  for (const pattern of await goEmbedPatterns()) {
    let matches = [''];
    for (const seg of pattern.split('/')) {
      const re = segmentRegExp(seg);
      const next: string[] = [];
      for (const rel of matches) {
        let names: string[];
        try {
          names = (await readdir(join(goAssetsDir, rel))).sort();
        } catch {
          continue; // a file where a directory element was expected matches nothing
        }
        for (const n of names) if (re.test(n)) next.push(rel === '' ? n : rel + '/' + n);
      }
      matches = next;
    }
    if (matches.length === 0) throw new Error(`gen-stepagentassets: pattern ${pattern} matches no file`);
    for (const rel of matches) {
      const st = await stat(join(goAssetsDir, rel));
      if (st.isDirectory()) await addTree(rel);
      else if (st.isFile()) files.add(rel);
      else throw new Error(`gen-stepagentassets: cannot embed irregular file ${rel}`);
    }
  }
  const out = new Map<string, Buffer>();
  for (const rel of [...files].sort()) out.set(rel, await readFile(join(goAssetsDir, rel)));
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
    '// stepagentassets.ts — GENERATED by packages/pf-engine/test/runtime-spawn/gen-stepagentassets.ts from the Go embed',
    '// tree internal/polyforge/runtime/stepagentassets (its go:embed set in assets.go). Do not edit by hand: change the',
    '// Go files, then run `env -u NODE_ENV node packages/pf-engine/test/runtime-spawn/gen-stepagentassets.ts`;',
    '// test/runtime-spawn/stepagentassets.test.ts fails while this module and the Go embed set differ.',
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
  await writeFile(generatedModule, renderStepAgentAssets(await goEmbedSet()));
  process.stdout.write(`wrote ${generatedModule}\n`);
}
