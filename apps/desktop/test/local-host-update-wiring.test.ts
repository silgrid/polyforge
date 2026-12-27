// carries: apps/desktop/src/main/index.ts
// 「检查更新…」 asks this Mac's own host, as main/index.ts has it at that moment, for the version it could be updated to.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

/** The member `name` of the object main/index.ts hands to `callee`, run over the names it uses. */
function wired(callee: string, name: string, scope: Record<string, unknown>) {
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === callee)
      for (const arg of node.arguments) if (ts.isObjectLiteralExpression(arg))
        found ??= arg.properties.find(member => member.name?.getText(source) === name)?.getText(source);
    node.forEachChild(visit);
  };
  visit(source);
  assert.ok(found, `${callee}'s ${name} not found in main/index.ts`);
  return new Function(...Object.keys(scope), `return ${stripTypeScriptTypes(`({ ${found} })`)}.${name};`)(...Object.values(scope));
}

test('the app\'s own check asks the local host, and an app without one answers nothing', async () => {
  const darwinLocal = { updateOffer: async () => ({ version: '0.3.0-rc.7' }) };
  assert.equal(await wired('createAppUpdate', 'hostOffer', { darwinLocal })(), '0.3.0-rc.7');
  assert.equal(await wired('createAppUpdate', 'hostOffer', { darwinLocal: undefined })(), undefined);
});
