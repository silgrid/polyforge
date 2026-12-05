// The authorization point's canonical form, the presets and presetOf (polyforge#286 dev.31 AUTH-CORE; auth-model
// §1.1–§1.2): table-driven.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccessError, allowAll, normalize, normalizeAction, normalizeStep, presetIds, presetOf, presets, sameAccess,
  type Access, type AccessErrorCode, type PresetId,
} from '@polyforge/harness/access';

const T = { timeout: 10_000 };

test('the five presets are auth-model §1.2 table, the same on every harness', T, () => {
  const want: Record<PresetId, Access> = {
    'allow-all': { autonomy: 'full', files: 'any', network: 'open', confirm: [], deny: [], enforce: 'soft' },
    ask: { autonomy: 'ask', files: 'any', network: 'open', confirm: [], deny: [], enforce: 'soft' },
    guard: { autonomy: 'full', files: 'workspace', network: 'open', confirm: ['push', 'destructive'], deny: [], enforce: 'soft' },
    workspace: { autonomy: 'full', files: 'workspace', network: 'off', confirm: [], deny: [], enforce: 'hard' },
    'read-only': { autonomy: 'full', files: 'read-only', network: 'off', confirm: [], deny: [], enforce: 'hard' },
  };
  assert.deepEqual(presetIds, ['allow-all', 'ask', 'guard', 'workspace', 'read-only']);
  assert.deepEqual(presets, want);
  assert.equal(presets['allow-all'], allowAll);
  for (const id of presetIds) assert.ok(Object.isFrozen(presets[id]), id);
});

test('normalize fills the allow-all defaults and canonicalizes the lists', T, () => {
  const cases: [string, unknown, Access][] = [
    ['empty object', {}, allowAll],
    ['one key', { files: 'workspace' }, { ...allowAll, files: 'workspace' }],
    ['whole point', { autonomy: 'edits', files: 'read-only', network: 'off', confirm: ['install'], deny: ['push'], enforce: 'soft' },
      { autonomy: 'edits', files: 'read-only', network: 'off', confirm: ['install'], deny: ['push'], enforce: 'soft' }],
    ['duplicates go, classes in order then cmd: sorted',
      { deny: ['cmd:z *', 'install', 'push', 'cmd:a *', 'push', 'cmd:z *'] },
      { ...allowAll, deny: ['push', 'install', 'cmd:a *', 'cmd:z *'] }],
    ['a cmd: glob is trimmed, its blank runs folded', { confirm: ['cmd:  docker \t push   * '] },
      { ...allowAll, confirm: ['cmd:docker push *'] }],
  ];
  for (const [name, input, want] of cases) assert.deepEqual(normalize(input), want, name);
});

test('normalize refuses what does not read, naming the key', T, () => {
  const cases: [string, unknown, AccessErrorCode, string][] = [
    ['not an object', 'allow-all', 'not-object', ''],
    ['an array', [], 'not-object', ''],
    ['null', null, 'not-object', ''],
    ['unknown key', { profile: 'confirm' }, 'unknown-key', 'profile'],
    ['autonomy outside its set', { autonomy: 'auto' }, 'bad-value', 'autonomy'],
    ['files outside its set', { files: 'repo' }, 'bad-value', 'files'],
    ['network outside its set', { network: 'on' }, 'bad-value', 'network'],
    ['enforce outside its set', { enforce: 'strict' }, 'bad-value', 'enforce'],
    ['a list that is not one', { deny: 'push' }, 'bad-value', 'deny'],
    ['an unknown class', { deny: ['push', 'delete'] }, 'bad-value', 'deny[1]'],
    ['an empty cmd: glob', { confirm: ['cmd:   '] }, 'bad-value', 'confirm[0]'],
    ['a newline in a cmd: glob', { deny: ['cmd:git push\nrm -rf /'] }, 'bad-value', 'deny[0]'],
    ['a non-string action', { deny: [1] }, 'bad-value', 'deny[0]'],
  ];
  for (const [name, input, code, key] of cases) {
    assert.throws(() => normalize(input), (e: unknown) => e instanceof AccessError && e.code === code && e.key === key, name);
  }
});

test('normalizeStep keeps only what the step declared; session-only keys are told apart from unknown ones', T, () => {
  assert.deepEqual(normalizeStep({}), {});
  assert.deepEqual(normalizeStep({ network: 'open' }), { network: 'open' });
  assert.deepEqual(normalizeStep({ files: 'read-only', deny: ['cmd:docker push *', 'push', 'push'] }),
    { files: 'read-only', deny: ['push', 'cmd:docker push *'] });
  const cases: [unknown, AccessErrorCode, string][] = [
    [{ autonomy: 'full' }, 'session-only-key', 'autonomy'],
    [{ confirm: ['push'] }, 'session-only-key', 'confirm'],
    [{ enforce: 'hard' }, 'session-only-key', 'enforce'],
    [{ policy: 'guard' }, 'unknown-key', 'policy'],
    [{ files: 'none' }, 'bad-value', 'files'],
    [{ deny: ['push', 'rm'] }, 'bad-value', 'deny[1]'],
    ['read-only', 'not-object', ''],
  ];
  for (const [input, code, key] of cases) {
    assert.throws(() => normalizeStep(input), (e: unknown) => e instanceof AccessError && e.code === code && e.key === key, JSON.stringify(input));
  }
});

test('normalizeAction: a class as is, cmd: canonical', T, () => {
  assert.equal(normalizeAction('destructive'), 'destructive');
  assert.equal(normalizeAction('cmd:make  deploy'), 'cmd:make deploy');
  assert.throws(() => normalizeAction('cmd:'), AccessError);
  assert.throws(() => normalizeAction('Push'), AccessError);
});

test('presetOf names a preset point and answers custom for any other', T, () => {
  for (const id of presetIds) assert.equal(presetOf(presets[id]), id);
  const cases: [Access, PresetId | 'custom'][] = [
    [normalize({ autonomy: 'full', files: 'workspace', confirm: ['destructive', 'push'] }), 'guard'], // list order aside
    [normalize({ files: 'workspace', confirm: ['push'] }), 'custom'],
    [normalize({ autonomy: 'ask', files: 'workspace', network: 'off', enforce: 'hard' }), 'custom'], // dev.30 Pi confirm
    [normalize({ autonomy: 'edits' }), 'custom'],
    [normalize({ deny: ['install'] }), 'custom'],
    [normalize({}), 'allow-all'],
  ];
  for (const [access, want] of cases) assert.equal(presetOf(access), want, JSON.stringify(access));
  assert.ok(sameAccess(normalize({ confirm: ['cmd:b', 'cmd:a'] }), { ...allowAll, confirm: ['cmd:a', 'cmd:b'] }));
});
