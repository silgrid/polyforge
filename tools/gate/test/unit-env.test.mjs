import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir } from './helpers.mjs';

test('unit tests see no variable of the step session they run in, and keep the switches of tests', () => {
  const preload = join(gateDir, '..', 'unit-env.mjs');
  const print = 'console.log(JSON.stringify(Object.keys(process.env).filter(name => name.startsWith("PF_STEP"))))';
  const step = { PF_STEP: 'build', PF_STEP_ACCESS: '{}', PF_STEP_TOKEN: 'x', PF_STEP_WORKSPACE_RULES: 'AGENTS.md' };
  const env = { ...process.env, ...step, PF_STEP_CLAUDE_TEST_REAL: '1' };
  const seen = execFileSync(process.execPath, [`--import=${preload}`, '--eval', print], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(seen), ['PF_STEP_CLAUDE_TEST_REAL']);
});
