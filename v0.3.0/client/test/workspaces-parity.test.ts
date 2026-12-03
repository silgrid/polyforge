// carries: v0.3.0/client/src/shared/workspaces.ts, v0.3.0/workstation/service/workspace-index.ts
// The two files are copies kept on purpose (see their headers): this fails when they drift.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { matchWorkspace as serviceMatch } from '../../workstation/service/workspace-index.ts';
import { matchWorkspace as clientMatch } from '../src/shared/workspaces.ts';

const clientFile = new URL('../src/shared/workspaces.ts', import.meta.url);
const serviceFile = new URL('../../workstation/service/workspace-index.ts', import.meta.url);
/** Exports only the renderer has; the service may have more of its own (Pair, RouteHandler, ...). */
const clientOnly = new Set(['takenProjects']);

/** Each top-level export, printed without comments: doc wording may differ, the code may not. */
function exportsOf(source: string): Map<string, string> {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const printer = ts.createPrinter({ removeComments: true });
  const found = new Map<string, string>();
  for (const statement of file.statements) {
    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const name = (ts.isTypeAliasDeclaration(statement) || ts.isFunctionDeclaration(statement) || ts.isInterfaceDeclaration(statement))
      ? statement.name?.text : undefined;
    assert.ok(name, `unsupported export: ${statement.getText(file).slice(0, 60)} (teach workspaces-parity.test.ts)`);
    found.set(name, printer.printNode(ts.EmitHint.Unspecified, statement, file));
  }
  return found;
}

/** What differs between the renderer's copy and the service's: one line per export. */
function drift(client: string, service: string): string[] {
  const ours = exportsOf(client);
  const theirs = exportsOf(service);
  const problems: string[] = [];
  for (const [name, text] of ours) {
    if (clientOnly.has(name)) {
      if (theirs.has(name)) problems.push(`${name}: now in the service too, drop it from clientOnly`);
    } else if (!theirs.has(name)) problems.push(`${name}: missing in workspace-index.ts`);
    else if (theirs.get(name) !== text) problems.push(`${name}: differs`);
  }
  for (const name of clientOnly) if (!ours.has(name)) problems.push(`${name}: listed in clientOnly but not exported`);
  return problems;
}

test('client/src/shared/workspaces.ts matches workstation/service/workspace-index.ts', () => {
  assert.deepEqual(drift(readFileSync(clientFile, 'utf8'), readFileSync(serviceFile, 'utf8')), []);
});

test('the parity check catches a drifted copy and ignores comments', () => {
  const client = readFileSync(clientFile, 'utf8');
  const service = readFileSync(serviceFile, 'utf8');
  const extraState = service.replace("| 'removed' | 'pending';", "| 'removed' | 'pending' | 'paused';");
  assert.notEqual(extraState, service);
  assert.deepEqual(drift(client, extraState), ['CellState: differs']);
  const dropped = service.replace('export type WorkspaceFolders =', 'type WorkspaceFolders =');
  assert.deepEqual(drift(client, dropped), ['WorkspaceFolders: missing in workspace-index.ts']);
  const loop = service.replace('path.length > best.length', 'path.length >= best.length');
  assert.deepEqual(drift(client, loop), ['matchWorkspace: differs']);
  assert.deepEqual(drift(client, service.replaceAll('/** The registered workspace', '/** Any registered workspace')), []);
});

test('both matchWorkspace copies answer alike', () => {
  const list = [{ path: '/w/a' }, { path: '/w/a/b' }, { path: '/w/ab' }, { path: '/r/' }];
  for (const cwd of ['/w/a', '/w/a/b/c', '/w/ab', '/w/abc', '/w', '/r/x', '/r', '/elsewhere']) {
    assert.equal(clientMatch(list, cwd), serviceMatch(list, cwd), cwd);
  }
  assert.equal(clientMatch(list, '/w/a/b/c'), '/w/a/b');
  assert.equal(clientMatch(list, '/w/abc'), undefined);
});
