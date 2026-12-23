// e2e-durations.test.mjs: the durations a dev run keeps across gates (GATE_RECORDS/e2e-durations), and the six-lane
// split of a list run against them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir, tempDir } from './helpers.mjs';

const e2e = join(gateDir, 'lib', 'e2e.sh');
const names = ['TestA', 'TestB', 'TestC', 'TestD', 'TestE', 'TestF', 'TestG', 'TestH', 'TestI', 'TestJ', 'TestK', 'TestL'];
const harness = [
  '#!/bin/sh',
  'set -eu',
  'mkdir -p "$E2E_LOGS"',
  'if [ -n "${E2E_RUN:-}" ]; then',
  "  n=$(printf '%s' \"$E2E_RUN\" | awk -F'|' '{ print NF }')",
  "  printf 'ok\\te2e\\t%s tests\\t0s\\n' \"$n\"",
  '  exit 0',
  'fi',
  'cache="${XDG_CACHE_HOME:-}/polyforge/e2e-durations"',
  'if [ -f "$cache" ]; then cp "$cache" "$(dirname "$E2E_LOGS")/observed"; else : > "$(dirname "$E2E_LOGS")/observed"; fi',
  'mkdir -p "$(dirname "$cache")"',
  "printf 'TestA 10\\nTestB 2\\n' > \"$cache\"",
].join('\n') + '\n';

function fixture(t, suite) {
  const root = tempDir(t);
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'records'));
  mkdirSync(join(root, 'test', 'suites', 'kill9.d'), { recursive: true });
  writeFileSync(join(root, 'test', 'e2e-parallel.sh'), harness);
  if (suite) for (const name of names) writeFileSync(join(root, 'test', 'suites', 'kill9.d', name), '');
  return root;
}

function run(root, mode, out, suite) {
  const args = mode === 'list' ? ['list', suite] : [mode];
  return spawnSync('bash', [e2e, ...args], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, GATE_BIN: join(root, 'bin'), GATE_NODE: process.execPath,
      GATE_OUT: out, GATE_RECORDS: join(root, 'records') },
  });
}

function lanes(out) {
  const dir = join(out, 'e2e-kill9.shards');
  return readdirSync(dir).sort((a, b) => Number(a) - Number(b))
    .map((lane) => readFileSync(join(dir, lane), 'utf8').split('\n').filter(Boolean));
}

test('a dev run carries the durations it measured to the next run', (t) => {
  const root = fixture(t, false);
  const durable = join(root, 'records', 'e2e-durations');
  const out1 = join(root, 'out1');
  let r = run(root, 'dev', out1);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(readFileSync(join(out1, 'observed'), 'utf8'), '');
  assert.equal(readFileSync(durable, 'utf8'), 'TestA 10\nTestB 2\n');
  const out2 = join(root, 'out2');
  r = run(root, 'dev', out2);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(readFileSync(join(out2, 'observed'), 'utf8'), 'TestA 10\nTestB 2\n');
  assert.equal(readFileSync(durable, 'utf8'), 'TestA 10\nTestB 2\n');
});

test('list splits the slowest names into different lanes from the kept durations and leaves them alone', (t) => {
  const root = fixture(t, true);
  const durable = join(root, 'records', 'e2e-durations');
  const durations = names.map((n) => `${n} ${n === 'TestA' ? 100 : n === 'TestG' ? 90 : 1}`).join('\n') + '\n';
  writeFileSync(durable, durations);
  const out = join(root, 'out');
  const r = run(root, 'list', out, 'kill9.d');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const split = lanes(out);
  assert.equal(split.length, 6);
  assert.deepEqual(split.flat().sort(), [...names].sort());
  const laneOf = (name) => split.findIndex((lane) => lane.includes(name));
  assert.notEqual(laneOf('TestA'), laneOf('TestG'));
  assert.equal(readFileSync(join(out, 'cache', 'polyforge', 'e2e-durations'), 'utf8'), durations);
  assert.equal(readFileSync(durable, 'utf8'), durations);
});

for (const [label, kept] of [['no record', null], ['a record missing a name', 'TestA 100\n']]) {
  test(`list covers the whole suite with ${label}`, (t) => {
    const root = fixture(t, true);
    const durable = join(root, 'records', 'e2e-durations');
    if (kept) writeFileSync(durable, kept);
    const out = join(root, 'out');
    const r = run(root, 'list', out, 'kill9.d');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const split = lanes(out);
    assert.equal(split.length, 6);
    assert.deepEqual(split.flat().sort(), [...names].sort());
    if (kept) assert.equal(readFileSync(durable, 'utf8'), kept);
    assert.equal(existsSync(durable), Boolean(kept));
  });
}
