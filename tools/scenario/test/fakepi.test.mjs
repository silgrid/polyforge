import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function lines(text) {
  return text.trim().split('\n').map(line => JSON.parse(line));
}

test('fakepi executes only the prompted dispatch, with no driver or implicit handoff', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'scenario-step-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binary = join(cwd, 'fakepi');
  execFileSync('go', ['build', '-o', binary, './test/fakepi']);
  writeFileSync(join(cwd, 'pf'), '#!/bin/sh\nprintf "%s\\n" "$*" >> calls\n', { mode: 0o700 });
  writeFileSync(join(cwd, 'W1.json'), JSON.stringify({
    by_step: {
      a: [
        { run: ['pf step run --label check -- ./check', 'exit 1'] },
        { run: ['pf step handoff --status done --body @note'] },
      ],
      b: [{ open_turn: true }],
    },
    step_defaults: { b: { run: ['echo done > marker'] } },
  }));
  function dispatch(step, n, args = [], prompts = ['begin']) {
    const input = prompts.map((message, id) => JSON.stringify({ type: 'prompt', id: String(id), message }) + '\n').join('');
    return spawnSync(binary, ['--mode', 'rpc', ...args], {
      cwd, env: {
        HOME: cwd, PATH: '/usr/bin:/bin', FAKEPI_PLANS: cwd, PF_WI_ID: 'W1',
        FAKEPI_STEP: step, FAKEPI_STEP_N: String(n),
      },
      input, timeout: 5000, encoding: 'utf8',
    });
  }
  function events(...args) {
    const result = dispatch(...args);
    assert.equal(result.status, 0, result.stderr);
    return lines(result.stdout);
  }
  const read = name => readFileSync(join(cwd, name), 'utf8');
  events('a', 1, [], []);
  assert.ok(!existsSync(join(cwd, 'calls')));
  const first = events('a', 1, [], ['go', 'still there?']);
  assert.equal(first.filter(r => r.type === 'tool_execution_start').length, 2);
  assert.equal(first.filter(r => r.type === 'tool_execution_end').length, 2);
  assert.equal(first.at(-1).type, 'agent_settled');
  assert.equal(read('calls'), 'step run --label check -- ./check\n');
  const log = () => lines(read('logs/fakepi.jsonl'));
  assert.deepEqual(log().filter(r => r.type === 'run').map(r => r.exit_code), [0, 1]);
  const session = 'session/a-1.jsonl';
  const before = read(session);
  events('a', 2, ['--session', session]);
  assert.ok(read(session).startsWith(before) && read(session).length > before.length);
  assert.equal(read('calls'), 'step run --label check -- ./check\nstep handoff --status done --body @note\n');
  const stuck = events('b', 1);
  assert.ok(stuck.some(r => r.type === 'agent_start'));
  assert.ok(!stuck.some(r => r.type === 'agent_end'));
  events('b', 2);
  assert.equal(read('marker'), 'done\n');
  assert.ok(!existsSync(join(cwd, 'runtime-state')));
  for (const [step, n] of [['c', 1], ['a', 3], ['a', 0]]) {
    const bad = dispatch(step, n);
    assert.equal(bad.status, 2, bad.stderr);
  }
});
