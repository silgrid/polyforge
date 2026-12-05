// relaxations and summarizeLane (polyforge#286 dev.31 AUTH-CORE; OD-AM15): each step key against the built-in
// default (today's step tool surface: files any, network off, no deny) — today only network open is looser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relaxations, stepDefaults, summarizeLane, type StepAccess, type StepRelaxations } from '@polyforge/harness/access';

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

test('summarizeLane: every step with its access and relaxations, then each looser key', T, () => {
  const summary = summarizeLane([
    { id: 'analysis' },
    { id: 'research', access: { network: 'open', deny: ['push'] } },
    { id: 'review', access: { files: 'read-only' } },
    { id: 'docs', access: { network: 'open' } },
  ]);
  assert.deepEqual(summary, {
    version: 1,
    steps: [
      { id: 'analysis', relaxations: { files: 'default', network: 'default', deny: 'default' } },
      { id: 'research', access: { network: 'open', deny: ['push'] }, relaxations: { files: 'default', network: 'looser', deny: 'tighter' } },
      { id: 'review', access: { files: 'read-only' }, relaxations: { files: 'tighter', network: 'default', deny: 'default' } },
      { id: 'docs', access: { network: 'open' }, relaxations: { files: 'default', network: 'looser', deny: 'default' } },
    ],
    looser: [{ step: 'research', key: 'network', value: 'open' }, { step: 'docs', key: 'network', value: 'open' }],
  });
  // a stable JSON: the same lane gives the same bytes (the publish summary rides with the version)
  assert.equal(JSON.stringify(summarizeLane([{ id: 'a', access: { deny: ['cmd:b', 'push'] } }])),
    '{"version":1,"steps":[{"id":"a","access":{"deny":["push","cmd:b"]},"relaxations":{"files":"default","network":"default","deny":"tighter"}}],"looser":[]}');
  assert.deepEqual(summarizeLane([]), { version: 1, steps: [], looser: [] });
});
