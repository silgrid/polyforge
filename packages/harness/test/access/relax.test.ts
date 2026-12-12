// relaxations: each step key against the built-in default (today's step tool surface: files any, network off, no
// deny) — today only network open is looser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relaxations, stepDefaults, type StepAccess, type StepRelaxations } from '@polyforge/harness/access';

const T = { timeout: 10_000 };

test('the built-in step default is today\'s tool surface', T, () => {
  assert.deepEqual(stepDefaults, { files: 'any', network: 'off', deny: [] });
});

test('relaxations: tighter / default / looser per key', T, () => {
  const cases: [StepAccess | undefined, StepRelaxations][] = [
    [undefined, { files: 'default', network: 'default', deny: 'default' }],
    [{}, { files: 'default', network: 'default', deny: 'default' }],
    [{ files: 'any', network: 'off', deny: [] }, { files: 'default', network: 'default', deny: 'default' }],
    [{ files: 'workspace' }, { files: 'tighter', network: 'default', deny: 'default' }],
    [{ files: 'read-only', deny: ['push'] }, { files: 'tighter', network: 'default', deny: 'tighter' }],
    [{ network: 'open' }, { files: 'default', network: 'looser', deny: 'default' }],
  ];
  for (const [access, want] of cases) assert.deepEqual(relaxations(access), want, JSON.stringify(access));
});
