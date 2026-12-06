// Playwright compiles the specs and every module they reach (the station's service modules included, through the
// specs' station fixtures) as CommonJS, where import.meta does not exist: one such module fails the collection of the
// whole suite (`Cannot use 'import.meta' outside a module`; polyforge#323 once did, container-engine-install.ts). A
// module that needs its own location takes it from its caller instead, as src.ts does for the station (config.skill,
// config.workflowAuthorExtension, config.ociFixup).
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
// Static relative imports and re-exports (type-only ones included: harmless, and the walk stays simple).
const imports = /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/** Every module the specs reach through relative imports, and those of them that use import.meta. */
function reach(roots: string[]): { reached: Set<string>; offenders: string[] } {
  const reached = new Set<string>();
  const offenders: string[] = [];
  const visit = (file: string) => {
    if (reached.has(file) || !existsSync(file)) return;
    reached.add(file);
    const text = readFileSync(file, 'utf8');
    if (/\bimport\.meta\b/.test(withoutComments(text))) offenders.push(relative(repo, file));
    for (const match of text.matchAll(imports)) visit(resolve(dirname(file), match[1] ?? match[2]!));
  };
  for (const root of roots) visit(root);
  return { reached, offenders };
}

test('no module a Playwright spec reaches uses import.meta (the specs run as CommonJS)', { timeout: 30_000 }, () => {
  const specs = readdirSync(here).filter(name => name.endsWith('.spec.ts')).map(name => join(here, name));
  assert.ok(specs.length > 10, 'the specs were found');
  const { reached, offenders } = reach(specs);
  assert.ok([...reached].some(file => file.endsWith(join('workstation', 'service', 'station.ts'))), 'the walk reaches the station');
  assert.deepEqual(offenders, [], 'take the path from the caller (src.ts and the station config) instead');
});
