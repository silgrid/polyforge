import assert from 'node:assert/strict';
import { defaultMemoryPolicy, type PolicyEntry } from '@polyforge/contract/host';
import { memoryPolicyFor } from '../packages/memory/src/index.ts';

export function assertBuiltinPolicy(got: PolicyEntry) {
  const builtin = defaultMemoryPolicy();
  assert.deepEqual([got.record, got.skip], [builtin.record, builtin.skip]);
}

export function assertProjectPolicies(got: ReadonlyMap<string, PolicyEntry>) {
  assert.deepEqual(memoryPolicyFor(got, 'alpha'), { record: ['a', 'b', 'c'], skip: [] });
  assert.deepEqual(memoryPolicyFor(got, 'beta').record, ['a', 'b']);
}

export function assertPolicyVector(entries: ReadonlyMap<string, PolicyEntry> | null, project: string, go: unknown,
  norm: (v: unknown) => unknown, qs: (v: string[]) => string[] | null) {
  const eff = memoryPolicyFor(entries, project);
  assert.deepEqual(norm({ ok: true, record: qs(eff.record), skip: qs(eff.skip) }), go, project);
}
