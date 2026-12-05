// The "stricter" order, meet, validate, the step layering and the unattended projection (polyforge#286 dev.31
// AUTH-CORE; auth-model §1.3): table-driven.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allowAll, atLeastAsStrict, forUnattended, layerStep, meet, normalize, presetIds, presets, stricter, validate,
  type Access, type AccessProblem, type StepAccess,
} from '@polyforge/harness/access';

const T = { timeout: 10_000 };
const p = (v: object): Access => normalize(v);

test('each dimension orders as auth-model §1.3 rule 4: ask > edits > full, read-only > workspace > any, off > open, hard > soft', T, () => {
  const chains: Access[][] = [
    [p({}), p({ autonomy: 'edits' }), p({ autonomy: 'ask' })],
    [p({}), p({ files: 'workspace' }), p({ files: 'read-only' })],
    [p({}), p({ network: 'off' })],
    [p({}), p({ enforce: 'hard' })],
    [p({}), p({ deny: ['push'] }), p({ deny: ['push', 'install'] })],
    [p({}), p({ confirm: ['push'] }), p({ confirm: ['push', 'cmd:make deploy'] })],
  ];
  for (const chain of chains) {
    for (let i = 0; i < chain.length; i++) {
      for (let j = 0; j < chain.length; j++) {
        const label = `${JSON.stringify(chain[i])} vs ${JSON.stringify(chain[j])}`;
        assert.equal(atLeastAsStrict(chain[i]!, chain[j]!), i >= j, label);
        assert.equal(stricter(chain[i]!, chain[j]!), i > j, label);
      }
    }
  }
});

test('lists: a superset is stricter, and a denied action covers a confirmed one; unrelated points do not compare', T, () => {
  const cases: [Access, Access, boolean][] = [
    [p({ deny: ['push'] }), p({ confirm: ['push'] }), true], // refusing is stricter than asking
    [p({ confirm: ['push'] }), p({ deny: ['push'] }), false],
    [p({ confirm: ['push'], deny: ['install'] }), p({ confirm: ['push', 'install'] }), true],
    [p({ files: 'workspace' }), p({ network: 'off' }), false],
    [p({ network: 'off' }), p({ files: 'workspace' }), false],
    [p({ autonomy: 'ask', files: 'any' }), p({ autonomy: 'full', files: 'workspace' }), false],
    [p({ confirm: ['cmd:git push *'] }), p({ confirm: ['push'] }), false], // compared by name, not by glob
  ];
  for (const [a, b, want] of cases) assert.equal(atLeastAsStrict(a, b), want, `${JSON.stringify(a)} >= ${JSON.stringify(b)}`);
  for (const id of presetIds) assert.ok(atLeastAsStrict(presets[id], allowAll), id);
  assert.ok(stricter(presets['read-only'], presets.workspace));
  assert.ok(!atLeastAsStrict(presets.guard, presets.workspace)); // guard keeps the network and the shell
});

test('meet takes the stricter value of every key and is at least as strict as both sides', T, () => {
  const cases: [Access, Access, Access][] = [
    [p({}), p({}), p({})],
    [p({ autonomy: 'edits', network: 'off' }), p({ autonomy: 'ask', files: 'workspace' }),
      p({ autonomy: 'ask', files: 'workspace', network: 'off' })],
    [p({ confirm: ['push', 'install'] }), p({ deny: ['push'] }), p({ confirm: ['install'], deny: ['push'] })],
    [p({ enforce: 'hard', files: 'read-only', network: 'off' }), p({ files: 'workspace', deny: ['cmd:x *'] }),
      p({ enforce: 'hard', files: 'read-only', network: 'off', deny: ['cmd:x *'] })],
  ];
  for (const [a, b, want] of cases) {
    const m = meet(a, b);
    assert.deepEqual(m, want);
    assert.deepEqual(meet(b, a), want);
    assert.ok(atLeastAsStrict(m, a) && atLeastAsStrict(m, b));
  }
  for (const a of presetIds) for (const b of presetIds) {
    const m = meet(presets[a], presets[b]);
    assert.ok(atLeastAsStrict(m, presets[a]) && atLeastAsStrict(m, presets[b]), `${a} ∧ ${b}`);
  }
});

test('validate: hard needs files ≠ any and network off (auth-model §1.3 rule 1)', T, () => {
  const cases: [Access, AccessProblem[]][] = [
    [p({ enforce: 'hard', files: 'workspace', network: 'off' }), []],
    [p({ enforce: 'hard', files: 'read-only', network: 'off', deny: ['push'] }), []], // the lists compile to nothing
    [p({ enforce: 'hard', network: 'off' }), ['hard-needs-limited-files']],
    [p({ enforce: 'hard', files: 'workspace' }), ['hard-needs-network-off']],
    [p({ enforce: 'hard' }), ['hard-needs-limited-files', 'hard-needs-network-off']],
    [p({ files: 'any', network: 'open', autonomy: 'ask' }), []],
  ];
  for (const [a, want] of cases) assert.deepEqual(validate(a), want, JSON.stringify(a));
  for (const id of presetIds) assert.deepEqual(validate(presets[id]), [], id);
  // the meet of two valid points stays valid: a hard side brings its own files and network, which only tighten
  for (const a of presetIds) for (const b of presetIds) assert.deepEqual(validate(meet(presets[a], presets[b])), [], `${a} ∧ ${b}`);
});

test('layerStep: each key from the nearest layer that declares it; deny is never merged across layers', T, () => {
  const cases: [(StepAccess | undefined)[], StepAccess | undefined][] = [
    [[], undefined],
    [[undefined, undefined], undefined],
    [[{ network: 'off' }], { network: 'off' }],
    [[{ network: 'off', deny: ['push'] }, { files: 'read-only' }], { files: 'read-only', network: 'off', deny: ['push'] }],
    [[{ deny: ['push'] }, { deny: ['install'] }], { deny: ['install'] }],
    [[{ deny: ['push'] }, { deny: [] }], { deny: [] }],
    [[{ files: 'workspace' }, undefined, { network: 'open' }], { files: 'workspace', network: 'open' }],
    [[{}, undefined], {}],
  ];
  for (const [layers, want] of cases) assert.deepEqual(layerStep(...layers), want, JSON.stringify(layers));
});

test('forUnattended: confirm joins deny, autonomy goes, hard is recorded as applied softly', T, () => {
  assert.deepEqual(forUnattended(presets['allow-all']), { access: { files: 'any', network: 'open', deny: [] }, degraded: [] });
  assert.deepEqual(forUnattended(presets.guard), {
    access: { files: 'workspace', network: 'open', deny: ['push', 'destructive'] },
    degraded: [{ key: 'confirm', value: 'push,destructive', reason: 'unattended-confirm' }],
  });
  assert.deepEqual(forUnattended(p({ autonomy: 'ask', confirm: ['cmd:b *'], deny: ['install', 'cmd:a *'] })), {
    access: { files: 'any', network: 'open', deny: ['install', 'cmd:a *', 'cmd:b *'] },
    degraded: [{ key: 'confirm', value: 'cmd:b *', reason: 'unattended-confirm' }],
  });
  assert.deepEqual(forUnattended(presets['read-only']), {
    access: { files: 'read-only', network: 'off', deny: [] },
    degraded: [{ key: 'enforce', value: 'hard', reason: 'step-no-hard' }],
  });
});
