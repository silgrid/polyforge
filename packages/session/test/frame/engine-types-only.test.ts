// The engine consumes harness, so even a type import in the other direction closes a cycle.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const src = fileURLToPath(new URL('../../src/', import.meta.url));
const engineRoot = fileURLToPath(new URL('../../../pf-engine/', import.meta.url));
const engineSpec = (spec: string) => spec === '@polyforge/pf-engine' || spec.startsWith('@polyforge/pf-engine/');
const segmenter = join(src, '../stepagentassets/extensions/guard/rules.ts');
const engineTarget = (file: string, spec: string) => {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
  const target = resolve(dirname(file), spec);
  return target.startsWith(engineRoot) ? target : undefined;
};

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sources(path));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

function engineReferences(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const report = (node: ts.Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    found.push(`${relative(src, file)}:${line + 1}: ${node.getText(sf).split('\n')[0]}`);
  };
  const engine = (spec: string) => engineSpec(spec) || engineTarget(file, spec) !== undefined;
  const literal = (node: ts.Node | undefined) => node !== undefined && ts.isStringLiteral(node) && engine(node.text);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && literal(node.moduleSpecifier)) {
      report(node);
    } else if (ts.isExportDeclaration(node) && literal(node.moduleSpecifier)) {
      report(node);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && literal(node.argument.literal)) {
      report(node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
        literal(node.moduleReference.expression)) {
      report(node);
    } else if (ts.isCallExpression(node) && literal(node.arguments[0]) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

async function harnessSources(): Promise<string[]> {
  // The engine-facing harness stays independent of the step driver that consumes it.
  const files = [join(src, 'index.ts')];
  for (const dir of ['access', 'frame', 'parse', 'picompat']) files.push(...await sources(join(src, dir)));
  return files;
}

test('the shared harness is independent of pf-engine', { timeout: 30_000 }, async () => {
  const files = await harnessSources();
  const found: string[] = [];
  for (const file of files) found.push(...engineReferences(file, await readFile(file, 'utf8')));
  assert.deepEqual(found, [], `pf-engine references in the shared harness:\n${found.join('\n')}`);
});

test('the guard catches both type and value references', { timeout: 10_000 }, () => {
  const cases: [string, number][] = [
    ["import type { ExitInfo } from '@polyforge/pf-engine/seams';", 1],
    ["export type { ExitInfo } from '@polyforge/pf-engine/seams';", 1],
    ["const s: typeof import('@polyforge/pf-engine/seams').DispositionStarted = 'started';", 1],
    ["import { DispositionStarted } from '@polyforge/pf-engine/seams';", 1],
    ["import { type Delivery } from '@polyforge/pf-engine/seams';", 1], // verbatimModuleSyntax keeps the import
    ["import '@polyforge/pf-engine/seams';", 1],
    ["export { messageText } from '@polyforge/pf-engine/seams';", 1],
    ["export * from '@polyforge/pf-engine/seams';", 1],
    ["const m = await import('@polyforge/pf-engine/seams');", 1],
    ["const m = require('@polyforge/pf-engine');", 1],
    ["import { x } from '@polyforge/kernel';", 0],
    // a relative path into pf-engine is held to the same rule
    ["import { fill } from '../../pf-engine/src/runtime/core/index.ts';", 1],
    ["import type { ExitInfo } from '../../pf-engine/src/seams/index.ts';", 1],
    ["export * from '../../pf-engine/src/seams/index.ts';", 1],
    ["import { lex } from '../../pf-engine/other/index.ts';", 1],
    ["import { x } from './frame/claude.ts';", 0],
    ["import { parseCommandSegments } from '../../pf-engine/assets/rules.ts';", 1],
    ["import { parseCommandSegments } from './../../pf-engine/assets/../assets/rules.ts';", 1],
  ];
  for (const [text, want] of cases) assert.equal(engineReferences(join(src, 'x.ts'), text).length, want, text);
});

test('the embedded segmenter is a leaf shared with the harness', { timeout: 30_000 }, async () => {
  const allowed = segmenter;
  const text = await readFile(allowed, 'utf8');
  const sf = ts.createSourceFile(allowed, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const arg = node.arguments[0];
      specs.push(arg !== undefined && ts.isStringLiteral(arg) ? arg.text : `<computed ${node.getText(sf)}>`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.ok(specs.length > 0, `${allowed}: no import found: the scan looks in the wrong place`);
  // The step agent loads the segmenter on its own.
  assert.deepEqual(specs.filter(spec => !spec.startsWith('node:')), [], `${relative(engineRoot, allowed)} imports beyond node: built-ins`);
  let used = false;
  for (const file of await harnessSources()) {
    const body = await readFile(file, 'utf8');
    for (const m of body.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) if (resolve(dirname(file), m[1]!) === allowed) used = true;
  }
  assert.ok(used, `${relative(engineRoot, allowed)} is not shared with the harness`);
  assert.ok(engineRoot.endsWith(`pf-engine${sep}`));
});
