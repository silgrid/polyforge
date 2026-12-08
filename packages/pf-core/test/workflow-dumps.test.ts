// The TS lane loader against its recorded dumps (polyforge#286 dev.29 B1): every
// built-in lane, every WFC fixture, the two lane sets and every synthetic
// case of conformance/golden/workflows/load-cases.json, dumped through the
// same reads as conformance/go/lanedump, must equal the dump in
// conformance/golden/workflows/load-dumps/<case>.json byte for byte (the Lane as
// encoding/json writes the Go struct, the defects and their text, key
// lines, YAML paths, resolutions, dispatch-time reads). The dumps were Go's
// lanedump first; the TS loader wrote them byte for byte, and since dev.30
// they are recorded from it: PF_RECORD_GOLDEN=1 rewrites the files from the
// TS dumps instead of comparing (a changed case's file rewritten, a new case's
// written, a case no longer produced deleted). One file per case keeps lanes
// that record different cases out of each other's way.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { laneDirs } from '../src/workflow/workflow.ts';
import { runOp, synthRows, type SynthCase } from './workflow/dump.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const golden = join(repo, 'conformance', 'golden', 'workflows');
const dumps = join(golden, 'load-dumps');
const RECORD = process.env.PF_RECORD_GOLDEN === '1';
const T = { timeout: 120_000 };

function want(): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of readdirSync(dumps, { recursive: true, withFileTypes: true })) {
    if (!rel.isFile()) continue;
    const file = join(rel.parentPath, rel.name);
    const name = file.slice(dumps.length + 1).split('\\').join('/');
    assert.ok(name.endsWith('.json'), `${file}: not a <case>.json dump`);
    out.set(name.slice(0, -'.json'.length), readFileSync(file, 'utf8').replace(/\n$/, ''));
  }
  return out;
}

function dumpFile(name: string): string {
  return join(dumps, ...name.split('/')) + '.json';
}

function repoRows(): [string, string][] {
  const back = process.cwd();
  process.chdir(repo);
  try {
    const rows: [string, string][] = [];
    for (const root of ['workflows', 'internal/common/workflow/testdata/bad']) {
      for (const d of laneDirs(root)) rows.push([`repo/${d}`, runOp({ kind: 'load', dir: d })]);
    }
    const user = 'internal/common/workflow/testdata/user';
    rows.push(['repo/set/workflows', runOp({ kind: 'set', builtin: 'workflows' })]);
    rows.push(['repo/set/user', runOp({ kind: 'set', builtin: `${user}/builtin`, user: `${user}/lanes` })]);
    rows.push(['repo/user/wfc-122', runOp({ kind: 'user', dir: `${user}/lanes/wfc-122`, shared: `${user}/builtin/_shared` })]);
    return rows;
  } finally {
    process.chdir(back);
  }
}

function check(rows: [string, string][], expected: Map<string, string>): void {
  const bad: string[] = [];
  for (const [name, got] of rows) {
    const w = expected.get(name);
    if (w === undefined) bad.push(`${name}: no recorded dump (record: PF_RECORD_GOLDEN=1 node --conditions=source --test test/workflow-dumps.test.ts)`);
    else if (w !== got) bad.push(`${name}:\n  recorded: ${w}\n  ts:       ${got}`);
  }
  assert.deepEqual(bad, [], `${bad.length} of ${rows.length} dumps differ`);
}

function synthCases(): SynthCase[] {
  return (JSON.parse(readFileSync(join(golden, 'load-cases.json'), 'utf8')) as { cases: SynthCase[] }).cases;
}

test('repository lanes: the TS dumps equal the recorded dumps byte for byte', { ...T, skip: RECORD && 'PF_RECORD_GOLDEN=1 records instead' }, () => {
  const expected = want();
  const rows = repoRows();
  assert.ok(rows.length >= 37, `only ${rows.length} repository cases`);
  check(rows, expected);
});

test('synthetic cases: the TS dumps equal the recorded dumps byte for byte', { ...T, skip: RECORD && 'PF_RECORD_GOLDEN=1 records instead' }, () => {
  const expected = want();
  const cases = synthCases();
  const tmp = mkdtempSync(join(tmpdir(), 'B1-dumps-'));
  try {
    const rows = synthRows(cases, tmp);
    check(rows, expected);
    const names = new Set([...repoRows().map((r) => r[0]), ...rows.map((r) => r[0])]);
    assert.deepEqual([...expected.keys()].filter((n) => !names.has(n)), [], 'recorded dumps no TS case produced');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PF_RECORD_GOLDEN=1: load-dumps/ recorded from the TS dumps', { ...T, skip: !RECORD && 'set PF_RECORD_GOLDEN=1 to record' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'B1-dumps-'));
  try {
    const got = new Map([...repoRows(), ...synthRows(synthCases(), tmp)]);
    const before = want();
    for (const n of before.keys()) if (!got.has(n)) rmSync(dumpFile(n));
    for (const [n, dump] of got) {
      if (before.get(n) === dump) continue;
      mkdirSync(dirname(dumpFile(n)), { recursive: true });
      writeFileSync(dumpFile(n), `${dump}\n`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
