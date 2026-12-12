// envdecl: conformance/tables/env-decl-vectors.json through checkEnvDecl; the hand-off gate's Python judge
// (workflows/_shared/scripts/tests/test_envdecl.py) replays the same table and must answer the same.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkEnvDecl, envNameOf } from '../src/workflow/envdecl.ts';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';

interface Vec {
  desc: string;
  doc?: unknown;
  text?: string;
  problems: string[];
  warnings: string[];
}
interface Fill {
  prefix: string;
  repeat: string;
  times: number;
}

const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'env-decl-vectors.json'), 'utf8')) as {
  fill: Record<string, Fill>;
  vectors: Vec[];
};

function input(v: Vec): string {
  let t = v.text ?? JSON.stringify(v.doc);
  for (const [k, f] of Object.entries(table.fill)) t = t.split(`⟦${k}⟧`).join(f.prefix + f.repeat.repeat(f.times));
  return t;
}

test('envdecl: every vector answers its problems and warnings', { timeout: 30_000 }, () => {
  assert.ok(table.vectors.length >= 30, `only ${table.vectors.length} vectors`);
  for (const v of table.vectors) {
    const got = checkEnvDecl(input(v));
    assert.deepEqual({ problems: got.problems, warnings: got.warnings }, { problems: v.problems, warnings: v.warnings }, v.desc);
    assert.equal(got.decl !== undefined, v.problems.length === 0, v.desc);
  }
});

test('envdecl: no message repeats the literal it found', { timeout: 30_000 }, () => {
  const token = table.fill.GH!.prefix + table.fill.GH!.repeat.repeat(table.fill.GH!.times);
  const got = checkEnvDecl(JSON.stringify({ format: 'pf-env/1', deploy: { run: `ssh 10.1.2.3 ${token}` } }));
  const all = [...got.problems, ...got.warnings].join('\n');
  assert.ok(got.problems.length > 0 && got.warnings.length > 0, all);
  assert.ok(!all.includes(token) && !all.includes('10.1.2.3'), all);
});

test('envdecl: the environment name comes from the file name', { timeout: 30_000 }, () => {
  assert.deepEqual(envNameOf('staging.json'), { name: 'staging' });
  assert.deepEqual(envNameOf('notes.md'), { problem: 'not a declaration: a declaration is <name>.json' });
  assert.deepEqual(envNameOf('Staging.json'), { problem: 'the name "Staging" wants ^[a-z][a-z0-9-]{0,39}$' });
});
