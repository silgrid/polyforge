import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { modelText, readDashboard, usePolledRead } from '../src/kit/browser/index.ts';
import { readDashboard as kitReadDashboard, usePolledRead as kitUsePolledRead } from '../src/kit/polled-read.ts';
import { modelText as dashModelText } from '../src/workitem/dashboard/model.ts';
import { readDashboard as dashReadDashboard, usePolledRead as dashUsePolledRead } from '../src/workitem/dashboard/reads.ts';

function exportedNames(relativePath: string): Set<string> {
  const path = new URL(relativePath, import.meta.url);
  const source = ts.createSourceFile(relativePath, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true,
    relativePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Set<string>();
  for (const stmt of source.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      names.add(stmt.name.text);
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) names.add(spec.name.text);
    }
  }
  return names;
}

test('kit exports the shared polling reader, read notes and model text formatter', () => {
  assert.equal(readDashboard, kitReadDashboard);
  assert.equal(usePolledRead, kitUsePolledRead);
  assert.equal(dashReadDashboard, kitReadDashboard);
  assert.equal(dashUsePolledRead, kitUsePolledRead);
  assert.equal(dashModelText, modelText);

  const kitNotes = exportedNames('../src/kit/read-notes.tsx');
  assert.ok(kitNotes.has('GapNote'));
  assert.ok(kitNotes.has('ReadError'));
  assert.ok(kitNotes.has('Loading'));

  const partsExports = exportedNames('../src/workitem/dashboard/parts.tsx');
  assert.ok(partsExports.has('GapNote'));
  assert.ok(partsExports.has('ReadError'));
  assert.ok(partsExports.has('Loading'));

  const componentsIndex = readFileSync(new URL('../src/kit/components/index.ts', import.meta.url), 'utf8');
  assert.match(componentsIndex, /export \* from '\.\.\/read-notes\.tsx';/);

  assert.equal(modelText({ harness: 'claude', model: 'claude-opus-5-5' }), 'Claude Code · claude-opus-5-5');
  assert.equal(modelText({ harness: 'pi', model: '' }), 'Pi · 默认模型');
  assert.equal(modelText({ harness: '', model: 'custom-model' }), 'custom-model');
  assert.equal(modelText({ harness: '', model: '' }), undefined);
  assert.equal(modelText(undefined), undefined);
});
