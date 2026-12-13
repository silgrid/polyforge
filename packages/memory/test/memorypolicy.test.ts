import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DefaultKey } from '@polyforge/kernel';
import { defaultMemoryPolicy, type PolicyEntry } from '@polyforge/contract/host';
import { memoryPolicyFor } from '../src/index.ts';

test('TestMemoryPolicyBuiltinDefault', () => {
  const d = defaultMemoryPolicy();
  assert.ok(d.record.length === 3 && d.record[0]!.includes('踩坑和根因') && d.skip.length === 4 && d.skip[3] === '密钥和凭据的值');
  assert.deepEqual(memoryPolicyFor(null, 'e2e'), d);
  d.record[0] = 'x';
  assert.notEqual(defaultMemoryPolicy().record[0], 'x');
});

test('TestMemoryPolicyMerge', () => {
  const entries = new Map<string, PolicyEntry>([
    [DefaultKey, { record: ['r1', 'r2'], skip: null }],
    ['e2e', { record: ['r2', 'r3'], skip: ['s1'] }],
    ['other', { record: null, skip: [] }],
  ]);
  const builtinSkip = defaultMemoryPolicy().skip;
  let got = memoryPolicyFor(entries, 'e2e');
  assert.deepEqual(got, { record: ['r1', 'r2', 'r3'], skip: [...builtinSkip, 's1'] });
  got = memoryPolicyFor(entries, 'other');
  assert.deepEqual(got, { record: ['r1', 'r2'], skip: builtinSkip });
  assert.deepEqual(memoryPolicyFor(entries, 'third').record, ['r1', 'r2']);
  assert.deepEqual(memoryPolicyFor(new Map([[DefaultKey, { record: null, skip: [] }]]), 'e2e').skip, []);
  got = memoryPolicyFor(new Map([['e2e', { record: ['extra'], skip: null }]]), 'e2e');
  assert.equal(got.record.length, 4);
  assert.equal(got.record[3], 'extra');
});
