// rehearsal.test.ts — `pf workflows validate <path>/rehearsal.json` judges a repository's release rehearsal
// declaration with the rehearsal loader: every defect with its RHS code and JSON path, exit 1 on any. pf runs as a child
// process over temp directories (registry-fake.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeRegistry, pf, startBench } from './registry-fake.ts';

const T = { timeout: 60_000 };

test('validate: a rehearsal.json is judged by the rehearsal loader, its defects with RHS codes', T, async () => {
  const b = await startBench(new FakeRegistry());
  try {
    const dir = join(b.dir, 'repo', '.polyforge');
    mkdirSync(dir, { recursive: true });
    const good = join(dir, 'rehearsal.json');
    writeFileSync(good, JSON.stringify({ contract: 1, run: { command: ['sh', 'r.sh'] }, rerun: { command: ['sh', 'r.sh', '--rerun'] } }));
    let r = await pf(b, ['workflows', 'validate', good]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^ok    rehearsal  .*\/\.polyforge\/rehearsal\.json\n$/);
    const badDir = join(b.dir, 'other', '.polyforge');
    mkdirSync(badDir, { recursive: true });
    const bad = join(badDir, 'rehearsal.json');
    writeFileSync(bad, JSON.stringify({ contract: 1, run: { command: ['x'], timeout_minutes: 600 }, owner: 'me' }));
    r = await pf(b, ['workflows', 'validate', good, bad]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /fail  rehearsal  .*other\/\.polyforge\/rehearsal\.json \(3 contract error\(s\)\)\n/);
    assert.match(r.stdout, /RHS-111 .*rehearsal\.json owner: unknown key owner/);
    assert.match(r.stdout, /RHS-112 .*rehearsal\.json run\.timeout_minutes: /);
    assert.match(r.stdout, /RHS-113 .*rehearsal\.json rerun: rerun is required/);
    assert.equal(r.stderr, 'pf: workflows validate: rehearsal declarations with contract errors — see the report above\n');
    r = await pf(b, ['--json', 'workflows', 'validate', bad]);
    const doc = JSON.parse(r.stdout) as { ok: boolean; rehearsals: Array<{ errors: Array<{ code: string }> }> };
    assert.equal(doc.ok, false);
    assert.deepEqual(doc.rehearsals[0]!.errors.map((e) => e.code).sort(), ['RHS-111', 'RHS-112', 'RHS-113']);
  } finally {
    await b.close();
  }
});
