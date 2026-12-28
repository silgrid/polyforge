import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import ts from 'typescript';

const file = new URL('../src/main/index.ts', import.meta.url);
export const mainSource = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

export function mainStatement(what: string, found: (node: ts.Statement) => boolean): string {
  const node = mainSource.statements.find(found);
  if (!node) throw new Error(`${what} not found in main/index.ts`);
  return stripTypeScriptTypes(node.getText(mainSource));
}
export const mainFunction = (name: string) => mainStatement(name, node => ts.isFunctionDeclaration(node) && node.name?.text === name);

export const mainFactory = (name: string, ...scope: string[]) => new Function(...scope, `${mainFunction(name)}\nreturn ${name};`);
