import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir } from './helpers.mjs';

test('unit tests do not see the variables of the step session they run in', () => {
  const preload = join(gateDir, '..', 'unit-env.mjs');
  const print = 'console.log(JSON.stringify(Object.keys(process.env).filter(name => name.startsWith("PF_STEP"))))';
  const env = { ...process.env, PF_STEP_TOKEN: 'x', PF_STEP_ACCESS: '{}' };
  const seen = execFileSync(process.execPath, [`--import=${preload}`, '--eval', print], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(seen), []);
});
