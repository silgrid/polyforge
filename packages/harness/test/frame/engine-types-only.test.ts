// The package-direction guard (polyforge#286 dev.29, main-session ruling 12-04): @polyforge/pf-engine depends on
// @polyforge/harness at run time, so harness takes only TYPES from pf-engine. Every reference to
// `@polyforge/pf-engine` under packages/harness/src — or a relative path that lands in packages/pf-engine/ — must be
// an `import type` / `export type` (or a type-position `import('…')`); a value import, a re-export of values, a
// dynamic import() or a require fails.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const src = fileURLToPath(new URL('../../src/', import.meta.url));
const engineRoot = fileURLToPath(new URL('../../../pf-engine/', import.meta.url));
const engineSpec = (spec: string) => spec === '@polyforge/pf-engine' || spec.startsWith('@polyforge/pf-engine/');
/**
 * The one exception (main-session ruling 12-05, polyforge#286 dev.31 AUTH-CORE): the step guard's rules.ts, whose
 * parseCommandSegments @polyforge/harness/access matches commands with. It is a leaf (node: built-ins only, pinned by
 * the test below), so no pf-engine module joins harness at run time; the guard is a step agent asset loaded on its
 * own and its embedded bytes are pinned (test/picompat/parity.test.ts), so it cannot import from harness instead;
 * and the command segmenter has one copy only. pf-engine's exports do not reach its assets: the path is relative.
 */
const engineValueAllowed: readonly string[] = [join(engineRoot, 'stepagentassets', 'extensions', 'guard', 'rules.ts')];
/** A relative specifier's target inside packages/pf-engine/ (the allowed file excepted), else undefined. */
const engineTarget = (file: string, spec: string) => {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
  const target = resolve(dirname(file), spec);
  return target.startsWith(engineRoot) && !engineValueAllowed.includes(target) ? target : undefined;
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

/** The value-level references to pf-engine in one source file, as `file:line: text`. */
export function valueReferences(file: string, text: string): string[] {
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
    // a relative path into pf-engine is held to the same rule
    ["import { stepEnv } from '../../pf-engine/src/runtime/proc/index.ts';", 1],
    ["import type { ExitInfo } from '../../pf-engine/src/spawn/index.ts';", 0],
    ["export * from '../../pf-engine/src/spawn/index.ts';", 1],
    ["import { lex } from '../../pf-engine/stepagentassets/extensions/guard/index.ts';", 1],
    ["import { x } from './frame/claude.ts';", 0],
    // the one allowed file, by whatever relative spelling lands on it
    ["import { parseCommandSegments } from '../../pf-engine/stepagentassets/extensions/guard/rules.ts';", 0],
    ["import { parseCommandSegments } from './../../pf-engine/stepagentassets/extensions/guard/../guard/rules.ts';", 0],
  ];
  for (const [text, want] of cases) assert.equal(valueReferences(join(src, 'x.ts'), text).length, want, text);
});

test('the allowed engine file is a leaf that harness/src still uses', { timeout: 30_000 }, async () => {
  for (const allowed of engineValueAllowed) {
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
    // anything but a node: built-in ends the exception: the file could then pull pf-engine into harness at run time
    assert.deepEqual(specs.filter(spec => !spec.startsWith('node:')), [], `${relative(engineRoot, allowed)} imports beyond node: built-ins`);
    // a stale exception goes: some harness/src file still imports the file by a relative path
    let used = false;
    for (const file of await sources(src)) {
      const body = await readFile(file, 'utf8');
      for (const m of body.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) if (resolve(dirname(file), m[1]!) === allowed) used = true;
    }
    assert.ok(used, `${relative(engineRoot, allowed)} is allowed but no harness/src file imports it`);
  }
  assert.ok(engineRoot.endsWith(`pf-engine${sep}`));
});
