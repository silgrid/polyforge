// The TS lane loader against its recorded dumps (polyforge#286 dev.29 B1): every
// built-in lane, every WFC fixture, the two lane sets and every synthetic
// case of conformance/golden/workflows/load-cases.json, dumped through the
// same reads as conformance/go/lanedump, must equal the dump in
// conformance/golden/workflows/load-dumps.txt byte for byte (the Lane as
// encoding/json writes the Go struct, the defects and their text, key
// lines, YAML paths, resolutions, dispatch-time reads). The dumps were Go's
// lanedump first; the TS loader wrote them byte for byte, and since dev.30
// they are recorded from it: PF_RECORD_GOLDEN=1 rewrites the file from the
// TS dumps instead of comparing (each line in place, a new case appended, a
// case no longer produced dropped).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { laneDirs } from '../src/workflow/workflow.ts';
import { runOp, synthRows, type SynthCase } from './workflow/dump.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const golden = join(repo, 'conformance', 'golden', 'workflows');
const RECORD = process.env.PF_RECORD_GOLDEN === '1';
const T = { timeout: 120_000 };

function want(): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of readFileSync(join(golden, 'load-dumps.txt'), 'utf8').split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    out.set(line.slice(0, tab), line.slice(tab + 1));
  }
  return out;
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

test('PF_RECORD_GOLDEN=1: load-dumps.txt recorded from the TS dumps', { ...T, skip: !RECORD && 'set PF_RECORD_GOLDEN=1 to record' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'B1-dumps-'));
  try {
    const got = new Map([...repoRows(), ...synthRows(synthCases(), tmp)]);
    const names = [...want().keys()].filter((n) => got.has(n));
    for (const n of got.keys()) if (!names.includes(n)) names.push(n);
    writeFileSync(join(golden, 'load-dumps.txt'), names.map((n) => `${n}\t${got.get(n)}\n`).join(''));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
