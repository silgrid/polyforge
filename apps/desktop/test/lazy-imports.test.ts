// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/lazy-view.tsx
// A view App.tsx loads through lazyView() is its own chunk only while no module imports it by value: one static import
// anywhere in the page's code puts it, and all it imports, in the first screen's bundle (lazy-views.spec.ts sees that
// in a browser; this finds it in the source). The list is read from App.tsx's lazyView() calls, not
// kept by hand. A view's own lazy parts (settings/nav.tsx) are imported back by their chunk's modules, so they are out.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const src = join(root, 'src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true,
  file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
/** A relative specifier as a file path; a query (`?of=…`) is not part of the module's name. */
const target = (from: string, specifier: string) => specifier.startsWith('@polyforge/ui/')
  ? fileURLToPath(import.meta.resolve(specifier))
  : specifier.startsWith('.') ? resolve(dirname(from), specifier.replace(/\?.*$/, '')) : undefined;

/** The modules a file loads through lazyView(() => import('./…')). */
function lazyModules(file: string, source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node, inLazy: boolean) => {
    const lazy = inLazy || (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'lazyView');
    if (lazy && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      const path = argument && ts.isStringLiteralLike(argument) ? target(file, argument.text) : undefined;
      if (path) found.push(path);
    }
    ts.forEachChild(node, child => visit(child, lazy));
  };
  visit(source, false);
  return found;
}

/** The modules a file imports or re-exports by value; type-only imports bring no code. */
function staticImports(file: string, source: ts.SourceFile): string[] {
  const found: string[] = [];
  for (const statement of source.statements) {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const typeOnly = clause && (clause.isTypeOnly || (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(element => element.isTypeOnly)));
      if (!typeOnly) specifier = statement.moduleSpecifier;
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) specifier = statement.moduleSpecifier;
    const path = specifier && ts.isStringLiteralLike(specifier) ? target(file, specifier.text) : undefined;
    if (path) found.push(path);
  }
  return found;
}

test('a view the page loads lazily is imported by value nowhere in the page\'s code', () => {
  const files = [...sources(src), ...sources(resolve(root, '../../packages/ui/src'))].map(file => ({ file, source: parse(file) }));
  const app = files.find(({ file }) => file === join(src, 'renderer/App.tsx'))!;
  const lazy = new Set(lazyModules(app.file, app.source));
  assert.ok(lazy.size >= 5 && lazy.has(fileURLToPath(import.meta.resolve('@polyforge/ui/workitem'))), 'App.tsx\'s lazyView() calls are read');
  for (const view of ['files', 'memory']) assert.ok(lazy.has(fileURLToPath(import.meta.resolve(`@polyforge/ui/${view}`))));
  const offences = files.flatMap(({ file, source }) => staticImports(file, source).filter(path => lazy.has(path))
    .map(path => `${relative(root, file)} imports ${relative(root, path)}, which App.tsx loads lazily`));
  assert.deepEqual(offences, []);
});
