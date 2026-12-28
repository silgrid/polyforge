import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseHeader } from '@polyforge/workflow/host';
import { repoRoot } from '../helpers.ts';
import { pf, startBench } from './bench.ts';

test('show and validate read every factory header, text, and referenced brief', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const root = join(repoRoot, 'workflows');
  const names = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('_')).map(d => d.name).sort();
  assert.deepEqual(names, ['develop', 'epic', 'integrate', 'release']);
  const dirs = names.map(n => join(root, n));
  for (const dir of dirs) {
    const r = await pf(b, ['--json', 'workflows', 'show', dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const { header, files, pin } = JSON.parse(r.stdout);
    const md = readFileSync(join(dir, 'LANE.md'), 'utf8');
    assert.deepEqual(header, parseHeader(md));
    assert.equal(files['LANE.md'], md);
    assert.match(pin.hash, /^sha256:[0-9a-f]{64}$/);
    for (const { brief } of header.steps) if (brief) assert.equal(files[brief], readFileSync(join(brief.startsWith('_shared/') ? root : dir, brief), 'utf8'));
  }
  const result = await pf(b, ['--json', 'workflows', 'validate', ...dirs]);
  assert.deepEqual(result, { code: 0, stderr: '', stdout: JSON.stringify({ format: 1, lanes: names.map((name, i) => ({ name, dir: dirs[i], errors: [], ok: true })), ok: true }) + '\n' });
});

test('validate names a misspelled key and a done entry no step owes, for a directory and for a custom lane; show still reads it', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const dir = join(b.custom, 'typo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), '---\nformat: 1\nlane: typo\nsummary: test\nmax_reworks: 1\ndone: [{evidence: green}]\nsteps: [{id: x, run: tool:sync, budgets: 1h, owes: ["file: a"]}]\n---\n');
  for (const args of [[dir], []]) {
    const r = await pf(b, ['--json', 'workflows', 'validate', ...args]);
    assert.equal(r.code, 1, r.stderr);
    const [lane] = JSON.parse(r.stdout).lanes;
    assert.deepEqual([lane.name, lane.ok, lane.errors.length], ['typo', false, 3]);
    for (const [i, want] of [/LANE\.md: .*max_reworks/, /LANE\.md: .*x 有不认识的键 budgets/, /LANE\.md: .*没有步骤会产出它：evidence:green/].entries()) assert.match(lane.errors[i], want);
  }
  const shown = await pf(b, ['workflows', 'show', dir]);
  assert.equal(shown.code, 0, shown.stderr);
});
