// The package-direction guard (polyforge#286 dev.29, main-session ruling 12-04): @polyforge/pf-engine depends on
// @polyforge/harness at run time, so harness takes only TYPES from pf-engine. Every reference to
// `@polyforge/pf-engine` under packages/harness/src must be an `import type` / `export type` (or a type-position
// `import('…')`); a value import, a re-export of values, a dynamic import() or a require fails.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const src = fileURLToPath(new URL('../../src/', import.meta.url));
const engine = (spec: string) => spec === '@polyforge/pf-engine' || spec.startsWith('@polyforge/pf-engine/');

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sources(path));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

/** The value-level references to pf-engine in one source file, as `file:line: text`. */
export function valueReferences(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const report = (node: ts.Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    found.push(`${relative(src, file)}:${line + 1}: ${node.getText(sf).split('\n')[0]}`);
  };
  const literal = (node: ts.Node | undefined) => node !== undefined && ts.isStringLiteral(node) && engine(node.text);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && literal(node.moduleSpecifier)) {
      if (!node.importClause?.isTypeOnly) report(node);
    } else if (ts.isExportDeclaration(node) && literal(node.moduleSpecifier)) {
      if (!node.isTypeOnly) report(node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
        literal(node.moduleReference.expression)) {
      if (!node.isTypeOnly) report(node);
    } else if (ts.isCallExpression(node) && literal(node.arguments[0]) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

test('harness/src takes only types from pf-engine', { timeout: 30_000 }, async () => {
  const files = await sources(src);
  assert.ok(files.length > 0);
  const found: string[] = [];
  let references = 0;
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    references += (text.match(/@polyforge\/pf-engine/g) ?? []).length;
    found.push(...valueReferences(file, text));
  }
  assert.ok(references > 0, 'no pf-engine reference found: the scan looks in the wrong place');
  assert.deepEqual(found, [], `value-level pf-engine references in harness/src:\n${found.join('\n')}`);
});

test('the guard tells a type reference from a value one', { timeout: 10_000 }, () => {
  const cases: [string, number][] = [
    ["import type { ExitInfo } from '@polyforge/pf-engine/spawn';", 0],
    ["export type { ExitInfo } from '@polyforge/pf-engine/spawn';", 0],
    ["const s: typeof import('@polyforge/pf-engine/spawn').DispositionStarted = 'started';", 0],
    ["import { DispositionStarted } from '@polyforge/pf-engine/spawn';", 1],
    ["import { type Delivery } from '@polyforge/pf-engine/spawn';", 1], // verbatimModuleSyntax keeps the import
    ["import '@polyforge/pf-engine/spawn';", 1],
    ["export { messageText } from '@polyforge/pf-engine/spawn';", 1],
    ["export * from '@polyforge/pf-engine/spawn';", 1],
    ["const m = await import('@polyforge/pf-engine/spawn');", 1],
    ["const m = require('@polyforge/pf-engine');", 1],
    ["import { x } from '@polyforge/pf-core/errors';", 0],
  ];
  for (const [text, want] of cases) assert.equal(valueReferences(join(src, 'x.ts'), text).length, want, text);
});
