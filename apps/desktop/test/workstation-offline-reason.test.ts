// carries: apps/desktop/src/main/index.ts
// noteResult (main/index.ts) keeps an offline row's reason line when a sign-in fails again: without it the
// row's reconnect entries vanish until the next background probe, and a pinned row's TLS failure while
// opening never said the host's own certificate has changed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { failureStatus } from '../src/main/remote-auth.ts';
import { offlineReasonOf } from '../src/main/offline-reason.ts';

// Execute setStatus and noteResult without launching Electron: their registered text runs against a stub of
// the statuses map, the reason mappings imported for real.
const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
function named(name: string): ts.FunctionDeclaration {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
  }
  throw new Error(`${name} not found in main/index.ts`);
}
const factory = new Function('statuses', 'announce', 'failureStatus', 'offlineReasonOf',
  `${stripTypeScriptTypes(named('setStatus').getText(source))}\n` +
  `${stripTypeScriptTypes(named('noteResult').getText(source))}\nreturn { setStatus, noteResult };`);

type Entry = { status: string; checkedAt: number; reason?: string };
type Result = { ok: true } | { ok: false; code: string; message: string };

/** The noted statuses over a recording announce, with the row's entry at hand. */
function fixture() {
  const statuses = new Map<string, Entry>();
  const announced: number[] = [];
  const { setStatus, noteResult } = factory(statuses, () => announced.push(announced.length), failureStatus, offlineReasonOf);
  return {
    setStatus, noteResult, announced,
    entry: (id: string) => statuses.get(id),
  };
}

const failure = (code: string): Result => ({ ok: false, code, message: '' });

test('a failed sign-in keeps the offline row\'s reason, so its reconnect entries stay', () => {
  const f = fixture();
  // A background probe has already said why the row is offline.
  f.setStatus('r-1', 'offline', 'unreachable');
  f.noteResult('r-1', failure('unreachable'), false);
  assert.equal(f.entry('r-1')?.status, 'offline');
  assert.equal(f.entry('r-1')?.reason, 'unreachable');
  f.noteResult('r-1', failure('timeout'), false);
  assert.equal(f.entry('r-1')?.reason, 'unreachable');
});

test('a pinned row\'s TLS failure while opening is the host\'s changed certificate', () => {
  const f = fixture();
  f.noteResult('r-1', failure('tls'), true);
  assert.equal(f.entry('r-1')?.status, 'offline');
  assert.equal(f.entry('r-1')?.reason, 'cert-mismatch');
});

test('a TLS failure without a pin is an untrusted certificate, not a plain offline badge', () => {
  const f = fixture();
  f.noteResult('r-1', failure('tls'), false);
  assert.equal(f.entry('r-1')?.status, 'offline');
  assert.equal(f.entry('r-1')?.reason, 'cert-untrusted');
});

test('a successful sign-in clears a refused saved host key', () => {
  const f = fixture();
  f.setStatus('r-1', 'offline', 'auth-expired');
  // A successful sign-in does clear it.
  f.noteResult('r-1', { ok: true }, true);
  assert.equal(f.entry('r-1')?.status, 'online');
  assert.equal(f.entry('r-1')?.reason, undefined);
});

test('a code the reason lines say nothing about leaves the row as it was', () => {
  const f = fixture();
  f.setStatus('r-1', 'offline', 'auth-expired');
  const before = f.entry('r-1');
  // The open's own key-rejected branch names the reason; noteResult itself has nothing to say about the code.
  f.noteResult('r-1', failure('key-rejected'), true);
  assert.equal(f.entry('r-1'), before);
});

test('an online answer clears the reason', () => {
  const f = fixture();
  f.setStatus('r-1', 'offline', 'unreachable');
  f.noteResult('r-1', { ok: true }, false);
  assert.equal(f.entry('r-1')?.status, 'online');
  assert.equal(f.entry('r-1')?.reason, undefined);
});
