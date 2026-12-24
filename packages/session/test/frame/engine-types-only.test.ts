// The policy's command segmenter runs inside a step agent on its own and in the harness.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const src = fileURLToPath(new URL('../../src/', import.meta.url));
const segmenter = join(src, 'pi-extensions/policy/guard-rules.ts');

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sources(path));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

async function harnessSources(): Promise<string[]> {
  // The engine-facing harness stays independent of the step driver that consumes it.
  const files = [join(src, 'index.ts')];
  for (const dir of ['access', 'frame', 'parse']) files.push(...await sources(join(src, dir)));
  return files;
}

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
  assert.deepEqual(specs.filter(spec => !spec.startsWith('node:')), [], `${relative(src, allowed)} imports beyond node: built-ins`);
  let used = false;
  for (const file of await harnessSources()) {
    const body = await readFile(file, 'utf8');
    for (const m of body.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) if (resolve(dirname(file), m[1]!) === allowed) used = true;
  }
  assert.ok(used, `${relative(src, allowed)} is not shared with the harness`);
});
