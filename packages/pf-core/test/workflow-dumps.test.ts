// The TS lane loader against the Go one (polyforge#286 dev.29 B1): every
// built-in lane, every WFC fixture, the two lane sets and every synthetic
// case of conformance/golden/workflows/load-cases.json, dumped through the
// same reads as conformance/go/lanedump, must equal the Go dump in
// conformance/golden/workflows/load-dumps.txt byte for byte (the Lane as
// encoding/json writes the Go struct, the defects and their text, key
// lines, YAML paths, resolutions, dispatch-time reads).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { laneDirs } from '../src/workflow/workflow.ts';
import { runOp, synthRows, type SynthCase } from './workflow/dump.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const golden = join(repo, 'conformance', 'golden', 'workflows');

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
    if (w === undefined) bad.push(`${name}: no Go dump (regenerate: PF_WRITE_LANE_DUMPS=1 GOWORK=off go test ./conformance/go/lanedump)`);
    else if (w !== got) bad.push(`${name}:\n  go: ${w}\n  ts: ${got}`);
  }
  assert.deepEqual(bad, [], `${bad.length} of ${rows.length} dumps differ`);
}

test('repository lanes: the TS dumps equal the Go dumps byte for byte', () => {
  const expected = want();
  const rows = repoRows();
  assert.ok(rows.length >= 37, `only ${rows.length} repository cases`);
  check(rows, expected);
});

test('synthetic cases: the TS dumps equal the Go dumps byte for byte', () => {
  const expected = want();
  const cases = (JSON.parse(readFileSync(join(golden, 'load-cases.json'), 'utf8')) as { cases: SynthCase[] }).cases;
  const tmp = mkdtempSync(join(tmpdir(), 'B1-dumps-'));
  try {
    const rows = synthRows(cases, tmp);
    check(rows, expected);
    const names = new Set([...repoRows().map((r) => r[0]), ...rows.map((r) => r[0])]);
    assert.deepEqual([...expected.keys()].filter((n) => !names.has(n)), [], 'Go dumps no TS case produced');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
