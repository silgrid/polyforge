// What the unit run keeps of the replay's own tests (selftest.ts): a broken expectation is red, and the committed
// recordings' provenance names no path of the machine that recorded them.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseGolden } from './golden.ts';
import { replayTest } from './replay.ts';
import { GOLDEN_DIR } from './suite.ts';

const T = { timeout: 30_000 };

test('a broken expectation turns the replay red', T, async () => {
  const pf = `'${process.execPath}' '${join(import.meta.dirname, 'fixtures', 'fake-pf.ts')}'`;
  const opt = { pf, repo: '/nonexistent-repo', hostPath: process.env.PATH ?? '', runTimeoutMs: 20_000 };
  const replay = (code: string) => replayTest(parseGolden('TestFake', 'mem', JSON.stringify({
    kind: 'run', test: 'TestFake', run: 1, seq: 1, argv: ['fail'], stdin: '', env: {}, files: {}, exit: 1, stdout: '',
    environ: { HOME: '<tmp>/001' }, cwd: '<tmp>/001', tree: { '<tmp>/001': { t: 'd', m: 448 } }, tree_after: {},
    stderr: `{"code":"${code}","detail":"refused at <tmp>/001"}\n`,
  }) + '\n'), opt);
  const good = await replay('CORE-409');
  assert.equal(good.status, 'pass', JSON.stringify(good.runs.map((x) => x.problems)));
  const broken = await replay('CORE-404');
  assert.equal(broken.status, 'fail');
  assert.match(broken.runs[0]?.problems.join('\n') ?? '', /stderr/);
});

test('no committed meta names an absolute path', T, () => {
  const files = readdirSync(GOLDEN_DIR).filter((f) => f.endsWith('.meta.json'));
  assert.ok(files.length > 0);
  for (const f of files) assert.doesNotMatch(readFileSync(join(GOLDEN_DIR, f), 'utf8'), /(^|[\s'"=:,(])\/[^\s'"]/m, f);
});
