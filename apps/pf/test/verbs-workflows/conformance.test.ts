import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseHeader } from '@polyforge/workflow';
import { repoRoot } from '../verbs-step/station.ts';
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

test('validate rejects invalid headers, unknown back targets and missing briefs in one report', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const bad = ['format: 2', 'lane: other', 'summary: null', 'steps: []', 'steps: [{id: x, run: tool:sync, back: [y]}]', 'steps: [{id: x, run: session, brief: gone}]', 'steps: [{id: x, run: tool:sync, owes: [unknown]}]', 'steps: [{id: x, run: tool:sync, budget: later}]', 'steps: [{id: x, run: command}]', 'steps: [{id: x, run: tool:sync}, {id: x, run: tool:merge}]'];
  const dirs = bad.map((field, i) => {
    const name = `bad${i}`;
    const dir = join(b.root, name);
    mkdirSync(dir);
    const lines = ['format: 1', `lane: ${name}`, 'summary: test', 'steps: [{id: x, run: tool:sync}]'];
    writeFileSync(join(dir, 'LANE.md'), ['---', ...lines.filter(l => !l.startsWith(field.split(':')[0]! + ':')), field, '---', ''].join('\n'));
    return dir;
  });
  const r = await pf(b, ['--json', 'workflows', 'validate', ...dirs]);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: workflows validate: lanes with contract errors — see the report above\n');
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(report.lanes.map((l: { dir: string }) => l.dir), dirs);
  for (const lane of report.lanes) {
    assert.equal(lane.ok, false);
    assert.match(lane.errors[0], /LANE.md/);
  }
});

test('validate names a misspelled key and a done entry no step owes, for a directory and for an installed lane; show still reads it', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const workspace = join(b.dir, 'ws');
  const dir = join(workspace, '.polyforge/workflows/typo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), '---\nformat: 1\nlane: typo\nsummary: test\nmax_reworks: 1\ndone: [{evidence: green}]\nsteps: [{id: x, run: tool:sync, budgets: 1h, owes: ["file: a"]}]\n---\n');
  for (const args of [[dir], ['--workspace', workspace]]) {
    const r = await pf(b, ['--json', 'workflows', 'validate', ...args]);
    assert.equal(r.code, 1, r.stderr);
    const [lane] = JSON.parse(r.stdout).lanes;
    assert.deepEqual([lane.name, lane.ok, lane.errors.length], ['typo', false, 3]);
    for (const [i, want] of [/LANE\.md: .*max_reworks/, /LANE\.md: .*x 有不认识的键 budgets/, /LANE\.md: .*没有步骤会产出它：evidence:green/].entries()) assert.match(lane.errors[i], want);
  }
  const shown = await pf(b, ['workflows', 'show', dir]);
  assert.equal(shown.code, 0, shown.stderr);
});
