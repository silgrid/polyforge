import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultMemoryPolicy } from '@polyforge/contract/host';
import { memoryPolicyFor } from '../src/index.ts';

test('a project without a policy gets a fresh built-in default', () => {
  const d = defaultMemoryPolicy();
  assert.ok(d.record.length === 3 && d.record[0]!.includes('踩坑和根因') && d.skip.length === 4 && d.skip[3] === '密钥和凭据的值');
  assert.deepEqual(memoryPolicyFor(undefined), d);
  d.record[0] = 'x';
  assert.notEqual(defaultMemoryPolicy().record[0], 'x');
});

test('each declared project list replaces its default, including an explicit empty list', () => {
  const defaults = defaultMemoryPolicy();
  const declared = { record: ['r1', 'r2'], skip: [] as string[] };
  const policy = memoryPolicyFor(declared);
  assert.deepEqual(policy, declared);
  declared.record.push('later');
  policy.skip.push('local');
  assert.deepEqual(policy.record, ['r1', 'r2']);
  assert.deepEqual(declared.skip, []);
  assert.deepEqual(memoryPolicyFor({ skip: ['s'] }), { record: defaults.record, skip: ['s'] });
  assert.deepEqual(memoryPolicyFor({ record: [] }), { record: [], skip: defaults.skip });
});
